//! Tauri IPC command handlers for local workspace file search, `@` reference validation,
//! single-level lazy directory listing, 8 MiB read-only file preview, and expanded-directory watching.

use std::path::PathBuf;

use tauri::{State, WebviewWindow};
use uuid::Uuid;

use doot_agent_runtime::{
    AgentRuntime,
    model::{
        WorkspaceDirectoryListing, WorkspaceFilePreview, WorkspaceFileSearchResponse,
        WorkspaceFileWriteResult, WorkspaceReference, WorkspaceReferenceValidation,
        WriteWorkspaceFileRequest,
    },
};

use crate::{ipc::ipc_error, startup::require_main_window};

/// Searches files and directories inside a local workspace for `@` reference completion.
#[tauri::command]
pub async fn agent_search_workspace_files(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_path: PathBuf,
    query: String,
    force_rescan: Option<bool>,
    limit: Option<usize>,
) -> Result<WorkspaceFileSearchResponse, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .search_workspace_files(workspace_path, query, force_rescan.unwrap_or(false), limit)
        .await
        .map_err(ipc_error)
}

/// Batch-validates structured workspace references before turn submission.
#[tauri::command]
pub async fn agent_validate_workspace_references(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_path: PathBuf,
    references: Vec<WorkspaceReference>,
) -> Result<Vec<WorkspaceReferenceValidation>, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .validate_workspace_references(workspace_path, references)
        .await
        .map_err(ipc_error)
}

/// Lists direct children of one directory inside a registered local workspace under the unified path boundary.
#[tauri::command]
pub async fn agent_list_workspace_directory(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    relative_dir: Option<String>,
) -> Result<WorkspaceDirectoryListing, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .list_workspace_directory(workspace_id, relative_dir)
        .await
        .map_err(ipc_error)
}

/// Reads an 8 MiB hard-bounded read-only file preview inside a registered local workspace.
#[tauri::command]
pub async fn agent_read_workspace_file_preview(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    relative_path: String,
) -> Result<WorkspaceFilePreview, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .read_workspace_file_preview(workspace_id, relative_path)
        .await
        .map_err(ipc_error)
}

/// Atomically writes one UTF-8 text file (<= 2 MiB) inside a registered local workspace with CAS revision checks.
#[tauri::command]
pub async fn agent_write_workspace_file(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    request: WriteWorkspaceFileRequest,
) -> Result<WorkspaceFileWriteResult, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .write_workspace_file(request)
        .await
        .map_err(ipc_error)
}

/// Synchronizes on-demand non-recursive directory watches for the currently expanded folders of one workspace.
#[tauri::command]
pub async fn agent_watch_workspace_directories(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Option<Uuid>,
    relative_dirs: Vec<String>,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .watch_workspace_directories(workspace_id, relative_dirs)
        .await
        .map_err(ipc_error)
}
