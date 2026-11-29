//! Runtime-level local Git operations wiring workspace resolution, per-repository write serialization,
//! transient `WriteLeaseRegistry` mutual exclusion across shared `repo_root` paths, and debounced
//! `.git` metadata change broadcasting.

use std::{future::Future, path::PathBuf, sync::Arc};

use tokio::sync::{OwnedMutexGuard, broadcast};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{
        GitBranchListResult, GitBranchMutationResult, GitChangedEvent, GitCommitRequest,
        GitCommitResult, GitDiffResult, GitDiffScope, GitStatusSnapshot,
    },
};

use super::{AgentRuntime, state::RuntimeInner};

/// RAII guard owning one transient local Git write lease and guaranteeing release on completion, error, or drop.
pub(crate) struct TransientGitLeaseGuard {
    inner: Arc<RuntimeInner>,
    lease_id: Option<Uuid>,
}

impl TransientGitLeaseGuard {
    /// Deterministically releases the transient Git write lease and promotes any waiting Agent turns.
    pub(crate) async fn release(mut self) {
        if let Some(lease_id) = self.lease_id.take() {
            let mut state = self.inner.state.lock().await;
            state.release_external_write_lease_and_promote(lease_id);
        }
    }
}

impl Drop for TransientGitLeaseGuard {
    /// Releases the transient lease if the owning future was dropped or cancelled before calling `release`.
    fn drop(&mut self) {
        let Some(lease_id) = self.lease_id.take() else {
            return;
        };
        if let Ok(mut state) = self.inner.state.try_lock() {
            state.release_external_write_lease_and_promote(lease_id);
            return;
        }
        let inner = Arc::clone(&self.inner);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let mut state = inner.state.lock().await;
                state.release_external_write_lease_and_promote(lease_id);
            });
        }
    }
}

impl AgentRuntime {
    /// Subscribes to debounced `GitChangedEvent` notifications emitted by the active metadata watcher.
    pub fn subscribe_git_changed(&self) -> broadcast::Receiver<GitChangedEvent> {
        self.inner.git_events.subscribe()
    }

    /// Switches the active Git metadata watcher to `workspace_id`, tearing down any prior watcher.
    pub async fn watch_workspace_git(
        &self,
        workspace_id: Option<Uuid>,
    ) -> Result<(), RuntimeError> {
        let target = match workspace_id {
            Some(id) => {
                let stored = self.inner.state.lock().await.store.workspace(id)?;
                Some((stored.id, stored.path))
            }
            None => None,
        };
        self.inner.git.watch_workspace(target).await
    }

    /// Returns whether an active Agent write turn holds a lease on `workspace_id` or any sibling sharing `repo_root`.
    pub async fn is_workspace_write_lease_busy(
        &self,
        workspace_id: Uuid,
    ) -> Result<bool, RuntimeError> {
        let (_, busy) = self
            .resolve_workspace_and_lease_status(workspace_id)
            .await?;
        Ok(busy)
    }

    /// Reads an aggregated Git status snapshot for `workspace_id` (always permitted during active write leases).
    pub async fn git_status(&self, workspace_id: Uuid) -> Result<GitStatusSnapshot, RuntimeError> {
        let (workspace_path, write_lease_busy) = self
            .resolve_workspace_and_lease_status(workspace_id)
            .await?;
        self.inner
            .git
            .status(workspace_id, workspace_path, write_lease_busy)
            .await
    }

    /// Reads a bounded 8 MiB single-file unified diff for `path` (always permitted during active write leases).
    pub async fn git_diff(
        &self,
        workspace_id: Uuid,
        path: String,
        scope: GitDiffScope,
    ) -> Result<GitDiffResult, RuntimeError> {
        let workspace_path = self.resolve_stored_workspace_path(workspace_id).await?;
        self.inner.git.diff(workspace_path, path, scope).await
    }

    /// Lists local Git branches for `workspace_id` (always permitted during active write leases).
    pub async fn git_list_branches(
        &self,
        workspace_id: Uuid,
    ) -> Result<GitBranchListResult, RuntimeError> {
        let workspace_path = self.resolve_stored_workspace_path(workspace_id).await?;
        self.inner
            .git
            .list_branches(workspace_id, workspace_path)
            .await
    }

    /// Stages files in `workspace_id`, serialized per physical repository and guarded by a transient write lease.
    pub async fn git_stage_files(
        &self,
        workspace_id: Uuid,
        paths: Vec<String>,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        self.run_git_write(workspace_id, |workspace_path| async move {
            self.inner
                .git
                .stage_files(workspace_id, workspace_path, paths)
                .await
        })
        .await
    }

    /// Unstages files in `workspace_id`, serialized per physical repository and guarded by a transient write lease.
    pub async fn git_unstage_files(
        &self,
        workspace_id: Uuid,
        paths: Vec<String>,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        self.run_git_write(workspace_id, |workspace_path| async move {
            self.inner
                .git
                .unstage_files(workspace_id, workspace_path, paths)
                .await
        })
        .await
    }

    /// Commits changes in `workspace_id`, serialized per physical repository and guarded by a transient write lease.
    pub async fn git_commit(
        &self,
        request: GitCommitRequest,
    ) -> Result<GitCommitResult, RuntimeError> {
        let workspace_id = request.workspace_id;
        self.run_git_write(workspace_id, |workspace_path| async move {
            self.inner
                .git
                .commit(
                    workspace_id,
                    workspace_path,
                    request.message,
                    request.include_unstaged,
                    request.paths,
                )
                .await
        })
        .await
    }

