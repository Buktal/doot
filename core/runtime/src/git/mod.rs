//! Host-independent sibling `GitService` owning local `git` CLI execution, cached repository
//! resolution, per-repository write serialization, transient `WriteLeaseRegistry` mutual exclusion
//! across shared `repo_root` paths, status/diff/commit/branch commands, and debounced `.git` watching.

mod branch;
mod cli;
mod commit;
mod diff;
pub mod lease;
mod repo_cache;
mod status;
pub(crate) mod types;
mod watcher;

#[cfg(test)]
mod tests;
use std::{
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, Weak},
};

use tokio::sync::{Mutex, OwnedMutexGuard, broadcast};
use uuid::Uuid;

use crate::{RuntimeError, workspace::WorkspaceRoots};

pub use self::cli::GitBinaryPolicy;
pub use self::lease::{
    ExternalLeaseReleaser, ExternalWriteLeaseGuard, GitWriteLeaseGate, LeaseAcquireFuture,
    LeaseBoolFuture, LeaseCheckFuture, LeaseReleaseFuture,
};
pub use self::types::{
    GIT_DIFF_MAX_BYTES, GIT_DIFF_TRUNCATED_PREFIX_BYTES, GitBranchListResult,
    GitBranchMutationKind, GitBranchMutationResult, GitChangeEntry, GitChangeKind, GitChangedEvent,
    GitCommitRequest, GitCommitResult, GitDiffResult, GitDiffScope, GitLocalBranch,
    GitOperationInProgress, GitStatusSnapshot, GitStatusSummary, GitUnavailableReason,
};
use self::{cli::GitCli, lease::NoopWriteLeaseGate, watcher::GitMetadataWatcher};

/// Broadcast channel capacity for debounced `GitChangedEvent` notifications.
pub(crate) const GIT_EVENT_CAPACITY: usize = 64;

/// Builds the runtime error reported when a blocking Git task panics or is cancelled before completing.
fn task_failed(task: &'static str) -> RuntimeError {
    RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(task)))
}

/// Shared interior state backing cloned `GitService` sibling handles.
struct GitServiceInner {
    cli: Arc<GitCli>,
    workspace_roots: WorkspaceRoots,
    write_lease_gate: Arc<dyn GitWriteLeaseGate>,
    repo_write_locks: Mutex<HashMap<String, Weak<Mutex<()>>>>,
    events_tx: broadcast::Sender<GitChangedEvent>,
    watcher: GitMetadataWatcher,
}

/// Host-independent sibling service coordinating local `git` CLI operations, per-repo write
/// serialization, Agent write-lease mutual exclusion, and debounced `.git` metadata watching.
#[derive(Clone)]
pub struct GitService {
    inner: Arc<GitServiceInner>,
}

impl GitService {
    /// Creates a standalone `GitService` using `policy` and `workspace_roots` with no Agent write-lease gate.
    pub fn new(policy: GitBinaryPolicy, workspace_roots: WorkspaceRoots) -> Self {
        Self::with_write_lease_gate(policy, workspace_roots, Arc::new(NoopWriteLeaseGate))
    }

    /// Creates a `GitService` coordinated with an external `GitWriteLeaseGate` (used by `RuntimeServices`).
    pub fn with_write_lease_gate(
        policy: GitBinaryPolicy,
        workspace_roots: WorkspaceRoots,
        write_lease_gate: Arc<dyn GitWriteLeaseGate>,
    ) -> Self {
        let (events_tx, _) = broadcast::channel(GIT_EVENT_CAPACITY);
        let watcher = GitMetadataWatcher::new(events_tx.clone());
        Self {
            inner: Arc::new(GitServiceInner {
                cli: Arc::new(GitCli::new(policy)),
                workspace_roots,
                write_lease_gate,
                repo_write_locks: Mutex::new(HashMap::new()),
                events_tx,
                watcher,
            }),
        }
    }

