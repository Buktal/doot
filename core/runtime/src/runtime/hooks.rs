//! Runtime-side adapters implementing shared sibling seams (`WorkspaceRootResolver`,
//! `GitWriteLeaseGate`, `AttachmentWriteGate`) and coordinated lifecycle hooks (`shutdown`,
//! `workspace_removed`) without coupling `AgentRuntime` to concrete sibling subsystem types.

use std::{future::Future, pin::Pin, sync::Arc};

use uuid::Uuid;

use crate::{
    RuntimeError,
    attachments::{AttachmentGateFuture, AttachmentManager, AttachmentWriteGate},
    git::{
        ExternalLeaseReleaser, ExternalWriteLeaseGuard, GitWriteLeaseGate, LeaseAcquireFuture,
        LeaseBoolFuture, LeaseCheckFuture, LeaseReleaseFuture,
    },
    workspace::{
        ExecutionRoot, ExecutionRootFuture, WorkspaceRootFuture, WorkspaceRootResolver,
        WorkspaceRoots, resolve_validated_execution_root,
    },
};

use super::{AgentRuntime, state::RuntimeInner};

/// Boxed async shutdown hook registered by a sibling service.
pub(super) type ShutdownHook =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// Boxed async workspace-removal hook registered by a sibling service.
pub(super) type WorkspaceRemovedHook =
    Arc<dyn Fn(Uuid) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

/// Registry of weak sibling callbacks invoked by `AgentRuntime` during shutdown and workspace removal.
/// Populated strictly once at composition time in `RuntimeServices::open_with_options_and_resolver`
/// (bounded to the fixed sibling set: currently 3 shutdown hooks and 1 workspace-removed hook).
#[derive(Default)]
pub(super) struct LifecycleHooks {
    shutdown: Vec<ShutdownHook>,
    workspace_removed: Vec<WorkspaceRemovedHook>,
}

impl LifecycleHooks {
    /// Registers an async callback executed before `AgentRuntime::shutdown` drains active turns.
    pub(super) fn push_shutdown(&mut self, hook: ShutdownHook) {
        self.shutdown.push(hook);
    }

    /// Registers an async callback executed after `AgentRuntime::remove_workspace` deletes a workspace.
    pub(super) fn push_workspace_removed(&mut self, hook: WorkspaceRemovedHook) {
        self.workspace_removed.push(hook);
    }

    /// Clones all registered shutdown hooks for lock-free execution.
    pub(super) fn snapshot_shutdown(&self) -> Vec<ShutdownHook> {
        self.shutdown.clone()
    }

    /// Clones all registered workspace-removed hooks for lock-free execution.
    pub(super) fn snapshot_workspace_removed(&self) -> Vec<WorkspaceRemovedHook> {
        self.workspace_removed.clone()
    }
}

/// `WorkspaceRootResolver` backed by `AgentRuntime`'s SQLite store and shutdown flag.
pub(super) struct RuntimeWorkspaceRoots {
    inner: Arc<RuntimeInner>,
}

impl RuntimeWorkspaceRoots {
    /// Wraps `inner` as a registered workspace root resolver.
    pub(super) fn new(inner: Arc<RuntimeInner>) -> Self {
        Self { inner }
    }
}

impl WorkspaceRootResolver for RuntimeWorkspaceRoots {
    /// Resolves a registered local workspace path for read operations.
    fn resolve(&self, workspace_id: Uuid) -> WorkspaceRootFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            let state = inner.state.lock().await;
            Ok(state.store.workspace(workspace_id)?.path)
        })
    }

    /// Resolves a registered local workspace path while rejecting mutations once shutdown starts.
    fn resolve_for_write(&self, workspace_id: Uuid) -> WorkspaceRootFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            let state = inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            Ok(state.store.workspace(workspace_id)?.path)
        })
    }

    /// Validates and resolves `(workspace_id, worktree_path?)` for read operations.
    fn resolve_execution_root(&self, target: ExecutionRoot) -> ExecutionRootFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move { resolve_runtime_execution_root(&inner, target, false).await })
    }

    /// Validates and resolves `(workspace_id, worktree_path?)` for writes, rejecting during shutdown.
    fn resolve_execution_root_for_write(&self, target: ExecutionRoot) -> ExecutionRootFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move { resolve_runtime_execution_root(&inner, target, true).await })
    }
}

