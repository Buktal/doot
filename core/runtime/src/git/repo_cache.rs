//! Bounded LRU cache of resolved Git repository geometries validated against the live
//! enclosing `.git` directory without spawning `git rev-parse` subprocesses on cache hits.

use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
};

use crate::workspace::find_git_dir;

use super::cli::ResolvedRepository;

/// Maximum number of resolved repository geometries retained in the in-memory LRU cache.
pub(super) const MAX_CACHED_REPOSITORIES: usize = 64;

/// Bounded LRU cache of resolved repository geometries keyed by canonical workspace path.
#[derive(Debug, Default)]
pub(super) struct RepoResolutionCache {
    entries: HashMap<PathBuf, ResolvedRepository>,
    lru: VecDeque<PathBuf>,
}

impl RepoResolutionCache {
    /// Looks up a cached repository entry and refreshes its LRU recency when present.
    pub(super) fn get(&mut self, canonical_ws: &Path) -> Option<ResolvedRepository> {
        let resolved = self.entries.get(canonical_ws)?.clone();
        self.touch_lru(canonical_ws);
        Some(resolved)
    }

    /// Inserts or replaces a resolved repository entry while enforcing `MAX_CACHED_REPOSITORIES`.
    pub(super) fn insert(&mut self, canonical_ws: PathBuf, resolved: ResolvedRepository) {
        self.touch_lru(&canonical_ws);
        self.entries.insert(canonical_ws, resolved);
        while self.lru.len() > MAX_CACHED_REPOSITORIES {
            if let Some(evicted) = self.lru.pop_front() {
                self.entries.remove(&evicted);
            }
        }
    }

    /// Evicts one stale workspace entry from the cache.
    pub(super) fn remove(&mut self, canonical_ws: &Path) {
        self.entries.remove(canonical_ws);
        if let Some(pos) = self
            .lru
            .iter()
            .position(|existing| existing == canonical_ws)
        {
            self.lru.remove(pos);
        }
    }

    /// Moves `key` to the most-recently-used tail of the eviction queue.
    fn touch_lru(&mut self, key: &Path) {
        if let Some(pos) = self.lru.iter().position(|existing| existing == key) {
            self.lru.remove(pos);
        }
        self.lru.push_back(key.to_path_buf());
    }
}

/// Verifies a cached repository geometry is still backed by the same live enclosing `.git` directory and `HEAD`.
pub(super) fn is_cached_repository_valid(canonical_ws: &Path, cached: &ResolvedRepository) -> bool {
    if !cached.repo_root.is_dir()
        || !cached.git_common_dir.is_dir()
        || !cached.git_dir.join("HEAD").is_file()
    {
        return false;
    }
    find_git_dir(canonical_ws).is_some_and(|live_git_dir| live_git_dir == cached.git_dir)
}

#[cfg(test)]
mod tests {
    use std::{fs, process::Command};

    use super::*;
    use crate::git::{
        cli::{GitBinaryPolicy, GitCli},
        types::GitUnavailableReason,
    };

    /// Initializes a temporary Git repository on branch `main`.
    fn init_repo(dir: &Path) {
        let status = Command::new("git")
            .current_dir(dir)
            .args(["init", "-b", "main"])
            .status()
            .expect("git must be installed");
        assert!(status.success());
    }

    /// Verifies `GitCli::resolve_repository` serves repeated lookups from cache without re-running
    /// `git rev-parse`, invalidates immediately when a nested `.git` appears or `.git` is removed,
    /// and never caches negative non-repository lookups.
    #[test]
    fn repo_resolution_cache_hits_and_invalidates_on_structural_changes() {
        let dir = tempfile::tempdir().unwrap();
        let repo_dir = dir.path().join("repo");
        let sub_dir = repo_dir.join("packages").join("app");
        fs::create_dir_all(&sub_dir).unwrap();

        let cli = GitCli::new(GitBinaryPolicy::Auto);

        // Non-repo directory must not be negatively cached.
        assert_eq!(
            cli.resolve_repository(&sub_dir).unwrap_err(),
            GitUnavailableReason::NotRepository
        );
        assert_eq!(cli.rev_parse_count(), 1);

        // Initializing the enclosing repository immediately resolves on next lookup.
        init_repo(&repo_dir);
        let first = cli.resolve_repository(&sub_dir).unwrap();
        assert_eq!(first.workspace_prefix.as_deref(), Some("packages/app"));
        assert_eq!(cli.rev_parse_count(), 2);

        // Repeated lookups hit cache with zero additional `git rev-parse` spawns.
        let second = cli.resolve_repository(&sub_dir).unwrap();
        assert_eq!(second.repo_root, first.repo_root);
        assert_eq!(second.git_dir, first.git_dir);
        assert_eq!(cli.rev_parse_count(), 2);

        // Initializing a nested repo inside `sub_dir` changes live `find_git_dir` -> invalidates cache.
        init_repo(&sub_dir);
        let nested = cli.resolve_repository(&sub_dir).unwrap();
        assert_eq!(nested.workspace_prefix, None);
        assert_eq!(nested.repo_root, dunce::canonicalize(&sub_dir).unwrap());
        assert_eq!(cli.rev_parse_count(), 3);

        // Deleting both `.git` directories invalidates cache and returns NotRepository.
        fs::remove_dir_all(sub_dir.join(".git")).unwrap();
        fs::remove_dir_all(repo_dir.join(".git")).unwrap();
        assert_eq!(
            cli.resolve_repository(&sub_dir).unwrap_err(),
            GitUnavailableReason::NotRepository
        );
    }

    /// Verifies `RepoResolutionCache` enforces `MAX_CACHED_REPOSITORIES` via LRU eviction.
    #[test]
    fn repo_resolution_cache_evicts_oldest_entries_beyond_bound() {
        let mut cache = RepoResolutionCache::default();
        let make_repo = |idx: usize| ResolvedRepository {
            workspace_path: PathBuf::from(format!("/ws/{idx}")),
            repo_root: PathBuf::from(format!("/ws/{idx}")),
            repo_root_str: format!("/ws/{idx}"),
            repo_lock_key: format!("/ws/{idx}"),
            workspace_prefix: None,
            git_dir: PathBuf::from(format!("/ws/{idx}/.git")),
            git_common_dir: PathBuf::from(format!("/ws/{idx}/.git")),
        };

        for idx in 0..MAX_CACHED_REPOSITORIES {
            let repo = make_repo(idx);
            cache.insert(repo.workspace_path.clone(), repo);
        }
        assert_eq!(cache.entries.len(), MAX_CACHED_REPOSITORIES);

        // Touch entry 0 so entry 1 becomes the least-recently-used eviction victim.
        assert!(cache.get(Path::new("/ws/0")).is_some());
        let overflow = make_repo(MAX_CACHED_REPOSITORIES);
        cache.insert(overflow.workspace_path.clone(), overflow);

        assert_eq!(cache.entries.len(), MAX_CACHED_REPOSITORIES);
        assert!(cache.get(Path::new("/ws/0")).is_some());
        assert!(cache.get(Path::new("/ws/1")).is_none());
        assert!(
            cache
                .get(Path::new(&format!("/ws/{MAX_CACHED_REPOSITORIES}")))
                .is_some()
        );
    }
}
