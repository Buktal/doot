//! Remote delivery and pull-request foundation facade: cross-layer DTOs, single-source enums,
//! capacity bounds, `PullRequestProvider` abstraction, remote URL parsing & credential redaction,
//! CI check deduplication/rollup/sorting, and bounded `gh` CLI execution & JSON parsing.

pub mod checks;
pub mod github_cli;
pub mod provider;
mod types;

#[cfg(test)]
mod tests;

pub use checks::{
    RawPullRequestCheck, check_group_for_status, dedupe_and_sort_checks, rollup_check_statuses,
    sort_checks,
};
pub use github_cli::{
    GhAuthAccount, GhAuthStatus, GhBinaryPolicy, GhCliRunner, GhCommandOutput,
    classify_gh_cli_failure, discover_gh_binary, parse_gh_auth_status_json,
    parse_gh_auth_status_text, parse_gh_pr_list_json, parse_gh_pr_view_json,
    parse_gh_version_output,
};
pub use provider::{
    CreateProviderPullRequestParams, ParsedRemoteRepository, ProviderAuthProbe,
    PullRequestProvider, PullRequestProviderFuture, build_compare_url, infer_forge_kind,
    parse_remote_repository, redact_remote_url_credentials,
};
pub use types::{
    ActiveGitDeliverySummary, BranchPullRequestStatus, BranchPullRequestStatusRequest,
    CreatePullRequestOutcome, CreatePullRequestRequest, CreatePullRequestResult,
    GH_CLI_MAX_CONCURRENCY, GH_CLI_TIMEOUT_MS, GIT_PUSH_MAX_OUTPUT_BYTES,
    GIT_PUSH_PREVIEW_MAX_COMMITS, GIT_PUSH_TIMEOUT_MS, GitDeliveryKind, GitPushBranchRequest,
    GitPushBranchResult, GitPushCommitSummary, GitPushFailureKind, GitPushPreview,
    GitPushPreviewRequest, MAX_PULL_REQUESTS_PER_THREAD, PR_CACHE_MAX_ENTRIES, PR_CACHE_TTL_MS,
    PreparePullRequestRequest, PreparePullRequestResult, PullRequestCheck, PullRequestCheckGroup,
    PullRequestCheckStatus, PullRequestChecksState, PullRequestForgeKind, PullRequestLinkSource,
    PullRequestLinkedThread, PullRequestLinkedThreadsRequest, PullRequestMergeability,
    PullRequestReviewDecision, PullRequestReviewer, PullRequestReviewerState, PullRequestSnapshot,
    PullRequestState, PullRequestUnavailableReason, ThreadPullRequestLink,
};
