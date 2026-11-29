//! Tauri IPC command handlers for local Git repository status, 8 MiB single-file diff,
//! file-level staging/unstaging, local commits, branch operations, and metadata watching.

use tauri::State;
use uuid::Uuid;

use doot_agent_runtime::{
    AgentRuntime,
    model::{
        GitBranchListResult, GitBranchMutationResult, GitCommitRequest, GitCommitResult,
        GitDiffResult, GitDiffScope, GitStatusSnapshot,
    },
};

use crate::command_entry::{HostCommandError, HostResult, MainWindow};

/// Returns an aggregated local Git status snapshot (summary, unstaged, staged) for `workspace_id`.
#[tauri::command]
pub async fn agent_git_status(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
) -> HostResult<GitStatusSnapshot> {
    runtime
        .git_status(workspace_id)
        .await
        .map_err(HostCommandError::from)
}

/// Returns a bounded 8 MiB single-file unified diff for `path` in `scope`.
#[tauri::command]
pub async fn agent_git_diff(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    path: String,
    scope: GitDiffScope,
) -> HostResult<GitDiffResult> {
    runtime
        .git_diff(workspace_id, path, scope)
        .await
        .map_err(HostCommandError::from)
}

/// Stages one or more validated paths and returns the refreshed Git status snapshot.
#[tauri::command]
pub async fn agent_git_stage_files(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    paths: Vec<String>,
) -> HostResult<GitStatusSnapshot> {
    runtime
        .git_stage_files(workspace_id, paths)
        .await
        .map_err(HostCommandError::from)
}

/// Unstages one or more validated paths (supporting unborn repos) and returns refreshed status.
#[tauri::command]
pub async fn agent_git_unstage_files(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    paths: Vec<String>,
) -> HostResult<GitStatusSnapshot> {
    runtime
        .git_unstage_files(workspace_id, paths)
        .await
        .map_err(HostCommandError::from)
}

/// Commits local repository changes honoring `includeUnstaged` vs `stagedOnly` subset isolation.
#[tauri::command]
pub async fn agent_git_commit(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    request: GitCommitRequest,
) -> HostResult<GitCommitResult> {
    runtime
        .git_commit(request)
        .await
        .map_err(HostCommandError::from)
}

/// Lists all local Git branches sorted current-first then by committer timestamp.
#[tauri::command]
pub async fn agent_git_list_branches(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
) -> HostResult<GitBranchListResult> {
    runtime
        .git_list_branches(workspace_id)
        .await
        .map_err(HostCommandError::from)
}

/// Switches HEAD to an existing local branch and returns structured conflict diagnostics on failure.
#[tauri::command]
pub async fn agent_git_switch_branch(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    branch_name: String,
) -> HostResult<GitBranchMutationResult> {
    runtime
        .git_switch_branch(workspace_id, branch_name)
        .await
        .map_err(HostCommandError::from)
}

/// Creates a new local branch (optionally from `start_point`) and switches HEAD to it.
#[tauri::command]
pub async fn agent_git_create_branch(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    branch_name: String,
    start_point: Option<String>,
) -> HostResult<GitBranchMutationResult> {
    runtime
        .git_create_branch(workspace_id, branch_name, start_point)
        .await
        .map_err(HostCommandError::from)
}

/// Switches the active `.git` metadata watcher to `workspace_id`, or tears down watching when `None`.
#[tauri::command]
pub async fn agent_git_watch_workspace(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Option<Uuid>,
) -> HostResult<()> {
    runtime
        .watch_workspace_git(workspace_id)
        .await
        .map_err(HostCommandError::from)
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT = "git" => [
        agent_git_status,
        agent_git_diff,
        agent_git_stage_files,
        agent_git_unstage_files,
        agent_git_commit,
        agent_git_list_branches,
        agent_git_switch_branch,
        agent_git_create_branch,
        agent_git_watch_workspace,
    ]
);
