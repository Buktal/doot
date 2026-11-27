//! Tauri IPC command handlers for local Git repository status, 8 MiB single-file diff,
//! file-level staging/unstaging, local commits, branch operations, and metadata watching.

use tauri::{State, WebviewWindow};
use uuid::Uuid;

use doot_agent_runtime::{
    AgentRuntime,
    model::{
        GitBranchListResult, GitBranchMutationResult, GitCommitRequest, GitCommitResult,
        GitDiffResult, GitDiffScope, GitStatusSnapshot,
    },
};

use crate::{ipc::ipc_error, startup::require_main_window};

/// Returns an aggregated local Git status snapshot (summary, unstaged, staged) for `workspace_id`.
#[tauri::command]
pub async fn agent_git_status(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
) -> Result<GitStatusSnapshot, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.git_status(workspace_id).await.map_err(ipc_error)
}

/// Returns a bounded 8 MiB single-file unified diff for `path` in `scope`.
#[tauri::command]
pub async fn agent_git_diff(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    path: String,
    scope: GitDiffScope,
) -> Result<GitDiffResult, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .git_diff(workspace_id, path, scope)
        .await
        .map_err(ipc_error)
}

/// Stages one or more validated paths and returns the refreshed Git status snapshot.
#[tauri::command]
pub async fn agent_git_stage_files(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    paths: Vec<String>,
) -> Result<GitStatusSnapshot, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .git_stage_files(workspace_id, paths)
        .await
        .map_err(ipc_error)
}

/// Unstages one or more validated paths (supporting unborn repos) and returns refreshed status.
#[tauri::command]
pub async fn agent_git_unstage_files(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    paths: Vec<String>,
) -> Result<GitStatusSnapshot, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .git_unstage_files(workspace_id, paths)
        .await
        .map_err(ipc_error)
}

/// Commits local repository changes honoring `includeUnstaged` vs `stagedOnly` subset isolation.
#[tauri::command]
pub async fn agent_git_commit(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    request: GitCommitRequest,
) -> Result<GitCommitResult, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.git_commit(request).await.map_err(ipc_error)
}

/// Lists all local Git branches sorted current-first then by committer timestamp.
#[tauri::command]
pub async fn agent_git_list_branches(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
) -> Result<GitBranchListResult, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .git_list_branches(workspace_id)
        .await
        .map_err(ipc_error)
}

/// Switches HEAD to an existing local branch and returns structured conflict diagnostics on failure.
#[tauri::command]
pub async fn agent_git_switch_branch(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    branch_name: String,
) -> Result<GitBranchMutationResult, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .git_switch_branch(workspace_id, branch_name)
        .await
        .map_err(ipc_error)
}

/// Creates a new local branch (optionally from `start_point`) and switches HEAD to it.
#[tauri::command]
pub async fn agent_git_create_branch(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    branch_name: String,
    start_point: Option<String>,
) -> Result<GitBranchMutationResult, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .git_create_branch(workspace_id, branch_name, start_point)
        .await
        .map_err(ipc_error)
}

/// Switches the active `.git` metadata watcher to `workspace_id`, or tears down watching when `None`.
#[tauri::command]
pub async fn agent_git_watch_workspace(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Option<Uuid>,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .watch_workspace_git(workspace_id)
        .await
        .map_err(ipc_error)
}
