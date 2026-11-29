//! Local `git` CLI repository service providing per-repository write serialization,
//! status snapshots, 8 MiB single-file diffs, file-level staging/commits, branch operations,
//! and debounced `.git` metadata watching.

mod branch;
mod cli;
mod commit;
mod diff;
mod status;
pub(crate) mod types;
mod watcher;

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};

use tokio::sync::{Mutex, broadcast};
use uuid::Uuid;

use crate::RuntimeError;

pub use self::cli::GitBinaryPolicy;
pub use self::types::{
    GIT_DIFF_MAX_BYTES, GIT_DIFF_TRUNCATED_PREFIX_BYTES, GitBranchListResult,
    GitBranchMutationKind, GitBranchMutationResult, GitChangeEntry, GitChangeKind, GitChangedEvent,
    GitCommitRequest, GitCommitResult, GitDiffResult, GitDiffScope, GitLocalBranch,
    GitOperationInProgress, GitStatusSnapshot, GitStatusSummary, GitUnavailableReason,
};
use self::{cli::GitCli, watcher::GitMetadataWatcher};

/// Broadcast channel capacity for debounced `GitChangedEvent` notifications.
pub(crate) const GIT_EVENT_CAPACITY: usize = 64;

/// Host-independent coordinator owning the local `git` CLI runner, per-repo write locks, and active metadata watcher.
pub(crate) struct GitService {
    cli: Arc<GitCli>,
    repo_write_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    watcher: GitMetadataWatcher,
}

impl GitService {
    /// Creates a new `GitService` using the configured binary discovery policy and event broadcast channel.
    pub(crate) fn new(
        policy: GitBinaryPolicy,
        events_tx: broadcast::Sender<GitChangedEvent>,
    ) -> Self {
        Self {
            cli: Arc::new(GitCli::new(policy)),
            repo_write_locks: Mutex::new(HashMap::new()),
            watcher: GitMetadataWatcher::new(events_tx),
        }
    }

    /// Resolves the canonical repository scope key and per-repository async write mutex preventing `index.lock` races.
    pub(crate) async fn resolve_repo_lock(
        &self,
        workspace_path: &Path,
    ) -> (String, Arc<Mutex<()>>) {
        let scope_key = self.resolve_repo_scope_key(workspace_path).await;
        let mut map = self.repo_write_locks.lock().await;
        let lock = map
            .entry(scope_key.clone())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone();
        (scope_key, lock)
    }

    /// Resolves the canonical `repo_root` identity key for `workspace_path`, falling back to workspace identity outside Git repos.
    pub(crate) async fn resolve_repo_scope_key(&self, workspace_path: &Path) -> String {
        let cli = self.cli.clone();
        let ws = workspace_path.to_path_buf();
        tokio::task::spawn_blocking(move || {
            cli.resolve_repository(&ws)
                .map(|repo| repo.repo_lock_key)
                .unwrap_or_else(|_| {
                    let (_, key, _) =
                        crate::workspace::identity_key_for_stored_path(&ws.to_string_lossy());
                    key
                })
        })
        .await
        .unwrap_or_else(|_| workspace_path.to_string_lossy().into_owned())
    }

