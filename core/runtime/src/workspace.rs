//! Canonicalizes local workspace paths, derives stable deduplication keys, and probes directory/Git status.
//! Keeps filesystem inspection read-only and subprocess-free so listing recent workspaces stays fast.

use std::{
    fs,
    path::{Path, PathBuf},
};

use crate::RuntimeError;

/// Validated local workspace directory resolved to its physical filesystem location.
/// `identity_key` enforces single-entry uniqueness across aliases, symlinks, and platform casing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CanonicalWorkspace {
    pub path: PathBuf,
    pub path_str: String,
    pub identity_key: String,
    pub name: String,
}

/// Parsed Git `HEAD` orientation shared by workspace probing and Git metadata watchers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum GitHeadState {
    Branch(String),
    Detached { short_oid: String },
    Unknown,
}

/// Live read-only filesystem and Git metadata probed for a stored workspace path.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct WorkspaceProbe {
    pub available: bool,
    pub is_git_repo: bool,
    pub git_branch: Option<String>,
}

/// Canonicalizes an existing local directory and builds its display name and deduplication key.
pub(crate) fn canonicalize_local_workspace(
    path: &Path,
) -> Result<CanonicalWorkspace, RuntimeError> {
    if path.as_os_str().is_empty() {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::WorkspaceNotFound,
        ));
    }
    let canonical = dunce::canonicalize(path)
        .ok()
        .filter(|resolved| resolved.is_dir())
        .ok_or(RuntimeError::Core(
            crate::error::RuntimeCoreError::WorkspaceNotFound,
        ))?;
    let path_str = canonical
        .to_str()
        .ok_or(RuntimeError::Core(
            crate::error::RuntimeCoreError::InvalidPath,
        ))?
        .to_string();
    let identity_key = normalize_identity_key(&path_str);
    let name = workspace_display_name(&canonical, &path_str);
    Ok(CanonicalWorkspace {
        path: canonical,
        path_str,
        identity_key,
        name,
    })
}

/// Derives a normalized deduplication key for an already-persisted path during schema migration.
pub(crate) fn identity_key_for_stored_path(raw_path: &str) -> (String, String, String) {
    let candidate = Path::new(raw_path);
    if let Ok(resolved) = canonicalize_local_workspace(candidate) {
        return (resolved.path_str, resolved.identity_key, resolved.name);
    }
    let trimmed = trim_trailing_separators(raw_path);
    let identity_key = normalize_identity_key(trimmed);
    let name = workspace_display_name(Path::new(trimmed), trimmed);
    (trimmed.to_string(), identity_key, name)
}

/// Probes whether a workspace directory still exists on disk and whether it sits inside a Git repository.
pub(crate) fn inspect_workspace(path: &Path) -> WorkspaceProbe {
    if !path.is_dir() {
        return WorkspaceProbe::default();
    }
    let Some(git_dir) = find_git_dir(path) else {
        return WorkspaceProbe {
            available: true,
            is_git_repo: false,
            git_branch: None,
        };
    };
    let git_branch = read_git_head_label(&git_dir);
    WorkspaceProbe {
        available: true,
        is_git_repo: true,
        git_branch,
    }
}

/// Normalizes a canonical UTF-8 path into a case-aware deduplication key for the host platform.
pub(crate) fn normalize_identity_key(path: &str) -> String {
    let trimmed = trim_trailing_separators(path);
    #[cfg(windows)]
    {
        trimmed.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        trimmed.to_string()
    }
}

/// Extracts a concise folder display name, falling back to the full root string for drive/root paths.
fn workspace_display_name(path: &Path, fallback: &str) -> String {
    path.file_name()
        .and_then(|segment| segment.to_str())
        .filter(|segment| !segment.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| fallback.to_string())
}

/// Trims trailing path separators while preserving filesystem roots like `/` or `C:\`.
fn trim_trailing_separators(path: &str) -> &str {
    let trimmed = path.trim();
    if trimmed == "/" {
        return trimmed;
    }
    #[cfg(windows)]
    {
        if trimmed.len() == 3 && trimmed.as_bytes()[1] == b':' {
            return trimmed;
        }
    }
    let stripped = trimmed.trim_end_matches(['/', '\\']);
    if stripped.is_empty() {
        trimmed
    } else {
        stripped
    }
}

/// Walks parent directories to locate the canonical enclosing `.git` directory or linked worktree `gitdir`.
pub(crate) fn find_git_dir(start: &Path) -> Option<PathBuf> {
    for ancestor in start.ancestors() {
        let dot_git = ancestor.join(".git");
        if dot_git.is_dir() {
            return Some(dunce::canonicalize(&dot_git).unwrap_or(dot_git));
        }
        if dot_git.is_file() {
            let content = fs::read_to_string(&dot_git).ok()?;
            let raw_target = content
                .lines()
                .find_map(|line| line.trim().strip_prefix("gitdir:"))?
                .trim();
            if raw_target.is_empty() {
                return None;
            }
            let target_path = Path::new(raw_target);
            let resolved = if target_path.is_absolute() {
                target_path.to_path_buf()
            } else {
                ancestor.join(target_path)
            };
            if resolved.is_dir() {
                return Some(dunce::canonicalize(&resolved).unwrap_or(resolved));
            }
            // Stop at a broken `.git` file just like `git rev-parse` instead of climbing to an outer parent repo.
            return None;
        }
    }
    None
}

