//! Tauri IPC command handlers for local workspace file search, `@` reference validation,
//! single-level lazy directory listing, 8 MiB read-only file preview, and expanded-directory watching.

use std::path::PathBuf;

use tauri::State;
use uuid::Uuid;

use pamu_agent_runtime::{
    model::WorkspaceReference,
    workspace_files::{
        WorkspaceDirectoryListing, WorkspaceFilePreview, WorkspaceFileSearchResponse,
        WorkspaceFileWriteResult, WorkspaceFilesService, WorkspaceReferenceValidation,
        WriteWorkspaceFileRequest,
    },
};

use crate::command_entry::{HostCommandError, HostResult, MainWindow};

/// Searches files and directories inside a local workspace for `@` reference completion.
#[tauri::command]
pub async fn agent_search_workspace_files(
    _main: MainWindow,
    workspace_files: State<'_, WorkspaceFilesService>,
    workspace_path: PathBuf,
    query: String,
    force_rescan: Option<bool>,
    limit: Option<usize>,
) -> HostResult<WorkspaceFileSearchResponse> {
    workspace_files
        .search_files(workspace_path, query, force_rescan.unwrap_or(false), limit)
        .await
        .map_err(HostCommandError::from)
}

/// Batch-validates structured workspace references before turn submission.
#[tauri::command]
pub async fn agent_validate_workspace_references(
    _main: MainWindow,
    workspace_files: State<'_, WorkspaceFilesService>,
    workspace_path: PathBuf,
    references: Vec<WorkspaceReference>,
) -> HostResult<Vec<WorkspaceReferenceValidation>> {
    workspace_files
        .validate_references(workspace_path, references)
        .await
        .map_err(HostCommandError::from)
}

/// Lists direct children of one directory inside a registered local workspace under the unified path boundary.
#[tauri::command]
pub async fn agent_list_workspace_directory(
    _main: MainWindow,
    workspace_files: State<'_, WorkspaceFilesService>,
    workspace_id: Uuid,
    relative_dir: Option<String>,
) -> HostResult<WorkspaceDirectoryListing> {
    workspace_files
        .list_directory(workspace_id, relative_dir)
        .await
        .map_err(HostCommandError::from)
}

/// Reads an 8 MiB hard-bounded read-only file preview inside a registered local workspace.
#[tauri::command]
pub async fn agent_read_workspace_file_preview(
    _main: MainWindow,
    workspace_files: State<'_, WorkspaceFilesService>,
    workspace_id: Uuid,
    relative_path: String,
) -> HostResult<WorkspaceFilePreview> {
    workspace_files
        .read_file_preview(workspace_id, relative_path)
        .await
        .map_err(HostCommandError::from)
}

/// Atomically writes one UTF-8 text file (<= 2 MiB) inside a registered local workspace with CAS revision checks.
#[tauri::command]
pub async fn agent_write_workspace_file(
    _main: MainWindow,
    workspace_files: State<'_, WorkspaceFilesService>,
    request: WriteWorkspaceFileRequest,
) -> HostResult<WorkspaceFileWriteResult> {
    workspace_files
        .write_file(request)
        .await
        .map_err(HostCommandError::from)
}

/// Synchronizes on-demand non-recursive directory watches for the currently expanded folders of one workspace.
#[tauri::command]
pub async fn agent_watch_workspace_directories(
    _main: MainWindow,
    workspace_files: State<'_, WorkspaceFilesService>,
    workspace_id: Option<Uuid>,
    relative_dirs: Vec<String>,
) -> HostResult<()> {
    workspace_files
        .watch_directories(workspace_id, relative_dirs)
        .await
        .map_err(HostCommandError::from)
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        agent_search_workspace_files,
        agent_validate_workspace_references,
        agent_list_workspace_directory,
        agent_read_workspace_file_preview,
        agent_write_workspace_file,
        agent_watch_workspace_directories,
    ]
);