    /// Reads an aggregated Git status snapshot for a workspace directory.
    pub(crate) async fn status(
        &self,
        workspace_id: Uuid,
        workspace_path: PathBuf,
        write_lease_busy: bool,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        let cli = self.cli.clone();
        tokio::task::spawn_blocking(move || {
            status::collect_status_snapshot(&cli, workspace_id, &workspace_path, write_lease_busy)
        })
        .await
        .map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                "git status task failed",
            )))
        })?
    }

    /// Reads a bounded 8 MiB single-file unified diff for `path` in `scope`.
    pub(crate) async fn diff(
        &self,
        workspace_path: PathBuf,
        path: String,
        scope: GitDiffScope,
    ) -> Result<GitDiffResult, RuntimeError> {
        let cli = self.cli.clone();
        tokio::task::spawn_blocking(move || {
            diff::collect_file_diff(&cli, &workspace_path, &path, scope)
        })
        .await
        .map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                "git diff task failed",
            )))
        })?
    }

    /// Stages one or more files and returns the refreshed status snapshot.
    pub(crate) async fn stage_files(
        &self,
        workspace_id: Uuid,
        workspace_path: PathBuf,
        paths: Vec<String>,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        let cli = self.cli.clone();
        tokio::task::spawn_blocking(move || {
            commit::stage_workspace_files(&cli, workspace_id, &workspace_path, &paths)
        })
        .await
        .map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                "git stage task failed",
            )))
        })?
    }

    /// Unstages one or more files (supporting unborn repositories) and returns the refreshed status snapshot.
    pub(crate) async fn unstage_files(
        &self,
        workspace_id: Uuid,
        workspace_path: PathBuf,
        paths: Vec<String>,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        let cli = self.cli.clone();
        tokio::task::spawn_blocking(move || {
            commit::unstage_workspace_files(&cli, workspace_id, &workspace_path, &paths)
        })
        .await
        .map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                "git unstage task failed",
            )))
        })?
    }

    /// Commits changes with explicit `include_unstaged` vs `stagedOnly` semantics.
    pub(crate) async fn commit(
        &self,
        workspace_id: Uuid,
        workspace_path: PathBuf,
        message: String,
        include_unstaged: bool,
        paths: Option<Vec<String>>,
    ) -> Result<GitCommitResult, RuntimeError> {
        let cli = self.cli.clone();
        tokio::task::spawn_blocking(move || {
            commit::commit_workspace_changes(
                &cli,
                workspace_id,
                &workspace_path,
                &message,
                include_unstaged,
                paths.as_deref(),
            )
        })
        .await
        .map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                "git commit task failed",
            )))
        })?
    }

    /// Lists local branches sorted current-first then by committer timestamp.
    pub(crate) async fn list_branches(
        &self,
        workspace_id: Uuid,
        workspace_path: PathBuf,
    ) -> Result<GitBranchListResult, RuntimeError> {
        let cli = self.cli.clone();
        tokio::task::spawn_blocking(move || {
            branch::list_workspace_branches(&cli, workspace_id, &workspace_path)
        })
        .await
        .map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                "git list branches task failed",
            )))
        })?
    }

    /// Switches to an existing local branch with structured conflict diagnostics.
    pub(crate) async fn switch_branch(
        &self,
        workspace_id: Uuid,
        workspace_path: PathBuf,
        branch_name: String,
    ) -> Result<GitBranchMutationResult, RuntimeError> {
        let cli = self.cli.clone();
        tokio::task::spawn_blocking(move || {
            branch::switch_workspace_branch(&cli, workspace_id, &workspace_path, &branch_name)
        })
        .await
        .map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                "git switch branch task failed",
            )))
        })?
    }

    /// Creates a new local branch and switches to it with structured conflict diagnostics.
    pub(crate) async fn create_branch(
        &self,
        workspace_id: Uuid,
        workspace_path: PathBuf,
        branch_name: String,
        start_point: Option<String>,
    ) -> Result<GitBranchMutationResult, RuntimeError> {
        let cli = self.cli.clone();
        tokio::task::spawn_blocking(move || {
            branch::create_workspace_branch(
                &cli,
                workspace_id,
                &workspace_path,
                &branch_name,
                start_point.as_deref(),
            )
        })
        .await
        .map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                "git create branch task failed",
            )))
        })?
    }

    /// Switches the active `.git` metadata watcher to the specified workspace (or stops watching when `None`).
    pub(crate) async fn watch_workspace(
        &self,
        target: Option<(Uuid, PathBuf)>,
    ) -> Result<(), RuntimeError> {
        self.watcher.watch(target, self.cli.clone()).await
    }

    /// Stops any active Git metadata watcher during runtime shutdown.
    pub(crate) async fn stop_watcher(&self) {
        self.watcher.stop().await;
    }

    /// Stops the active watcher if it currently observes `workspace_id`.
    pub(crate) async fn stop_watcher_if_watching(&self, workspace_id: Uuid) {
        self.watcher.stop_if_watching(workspace_id).await;
    }
}
