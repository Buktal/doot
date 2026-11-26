//! Indexes local workspace files and directories for `@` reference search and performs
//! pre-submit `realpath`-bounded validation of structured workspace references.
//! Enforces explicit entry, depth, and cache bounds while blocking `.git`, ignored build dirs,
//! path traversal, out-of-workspace symlinks, and symlink cycles.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
    time::{Duration, Instant},
};

use crate::{
    RuntimeError,
    model::{
        WorkspaceFileEntry, WorkspaceFileSearchResponse, WorkspaceReference,
        WorkspaceReferenceIssue, WorkspaceReferenceKind, WorkspaceReferenceValidation,
    },
};

/// Maximum number of file and directory entries indexed per workspace scan.
pub const WORKSPACE_INDEX_MAX_ENTRIES: usize = 25_000;

/// Default maximum number of ranked results returned by one `@` search query.
pub const WORKSPACE_SEARCH_DEFAULT_LIMIT: usize = 80;

/// Hard upper bound on results returned by one `@` search query.
pub const WORKSPACE_SEARCH_MAX_LIMIT: usize = 200;

/// Maximum number of distinct workspaces retained simultaneously in the in-memory index cache.
pub const WORKSPACE_INDEX_MAX_CACHED_WORKSPACES: usize = 16;

/// Time-to-live for a cached workspace file index before automatic rescan.
pub const WORKSPACE_INDEX_TTL: Duration = Duration::from_secs(60);

/// Maximum directory recursion depth during a workspace scan.
const MAX_TRAVERSAL_DEPTH: usize = 32;

/// Maximum symlink indirection hops inspected when diagnosing a broken or cyclic symlink.
const MAX_SYMLINK_DIAGNOSTIC_HOPS: usize = 40;

/// Directory and noise names skipped during `@` workspace file indexing.
const IGNORED_ENTRY_NAMES: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    ".next",
    "build",
    ".turbo",
    ".cache",
    ".nuxt",
    ".output",
    ".venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    "coverage",
    ".parcel-cache",
    ".svelte-kit",
    ".DS_Store",
];

/// Cached snapshot of indexed files and directories for one canonical workspace root.
#[derive(Clone, Debug)]
struct CachedWorkspaceIndex {
    entries: Vec<WorkspaceFileEntry>,
    truncated_index: bool,
    scanned_at: Instant,
}

/// Bounded LRU in-memory cache of scanned workspace file indices keyed by canonical root path.
#[derive(Default)]
pub(crate) struct WorkspaceFileIndexCache {
    indices: HashMap<PathBuf, CachedWorkspaceIndex>,
    lru: VecDeque<PathBuf>,
}

impl WorkspaceFileIndexCache {
    /// Searches one canonical workspace for files and directories matching `query`.
    /// Performs a single automatic cache-bypassing rescan when a non-empty query yields zero hits.
    pub(crate) fn search(
        &mut self,
        workspace_root: &Path,
        query: &str,
        force_rescan: bool,
        limit: Option<usize>,
    ) -> Result<WorkspaceFileSearchResponse, RuntimeError> {
        let canonical_root = canonicalize_workspace_root(workspace_root)?;
        let effective_limit = limit
            .unwrap_or(WORKSPACE_SEARCH_DEFAULT_LIMIT)
            .clamp(1, WORKSPACE_SEARCH_MAX_LIMIT);
        let normalized_query = normalize_search_query(query);

        let mut rescanned = false;
        let used_cache = !force_rescan && self.is_fresh(&canonical_root);
        if !used_cache {
            let scanned = scan_workspace_entries(&canonical_root);
            self.insert(canonical_root.clone(), scanned);
            rescanned = force_rescan;
        }

        let (mut entries, mut truncated) = self
            .get(&canonical_root)
            .map(|cached| rank_entries(cached, &normalized_query, effective_limit))
            .unwrap_or_default();

        // When a cached index yields zero hits for a non-empty query, bypass cache once to pick up external changes.
        if used_cache && !normalized_query.is_empty() && entries.is_empty() {
            let scanned = scan_workspace_entries(&canonical_root);
            self.insert(canonical_root.clone(), scanned);
            rescanned = true;
            if let Some(cached) = self.get(&canonical_root) {
                (entries, truncated) = rank_entries(cached, &normalized_query, effective_limit);
            }
        }

        Ok(WorkspaceFileSearchResponse {
            query: query.to_string(),
            entries,
            truncated,
            rescanned,
        })
    }