/// Resolves `(workspace_id, worktree_path?)` against SQLite workspace/thread ownership and managed roots
/// without holding the runtime mutex across filesystem syscalls.
async fn resolve_runtime_execution_root(
    inner: &Arc<RuntimeInner>,
    target: ExecutionRoot,
    for_write: bool,
) -> Result<crate::workspace::ResolvedExecutionRoot, RuntimeError> {
    let (workspace_main_path, is_known_thread_worktree) = {
        let state = inner.state.lock().await;
        if for_write {
            state.ensure_not_shutting_down()?;
        }
        let main_path = state.store.workspace(target.workspace_id)?.path;
        let is_known = match target.worktree_path.as_deref() {
            Some(wt) if !wt.trim().is_empty() => state
                .store
                .has_thread_for_workspace_worktree(target.workspace_id, std::path::Path::new(wt))?,
            _ => false,
        };
        (main_path, is_known)
    };
    let managed_roots = inner
        .worktree_roots_provider
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .managed_worktree_roots();
    tokio::task::spawn_blocking(move || {
        resolve_validated_execution_root(
            target.workspace_id,
            workspace_main_path,
            target.worktree_path.as_deref(),
            &managed_roots,
            is_known_thread_worktree,
        )
    })
    .await
    .map_err(|_| {
        RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
            "execution root resolution task failed",
        )))
    })?
}

/// `GitWriteLeaseGate` and `ExternalLeaseReleaser` backed by `AgentRuntime`'s `WriteLeaseRegistry`.
pub(super) struct RuntimeGitWriteLeaseGate {
    inner: Arc<RuntimeInner>,
}

impl RuntimeGitWriteLeaseGate {
    /// Wraps `inner` as a coordinated Git write-lease gate.
    pub(super) fn new(inner: Arc<RuntimeInner>) -> Self {
        Self { inner }
    }
}

impl ExternalLeaseReleaser for RuntimeGitWriteLeaseGate {
    /// Deterministically releases a transient Git write lease and promotes queued Agent turns.
    fn release_async(&self, lease_id: Uuid) -> LeaseReleaseFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            let mut state = inner.state.lock().await;
            state.release_external_write_lease_and_promote(lease_id);
        })
    }

    /// Best-effort synchronous or background release when a guard drops without `.release().await`.
    fn release_on_drop(&self, lease_id: Uuid) {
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
        } else {
            // Dropped on a non-Tokio thread while contended: block synchronously so the lease can never leak.
            inner
                .state
                .blocking_lock()
                .release_external_write_lease_and_promote(lease_id);
        }
    }
}

impl GitWriteLeaseGate for RuntimeGitWriteLeaseGate {
    /// Returns whether any overlapping Agent write turn currently holds a lease on `scope_key`.
    fn is_repo_busy(&self, scope_key: &str) -> LeaseBoolFuture<'_> {
        let inner = Arc::clone(&self.inner);
        let key = scope_key.to_string();
        Box::pin(async move {
            let state = inner.state.lock().await;
            state.write_leases.has_overlapping_agent_holder(&key)
        })
    }

    /// Verifies the runtime is not shutting down and no overlapping Agent write turn holds `scope_key`.
    fn ensure_repo_idle(&self, scope_key: &str) -> LeaseCheckFuture<'_> {
        let inner = Arc::clone(&self.inner);
        let key = scope_key.to_string();
        Box::pin(async move {
            let state = inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            if state.write_leases.has_overlapping_agent_holder(&key) {
                return Err(RuntimeError::Git(crate::error::GitError::WriteLeaseBusy));
            }
            Ok(())
        })
    }

    /// Acquires a transient external write lease on `scope_key` and wraps it in an RAII guard.
    fn try_acquire(&self, scope_key: String) -> LeaseAcquireFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            let mut state = inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            let lease_id = state
                .write_leases
                .try_acquire_external_lease(scope_key)
                .ok_or(RuntimeError::Git(crate::error::GitError::WriteLeaseBusy))?;
            drop(state);
            let releaser: Arc<dyn ExternalLeaseReleaser> =
                Arc::new(RuntimeGitWriteLeaseGate::new(inner));
            Ok(ExternalWriteLeaseGuard::new(releaser, lease_id))
        })
    }
}