    /// Switches branches in `workspace_id`, serialized per physical repository and guarded by a transient write lease.
    pub async fn git_switch_branch(
        &self,
        workspace_id: Uuid,
        branch_name: String,
    ) -> Result<GitBranchMutationResult, RuntimeError> {
        self.run_git_write(workspace_id, |workspace_path| async move {
            self.inner
                .git
                .switch_branch(workspace_id, workspace_path, branch_name)
                .await
        })
        .await
    }

    /// Creates and switches to a local branch in `workspace_id`, serialized per repo and guarded by a transient write lease.
    pub async fn git_create_branch(
        &self,
        workspace_id: Uuid,
        branch_name: String,
        start_point: Option<String>,
    ) -> Result<GitBranchMutationResult, RuntimeError> {
        self.run_git_write(workspace_id, |workspace_path| async move {
            self.inner
                .git
                .create_branch(workspace_id, workspace_path, branch_name, start_point)
                .await
        })
        .await
    }

    /// Executes a mutating Git operation under both the per-repo write mutex and a transient `WriteLeaseRegistry` lease.
    async fn run_git_write<T, F, Fut>(
        &self,
        workspace_id: Uuid,
        operation: F,
    ) -> Result<T, RuntimeError>
    where
        F: FnOnce(PathBuf) -> Fut,
        Fut: Future<Output = Result<T, RuntimeError>>,
    {
        let (workspace_path, _repo_guard, lease_guard) =
            self.acquire_git_write_lease(workspace_id).await?;
        let result = operation(workspace_path).await;
        lease_guard.release().await;
        result
    }

    /// Acquires the per-repository write lock and a transient `WriteLeaseRegistry` lease scoped to canonical `repo_root`.
    pub(crate) async fn acquire_git_write_lease(
        &self,
        workspace_id: Uuid,
    ) -> Result<(PathBuf, OwnedMutexGuard<()>, TransientGitLeaseGuard), RuntimeError> {
        let workspace_path = {
            let state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            state.store.workspace(workspace_id)?.path
        };

        let (scope_key, repo_lock) = self.inner.git.resolve_repo_lock(&workspace_path).await;
        {
            let state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            if state.write_leases.has_overlapping_agent_holder(&scope_key) {
                return Err(RuntimeError::Git(crate::error::GitError::WriteLeaseBusy));
            }
        }

        let repo_guard = repo_lock.lock_owned().await;
        let lease_id = {
            let mut state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            state
                .write_leases
                .try_acquire_external_lease(scope_key)
                .ok_or(RuntimeError::Git(crate::error::GitError::WriteLeaseBusy))?
        };

        let guard = TransientGitLeaseGuard {
            inner: Arc::clone(&self.inner),
            lease_id: Some(lease_id),
        };
        Ok((workspace_path, repo_guard, guard))
    }

    /// Looks up the registered filesystem path for `workspace_id`.
    async fn resolve_stored_workspace_path(
        &self,
        workspace_id: Uuid,
    ) -> Result<PathBuf, RuntimeError> {
        let state = self.inner.state.lock().await;
        Ok(state.store.workspace(workspace_id)?.path)
    }

    /// Resolves a registered workspace path and checks whether any overlapping Agent write lease is active on its repo.
    async fn resolve_workspace_and_lease_status(
        &self,
        workspace_id: Uuid,
    ) -> Result<(PathBuf, bool), RuntimeError> {
        let workspace_path = self.resolve_stored_workspace_path(workspace_id).await?;
        let scope_key = self.inner.git.resolve_repo_scope_key(&workspace_path).await;
        let state = self.inner.state.lock().await;
        let busy = state.write_leases.has_overlapping_agent_holder(&scope_key);
        Ok((workspace_path, busy))
    }
}

#[cfg(test)]
mod tests {
    use std::{fs, path::Path, process::Command, sync::Arc, time::Duration};

    use doot_provider_api::{
        PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
        ProviderDescription, ProviderEvent, ProviderFuture, ProviderSession, ProviderSettings,
        ProviderStatus, SessionContext,
    };
    use tokio::sync::mpsc;
    use uuid::Uuid;

    use crate::{
        AgentRuntime, RuntimeOptions,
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
        let runtime = AgentRuntime::open_with_options(
            &db_dir.path().join("agent.sqlite3"),
            vec![adapter as Arc<dyn ProviderAdapter>],
            RuntimeOptions::default(),
        )
        .unwrap();

        let lib_ws = runtime.register_workspace(lib_dir.clone()).await.unwrap();
        let app_thread = runtime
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
            runtime.acquire_git_write_lease(lib_ws.id),
        )
        .await
        .unwrap()
        .unwrap();

        let turn1 = Uuid::new_v4();
        runtime
            .send(app_thread.id, turn1, "queued behind git write".into())
            .await
            .unwrap();

        let snap = runtime.snapshot(app_thread.id).await.unwrap();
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
            if !runtime
                .is_workspace_write_lease_busy(lib_ws.id)
                .await
                .unwrap()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }

        // 2. Dropping the RAII guard without calling `.release().await` ALSO releases and promotes waiters.
        let (_ws_path2, _repo_guard2, dropped_guard) = tokio::time::timeout(
            Duration::from_secs(10),
            runtime.acquire_git_write_lease(lib_ws.id),
        )
        .await
        .unwrap()
        .unwrap();

        let turn2 = Uuid::new_v4();
        runtime
            .send(app_thread.id, turn2, "queued behind dropped guard".into())
            .await
            .unwrap();
        assert_eq!(
            runtime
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
}