    /// Returns whether a non-expired cached index exists for `canonical_root`.
    fn is_fresh(&self, canonical_root: &Path) -> bool {
        self.indices
            .get(canonical_root)
            .is_some_and(|entry| entry.scanned_at.elapsed() < WORKSPACE_INDEX_TTL)
    }

    /// Looks up a cached index and refreshes its LRU recency order.
    fn get(&mut self, canonical_root: &Path) -> Option<&CachedWorkspaceIndex> {
        if self.indices.contains_key(canonical_root) {
            self.touch_lru(canonical_root);
        }
        self.indices.get(canonical_root)
    }

    /// Inserts or replaces a scanned workspace index while enforcing the 16-workspace LRU bound.
    fn insert(&mut self, canonical_root: PathBuf, index: CachedWorkspaceIndex) {
        self.touch_lru(&canonical_root);
        self.indices.insert(canonical_root, index);
        while self.lru.len() > WORKSPACE_INDEX_MAX_CACHED_WORKSPACES {
            if let Some(evicted) = self.lru.pop_front() {
                self.indices.remove(&evicted);
            }
        }
    }

    /// Moves `key` to the most-recently-used tail of the LRU queue.
    fn touch_lru(&mut self, key: &Path) {
        if let Some(pos) = self.lru.iter().position(|existing| existing == key) {
            self.lru.remove(pos);
        }
        self.lru.push_back(key.to_path_buf());
    }
}

/// Validates a batch of structured workspace references against `workspace_root` using `realpath` boundary,
/// existence, and read-accessibility checks.
pub(crate) fn validate_workspace_references(
    workspace_root: &Path,
    references: &[WorkspaceReference],
) -> Result<Vec<WorkspaceReferenceValidation>, RuntimeError> {
    let canonical_root = canonicalize_workspace_root(workspace_root)?;
    Ok(references
        .iter()
        .map(|reference| validate_single_reference(&canonical_root, reference))
        .collect())
}

/// Validates structural relative-path hygiene for remote workspaces where local `realpath` is unavailable.
pub(crate) fn validate_remote_workspace_references(
    references: &[WorkspaceReference],
) -> Result<(), RuntimeError> {
    for reference in references {
        if parse_safe_relative_path(&reference.relative_path).is_none() {
            return Err(RuntimeError::InvalidWorkspaceReference);
        }
    }
    Ok(())
}

/// Canonicalizes a local workspace root directory, returning `WorkspaceNotFound` when missing or non-directory.
fn canonicalize_workspace_root(workspace_root: &Path) -> Result<PathBuf, RuntimeError> {
    if workspace_root.as_os_str().is_empty() {
        return Err(RuntimeError::WorkspaceNotFound);
    }
    dunce::canonicalize(workspace_root)
        .ok()
        .filter(|path| path.is_dir())
        .ok_or(RuntimeError::WorkspaceNotFound)
}

