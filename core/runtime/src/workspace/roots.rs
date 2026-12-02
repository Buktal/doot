//! Unified registered local workspace root resolution shared across sibling core subsystems
//! (`TerminalManager`, `GitService`, `WorkspaceFilesService`) without exposing SQLite or runtime internals.

use std::{
    collections::HashMap,
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{Arc, RwLock},
};

use uuid::Uuid;

use crate::RuntimeError;

/// Boxed future returned by `WorkspaceRootResolver` implementations.
pub type WorkspaceRootFuture<'a> =
    Pin<Box<dyn Future<Output = Result<PathBuf, RuntimeError>> + Send + 'a>>;

/// Resolves registered local workspace identifiers into their stored canonical directories.
pub trait WorkspaceRootResolver: Send + Sync {
    /// Looks up a registered local workspace root directory for read operations.
    fn resolve(&self, workspace_id: Uuid) -> WorkspaceRootFuture<'_>;

    /// Looks up a registered local workspace root directory while rejecting calls during shutdown.
    fn resolve_for_write(&self, workspace_id: Uuid) -> WorkspaceRootFuture<'_>;
}

/// Cloneable handle wrapping a `WorkspaceRootResolver` for injection into sibling subsystems.
#[derive(Clone)]
pub struct WorkspaceRoots {
    resolver: Arc<dyn WorkspaceRootResolver>,
}

impl WorkspaceRoots {
    /// Creates a `WorkspaceRoots` handle backed by the supplied resolver implementation.
    pub fn new(resolver: Arc<dyn WorkspaceRootResolver>) -> Self {
        Self { resolver }
    }

    /// Creates an in-memory `WorkspaceRoots` handle pre-populated with `(workspace_id, root_path)` entries
    /// for standalone subsystem construction and testing without opening SQLite or `AgentRuntime`.
    pub fn in_memory(entries: impl IntoIterator<Item = (Uuid, PathBuf)>) -> Self {
        Self::new(Arc::new(InMemoryWorkspaceRoots::from_entries(entries)))
    }

    /// Resolves the registered filesystem root for `workspace_id` for read operations.
    pub async fn resolve(&self, workspace_id: Uuid) -> Result<PathBuf, RuntimeError> {
        self.resolver.resolve(workspace_id).await
    }

    /// Resolves the registered filesystem root for `workspace_id`, failing if the owner is shutting down.
    pub async fn resolve_for_write(&self, workspace_id: Uuid) -> Result<PathBuf, RuntimeError> {
        self.resolver.resolve_for_write(workspace_id).await
    }
}

/// Thread-safe in-memory `WorkspaceRootResolver` for standalone subsystem usage and unit tests.
#[derive(Default)]
pub struct InMemoryWorkspaceRoots {
    entries: RwLock<HashMap<Uuid, PathBuf>>,
}

impl InMemoryWorkspaceRoots {
    /// Builds an in-memory workspace root map from an initial iterator of `(workspace_id, path)` pairs.
    pub fn from_entries(entries: impl IntoIterator<Item = (Uuid, PathBuf)>) -> Self {
        Self {
            entries: RwLock::new(entries.into_iter().collect()),
        }
    }

    /// Registers or replaces the canonical root path for `workspace_id`.
    pub fn insert(&self, workspace_id: Uuid, path: PathBuf) {
        self.entries
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(workspace_id, path);
    }

    /// Removes `workspace_id` from the in-memory map.
    pub fn remove(&self, workspace_id: Uuid) {
        self.entries
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&workspace_id);
    }

    /// Looks up a registered workspace path or returns `WorkspaceNotFound`.
    fn lookup(&self, workspace_id: Uuid) -> Result<PathBuf, RuntimeError> {
        self.entries
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&workspace_id)
            .cloned()
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorkspaceNotFound,
            ))
    }
}

impl WorkspaceRootResolver for InMemoryWorkspaceRoots {
    /// Resolves `workspace_id` from the in-memory table.
    fn resolve(&self, workspace_id: Uuid) -> WorkspaceRootFuture<'_> {
        let result = self.lookup(workspace_id);
        Box::pin(async move { result })
    }

    /// Resolves `workspace_id` from the in-memory table for mutating operations.
    fn resolve_for_write(&self, workspace_id: Uuid) -> WorkspaceRootFuture<'_> {
        self.resolve(workspace_id)
    }
}
