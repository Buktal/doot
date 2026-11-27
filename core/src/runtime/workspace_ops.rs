//! Workspace-scoped read-only file browsing, 8 MiB file preview, and controlled path resolution
//! exposed on `AgentRuntime`. Resolves registered workspace IDs from SQLite before running bounded
//! filesystem I/O inside `spawn_blocking` so runtime state locks are never held across disk I/O.

use std::path::PathBuf;

use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{WorkspaceDirectoryListing, WorkspaceFilePreview},
    workspace_files::{
        list_workspace_directory as list_workspace_directory_sync,
        read_workspace_file_preview as read_workspace_file_preview_sync, resolve_workspace_entry,
    },
};

use super::AgentRuntime;

impl AgentRuntime {
    /// Lists direct children of one directory inside a registered local workspace under the unified path boundary.
    pub async fn list_workspace_directory(
        &self,
        workspace_id: Uuid,
        relative_dir: Option<String>,
    ) -> Result<WorkspaceDirectoryListing, RuntimeError> {
        let workspace_root = self.resolve_registered_workspace_root(workspace_id).await?;
        tokio::task::spawn_blocking(move || {
            list_workspace_directory_sync(&workspace_root, relative_dir.as_deref())
        })
        .await
        .map_err(|_| {
            RuntimeError::Io(std::io::Error::other(
                "workspace directory listing task failed",
            ))
        })?
    }

    /// Reads a bounded 8 MiB read-only preview for one file inside a registered local workspace.
    pub async fn read_workspace_file_preview(
        &self,
        workspace_id: Uuid,
        relative_path: String,
    ) -> Result<WorkspaceFilePreview, RuntimeError> {
        let workspace_root = self.resolve_registered_workspace_root(workspace_id).await?;
        tokio::task::spawn_blocking(move || {
            read_workspace_file_preview_sync(&workspace_root, &relative_path)
        })
        .await
        .map_err(|_| {
            RuntimeError::Io(std::io::Error::other(
                "workspace file preview task failed",
            ))
        })?
    }

    /// Resolves a registered workspace entry to its canonical host path under the unified path boundary
    /// for controlled OS default-app open and file-manager reveal operations.
    pub async fn resolve_workspace_entry_path(
        &self,
        workspace_id: Uuid,
        relative_path: String,
    ) -> Result<PathBuf, RuntimeError> {
        let workspace_root = self.resolve_registered_workspace_root(workspace_id).await?;
        let resolved = tokio::task::spawn_blocking(move || {
            resolve_workspace_entry(&workspace_root, &relative_path)
        })
        .await
        .map_err(|_| {
            RuntimeError::Io(std::io::Error::other(
                "workspace path resolution task failed",
            ))
        })??;
        Ok(resolved.canonical_path)
    }

    /// Looks up a registered local workspace root path by ID without holding the state lock across disk I/O.
    async fn resolve_registered_workspace_root(
        &self,
        workspace_id: Uuid,
    ) -> Result<PathBuf, RuntimeError> {
        let state = self.inner.state.lock().await;
        Ok(state.store.workspace(workspace_id)?.path)
    }
}
