//! Host-independent Rust agent runtime crate owning workspace registration, thread orchestration,
//! live turn streaming, SQLite persistence, FTS5 search, storage quota gating, thread export,
//! and sibling services for integrated terminals, local Git, workspace files, and attachments.

pub mod attachments;
pub mod checkpoints;
#[cfg(test)]
mod contracts_export;
pub mod diagnostics;
pub mod diagnostics_bundle;
mod error;
pub mod export;
pub mod git;
pub mod host_contracts;
pub mod model;
pub mod pull_requests;
pub mod redaction;
mod runtime;
mod storage;
mod support;
pub mod terminal;
#[cfg(test)]
mod tests;
mod turn;
mod workspace;
pub mod workspace_files;
pub mod worktrees;

pub use attachments::{
    AttachmentService, MAX_STAGING_CONCURRENCY_PER_SCOPE, MAX_TURN_ATTACHMENTS,
    MAX_TURN_ATTACHMENTS_TOTAL_BYTES, OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES, STAGED_FILE_TTL,
    STAGED_PART_TTL,
};
pub use checkpoints::{
    CAPTURE_INDEX_IDLE_TTL_MS, CHECKPOINT_AUTHOR_EMAIL, CHECKPOINT_AUTHOR_NAME,
    CHECKPOINT_BASELINE_TIMEOUT_MS, CHECKPOINT_DIFF_MAX_BYTES, CHECKPOINT_DIFF_TRUNCATED_MARKER,
    CHECKPOINT_GIT_OP_TIMEOUT_MS, CHECKPOINT_HEAD_REFLOG_SCAN_LIMIT,
    CHECKPOINT_NESTED_REPO_BUDGET_MS, CHECKPOINT_NESTED_REPO_MAX_CANDIDATES,
    CHECKPOINT_REFS_PREFIX, CheckpointPolicy, CheckpointService, MAX_CAPTURE_INDEXES_PER_REPO,
    MAX_CHECKPOINT_FILES_SUMMARY, MAX_CHECKPOINTS_PER_THREAD,
};
pub use diagnostics_bundle::{
    BuiltDiagnosticBundle, DIAGNOSTIC_BUNDLE_EXCLUDED_STORES, DIAGNOSTIC_BUNDLE_MAX_BYTES,
    DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES, DIAGNOSTIC_BUNDLE_SCHEMA_VERSION,
    DiagnosticBundleBuilder, DiagnosticBundleError, DiagnosticBundleExportResult,
    DiagnosticBundleFileEntry, DiagnosticBundleFileExcerpt, DiagnosticBundleInput,
    DiagnosticBundleManifest, DiagnosticBundlePreview, DiagnosticBundleRedactionSummary,
    DiagnosticBundleTimeRange, DiagnosticEnvironmentReport, DiagnosticProviderEnvSnapshot,
    DiagnosticProviderProbeSummary, DiagnosticProviderSnapshot, DiagnosticSettingsSnapshot,
};
pub use error::{
    AttachmentError, CheckpointError, GitError, PullRequestError, RuntimeCoreError, RuntimeError,
    StorageError, TerminalError, WorkspaceFileError, WorktreeError,
};
pub use git::{
    GIT_DIFF_MAX_BYTES, GIT_DIFF_TRUNCATED_PREFIX_BYTES, GitBinaryPolicy, GitPushBounds, GitService,
};
pub use host_contracts::updater;
pub use host_contracts::updater::{
    AUTO_UPDATE_STARTUP_DELAY_MS, DEFAULT_RELEASES_PAGE_URL, DEFAULT_UPDATE_ENDPOINT,
    UPDATER_STATE_EVENT,
};
pub use host_contracts::{CommandFailureCode, CommandFailureEnvelope};
pub use model::MAX_UNSAVED_EXIT_BUFFERS;
pub use pull_requests::{
    GH_CLI_MAX_CONCURRENCY, GH_CLI_TIMEOUT_MS, GIT_PUSH_MAX_OUTPUT_BYTES,
    GIT_PUSH_PREVIEW_MAX_COMMITS, GIT_PUSH_TIMEOUT_MS, GitHubCliProvider,
    MAX_PULL_REQUESTS_PER_THREAD, PR_CACHE_MAX_ENTRIES, PR_CACHE_TTL_MS, PullRequestProvider,
    PullRequestService,
};
pub use redaction::{
    REDACTED_MARKER, is_sensitive_key, redact_absolute_paths, redact_secrets,
    redact_secrets_with_values,
};
pub use runtime::{
    AgentRuntime, CatalogCachePolicy, DEFAULT_CATALOG_TTL, DEFAULT_HISTORY_QUOTA_BYTES,
    DEFAULT_WARNING_THRESHOLD_PERCENT, DefaultProviderInstanceResolver, HISTORY_QUOTA_ENV_VAR,
    INTERRUPT_DEADLINE, MAX_CATALOG_WORKSPACES_PER_PROVIDER, RUNTIME_SHUTDOWN_DEADLINE,
    RuntimeOptions, RuntimeServices, RuntimeServicesOptions, SUBSCRIPTION_BUFFER_CAPACITY,
    ShutdownOutcome, StorageQuotaConfig, StorageQuotaLevel, StorageQuotaStatus, ThreadSubscription,
};
pub use storage::{
    AUTO_THREAD_TITLE_MAX_CHARS, HISTORY_PAGE_MAX_BYTES, HISTORY_PAGE_MAX_TURNS, HistoryPagePolicy,
    INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_BY_RESTART_REASON,
    INTERRUPTED_UNSTARTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
    MAX_THREAD_TITLE_CHARS, SEARCH_CANDIDATE_LIMIT, SEARCH_FTS_MIN_CHARS, SEARCH_MAX_QUERY_CHARS,
    SEARCH_MAX_RESULTS, SEARCH_SHORT_SCAN_LIMIT, SEARCH_SNIPPET_MAX_CHARS, SearchPolicy,
    ThreadSearchHit, ThreadSearchMatchKind, ThreadSearchMode, ThreadSearchQuery,
    ThreadSearchResponse,
};
pub use support::fs_atomic;
pub use support::time::{format_utc_compact_timestamp, format_utc_iso8601_timestamp};
pub use terminal::{
    MAX_ACTIVE_TERMINALS_GLOBAL, MAX_TERMINAL_SHELL_CHARS, MAX_TERMINALS_PER_WORKSPACE,
    ScrollbackBuffer, TERMINAL_DEFAULT_COLS, TERMINAL_DEFAULT_ROWS, TERMINAL_MAX_WRITE_BYTES,
    TERMINAL_MICRO_BATCH_WINDOW_MS, TERMINAL_MIN_COLS, TERMINAL_MIN_ROWS,
    TERMINAL_SCROLLBACK_MAX_BYTES, TERMINAL_SCROLLBACK_MAX_LINES, TERMINAL_SHELL_ENV_VAR,
    TERMINAL_STOP_GRACE_MS, TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES, TerminalManager, TerminalPolicy,
    TerminalSubscription, is_valid_terminal_shell, normalize_terminal_shell_input,
    resolve_terminal_shell, resolve_terminal_shell_with, strip_outer_quotes,
};
pub use turn::{
    MAX_STRUCTURED_ITEM_BYTES, MAX_TOOL_OUTPUT_BYTES,
    SNAPSHOT_PREVIEW_BYTES_LIMIT as MAX_SNAPSHOT_PREVIEW_BYTES, STREAM_BATCH_INTERVAL,
    STREAM_CHECKPOINT_INTERVAL, StreamingConfig, truncate_utf8_head_str as truncate_utf8_head,
};
pub use workspace::roots as workspace_roots;
pub use workspace::{
    DEFAULT_WORKTREES_DIR_NAME, ExecutionRoot, InMemoryWorkspaceRoots,
    MAX_MANAGED_WORKTREES_GLOBAL, MAX_MANAGED_WORKTREES_PER_WORKSPACE, MAX_PREVIOUS_WORKTREE_DIRS,
    MAX_WORKTREE_DIRECTORY_CHARS, ManagedWorktreeRootsProvider, ResolvedExecutionRoot,
    StaticManagedWorktreeRoots, VerifiedLinkedWorktree, WORKTREE_CREATE_TIMEOUT_SECS,
    WorkspaceRootResolver, WorkspaceRoots, default_worktrees_directory,
    extract_managed_worktree_parts, is_managed_worktree_layout, is_valid_worktrees_directory,
    managed_worktree_roots_union, normalize_and_validate_worktrees_directory,
    normalize_identity_key, verify_linked_git_worktree,
};
pub use workspace_files::{
    MAX_WATCHED_DIRS, WORKSPACE_DIR_MAX_ENTRIES, WORKSPACE_EDIT_MAX_BYTES,
    WORKSPACE_INDEX_MAX_CACHED_WORKSPACES, WORKSPACE_INDEX_MAX_ENTRIES, WORKSPACE_INDEX_TTL,
    WORKSPACE_PREVIEW_MAX_BYTES, WORKSPACE_PREVIEW_TRUNCATED_TEXT_BYTES,
    WORKSPACE_SEARCH_DEFAULT_LIMIT, WORKSPACE_SEARCH_MAX_LIMIT, WorkspaceFilesService,
};
pub use worktrees::{
    ManagedWorktreeService, NoopUnsavedBuffersProvider, WorktreePolicy, WorktreeRemovalGate,
    WorktreeUnsavedBuffersProvider,
};