/// Validates one structured workspace reference against an already-canonicalized workspace root.
fn validate_single_reference(
    canonical_root: &Path,
    reference: &WorkspaceReference,
) -> WorkspaceReferenceValidation {
    let Some(rel_path) = parse_safe_relative_path(&reference.relative_path) else {
        return WorkspaceReferenceValidation {
            relative_path: reference.relative_path.clone(),
            valid: false,
            kind: None,
            issue: Some(WorkspaceReferenceIssue::OutOfWorkspace),
        };
    };

    let candidate = canonical_root.join(&rel_path);
    let metadata = match fs::symlink_metadata(&candidate) {
        Ok(meta) => meta,
        Err(error) => {
            let issue = match error.kind() {
                ErrorKind::NotFound => WorkspaceReferenceIssue::Missing,
                _ => WorkspaceReferenceIssue::Unreadable,
            };
            return WorkspaceReferenceValidation {
                relative_path: reference.relative_path.clone(),
                valid: false,
                kind: None,
                issue: Some(issue),
            };
        }
    };

    let resolved = match dunce::canonicalize(&candidate) {
        Ok(path) => path,
        Err(error) => {
            let issue = classify_canonicalize_failure(canonical_root, &candidate, &metadata, &error);
            return WorkspaceReferenceValidation {
                relative_path: reference.relative_path.clone(),
                valid: false,
                kind: None,
                issue: Some(issue),
            };
        }
    };

    if !is_within_canonical_root(canonical_root, &resolved)
        || contains_git_metadata_relative(canonical_root, &resolved)
    {
        return WorkspaceReferenceValidation {
            relative_path: reference.relative_path.clone(),
            valid: false,
            kind: None,
            issue: Some(WorkspaceReferenceIssue::OutOfWorkspace),
        };
    }

    if resolved.is_file() {
        match fs::File::open(&resolved) {
            Ok(_) => WorkspaceReferenceValidation {
                relative_path: reference.relative_path.clone(),
                valid: true,
                kind: Some(WorkspaceReferenceKind::File),
                issue: None,
            },
            Err(error) => WorkspaceReferenceValidation {
                relative_path: reference.relative_path.clone(),
                valid: false,
                kind: None,
                issue: Some(if error.kind() == ErrorKind::NotFound {
                    WorkspaceReferenceIssue::Missing
                } else {
                    WorkspaceReferenceIssue::Unreadable
                }),
            },
        }
    } else if resolved.is_dir() {
        match fs::read_dir(&resolved) {
            Ok(_) => WorkspaceReferenceValidation {
                relative_path: reference.relative_path.clone(),
                valid: true,
                kind: Some(WorkspaceReferenceKind::Directory),
                issue: None,
            },
            Err(error) => WorkspaceReferenceValidation {
                relative_path: reference.relative_path.clone(),
                valid: false,
                kind: None,
                issue: Some(if error.kind() == ErrorKind::NotFound {
                    WorkspaceReferenceIssue::Missing
                } else {
                    WorkspaceReferenceIssue::Unreadable
                }),
            },
        }
    } else {
        WorkspaceReferenceValidation {
            relative_path: reference.relative_path.clone(),
            valid: false,
            kind: None,
            issue: Some(WorkspaceReferenceIssue::Unreadable),
        }
    }
}

/// Classifies why `dunce::canonicalize` failed for an existing path (detecting escaped symlinks, cycles, or dangling links).
fn classify_canonicalize_failure(
    canonical_root: &Path,
    candidate: &Path,
    metadata: &fs::Metadata,
    error: &std::io::Error,
) -> WorkspaceReferenceIssue {
    if metadata.file_type().is_symlink() {
        let mut current = candidate.to_path_buf();
        let mut seen = HashSet::new();
        for _ in 0..MAX_SYMLINK_DIAGNOSTIC_HOPS {
            if !seen.insert(current.clone()) {
                return WorkspaceReferenceIssue::Unreadable;
            }
            let Ok(target) = fs::read_link(&current) else {
                break;
            };
            let next = if target.is_absolute() {
                target
            } else {
                current
                    .parent()
                    .map(|parent| parent.join(&target))
                    .unwrap_or(target)
            };
            let normalized = normalize_lexical_path(&next);
            if !is_within_canonical_root(canonical_root, &normalized) {
                return WorkspaceReferenceIssue::OutOfWorkspace;
            }
            match fs::symlink_metadata(&normalized) {
                Ok(meta) if meta.file_type().is_symlink() => {
                    current = normalized;
                }
                Ok(_) => break,
                Err(err) if err.kind() == ErrorKind::NotFound => {
                    return WorkspaceReferenceIssue::Missing;
                }
                Err(_) => return WorkspaceReferenceIssue::Unreadable,
            }
        }
        return WorkspaceReferenceIssue::Unreadable;
    }

    match error.kind() {
        ErrorKind::NotFound => WorkspaceReferenceIssue::Missing,
        _ => WorkspaceReferenceIssue::Unreadable,
    }
}

/// Normalizes `.` and `..` lexically for diagnosing broken symlink targets that do not exist on disk.
fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Parses and validates a clean workspace-relative path, rejecting absolute paths, drive prefixes,
/// `..` traversal segments, NUL bytes, and `.git` metadata segments.
fn parse_safe_relative_path(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return None;
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return None;
    }
    // Reject Windows drive-letter or scheme-like prefixes (e.g., `C:\foo` or `C:foo`).
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return None;
    }

    let normalized = trimmed.replace('\\', "/");
    let stripped = normalized
        .strip_prefix("./")
        .unwrap_or(&normalized)
        .trim_end_matches('/');
    if stripped.is_empty() {
        return None;
    }

    let mut clean = PathBuf::new();
    for segment in stripped.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." || is_git_metadata_name(segment) {
            return None;
        }
        clean.push(segment);
    }

    if clean.as_os_str().is_empty() {
        return None;
    }
    for component in clean.components() {
        if !matches!(component, Component::Normal(_)) {
            return None;
        }
    }
    Some(clean)
}

