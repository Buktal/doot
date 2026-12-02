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

use std::{
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, Weak},
};

use tokio::sync::{Mutex, OwnedMutexGuard, broadcast};
use uuid::Uuid;

use crate::{RuntimeError, workspace_roots::WorkspaceRoots};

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

#[cfg(test)]
mod tests {
    use std::{fs, path::Path, process::Command, sync::Arc, time::Duration};

    use pamu_provider_api::{
        PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
        ProviderDescription, ProviderEvent, ProviderFuture, ProviderSession, ProviderSettings,
        ProviderStatus, SessionContext,
    };
    use tokio::sync::mpsc;
    use uuid::Uuid;

    use crate::{
        RuntimeServices, RuntimeServicesOptions,
        model::{CreateThread, TurnStatus},
    };

    /// Minimal test provider signaling immediately when a turn starts and finishing cleanly.
    struct NotifyStartAdapter {
        started_tx: mpsc::UnboundedSender<Uuid>,
    }

    impl NotifyStartAdapter {
        /// Creates a fast test provider that notifies `started_rx` the instant a turn begins.
        fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<Uuid>) {
            let (started_tx, started_rx) = mpsc::unbounded_channel();
            (Arc::new(Self { started_tx }), started_rx)
        }
    }

    impl ProviderAdapter for NotifyStartAdapter {
        /// Returns static metadata for the transient-lease fixture provider.
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: "transient-lease-fixture",
                name: "Transient Lease Fixture",
                supports_server_url: false,
                capabilities: ProviderCapabilities {
                    text_streaming: true,
                    interrupt: true,
                    ..ProviderCapabilities::default()
                },
            }
        }

        /// Reports the fixture provider as authenticated and available.
        fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
            Box::pin(async {
                ProviderStatus::available(
                    "1.0.0",
                    None,
                    ProviderAuthStatus::Authenticated {
                        label: Some("Fixture".into()),
                        account: None,
                    },
                )
            })
        }

        /// Spawns a fast mock session notifying `started_tx` immediately upon turn start.
        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, String>> {
            let started_tx = self.started_tx.clone();
            Box::pin(async move {
                let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
                let (evt_tx, evt_rx) = mpsc::channel(32);
                tokio::spawn(async move {
                    while let Some(command) = cmd_rx.recv().await {
                        match command {
                            ProviderCommand::Start { turn_id, .. } => {
                                let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                                let _ = started_tx.send(turn_id);
                                let _ = evt_tx
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Completed,
                                        error: None,
                                        failure: None,
                                    })
                                    .await;
                            }
                            ProviderCommand::Shutdown => break,
                            _ => {}
                        }
                    }
                });
                Ok(ProviderSession {
                    commands: cmd_tx,
                    events: evt_rx,
                })
            })
        }
    }

    /// Initializes a temporary Git repository for transient lease runtime tests.
    fn init_temp_repo(dir: &Path) {
        let status = Command::new("git")
            .current_dir(dir)
            .args(["init", "-b", "main"])
            .status()
            .expect("git must be installed");
        assert!(status.success());
    }

    /// Verifies that while a transient Git write lease is held, concurrent Agent mutating turns
    /// across sibling repo subdirectories queue cleanly and start immediately on release or drop.
    #[tokio::test]
    async fn transient_git_lease_queues_agent_turns_and_promotes_on_release_or_drop() {
        let db_dir = tempfile::tempdir().unwrap();
        let repo_dir = tempfile::tempdir().unwrap();
        let app_dir = repo_dir.path().join("packages").join("app");
        let lib_dir = repo_dir.path().join("packages").join("lib");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&lib_dir).unwrap();
        init_temp_repo(repo_dir.path());

        let (adapter, mut started_rx) = NotifyStartAdapter::new();
        let services = RuntimeServices::open_with_options(
            &db_dir.path().join("agent.sqlite3"),
            vec![adapter as Arc<dyn ProviderAdapter>],
            RuntimeServicesOptions::default(),
        )
        .unwrap();

        let lib_ws = services
            .runtime
            .register_workspace(lib_dir.clone())
            .await
            .unwrap();
        let app_thread = services
            .runtime
            .create_thread(CreateThread {
                workspace: app_dir.clone(),
                provider: ProviderSettings::new("transient-lease-fixture"),
                instance_id: None,
                permission_mode: Some(PermissionMode::AutoEdit),
                model_id: None,
                reasoning_effort: None,
            })
            .await
            .unwrap();

        // 1. Hold transient Git write lease on `packages/lib` -> Agent turn in `packages/app` MUST queue!
        let (_ws_path, _repo_guard, lease_guard) = tokio::time::timeout(
            Duration::from_secs(10),
            services.git.acquire_write_lease(lib_ws.id),
        )
        .await
        .unwrap()
        .unwrap();

        let turn1 = Uuid::new_v4();
        services
            .runtime
            .send(app_thread.id, turn1, "queued behind git write".into())
            .await
            .unwrap();

        let snap = services.runtime.snapshot(app_thread.id).await.unwrap();
        assert_eq!(snap.turns.last().unwrap().status, TurnStatus::Queued);
        assert!(
            tokio::time::timeout(Duration::from_millis(120), started_rx.recv())
                .await
                .is_err(),
            "agent turn must stay queued while transient Git write lease is held"
        );

        // Explicit release wakes and starts the queued Agent turn immediately.
        lease_guard.release().await;
        drop(_repo_guard);
        let started_id = tokio::time::timeout(Duration::from_secs(10), started_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(started_id, turn1);

        // Wait briefly for turn1 to finish before testing RAII drop release.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if !services.git.is_write_lease_busy(lib_ws.id).await.unwrap() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }

        // 2. Dropping the RAII guard without calling `.release().await` ALSO releases and promotes waiters.
        let (_ws_path2, _repo_guard2, dropped_guard) = tokio::time::timeout(
            Duration::from_secs(10),
            services.git.acquire_write_lease(lib_ws.id),
        )
        .await
        .unwrap()
        .unwrap();

        let turn2 = Uuid::new_v4();
        services
            .runtime
            .send(app_thread.id, turn2, "queued behind dropped guard".into())
            .await
            .unwrap();
        assert_eq!(
            services
                .runtime
                .snapshot(app_thread.id)
                .await
                .unwrap()
                .turns
                .last()
                .unwrap()
                .status,
            TurnStatus::Queued
        );

        drop(dropped_guard);
        drop(_repo_guard2);
        let started_id2 = tokio::time::timeout(Duration::from_secs(10), started_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(started_id2, turn2);
    }

    /// Verifies `GitService::repo_write_locks` prunes dead weak mutex entries once operations finish.
    #[tokio::test]
    async fn repo_write_locks_prunes_released_entries() {
        let dir = tempfile::tempdir().unwrap();
        let repo_a = dir.path().join("repo-a");
        let repo_b = dir.path().join("repo-b");
        fs::create_dir_all(&repo_a).unwrap();
        fs::create_dir_all(&repo_b).unwrap();
        init_temp_repo(&repo_a);
        init_temp_repo(&repo_b);

        let git = super::GitService::new(
            super::GitBinaryPolicy::Auto,
            crate::workspace_roots::WorkspaceRoots::in_memory([]),
        );

        let (key_a, lock_a) = git.resolve_repo_lock(&repo_a).await;
        let (_key_a2, lock_a_same) = git.resolve_repo_lock(&repo_a).await;
        assert!(Arc::ptr_eq(&lock_a, &lock_a_same));
        drop(lock_a_same);
        drop(lock_a);

        // Resolving a different repo prunes the dropped weak entry for `repo_a`.
        let (_key_b, _lock_b) = git.resolve_repo_lock(&repo_b).await;
        let table = git.inner.repo_write_locks.lock().await;
        assert!(
            !table.contains_key(&key_a),
            "released repo write lock entry must be pruned on subsequent lookups"
        );
        assert_eq!(table.len(), 1);
    }
}
