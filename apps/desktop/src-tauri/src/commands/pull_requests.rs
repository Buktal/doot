//! Tauri IPC command handlers for pull-request status inspection, creation pre-flight checks,
//! duplicate-safe PR creation, per-thread PR links, and reverse PR-to-linked-thread lookup.

use pamu_agent_runtime::{
    CommandFailureCode,
    diagnostics::stage,
    pull_requests::{
        BranchPullRequestStatus, BranchPullRequestStatusRequest, CreatePullRequestRequest,
        CreatePullRequestResult, PreparePullRequestRequest, PreparePullRequestResult,
        PullRequestLinkedThread, PullRequestLinkedThreadsRequest, ThreadPullRequestLink,
    },
};
use uuid::Uuid;

use super::{HostCommandError, HostResult, MainWindow};

/// Returns the current branch's pull-request status, review decision, and deduplicated CI checks.
#[tauri::command]
pub async fn pr_get_branch_status(
    _main: MainWindow,
    _request: BranchPullRequestStatusRequest,
) -> HostResult<BranchPullRequestStatus> {
    Err(HostCommandError::host(
        CommandFailureCode::HostCommandFailed,
        stage::RUNTIME,
        "Pull request service is not yet wired",
    ))
}

/// Runs pre-flight readiness checks and resolves default base branch and title suggestions for PR creation.
#[tauri::command]
pub async fn pr_prepare_create(
    _main: MainWindow,
    _request: PreparePullRequestRequest,
) -> HostResult<PreparePullRequestResult> {
    Err(HostCommandError::host(
        CommandFailureCode::HostCommandFailed,
        stage::RUNTIME,
        "Pull request service is not yet wired",
    ))
}

/// Creates a pull request (or returns `opened_existing` if an open PR already exists for the branch).
#[tauri::command]
pub async fn pr_create(
    _main: MainWindow,
    _request: CreatePullRequestRequest,
) -> HostResult<CreatePullRequestResult> {
    Err(HostCommandError::host(
        CommandFailureCode::HostCommandFailed,
        stage::RUNTIME,
        "Pull request service is not yet wired",
    ))
}

/// Lists all persisted pull-request links associated with a local thread.
#[tauri::command]
pub async fn pr_list_thread_links(
    _main: MainWindow,
    _thread_id: Uuid,
) -> HostResult<Vec<ThreadPullRequestLink>> {
    Err(HostCommandError::host(
        CommandFailureCode::HostCommandFailed,
        stage::RUNTIME,
        "Pull request service is not yet wired",
    ))
}

/// Lists all non-deleted local threads linked to the specified pull request for one-click navigation.
#[tauri::command]
pub async fn pr_list_linked_threads(
    _main: MainWindow,
    _request: PullRequestLinkedThreadsRequest,
) -> HostResult<Vec<PullRequestLinkedThread>> {
    Err(HostCommandError::host(
        CommandFailureCode::HostCommandFailed,
        stage::RUNTIME,
        "Pull request service is not yet wired",
    ))
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        pr_get_branch_status,
        pr_prepare_create,
        pr_create,
        pr_list_thread_links,
        pr_list_linked_threads,
    ]
);