/// Walks a canonical workspace root breadth-first up to `WORKSPACE_INDEX_MAX_ENTRIES`,
/// excluding ignored directories and enforcing `realpath` boundary + symlink-cycle guards.
fn scan_workspace_entries(canonical_root: &Path) -> CachedWorkspaceIndex {
    let mut entries = Vec::new();
    let mut visited_dirs: HashSet<PathBuf> = HashSet::new();
    visited_dirs.insert(canonical_root.to_path_buf());
    let mut queue: VecDeque<(PathBuf, String, usize)> = VecDeque::new();
    queue.push_back((canonical_root.to_path_buf(), String::new(), 0));
    let mut truncated_index = false;

    while let Some((dir_path, rel_prefix, depth)) = queue.pop_front() {
        if depth >= MAX_TRAVERSAL_DEPTH {
            continue;
        }
        let Ok(read_dir) = fs::read_dir(&dir_path) else {
            continue;
        };

        let mut children: Vec<fs::DirEntry> = read_dir.filter_map(Result::ok).collect();
        children.sort_by_key(|entry| entry.file_name());

        for child in children {
            let file_name = child.file_name();
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            if should_ignore_name(name_str) {
                continue;
            }
            let Ok(file_type) = child.file_type() else {
                continue;
            };

            let child_path = child.path();
            let relative_path = if rel_prefix.is_empty() {
                name_str.to_string()
            } else {
                format!("{rel_prefix}/{name_str}")
            };

            if file_type.is_symlink() {
                let Ok(resolved) = dunce::canonicalize(&child_path) else {
                    continue;
                };
                if !is_within_canonical_root(canonical_root, &resolved)
                    || contains_git_metadata_relative(canonical_root, &resolved)
                {
                    continue;
                }
                if resolved.is_dir() {
                    if entries.len() >= WORKSPACE_INDEX_MAX_ENTRIES {
                        truncated_index = true;
                        break;
                    }
                    entries.push(WorkspaceFileEntry {
                        relative_path: relative_path.clone(),
                        label: name_str.to_string(),
                        kind: WorkspaceReferenceKind::Directory,
                    });
                    if visited_dirs.insert(resolved.clone()) {
                        queue.push_back((resolved, relative_path, depth + 1));
                    }
                } else if resolved.is_file() {
                    if entries.len() >= WORKSPACE_INDEX_MAX_ENTRIES {
                        truncated_index = true;
                        break;
                    }
                    entries.push(WorkspaceFileEntry {
                        relative_path,
                        label: name_str.to_string(),
                        kind: WorkspaceReferenceKind::File,
                    });
                }
                continue;
            }

            if file_type.is_dir() {
                if entries.len() >= WORKSPACE_INDEX_MAX_ENTRIES {
                    truncated_index = true;
                    break;
                }
                entries.push(WorkspaceFileEntry {
                    relative_path: relative_path.clone(),
                    label: name_str.to_string(),
                    kind: WorkspaceReferenceKind::Directory,
                });
                let canonical_child =
                    dunce::canonicalize(&child_path).unwrap_or_else(|_| child_path.clone());
                if visited_dirs.insert(canonical_child) {
                    queue.push_back((child_path, relative_path, depth + 1));
                }
            } else if file_type.is_file() {
                if entries.len() >= WORKSPACE_INDEX_MAX_ENTRIES {
                    truncated_index = true;
                    break;
                }
                entries.push(WorkspaceFileEntry {
                    relative_path,
                    label: name_str.to_string(),
                    kind: WorkspaceReferenceKind::File,
                });
            }
        }

        if truncated_index {
            break;
        }
    }

    CachedWorkspaceIndex {
        entries,
        truncated_index,
        scanned_at: Instant::now(),
    }
}

/// Checks whether a directory or file name matches `.git` metadata or common ignored build/dependency directories.
fn should_ignore_name(name: &str) -> bool {
    if is_git_metadata_name(name) {
        return true;
    }
    IGNORED_ENTRY_NAMES
        .iter()
        .any(|ignored| name.eq_ignore_ascii_case(ignored))
}

/// Detects `.git` metadata segments including NTFS trailing dot/space, alternate data stream, and `GIT~1` aliases.
fn is_git_metadata_name(segment: &str) -> bool {
    let base = segment.split(':').next().unwrap_or(segment);
    let cleaned = base.trim_end_matches(['.', ' ']);
    cleaned.eq_ignore_ascii_case(".git") || cleaned.eq_ignore_ascii_case("git~1")
}