/// Parses a Git `HEAD` file without spawning a subprocess into a branch name, detached commit OID, or unknown state.
pub(crate) fn read_git_head_state(git_dir: &Path) -> GitHeadState {
    let Ok(content) = fs::read_to_string(git_dir.join("HEAD")) else {
        return GitHeadState::Unknown;
    };
    let head = content.trim();
    if head.is_empty() {
        return GitHeadState::Unknown;
    }
    if let Some(branch) = head.strip_prefix("ref: refs/heads/") {
        let cleaned = branch.trim();
        if !cleaned.is_empty() {
            return GitHeadState::Branch(cleaned.to_string());
        }
        return GitHeadState::Unknown;
    }
    if let Some(reference) = head.strip_prefix("ref:") {
        let cleaned = reference.trim();
        let short = cleaned.rsplit('/').next().unwrap_or(cleaned);
        if !short.is_empty() {
            return GitHeadState::Branch(short.to_string());
        }
        return GitHeadState::Unknown;
    }
    if head.len() >= 7 && head.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return GitHeadState::Detached {
            short_oid: head[..7].to_string(),
        };
    }
    GitHeadState::Unknown
}

/// Reads a Git `HEAD` file into a branch name or short detached commit SHA.
fn read_git_head_label(git_dir: &Path) -> Option<String> {
    match read_git_head_state(git_dir) {
        GitHeadState::Branch(branch) => Some(branch),
        GitHeadState::Detached { short_oid } => Some(short_oid),
        GitHeadState::Unknown => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies ordinary non-Git directories report available without a Git branch.
    #[test]
    fn inspects_plain_and_missing_directories() {
        let dir = tempfile::tempdir().unwrap();
        let probe = inspect_workspace(dir.path());
        assert_eq!(
            probe,
            WorkspaceProbe {
                available: true,
                is_git_repo: false,
                git_branch: None,
            }
        );

        let missing = dir.path().join("moved-away");
        assert_eq!(inspect_workspace(&missing), WorkspaceProbe::default());
    }

    /// Verifies Git repositories, nested subdirectories, detached HEADs, and linked worktree `.git` files.
    #[test]
    fn inspects_git_repo_subdir_detached_head_and_worktree_gitfile() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let nested = repo.join("src").join("nested");
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::create_dir_all(&nested).unwrap();
        fs::write(
            repo.join(".git").join("HEAD"),
            "ref: refs/heads/feature/step-06\n",
        )
        .unwrap();

        let repo_probe = inspect_workspace(&repo);
        assert!(repo_probe.available);
        assert!(repo_probe.is_git_repo);
        assert_eq!(repo_probe.git_branch.as_deref(), Some("feature/step-06"));

        let nested_probe = inspect_workspace(&nested);
        assert!(nested_probe.is_git_repo);
        assert_eq!(nested_probe.git_branch.as_deref(), Some("feature/step-06"));

        fs::write(
            repo.join(".git").join("HEAD"),
            "f1fee7a1234567890abcdef1234567890abcdef0\n",
        )
        .unwrap();
        assert_eq!(
            inspect_workspace(&repo).git_branch.as_deref(),
            Some("f1fee7a")
        );

        let worktree = dir.path().join("wt");
        let worktree_gitdir = repo.join(".git").join("worktrees").join("wt");
        fs::create_dir_all(&worktree).unwrap();
        fs::create_dir_all(&worktree_gitdir).unwrap();
        fs::write(worktree_gitdir.join("HEAD"), "ref: refs/heads/wt-branch\n").unwrap();
        fs::write(worktree.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();
        let wt_probe = inspect_workspace(&worktree);
        assert!(wt_probe.available);
        assert!(wt_probe.is_git_repo);
        assert_eq!(wt_probe.git_branch.as_deref(), Some("wt-branch"));
    }

    /// Verifies equivalent paths to the same physical directory canonicalize to the same identity key.
    #[test]
    fn canonicalizes_equivalent_paths_to_same_identity() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("MyRepo");
        let child = target.join("sub");
        fs::create_dir_all(&child).unwrap();

        let direct = canonicalize_local_workspace(&target).unwrap();
        let via_parent = canonicalize_local_workspace(&child.join("..")).unwrap();
        assert_eq!(direct.path, via_parent.path);
        assert_eq!(direct.identity_key, via_parent.identity_key);
        assert_eq!(direct.name, "MyRepo");

        #[cfg(windows)]
        {
            let lower = PathBuf::from(target.to_string_lossy().to_lowercase());
            let via_lower = canonicalize_local_workspace(&lower).unwrap();
            assert_eq!(direct.identity_key, via_lower.identity_key);
        }
    }
}