/// `AttachmentWriteGate` enforcing `AgentRuntime`'s shutdown and storage quota read-only barriers.
pub(super) struct RuntimeAttachmentWriteGate {
    inner: Arc<RuntimeInner>,
}

impl RuntimeAttachmentWriteGate {
    /// Wraps `inner` as an attachment staging admission gate.
    pub(super) fn new(inner: Arc<RuntimeInner>) -> Self {
        Self { inner }
    }
}

impl AttachmentWriteGate for RuntimeAttachmentWriteGate {
    /// Verifies the runtime is not shutting down and storage usage is within writable quota.
    fn check_writable(&self) -> AttachmentGateFuture<'_> {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            let mut state = inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            state.ensure_writable_quota()?;
            Ok(())
        })
    }
}

impl AgentRuntime {
    /// Returns a `WorkspaceRoots` handle resolving registered workspaces from this runtime's store.
    pub fn workspace_roots(&self) -> WorkspaceRoots {
        WorkspaceRoots::new(Arc::new(RuntimeWorkspaceRoots::new(Arc::clone(
            &self.inner,
        ))))
    }

    /// Returns a `GitWriteLeaseGate` coordinating local Git mutations with this runtime's write leases.
    pub(super) fn git_write_lease_gate(&self) -> Arc<dyn GitWriteLeaseGate> {
        Arc::new(RuntimeGitWriteLeaseGate::new(Arc::clone(&self.inner)))
    }

    /// Returns an `AttachmentWriteGate` enforcing this runtime's shutdown and storage quota gates.
    pub(super) fn attachment_write_gate(&self) -> Arc<dyn AttachmentWriteGate> {
        Arc::new(RuntimeAttachmentWriteGate::new(Arc::clone(&self.inner)))
    }

    /// Clones the shared `AttachmentManager` handle for sibling `AttachmentService` composition.
    pub(super) fn attachment_manager(&self) -> AttachmentManager {
        self.inner.attachments.clone()
    }

    /// Registers a weak async shutdown hook invoked after `shutting_down` is armed in `AgentRuntime::shutdown`.
    pub(super) fn register_shutdown_hook(&self, hook: ShutdownHook) {
        self.inner
            .lifecycle_hooks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push_shutdown(hook);
    }

    /// Registers a weak async hook invoked after `AgentRuntime::remove_workspace` deletes a workspace.
    pub(super) fn register_workspace_removed_hook(&self, hook: WorkspaceRemovedHook) {
        self.inner
            .lifecycle_hooks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push_workspace_removed(hook);
    }

    /// Invokes every registered sibling shutdown hook without holding `lifecycle_hooks` across `.await`.
    pub(super) async fn run_shutdown_hooks(&self) {
        let hooks = self
            .inner
            .lifecycle_hooks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .snapshot_shutdown();
        for hook in hooks {
            hook().await;
        }
    }

    /// Invokes every registered sibling workspace-removed hook without holding `lifecycle_hooks` across `.await`.
    pub(super) async fn run_workspace_removed_hooks(&self, workspace_id: Uuid) {
        let hooks = self
            .inner
            .lifecycle_hooks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .snapshot_workspace_removed();
        for hook in hooks {
            hook(workspace_id).await;
        }
    }
}