/// Checks whether any relative segment between `canonical_root` and `resolved` targets `.git` metadata.
fn contains_git_metadata_relative(canonical_root: &Path, resolved: &Path) -> bool {
    let Ok(relative) = resolved.strip_prefix(canonical_root) else {
        #[cfg(windows)]
        {
            let root_str = canonical_root.to_string_lossy().to_lowercase();
            let res_str = resolved.to_string_lossy().to_lowercase();
            if let Some(tail) = res_str.strip_prefix(&root_str) {
                return tail
                    .split(['\\', '/'])
                    .filter(|s| !s.is_empty())
                    .any(is_git_metadata_name);
            }
        }
        return false;
    };
    relative
        .components()
        .filter_map(|component| match component {
            Component::Normal(part) => part.to_str(),
            _ => None,
        })
        .any(is_git_metadata_name)
}

/// Verifies that a canonical target path stays strictly inside `canonical_root` without matching sibling prefixes.
fn is_within_canonical_root(canonical_root: &Path, candidate: &Path) -> bool {
    if candidate.starts_with(canonical_root) {
        return true;
    }
    #[cfg(windows)]
    {
        let root_str = canonical_root
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_lowercase();
        let cand_str = candidate
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_lowercase();
        if cand_str == root_str {
            return true;
        }
        cand_str
            .strip_prefix(&root_str)
            .is_some_and(|rest| rest.starts_with('\\') || rest.starts_with('/'))
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Normalizes a user `@` query into lowercase POSIX slash form without leading `./` or `/`.
fn normalize_search_query(raw: &str) -> String {
    let replaced = raw.trim().replace('\\', "/");
    let stripped = replaced.trim_start_matches("./").trim_start_matches('/');
    stripped.to_lowercase()
}

/// Filters and ranks cached workspace entries for `normalized_query`, returning at most `limit` items.
fn rank_entries(
    cached: &CachedWorkspaceIndex,
    normalized_query: &str,
    limit: usize,
) -> (Vec<WorkspaceFileEntry>, bool) {
    if normalized_query.is_empty() {
        let total = cached.entries.len();
        let results = cached.entries.iter().take(limit).cloned().collect();
        return (results, cached.truncated_index || total > limit);
    }

    let mut scored: Vec<(u32, usize, &WorkspaceFileEntry)> = Vec::new();
    for entry in &cached.entries {
        if let Some(score) = score_entry(entry, normalized_query) {
            scored.push((score, entry.relative_path.len(), entry));
        }
    }
    scored.sort_by(|left, right| {
        left.0
            .cmp(&right.0)
            .then_with(|| left.1.cmp(&right.1))
            .then_with(|| left.2.relative_path.cmp(&right.2.relative_path))
    });

    let total_matched = scored.len();
    let results = scored
        .into_iter()
        .take(limit)
        .map(|(_, _, entry)| entry.clone())
        .collect();
    (results, cached.truncated_index || total_matched > limit)
}

/// Computes a lower-is-better relevance score for `entry` against `normalized_query`, or `None` on mismatch.
fn score_entry(entry: &WorkspaceFileEntry, normalized_query: &str) -> Option<u32> {
    let label_lower = entry.label.to_lowercase();
    let path_lower = entry.relative_path.to_lowercase();

    if label_lower == normalized_query {
        return Some(0);
    }
    if path_lower == normalized_query {
        return Some(1);
    }
    if label_lower.starts_with(normalized_query) {
        return Some(10 + (label_lower.len() - normalized_query.len()) as u32);
    }
    if let Some(idx) = label_lower.find(normalized_query) {
        return Some(100 + idx as u32);
    }
    if path_lower.starts_with(normalized_query) {
        return Some(200 + (path_lower.len() - normalized_query.len()) as u32);
    }
    if let Some(idx) = path_lower.find(normalized_query) {
        return Some(300 + idx as u32);
    }
    subsequence_score(&path_lower, normalized_query).map(|gap| 500 + gap)
}

/// Matches `query` as an ordered character subsequence of `haystack`, returning the accumulated gap penalty.
fn subsequence_score(haystack: &str, query: &str) -> Option<u32> {
    let mut search_from = 0usize;
    let mut penalty = 0u32;
    for ch in query.chars() {
        let rest = &haystack[search_from..];
        let found = rest.find(ch)?;
        penalty = penalty.saturating_add(found as u32);
        search_from += found + ch.len_utf8();
    }
    Some(penalty)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies search excludes `.git`, `node_modules`, and `target`, and supports single zero-hit forced rescan.
    #[test]
    fn search_excludes_ignored_dirs_and_rescans_on_zero_hits() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join(".git/objects")).unwrap();
        fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::create_dir_all(root.join("node_modules/pkg")).unwrap();
        fs::write(root.join("node_modules/pkg/index.js"), "").unwrap();
        fs::create_dir_all(root.join("target/debug")).unwrap();
        fs::write(root.join("target/debug/app"), "").unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/main.rs"), "fn main() {}").unwrap();
        fs::write(root.join("README.md"), "# Doot").unwrap();

        let mut cache = WorkspaceFileIndexCache::default();
        let initial = cache.search(root, "", false, None).unwrap();
        let paths: Vec<&str> = initial
            .entries
            .iter()
            .map(|entry| entry.relative_path.as_str())
            .collect();
        assert!(paths.contains(&"src"));
        assert!(paths.contains(&"src/main.rs"));
        assert!(paths.contains(&"README.md"));
        assert!(!paths.iter().any(|p| p.contains(".git")));
        assert!(!paths.iter().any(|p| p.contains("node_modules")));
        assert!(!paths.iter().any(|p| p.contains("target")));
        assert!(!initial.rescanned);

        // Create a brand-new file externally after the cache is warm; a non-empty query returning 0 hits must auto-rescan once.
        fs::write(root.join("src/newly_added_file.rs"), "// hi").unwrap();
        let discovered = cache
            .search(root, "newly_added_file", false, None)
            .unwrap();
        assert!(discovered.rescanned);
        assert_eq!(discovered.entries.len(), 1);
        assert_eq!(discovered.entries[0].relative_path, "src/newly_added_file.rs");

        // Subsequent query hitting the freshly populated cache should NOT rescan again.
        let cached_hit = cache
            .search(root, "newly_added_file", false, None)
            .unwrap();
        assert!(!cached_hit.rescanned);
        assert_eq!(cached_hit.entries.len(), 1);
    }

    /// Verifies the workspace index cache enforces the 16-workspace LRU eviction upper bound.
    #[test]
    fn workspace_index_cache_enforces_lru_bound() {
        let dir = tempfile::tempdir().unwrap();
        let mut cache = WorkspaceFileIndexCache::default();
        let mut roots = Vec::new();
        for idx in 0..=WORKSPACE_INDEX_MAX_CACHED_WORKSPACES {
            let ws = dir.path().join(format!("ws-{idx}"));
            fs::create_dir_all(&ws).unwrap();
            fs::write(ws.join("index.ts"), "export {}").unwrap();
            roots.push(ws);
        }

        for ws in &roots[..WORKSPACE_INDEX_MAX_CACHED_WORKSPACES] {
            cache.search(ws, "", false, None).unwrap();
        }
        assert_eq!(cache.indices.len(), WORKSPACE_INDEX_MAX_CACHED_WORKSPACES);

        // Touch ws-0 so ws-1 becomes the LRU victim when inserting the 17th workspace.
        cache.search(&roots[0], "index", false, None).unwrap();
        cache
            .search(&roots[WORKSPACE_INDEX_MAX_CACHED_WORKSPACES], "", false, None)
            .unwrap();
        assert_eq!(cache.indices.len(), WORKSPACE_INDEX_MAX_CACHED_WORKSPACES);
        assert!(cache.indices.contains_key(&dunce::canonicalize(&roots[0]).unwrap()));
        assert!(!cache.indices.contains_key(&dunce::canonicalize(&roots[1]).unwrap()));
    }

    /// Verifies batch validation distinguishes valid files/dirs from missing, out-of-workspace, and unreadable references.
    #[test]
    fn validate_distinguishes_valid_missing_out_of_workspace_and_unreadable() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/lib.rs"), "pub fn ok() {}").unwrap();
        let locked_path = root.join("src/locked.txt");
        fs::write(&locked_path, "secret").unwrap();

        // Hold an exclusive non-shared handle on Windows or chmod 000 on Unix to make `locked.txt` genuinely unreadable.
        #[cfg(windows)]
        let _exclusive_guard = {
            use std::os::windows::fs::OpenOptionsExt;
            fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&locked_path)
                .unwrap()
        };
        #[cfg(unix)]
        let _chmod_guard = {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&locked_path, fs::Permissions::from_mode(0o000)).unwrap();
            struct Restore(PathBuf);
            impl Drop for Restore {
                fn drop(&mut self) {
                    let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o644));
                }
            }
            Restore(locked_path.clone())
        };

        let refs = vec![
            WorkspaceReference {
                relative_path: "src/lib.rs".into(),
                label: "lib.rs".into(),
                kind: WorkspaceReferenceKind::File,
            },
            WorkspaceReference {
                relative_path: "src".into(),
                label: "src".into(),
                kind: WorkspaceReferenceKind::Directory,
            },
            WorkspaceReference {
                relative_path: "src/deleted.rs".into(),
                label: "deleted.rs".into(),
                kind: WorkspaceReferenceKind::File,
            },
            WorkspaceReference {
                relative_path: "../outside.txt".into(),
                label: "outside.txt".into(),
                kind: WorkspaceReferenceKind::File,
            },
            WorkspaceReference {
                relative_path: "/etc/passwd".into(),
                label: "passwd".into(),
                kind: WorkspaceReferenceKind::File,
            },
            WorkspaceReference {
                relative_path: "C:\\Windows\\System32\\drivers\\etc\\hosts".into(),
                label: "hosts".into(),
                kind: WorkspaceReferenceKind::File,
            },
            WorkspaceReference {
                relative_path: ".git/HEAD".into(),
                label: "HEAD".into(),
                kind: WorkspaceReferenceKind::File,
            },
            WorkspaceReference {
                relative_path: "src/locked.txt".into(),
                label: "locked.txt".into(),
                kind: WorkspaceReferenceKind::File,
            },
        ];

        let results = validate_workspace_references(root, &refs).unwrap();
        assert_eq!(results.len(), refs.len());

        assert!(results[0].valid);
        assert_eq!(results[0].kind, Some(WorkspaceReferenceKind::File));
        assert_eq!(results[0].issue, None);

        assert!(results[1].valid);
        assert_eq!(results[1].kind, Some(WorkspaceReferenceKind::Directory));
        assert_eq!(results[1].issue, None);

        assert!(!results[2].valid);
        assert_eq!(results[2].issue, Some(WorkspaceReferenceIssue::Missing));

        assert!(!results[3].valid);
        assert_eq!(results[3].issue, Some(WorkspaceReferenceIssue::OutOfWorkspace));

        assert!(!results[4].valid);
        assert_eq!(results[4].issue, Some(WorkspaceReferenceIssue::OutOfWorkspace));

        assert!(!results[5].valid);
        assert_eq!(results[5].issue, Some(WorkspaceReferenceIssue::OutOfWorkspace));

        assert!(!results[6].valid);
        assert_eq!(results[6].issue, Some(WorkspaceReferenceIssue::OutOfWorkspace));

        assert!(!results[7].valid);
        assert_eq!(results[7].issue, Some(WorkspaceReferenceIssue::Unreadable));
    }

    /// Verifies escaped symlinks and cyclic symlinks are excluded from search and rejected during validation.
    #[test]
    fn rejects_escaped_and_cyclic_symlinks_safely() {
        let outer = tempfile::tempdir().unwrap();
        let workspace = outer.path().join("workspace");
        let outside_dir = outer.path().join("outside");
        fs::create_dir_all(workspace.join("sub")).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();
        fs::write(outside_dir.join("secret.txt"), "top-secret").unwrap();
        fs::write(workspace.join("sub/inside.txt"), "safe").unwrap();

        let escape_file_link = workspace.join("escape_file.txt");
        let escape_dir_link = workspace.join("escape_dir");
        let cycle_link = workspace.join("sub").join("cycle_parent");
        let inside_link = workspace.join("inside_link.txt");

        let link_created = create_test_symlinks(
            &outside_dir.join("secret.txt"),
            &escape_file_link,
            &outside_dir,
            &escape_dir_link,
            &workspace,
            &cycle_link,
            &workspace.join("sub/inside.txt"),
            &inside_link,
        );

        if !link_created {
            // Windows environments without Developer Mode or symlink privilege cannot create OS symlinks;
            // still verify directory junction escape/cycle rejection on Windows via `mklink /J`.
            #[cfg(windows)]
            {
                let status = std::process::Command::new("cmd")
                    .args([
                        "/C",
                        "mklink",
                        "/J",
                        escape_dir_link.to_str().unwrap(),
                        outside_dir.to_str().unwrap(),
                    ])
                    .status();
                let cycle_status = std::process::Command::new("cmd")
                    .args([
                        "/C",
                        "mklink",
                        "/J",
                        cycle_link.to_str().unwrap(),
                        workspace.to_str().unwrap(),
                    ])
                    .status();
                if status.is_ok_and(|s| s.success()) && cycle_status.is_ok_and(|s| s.success()) {
                    let mut cache = WorkspaceFileIndexCache::default();
                    let found = cache.search(&workspace, "", false, None).unwrap();
                    assert!(!found
                        .entries
                        .iter()
                        .any(|entry| entry.relative_path.contains("escape_dir")));
                    assert!(!found
                        .entries
                        .iter()
                        .any(|entry| entry.relative_path.contains("secret.txt")));
                    // Cyclic junction must terminate safely without repeating nested `cycle_parent/sub/cycle_parent`.
                    assert!(!found
                        .entries
                        .iter()
                        .any(|entry| entry.relative_path.contains("cycle_parent/sub/cycle_parent")));

                    let validated = validate_workspace_references(
                        &workspace,
                        &[WorkspaceReference {
                            relative_path: "escape_dir/secret.txt".into(),
                            label: "secret.txt".into(),
                            kind: WorkspaceReferenceKind::File,
                        }],
                    )
                    .unwrap();
                    assert!(!validated[0].valid);
                    assert_eq!(
                        validated[0].issue,
                        Some(WorkspaceReferenceIssue::OutOfWorkspace)
                    );
                } else {
                    panic!("expected Windows mklink /J to succeed for boundary/cycle test");
                }
            }
            return;
        }

        let mut cache = WorkspaceFileIndexCache::default();
        let found = cache.search(&workspace, "", false, None).unwrap();
        let paths: Vec<&str> = found
            .entries
            .iter()
            .map(|entry| entry.relative_path.as_str())
            .collect();
        assert!(paths.contains(&"sub/inside.txt"));
        assert!(paths.contains(&"inside_link.txt"));
        assert!(!paths.iter().any(|p| p.contains("escape_file")));
        assert!(!paths.iter().any(|p| p.contains("escape_dir")));
        assert!(!paths.iter().any(|p| p.contains("secret.txt")));

        let validated = validate_workspace_references(
            &workspace,
            &[
                WorkspaceReference {
                    relative_path: "escape_file.txt".into(),
                    label: "escape_file.txt".into(),
                    kind: WorkspaceReferenceKind::File,
                },
                WorkspaceReference {
                    relative_path: "escape_dir/secret.txt".into(),
                    label: "secret.txt".into(),
                    kind: WorkspaceReferenceKind::File,
                },
                WorkspaceReference {
                    relative_path: "inside_link.txt".into(),
                    label: "inside_link.txt".into(),
                    kind: WorkspaceReferenceKind::File,
                },
            ],
        )
        .unwrap();
        assert!(!validated[0].valid);
        assert_eq!(
            validated[0].issue,
            Some(WorkspaceReferenceIssue::OutOfWorkspace)
        );
        assert!(!validated[1].valid);
        assert_eq!(
            validated[1].issue,
            Some(WorkspaceReferenceIssue::OutOfWorkspace)
        );
        assert!(validated[2].valid);
        assert_eq!(validated[2].kind, Some(WorkspaceReferenceKind::File));
    }

    /// Creates OS file/directory symlinks for boundary and cycle tests, returning `false` if OS privileges deny symlink creation.
    #[allow(clippy::too_many_arguments)]
    fn create_test_symlinks(
        outside_file: &Path,
        escape_file_link: &Path,
        outside_dir: &Path,
        escape_dir_link: &Path,
        workspace_root: &Path,
        cycle_link: &Path,
        inside_file: &Path,
        inside_link: &Path,
    ) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(outside_file, escape_file_link).is_ok()
                && symlink(outside_dir, escape_dir_link).is_ok()
                && symlink(workspace_root, cycle_link).is_ok()
                && symlink(inside_file, inside_link).is_ok()
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::{symlink_dir, symlink_file};
            symlink_file(outside_file, escape_file_link).is_ok()
                && symlink_dir(outside_dir, escape_dir_link).is_ok()
                && symlink_dir(workspace_root, cycle_link).is_ok()
                && symlink_file(inside_file, inside_link).is_ok()
        }
    }
}