    /// Returns a weak async shutdown callback stopping any active metadata watcher without creating a strong cycle.
    pub(crate) fn weak_shutdown_callback(
        &self,
    ) -> impl Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync + 'static {
        let weak = Arc::downgrade(&self.inner);
        move || {
            let upgraded = weak.upgrade().map(|inner| GitService { inner });
            Box::pin(async move {
                if let Some(service) = upgraded {
                    service.stop_watcher().await;
                }
            })
        }
    }

    /// Returns a weak async workspace-removal callback stopping the watcher if it observes the removed workspace.
    pub(crate) fn weak_workspace_removed_callback(
        &self,
    ) -> impl Fn(Uuid) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync + 'static {
        let weak = Arc::downgrade(&self.inner);
        move |workspace_id| {
            let upgraded = weak.upgrade().map(|inner| GitService { inner });
            Box::pin(async move {
                if let Some(service) = upgraded {
                    service.stop_watcher_if_watching(workspace_id).await;
                }
            })
        }
    }

    /// Subscribes to debounced `GitChangedEvent` notifications emitted by the active metadata watcher.
    pub fn subscribe_changed(&self) -> broadcast::Receiver<GitChangedEvent> {
        self.inner.events_tx.subscribe()
    }

    /// Switches the active Git metadata watcher to `workspace_id`, tearing down any prior watcher.
    pub async fn watch_workspace(&self, workspace_id: Option<Uuid>) -> Result<(), RuntimeError> {
        let target = match workspace_id {
            Some(id) => {
                let path = self.inner.workspace_roots.resolve(id).await?;
                Some((id, path))
            }
            None => None,
        };
        self.inner
            .watcher
            .watch(target, self.inner.cli.clone())
            .await
    }

    /// Stops any active Git metadata watcher cleanly.
    pub async fn stop_watcher(&self) {
        self.inner.watcher.stop().await;
    }

    /// Stops the active watcher only if it currently observes `workspace_id`.
    pub async fn stop_watcher_if_watching(&self, workspace_id: Uuid) {
        self.inner.watcher.stop_if_watching(workspace_id).await;
    }

    /// Returns whether an active Agent write turn holds a lease on `workspace_id` or any sibling sharing `repo_root`.
    pub async fn is_write_lease_busy(&self, workspace_id: Uuid) -> Result<bool, RuntimeError> {
        let workspace_path = self.inner.workspace_roots.resolve(workspace_id).await?;
        let scope_key = self.resolve_repo_scope_key(&workspace_path).await;
        Ok(self.inner.write_lease_gate.is_repo_busy(&scope_key).await)
    }

    /// Reads an aggregated Git status snapshot for `workspace_id` (always permitted during active write leases).
    pub async fn status(&self, workspace_id: Uuid) -> Result<GitStatusSnapshot, RuntimeError> {
        let workspace_path = self.inner.workspace_roots.resolve(workspace_id).await?;
        let resolved = self
            .run_blocking("git resolve task failed", {
                let ws = workspace_path.clone();
                move |cli| Ok(cli.resolve_repository(&ws))
            })
            .await?;

        let scope_key = match &resolved {
            Ok(repo) => repo.repo_lock_key.clone(),
            Err(_) => fallback_workspace_scope_key(&workspace_path),
        };
        let write_lease_busy = self.inner.write_lease_gate.is_repo_busy(&scope_key).await;

        let repo = match resolved {
            Ok(repo) => repo,
            Err(reason) => {
                return Ok(GitStatusSnapshot {
                    workspace_id,
                    summary: GitStatusSummary::unavailable(reason, write_lease_busy),
                    unstaged: Vec::new(),
                    staged: Vec::new(),
                });
            }
        };

        self.run_blocking("git status task failed", move |cli| {
            status::collect_status_for_resolved(&cli, workspace_id, &repo, write_lease_busy)
        })
        .await
    }

    /// Reads a bounded 8 MiB single-file unified diff for `path` (always permitted during active write leases).
    pub async fn diff(
        &self,
        workspace_id: Uuid,
        path: String,
        scope: GitDiffScope,
    ) -> Result<GitDiffResult, RuntimeError> {
        let workspace_path = self.inner.workspace_roots.resolve(workspace_id).await?;
        self.run_blocking("git diff task failed", move |cli| {
            diff::collect_file_diff(&cli, &workspace_path, &path, scope)
        })
        .await
    }

    /// Lists local Git branches for `workspace_id` (always permitted during active write leases).
    pub async fn list_branches(
        &self,
        workspace_id: Uuid,
    ) -> Result<GitBranchListResult, RuntimeError> {
        let workspace_path = self.inner.workspace_roots.resolve(workspace_id).await?;
        self.run_blocking("git list branches task failed", move |cli| {
            branch::list_workspace_branches(&cli, workspace_id, &workspace_path)
        })
        .await
    }

    /// Stages files in `workspace_id`, serialized per physical repository and guarded by a transient write lease.
    pub async fn stage_files(
        &self,
        workspace_id: Uuid,
        paths: Vec<String>,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        self.run_write(workspace_id, "git stage task failed", move |cli, ws| {
            commit::stage_workspace_files(&cli, workspace_id, &ws, &paths)
        })
        .await
    }

    /// Unstages files in `workspace_id`, serialized per physical repository and guarded by a transient write lease.
    pub async fn unstage_files(
        &self,
        workspace_id: Uuid,
        paths: Vec<String>,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        self.run_write(workspace_id, "git unstage task failed", move |cli, ws| {
            commit::unstage_workspace_files(&cli, workspace_id, &ws, &paths)
        })
        .await
    }

    /// Commits changes in `workspace_id`, serialized per physical repository and guarded by a transient write lease.
    pub async fn commit(&self, request: GitCommitRequest) -> Result<GitCommitResult, RuntimeError> {
        let workspace_id = request.workspace_id;
        self.run_write(workspace_id, "git commit task failed", move |cli, ws| {
            commit::commit_workspace_changes(
                &cli,
                workspace_id,
                &ws,
                &request.message,
                request.include_unstaged,
                request.paths.as_deref(),
            )
        })
        .await
    }

    /// Switches branches in `workspace_id`, serialized per physical repository and guarded by a transient write lease.
    pub async fn switch_branch(
        &self,
        workspace_id: Uuid,
        branch_name: String,
    ) -> Result<GitBranchMutationResult, RuntimeError> {
        self.run_write(
            workspace_id,
            "git switch branch task failed",
            move |cli, ws| branch::switch_workspace_branch(&cli, workspace_id, &ws, &branch_name),
        )
        .await
    }

    /// Creates and switches to a local branch in `workspace_id`, serialized per repo and guarded by a transient write lease.
    pub async fn create_branch(
        &self,
        workspace_id: Uuid,
        branch_name: String,
        start_point: Option<String>,
    ) -> Result<GitBranchMutationResult, RuntimeError> {
        self.run_write(
            workspace_id,
            "git create branch task failed",
            move |cli, ws| {
                branch::create_workspace_branch(
                    &cli,
                    workspace_id,
                    &ws,
                    &branch_name,
                    start_point.as_deref(),
                )
            },
        )
        .await
    }

    /// Acquires the per-repository write lock and a transient `WriteLeaseRegistry` lease scoped to canonical `repo_root`.
    pub(crate) async fn acquire_write_lease(
        &self,
        workspace_id: Uuid,
    ) -> Result<(PathBuf, OwnedMutexGuard<()>, ExternalWriteLeaseGuard), RuntimeError> {
        let workspace_path = self
            .inner
            .workspace_roots
            .resolve_for_write(workspace_id)
            .await?;
        let (scope_key, repo_lock) = self.resolve_repo_lock(&workspace_path).await;
        self.inner
            .write_lease_gate
            .ensure_repo_idle(&scope_key)
            .await?;
        let repo_guard = repo_lock.lock_owned().await;
        let lease_guard = self.inner.write_lease_gate.try_acquire(scope_key).await?;
        Ok((workspace_path, repo_guard, lease_guard))
    }

    /// Runs a blocking Git command on Tokio's blocking pool with unified join-error mapping.
    async fn run_blocking<T, F>(
        &self,
        task_label: &'static str,
        operation: F,
    ) -> Result<T, RuntimeError>
    where
        T: Send + 'static,
        F: FnOnce(Arc<GitCli>) -> Result<T, RuntimeError> + Send + 'static,
    {
        let cli = self.inner.cli.clone();
        tokio::task::spawn_blocking(move || operation(cli))
            .await
            .map_err(|_| task_failed(task_label))?
    }

    /// Executes a mutating Git operation under both the per-repo write mutex and a transient external write lease.
    async fn run_write<T, F>(
        &self,
        workspace_id: Uuid,
        task_label: &'static str,
        operation: F,
    ) -> Result<T, RuntimeError>
    where
        T: Send + 'static,
        F: FnOnce(Arc<GitCli>, PathBuf) -> Result<T, RuntimeError> + Send + 'static,
    {
        let (workspace_path, _repo_guard, lease_guard) =
            self.acquire_write_lease(workspace_id).await?;
        let result = self
            .run_blocking(task_label, move |cli| operation(cli, workspace_path))
            .await;
        lease_guard.release().await;
        result
    }

    /// Resolves the canonical repository scope key and weak-referenced per-repository async write mutex
    /// preventing `index.lock` races, pruning dead entries once no write operation holds them.
    async fn resolve_repo_lock(&self, workspace_path: &Path) -> (String, Arc<Mutex<()>>) {
        let scope_key = self.resolve_repo_scope_key(workspace_path).await;
        let mut map = self.inner.repo_write_locks.lock().await;
        map.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = map.get(&scope_key).and_then(Weak::upgrade) {
            return (scope_key, existing);
        }
        let created = Arc::new(Mutex::new(()));
        map.insert(scope_key.clone(), Arc::downgrade(&created));
        (scope_key, created)
    }

    /// Resolves the canonical `repo_root` identity key for `workspace_path`, falling back to workspace identity outside Git repos.
    async fn resolve_repo_scope_key(&self, workspace_path: &Path) -> String {
        let cli = self.inner.cli.clone();
        let ws = workspace_path.to_path_buf();
        tokio::task::spawn_blocking(move || {
            cli.resolve_repository(&ws)
                .map(|repo| repo.repo_lock_key)
                .unwrap_or_else(|_| fallback_workspace_scope_key(&ws))
        })
        .await
        .unwrap_or_else(|_| fallback_workspace_scope_key(workspace_path))
    }
}

/// Computes the normalized workspace identity key used when a directory is not inside a Git repository.
fn fallback_workspace_scope_key(workspace_path: &Path) -> String {
    let (_, key, _) =
        crate::workspace::identity_key_for_stored_path(&workspace_path.to_string_lossy());
    key
}
