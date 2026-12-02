//! External write-lease coordination seam shared between `GitService` and `AgentRuntime`'s
//! `WriteLeaseRegistry`, guaranteeing RAII release on completion, error, or future cancellation.

use std::{future::Future, pin::Pin, sync::Arc};

use uuid::Uuid;

use crate::RuntimeError;

/// Boxed future returning a boolean lease-busy check.
pub type LeaseBoolFuture<'a> = Pin<Box<dyn Future<Output = bool> + Send + 'a>>;

/// Boxed future returning a fallible unit admission check.
pub type LeaseCheckFuture<'a> = Pin<Box<dyn Future<Output = Result<(), RuntimeError>> + Send + 'a>>;

/// Boxed future returning an acquired transient external write-lease guard.
pub type LeaseAcquireFuture<'a> =
    Pin<Box<dyn Future<Output = Result<ExternalWriteLeaseGuard, RuntimeError>> + Send + 'a>>;

/// Boxed future completing asynchronous lease release.
pub type LeaseReleaseFuture<'a> = Pin<Box<dyn Future<Output = ()> + Send + 'a>>;

/// Releaser invoked by `ExternalWriteLeaseGuard` on explicit `.release().await` or `Drop`.
pub trait ExternalLeaseReleaser: Send + Sync {
    /// Deterministically releases `lease_id` and promotes any queued waiters.
    fn release_async(&self, lease_id: Uuid) -> LeaseReleaseFuture<'_>;

    /// Best-effort synchronous or background release when the guard drops without `.release().await`.
    fn release_on_drop(&self, lease_id: Uuid);
}

/// RAII guard owning one transient local Git write lease and guaranteeing release on completion, error, or drop.
pub struct ExternalWriteLeaseGuard {
    releaser: Option<Arc<dyn ExternalLeaseReleaser>>,
    lease_id: Option<Uuid>,
}

impl ExternalWriteLeaseGuard {
    /// Creates an active RAII lease guard bound to `lease_id` and `releaser`.
    pub fn new(releaser: Arc<dyn ExternalLeaseReleaser>, lease_id: Uuid) -> Self {
        Self {
            releaser: Some(releaser),
            lease_id: Some(lease_id),
        }
    }

    /// Creates an inert no-op guard for standalone `GitService` instances without an active runtime lease registry.
    pub fn noop() -> Self {
        Self {
            releaser: None,
            lease_id: None,
        }
    }

    /// Deterministically releases the transient Git write lease and promotes any waiting Agent turns.
    pub async fn release(mut self) {
        if let (Some(releaser), Some(lease_id)) = (self.releaser.take(), self.lease_id.take()) {
            releaser.release_async(lease_id).await;
        }
    }
}

impl Drop for ExternalWriteLeaseGuard {
    /// Releases the transient lease if the owning future was dropped or cancelled before calling `release`.
    fn drop(&mut self) {
        if let (Some(releaser), Some(lease_id)) = (self.releaser.take(), self.lease_id.take()) {
            releaser.release_on_drop(lease_id);
        }
    }
}

/// Coordinates mutual exclusion between local Git write mutations and active Agent write turns sharing a repository.
pub trait GitWriteLeaseGate: Send + Sync {
    /// Returns whether an active Agent write turn holds a lease overlapping `scope_key`.
    fn is_repo_busy(&self, scope_key: &str) -> LeaseBoolFuture<'_>;

    /// Verifies that the owner is not shutting down and no overlapping Agent write turn holds `scope_key`.
    fn ensure_repo_idle(&self, scope_key: &str) -> LeaseCheckFuture<'_>;

    /// Acquires a transient external write lease on `scope_key`, failing with `GitError::WriteLeaseBusy` if busy.
    fn try_acquire(&self, scope_key: String) -> LeaseAcquireFuture<'_>;
}

/// Permissive `GitWriteLeaseGate` used by standalone `GitService` instances outside `AgentRuntime`.
pub(crate) struct NoopWriteLeaseGate;

impl GitWriteLeaseGate for NoopWriteLeaseGate {
    /// Standalone Git services have no concurrent Agent turns.
    fn is_repo_busy(&self, _scope_key: &str) -> LeaseBoolFuture<'_> {
        Box::pin(async { false })
    }

    /// Standalone Git services are always idle.
    fn ensure_repo_idle(&self, _scope_key: &str) -> LeaseCheckFuture<'_> {
        Box::pin(async { Ok(()) })
    }

    /// Returns a no-op guard immediately.
    fn try_acquire(&self, _scope_key: String) -> LeaseAcquireFuture<'_> {
        Box::pin(async { Ok(ExternalWriteLeaseGuard::noop()) })
    }
}
