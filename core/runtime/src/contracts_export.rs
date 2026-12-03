//! Deterministic TypeScript contract and constant exporter for `pamu-agent-runtime`.
//! Calls `TS::export` per type into `packages/contracts/runtime.ts` and `packages/contracts/host.ts`
//! (never `export_all`) and generates `packages/contracts/constants.ts` from Rust single sources
//! so cross-crate workspace test runs never truncate sibling contract files.

use std::{
    collections::BTreeSet,
    fmt::Write as _,
    fs,
    path::{Path, PathBuf},
};

use ts_rs::{Config, TS};

use crate::{
    AUTO_THREAD_TITLE_MAX_CHARS, AUTO_UPDATE_STARTUP_DELAY_MS, CHECKPOINT_BASELINE_TIMEOUT_MS,
    CHECKPOINT_DIFF_MAX_BYTES, CHECKPOINT_DIFF_TRUNCATED_MARKER, CHECKPOINT_GIT_OP_TIMEOUT_MS,
    DEFAULT_HISTORY_QUOTA_BYTES, DEFAULT_RELEASES_PAGE_URL, DEFAULT_WARNING_THRESHOLD_PERCENT,
    DIAGNOSTIC_BUNDLE_MAX_BYTES, DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES, ExecutionRoot,
    HISTORY_PAGE_MAX_BYTES, HISTORY_PAGE_MAX_TURNS, INTERRUPTED_BY_EXIT_REASON,
    INTERRUPTED_BY_RESTART_REASON, INTERRUPTED_UNSTARTED_BY_EXIT_REASON,
    INTERRUPTED_UNSTARTED_BY_RESTART_REASON, MAX_ACTIVE_TERMINALS_GLOBAL,
    MAX_CAPTURE_INDEXES_PER_REPO, MAX_CHECKPOINT_FILES_SUMMARY, MAX_CHECKPOINTS_PER_THREAD,
    MAX_MANAGED_WORKTREES_GLOBAL, MAX_MANAGED_WORKTREES_PER_WORKSPACE, MAX_PREVIOUS_WORKTREE_DIRS,
    MAX_STAGING_CONCURRENCY_PER_SCOPE, MAX_TERMINAL_SHELL_CHARS, MAX_TERMINALS_PER_WORKSPACE,
    MAX_THREAD_TITLE_CHARS, MAX_TURN_ATTACHMENTS, MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
    MAX_UNSAVED_EXIT_BUFFERS, MAX_WATCHED_DIRS, MAX_WORKTREE_DIRECTORY_CHARS,
    OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES, SEARCH_FTS_MIN_CHARS, SEARCH_MAX_QUERY_CHARS,
    SEARCH_MAX_RESULTS, SEARCH_SNIPPET_MAX_CHARS, TERMINAL_DEFAULT_COLS, TERMINAL_DEFAULT_ROWS,
    TERMINAL_MAX_WRITE_BYTES, TERMINAL_MIN_COLS, TERMINAL_MIN_ROWS, TERMINAL_SCROLLBACK_MAX_BYTES,
    TERMINAL_SCROLLBACK_MAX_LINES, TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES,
    WORKSPACE_DIR_MAX_ENTRIES, WORKSPACE_EDIT_MAX_BYTES, WORKSPACE_PREVIEW_MAX_BYTES,
    WORKTREE_CREATE_TIMEOUT_SECS,
    attachments::{StageAttachmentInput, StagedAttachment},
    checkpoints::{
        ActiveCheckpointRestoreSummary, CheckpointDiffMode, CheckpointDiffRequest,
        CheckpointDiffResult, CheckpointFileChangeKind, CheckpointFileSummary,
        CheckpointRestoreBlockedReason, CheckpointRestoreFileClassification,
        CheckpointRestoreFileReason, CheckpointRestorePreview, CheckpointRestorePreviewFile,
        CheckpointRestoreScope, CheckpointRestoreTxStatus, CheckpointStatus,
        InterruptedCheckpointRestore, PreviewCheckpointRestoreRequest, RestoreCheckpointRequest,
        RestoreCheckpointResult, RollbackInterruptedRestoreResult, TurnCheckpointSummary,
    },
    diagnostics_bundle::{
        DiagnosticBundleExportResult, DiagnosticBundleFileEntry, DiagnosticBundleFileExcerpt,
        DiagnosticBundlePreview, DiagnosticBundleRedactionSummary, DiagnosticBundleTimeRange,
    },
    export::{ExportedThreadContent, ThreadExportFormat, ThreadExportResult},
    git::{
        GitBranchListResult, GitBranchMutationKind, GitBranchMutationResult, GitChangeEntry,
        GitChangeKind, GitChangedEvent, GitCommitRequest, GitCommitResult, GitDiffResult,
        GitDiffScope, GitLocalBranch, GitOperationInProgress, GitStatusSnapshot, GitStatusSummary,
        GitUnavailableReason,
    },
    host_contracts::updater::{
        DesktopUpdateDownloadProgress, DesktopUpdateErrorContext, DesktopUpdateInstallOutcome,
        DesktopUpdatePackagingKind, DesktopUpdateState, DesktopUpdateStatus,
    },
    host_contracts::{
        ANTIGRAVITY_AUTH_EVENT, AntigravityAuthEventPayload, AntigravityLoginStartResult,
        BuiltinDriver, CURRENT_SETTINGS_VERSION, CommandFailureCode, CommandFailureEnvelope,
        DesktopSettings, DesktopSettingsPatch, EXIT_PROMPT_EVENT, EXIT_SETTLING_EVENT,
        GIT_CHANGED_EVENT, HOST_CONTRACTS_FILE, HostInfo, HostPlatform, InstallAction, InstallPlan,
        InstallSourceKind, InstallStage, InstallTaskHandle, InstallTaskSummary, InstallerSnapshot,
        LanguagePreference, MENU_ACTION_EVENT, ManagedWorktreeRootsInfo, ManualUpdateGuidance,
        MenuAction, PROVIDER_AUTH_CHANGED_EVENT, PROVIDER_INSTALL_PROGRESS_EVENT,
        ProviderAuthChangedEvent, ProviderDefaultsPatch, ProviderInstallProgressEvent,
        ProviderPathPatch, RecommendedInstallAction, STORAGE_QUOTA_EVENT, ThemePreference,
        UPDATER_STATE_EVENT, UiFailure, WORKSPACE_DIRS_CHANGED_EVENT,
        WORKTREE_CREATION_PROGRESS_EVENT, WindowState,
    },
    model::{
        ActiveTurnSummary, ArchivedThreadSort, ArchivedThreadsQuery, BatchDeleteThreadsResult,
        BatchThreadDeletePreview, CONTRACTS_FILE, CreateThread, DeleteThreadResult,
        HistoryPageDirection, MAX_PROVIDER_INSTANCES, PendingInteractionKind,
        PendingInteractionSummary, ReconciledTurn, RuntimeExitSummary, StreamMessage, Thread,
        ThreadChange, ThreadDeletePreview, ThreadEvent, ThreadExecutionSettingsPatch,
        ThreadHistoryPage, ThreadSnapshot, Turn, TurnItem, TurnItemDeltaField, TurnItemDetail,
        TurnQueueSummary, UnsavedFileBufferSummary, Workspace,
    },
    runtime::{StorageQuotaLevel, StorageQuotaStatus},
    storage::{
        ThreadSearchHit, ThreadSearchMatchKind, ThreadSearchMode, ThreadSearchQuery,
        ThreadSearchResponse,
    },
    terminal::{
        CreateTerminalInput, TerminalSessionInfo, TerminalShellInfo, TerminalShellSource,
        TerminalSnapshot, TerminalStatus, TerminalStreamEvent,
    },
    workspace_files::{
        WorkspaceDirectoriesChangedEvent, WorkspaceDirectoryEntry, WorkspaceDirectoryListing,
        WorkspaceFileConflictDiskContent, WorkspaceFileEntry, WorkspaceFilePathChangeReason,
        WorkspaceFilePreview, WorkspaceFileSearchResponse, WorkspaceFileWriteResult,
        WorkspaceLineEnding, WorkspaceReferenceIssue, WorkspaceReferenceValidation,
        WriteWorkspaceFileRequest,
    },
    worktrees::{
        ActiveWorktreeCreationSummary, CreateManagedWorktreeRequest, CreateManagedWorktreeResult,
        DeleteThreadOptions, ExclusiveWorktreeDeletePreview, ManagedWorktreeHealth,
        ManagedWorktreeInfo, ManagedWorktreeListResult, ManagedWorktreeThreadRef,
        PruneManagedWorktreesResult, RebuildThreadWorktreeResult, RemoveManagedWorktreeRequest,
        RemoveManagedWorktreeResult, RemoveManagedWorktreeStatus, ThreadWorktreeStrategy,
        WorktreeCreationPhase, WorktreeCreationProgressEvent, WorktreeCreationRecord,
        WorktreeDirtySummary, WorktreeRemovalBlocker, WorktreeRemovalBlockerKind,
        WorktreeStartHead, WorktreeStartRefsResult,
    },
};

const CONSTANTS_FILE: &str = "constants.ts";

/// Collects all `.rs` source files recursively under `dir`.
fn collect_rust_sources(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_rust_sources(&path, out);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

/// Counts occurrences of `pattern` across all `.rs` files in `src_dir` excluding `contracts_export.rs`.
fn count_ts_annotations(src_dir: &Path, pattern: &str) -> usize {
    let mut files = Vec::new();
    collect_rust_sources(src_dir, &mut files);
    files
        .into_iter()
        .filter(|path| path.file_name().and_then(|n| n.to_str()) != Some("contracts_export.rs"))
        .map(|path| {
            fs::read_to_string(path)
                .unwrap_or_default()
                .matches(pattern)
                .count()
        })
        .sum()
}

/// Formats one numeric TypeScript `export const` declaration.
fn push_number_const(out: &mut String, name: &str, value: impl std::fmt::Display) {
    writeln!(out, "export const {name} = {value};").expect("write number constant");
}

/// Formats one JSON-escaped string TypeScript `export const` declaration.
fn push_string_const(out: &mut String, name: &str, value: &str) {
    let encoded = serde_json::to_string(value).expect("encode string constant");
    writeln!(out, "export const {name} = {encoded};").expect("write string constant");
}

/// Renders `packages/contracts/constants.ts` from Rust single-source capacity bounds,
/// interruption reasons, and IPC event channel names.
fn render_constants_ts() -> String {
    let mut out = String::from(
        "// This file was generated from Rust single-source constants. Do not edit this file manually.\n\n",
    );
    push_settings_bounds(&mut out);
    push_history_storage_bounds(&mut out);
    push_attachment_staging_bounds(&mut out);
    push_terminal_bounds(&mut out);
    push_workspace_file_bounds(&mut out);
    push_worktree_bounds(&mut out);
    push_checkpoint_bounds(&mut out);
    push_diagnostic_exit_updater_bounds(&mut out);
    push_interruption_reasons(&mut out);
    push_event_channels(&mut out);
    push_command_failure_codes(&mut out);
    out
}

/// Appends the desktop settings version and provider instance capacity bounds.
fn push_settings_bounds(out: &mut String) {
    push_number_const(out, "CURRENT_SETTINGS_VERSION", CURRENT_SETTINGS_VERSION);
    push_number_const(out, "MAX_PROVIDER_INSTANCES", MAX_PROVIDER_INSTANCES);
}

/// Appends the thread title, history paging, search, and storage quota bounds.
fn push_history_storage_bounds(out: &mut String) {
    push_number_const(out, "MAX_THREAD_TITLE_CHARS", MAX_THREAD_TITLE_CHARS);
    push_number_const(
        out,
        "AUTO_THREAD_TITLE_MAX_CHARS",
        AUTO_THREAD_TITLE_MAX_CHARS,
    );
    push_number_const(out, "HISTORY_PAGE_MAX_TURNS", HISTORY_PAGE_MAX_TURNS);
    push_number_const(out, "HISTORY_PAGE_MAX_BYTES", HISTORY_PAGE_MAX_BYTES);
    push_number_const(out, "SEARCH_MAX_QUERY_CHARS", SEARCH_MAX_QUERY_CHARS);
    push_number_const(out, "SEARCH_FTS_MIN_CHARS", SEARCH_FTS_MIN_CHARS);
    push_number_const(out, "SEARCH_MAX_RESULTS", SEARCH_MAX_RESULTS);
    push_number_const(out, "SEARCH_SNIPPET_MAX_CHARS", SEARCH_SNIPPET_MAX_CHARS);
    push_number_const(
        out,
        "DEFAULT_HISTORY_QUOTA_BYTES",
        DEFAULT_HISTORY_QUOTA_BYTES,
    );
    push_number_const(
        out,
        "DEFAULT_WARNING_THRESHOLD_PERCENT",
        DEFAULT_WARNING_THRESHOLD_PERCENT,
    );
}

/// Appends the turn attachment staging capacity bounds.
fn push_attachment_staging_bounds(out: &mut String) {
    push_number_const(out, "MAX_TURN_ATTACHMENTS", MAX_TURN_ATTACHMENTS);
    push_number_const(
        out,
        "MAX_TURN_ATTACHMENTS_TOTAL_BYTES",
        MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
    );
    push_number_const(
        out,
        "OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES",
        OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES,
    );
    push_number_const(
        out,
        "MAX_STAGING_CONCURRENCY_PER_SCOPE",
        MAX_STAGING_CONCURRENCY_PER_SCOPE,
    );
}

/// Appends the integrated terminal capacity, sizing, and backpressure bounds.
fn push_terminal_bounds(out: &mut String) {
    push_number_const(
        out,
        "MAX_TERMINALS_PER_WORKSPACE",
        MAX_TERMINALS_PER_WORKSPACE,
    );
    push_number_const(
        out,
        "MAX_ACTIVE_TERMINALS_GLOBAL",
        MAX_ACTIVE_TERMINALS_GLOBAL,
    );
    push_number_const(
        out,
        "TERMINAL_SCROLLBACK_MAX_LINES",
        TERMINAL_SCROLLBACK_MAX_LINES,
    );
    push_number_const(
        out,
        "TERMINAL_SCROLLBACK_MAX_BYTES",
        TERMINAL_SCROLLBACK_MAX_BYTES,
    );
    push_number_const(
        out,
        "TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES",
        TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES,
    );
    push_number_const(out, "TERMINAL_MAX_WRITE_BYTES", TERMINAL_MAX_WRITE_BYTES);
    push_number_const(out, "MAX_TERMINAL_SHELL_CHARS", MAX_TERMINAL_SHELL_CHARS);
    push_number_const(out, "TERMINAL_DEFAULT_COLS", TERMINAL_DEFAULT_COLS);
    push_number_const(out, "TERMINAL_DEFAULT_ROWS", TERMINAL_DEFAULT_ROWS);
    push_number_const(out, "TERMINAL_MIN_COLS", TERMINAL_MIN_COLS);
    push_number_const(out, "TERMINAL_MIN_ROWS", TERMINAL_MIN_ROWS);
}

/// Appends the workspace file browsing, watching, preview, and edit bounds.
fn push_workspace_file_bounds(out: &mut String) {
    push_number_const(out, "WORKSPACE_DIR_MAX_ENTRIES", WORKSPACE_DIR_MAX_ENTRIES);
    push_number_const(
        out,
        "WORKSPACE_PREVIEW_MAX_BYTES",
        WORKSPACE_PREVIEW_MAX_BYTES,
    );
    push_number_const(out, "WORKSPACE_EDIT_MAX_BYTES", WORKSPACE_EDIT_MAX_BYTES);
    push_number_const(out, "MAX_WATCHED_DIRS", MAX_WATCHED_DIRS);
}

/// Appends the ADR 0011 managed worktree capacity, timeout, and settings history bounds.
fn push_worktree_bounds(out: &mut String) {
    push_number_const(
        out,
        "MAX_MANAGED_WORKTREES_PER_WORKSPACE",
        MAX_MANAGED_WORKTREES_PER_WORKSPACE,
    );
    push_number_const(
        out,
        "MAX_MANAGED_WORKTREES_GLOBAL",
        MAX_MANAGED_WORKTREES_GLOBAL,
    );
    push_number_const(
        out,
        "WORKTREE_CREATE_TIMEOUT_SECS",
        WORKTREE_CREATE_TIMEOUT_SECS,
    );
    push_number_const(
        out,
        "MAX_PREVIOUS_WORKTREE_DIRS",
        MAX_PREVIOUS_WORKTREE_DIRS,
    );
    push_number_const(
        out,
        "MAX_WORKTREE_DIRECTORY_CHARS",
        MAX_WORKTREE_DIRECTORY_CHARS,
    );
}

/// Appends the ADR 0012 workspace checkpoint timeout, retention, summary, and diff truncation bounds.
fn push_checkpoint_bounds(out: &mut String) {
    push_number_const(
        out,
        "CHECKPOINT_BASELINE_TIMEOUT_MS",
        CHECKPOINT_BASELINE_TIMEOUT_MS,
    );
    push_number_const(
        out,
        "CHECKPOINT_GIT_OP_TIMEOUT_MS",
        CHECKPOINT_GIT_OP_TIMEOUT_MS,
    );
    push_number_const(
        out,
        "MAX_CHECKPOINTS_PER_THREAD",
        MAX_CHECKPOINTS_PER_THREAD,
    );
    push_number_const(
        out,
        "MAX_CAPTURE_INDEXES_PER_REPO",
        MAX_CAPTURE_INDEXES_PER_REPO,
    );
    push_number_const(
        out,
        "MAX_CHECKPOINT_FILES_SUMMARY",
        MAX_CHECKPOINT_FILES_SUMMARY,
    );
    push_number_const(out, "CHECKPOINT_DIFF_MAX_BYTES", CHECKPOINT_DIFF_MAX_BYTES);
    push_string_const(
        out,
        "CHECKPOINT_DIFF_TRUNCATED_MARKER",
        CHECKPOINT_DIFF_TRUNCATED_MARKER,
    );
}

/// Appends the diagnostic bundle, exit buffer, and auto-updater bounds and defaults.
fn push_diagnostic_exit_updater_bounds(out: &mut String) {
    push_number_const(
        out,
        "DIAGNOSTIC_BUNDLE_MAX_BYTES",
        DIAGNOSTIC_BUNDLE_MAX_BYTES,
    );
    push_number_const(
        out,
        "DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES",
        DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES,
    );
    push_number_const(out, "MAX_UNSAVED_EXIT_BUFFERS", MAX_UNSAVED_EXIT_BUFFERS);
    push_number_const(
        out,
        "AUTO_UPDATE_STARTUP_DELAY_MS",
        AUTO_UPDATE_STARTUP_DELAY_MS,
    );
    push_string_const(out, "DEFAULT_RELEASES_PAGE_URL", DEFAULT_RELEASES_PAGE_URL);
}

/// Appends the Rust-persisted turn interruption reasons matched by the recovery UI.
fn push_interruption_reasons(out: &mut String) {
    push_string_const(
        out,
        "INTERRUPTED_BY_RESTART_REASON",
        INTERRUPTED_BY_RESTART_REASON,
    );
    push_string_const(
        out,
        "INTERRUPTED_UNSTARTED_BY_RESTART_REASON",
        INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
    );
    push_string_const(
        out,
        "INTERRUPTED_BY_EXIT_REASON",
        INTERRUPTED_BY_EXIT_REASON,
    );
    push_string_const(
        out,
        "INTERRUPTED_UNSTARTED_BY_EXIT_REASON",
        INTERRUPTED_UNSTARTED_BY_EXIT_REASON,
    );
}

/// Appends the desktop Tauri IPC event channel names (`pamu://*`).
fn push_event_channels(out: &mut String) {
    push_string_const(out, "ANTIGRAVITY_AUTH_EVENT", ANTIGRAVITY_AUTH_EVENT);
    push_string_const(out, "EXIT_PROMPT_EVENT", EXIT_PROMPT_EVENT);
    push_string_const(out, "EXIT_SETTLING_EVENT", EXIT_SETTLING_EVENT);
    push_string_const(out, "GIT_CHANGED_EVENT", GIT_CHANGED_EVENT);
    push_string_const(out, "MENU_ACTION_EVENT", MENU_ACTION_EVENT);
    push_string_const(
        out,
        "PROVIDER_AUTH_CHANGED_EVENT",
        PROVIDER_AUTH_CHANGED_EVENT,
    );
    push_string_const(
        out,
        "PROVIDER_INSTALL_PROGRESS_EVENT",
        PROVIDER_INSTALL_PROGRESS_EVENT,
    );
    push_string_const(out, "STORAGE_QUOTA_EVENT", STORAGE_QUOTA_EVENT);
    push_string_const(out, "UPDATER_STATE_EVENT", UPDATER_STATE_EVENT);
    push_string_const(
        out,
        "WORKSPACE_DIRS_CHANGED_EVENT",
        WORKSPACE_DIRS_CHANGED_EVENT,
    );
    push_string_const(
        out,
        "WORKTREE_CREATION_PROGRESS_EVENT",
        WORKTREE_CREATION_PROGRESS_EVENT,
    );
}

/// Appends the exhaustive machine-readable IPC command failure codes for runtime envelope validation.
fn push_command_failure_codes(out: &mut String) {
    writeln!(out, "export const COMMAND_FAILURE_CODES = [")
        .expect("write COMMAND_FAILURE_CODES header");
    for code in CommandFailureCode::ALL {
        let encoded = serde_json::to_string(code.as_str()).expect("encode failure code");
        writeln!(out, "  {encoded},").expect("write failure code element");
    }
    writeln!(out, "] as const;").expect("write COMMAND_FAILURE_CODES footer");
}

/// Exports every listed type through `cfg` into its output directory and returns the exported TS names.
macro_rules! export_types {
    ($cfg:expr, $($ty:ty),+ $(,)?) => {{
        let mut exported_names = BTreeSet::new();
        $(
            <$ty>::export($cfg).expect(concat!("export ", stringify!($ty)));
            assert!(
                exported_names.insert(<$ty>::name($cfg)),
                "duplicate TS export name: {}",
                <$ty>::name($cfg)
            );
        )+
        exported_names
    }};
}

/// Exports all runtime DTOs into `runtime.ts` and returns their TS names.
fn export_runtime_types(cfg: &Config) -> BTreeSet<String> {
    export_types![
        &cfg,
        ActiveCheckpointRestoreSummary,
        ActiveTurnSummary,
        ActiveWorktreeCreationSummary,
        ArchivedThreadSort,
        ArchivedThreadsQuery,
        BatchDeleteThreadsResult,
        BatchThreadDeletePreview,
        CheckpointDiffMode,
        CheckpointDiffRequest,
        CheckpointDiffResult,
        CheckpointFileChangeKind,
        CheckpointFileSummary,
        CheckpointRestoreBlockedReason,
        CheckpointRestoreFileClassification,
        CheckpointRestoreFileReason,
        CheckpointRestorePreview,
        CheckpointRestorePreviewFile,
        CheckpointRestoreScope,
        CheckpointRestoreTxStatus,
        CheckpointStatus,
        CreateManagedWorktreeRequest,
        CreateManagedWorktreeResult,
        CreateTerminalInput,
        CreateThread,
        DeleteThreadOptions,
        DeleteThreadResult,
        DesktopUpdateDownloadProgress,
        DesktopUpdateErrorContext,
        DesktopUpdateInstallOutcome,
        DesktopUpdatePackagingKind,
        DesktopUpdateState,
        DesktopUpdateStatus,
        DiagnosticBundleExportResult,
        DiagnosticBundleFileEntry,
        DiagnosticBundleFileExcerpt,
        DiagnosticBundlePreview,
        DiagnosticBundleRedactionSummary,
        DiagnosticBundleTimeRange,
        ExclusiveWorktreeDeletePreview,
        ExecutionRoot,
        ExportedThreadContent,
        GitBranchListResult,
        GitBranchMutationKind,
        GitBranchMutationResult,
        GitChangeEntry,
        GitChangeKind,
        GitChangedEvent,
        GitCommitRequest,
        GitCommitResult,
        GitDiffResult,
        GitDiffScope,
        GitLocalBranch,
        GitOperationInProgress,
        GitStatusSnapshot,
        GitStatusSummary,
        GitUnavailableReason,
        HistoryPageDirection,
        InterruptedCheckpointRestore,
        ManagedWorktreeHealth,
        ManagedWorktreeInfo,
        ManagedWorktreeListResult,
        ManagedWorktreeThreadRef,
        PendingInteractionKind,
        PendingInteractionSummary,
        PreviewCheckpointRestoreRequest,
        PruneManagedWorktreesResult,
        RebuildThreadWorktreeResult,
        ReconciledTurn,
        RemoveManagedWorktreeRequest,
        RemoveManagedWorktreeResult,
        RemoveManagedWorktreeStatus,
        RestoreCheckpointRequest,
        RestoreCheckpointResult,
        RollbackInterruptedRestoreResult,
        RuntimeExitSummary,
        StageAttachmentInput,
        StagedAttachment,
        StorageQuotaLevel,
        StorageQuotaStatus,
        StreamMessage,
        TerminalSessionInfo,
        TerminalShellInfo,
        TerminalShellSource,
        TerminalSnapshot,
        TerminalStatus,
        TerminalStreamEvent,
        Thread,
        ThreadChange,
        ThreadDeletePreview,
        ThreadEvent,
        ThreadExecutionSettingsPatch,
        ThreadExportFormat,
        ThreadExportResult,
        ThreadHistoryPage,
        ThreadSearchHit,
        ThreadSearchMatchKind,
        ThreadSearchMode,
        ThreadSearchQuery,
        ThreadSearchResponse,
        ThreadSnapshot,
        ThreadWorktreeStrategy,
        Turn,
        TurnCheckpointSummary,
        TurnItem,
        TurnItemDeltaField,
        TurnItemDetail,
        TurnQueueSummary,
        UnsavedFileBufferSummary,
        Workspace,
        WorkspaceDirectoriesChangedEvent,
        WorkspaceDirectoryEntry,
        WorkspaceDirectoryListing,
        WorkspaceFileConflictDiskContent,
        WorkspaceFileEntry,
        WorkspaceFilePathChangeReason,
        WorkspaceFilePreview,
        WorkspaceFileSearchResponse,
        WorkspaceFileWriteResult,
        WorkspaceLineEnding,
        WorkspaceReferenceIssue,
        WorkspaceReferenceValidation,
        WorktreeCreationPhase,
        WorktreeCreationProgressEvent,
        WorktreeCreationRecord,
        WorktreeDirtySummary,
        WorktreeRemovalBlocker,
        WorktreeRemovalBlockerKind,
        WorktreeStartHead,
        WorktreeStartRefsResult,
        WriteWorkspaceFileRequest,
    ]
}

/// Exports all desktop host DTOs into `host.ts` and returns their TS names.
fn export_host_types(cfg: &Config) -> BTreeSet<String> {
    export_types![
        &cfg,
        AntigravityAuthEventPayload,
        AntigravityLoginStartResult,
        BuiltinDriver,
        CommandFailureCode,
        CommandFailureEnvelope,
        DesktopSettings,
        DesktopSettingsPatch,
        HostInfo,
        HostPlatform,
        InstallAction,
        InstallPlan,
        InstallSourceKind,
        InstallStage,
        InstallTaskHandle,
        InstallTaskSummary,
        InstallerSnapshot,
        LanguagePreference,
        ManagedWorktreeRootsInfo,
        ManualUpdateGuidance,
        MenuAction,
        ProviderAuthChangedEvent,
        ProviderDefaultsPatch,
        ProviderInstallProgressEvent,
        ProviderPathPatch,
        RecommendedInstallAction,
        ThemePreference,
        UiFailure,
        WindowState,
    ]
}

/// Collects the names of every type exported by the generated `provider.ts` shared contract.
fn provider_exported_type_names(out_dir: &Path) -> Vec<String> {
    let provider_ts =
        fs::read_to_string(out_dir.join("provider.ts")).expect("read generated provider.ts");
    provider_ts
        .lines()
        .filter_map(|line| {
            line.strip_prefix("export type ")
                .or_else(|| line.strip_prefix("export interface "))
        })
        .filter_map(|rest| rest.split([' ', '=']).next())
        .map(str::to_owned)
        .collect()
}

/// Exports all runtime DTOs (`runtime.ts`), desktop host DTOs (`host.ts`), and shared constants
/// (`constants.ts`), then verifies completeness and cross-crate import separation.
#[test]
fn export_bindings() {
    let cfg = Config::from_env();
    let out_dir = cfg.out_dir();
    fs::create_dir_all(out_dir).expect("create contract output directory");
    let runtime_exported = export_runtime_types(&cfg);
    let host_exported = export_host_types(&cfg);
    fs::write(out_dir.join(CONSTANTS_FILE), render_constants_ts())
        .expect("write generated constants.ts");

    // Completeness: every annotated type is registered and present in its output file.
    let src_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    assert_eq!(
        runtime_exported.len(),
        count_ts_annotations(&src_dir, "export_to = CONTRACTS_FILE"),
        "every #[ts(export_to = CONTRACTS_FILE)] type in core/runtime/src must be registered in export_bindings"
    );
    assert_eq!(
        host_exported.len(),
        count_ts_annotations(&src_dir, "export_to = HOST_CONTRACTS_FILE"),
        "every #[ts(export_to = HOST_CONTRACTS_FILE)] type in core/runtime/src must be registered in export_bindings"
    );
    let runtime_ts = fs::read_to_string(out_dir.join(CONTRACTS_FILE)).expect("read runtime.ts");
    let host_ts = fs::read_to_string(out_dir.join(HOST_CONTRACTS_FILE)).expect("read host.ts");
    for (file, ts, names) in [
        ("runtime.ts", &runtime_ts, &runtime_exported),
        ("host.ts", &host_ts, &host_exported),
    ] {
        for name in names {
            assert!(
                ts.contains(&format!("export type {name} =")),
                "missing exported declaration for {name} in {file}"
            );
        }
    }

    // Cross-crate import separation: shared provider types are imported, never re-declared.
    for (file, ts) in [("runtime.ts", &runtime_ts), ("host.ts", &host_ts)] {
        assert!(
            ts.contains("from \"./provider\""),
            "{file} must import shared provider types from ./provider"
        );
    }
    let provider_names = provider_exported_type_names(out_dir);
    assert!(
        !provider_names.is_empty(),
        "provider.ts must export shared provider types"
    );
    for (file, ts) in [("runtime.ts", &runtime_ts), ("host.ts", &host_ts)] {
        for name in &provider_names {
            assert!(
                !ts.contains(&format!("export type {name} ="))
                    && !ts.contains(&format!("export type {name}<")),
                "{file} must not re-declare provider type {name}; import it from ./provider"
            );
        }
    }
}

/// Verifies double-option patch DTOs distinguish omitted keys, explicit JSON `null`, and string values.
#[test]
fn double_option_patches_preserve_omitted_vs_null_semantics() {
    let omitted: ThreadExecutionSettingsPatch = serde_json::from_str("{}").unwrap();
    assert_eq!(omitted.permission_mode, None);
    assert_eq!(omitted.model_id, None);
    assert_eq!(omitted.reasoning_effort, None);

    let cleared: ThreadExecutionSettingsPatch =
        serde_json::from_str(r#"{"modelId": null, "reasoningEffort": "high"}"#).unwrap();
    assert_eq!(cleared.model_id, Some(None));
    assert_eq!(cleared.reasoning_effort, Some(Some("high".to_string())));

    let settings_omitted: DesktopSettingsPatch = serde_json::from_str("{}").unwrap();
    assert_eq!(settings_omitted.terminal_shell, None);

    let settings_cleared: DesktopSettingsPatch =
        serde_json::from_str(r#"{"terminalShell": null}"#).unwrap();
    assert_eq!(settings_cleared.terminal_shell, Some(None));

    let defaults_cleared: ProviderDefaultsPatch =
        serde_json::from_str(r#"{"provider": "codex", "lastModelId": null}"#).unwrap();
    assert_eq!(defaults_cleared.last_model_id, Some(None));
    assert_eq!(defaults_cleared.last_reasoning_effort, None);
}

/// Verifies wire JSON serialization format for desktop host enums and tagged events.
#[test]
fn host_contract_wire_formats_match_frontend_protocol() {
    assert_eq!(
        serde_json::to_string(&HostPlatform::Macos).unwrap(),
        r#""macos""#
    );
    assert_eq!(
        serde_json::to_string(&MenuAction::OpenSettings).unwrap(),
        r#""open-settings""#
    );
    assert_eq!(
        serde_json::to_string(&UiFailure::UnhandledRejection).unwrap(),
        r#""unhandled_rejection""#
    );
    assert_eq!(
        serde_json::to_string(&BuiltinDriver::OpenCode).unwrap(),
        r#""opencode""#
    );

    let auth_event = AntigravityAuthEventPayload::AuthUrl {
        instance_id: "ag-1".into(),
        url: "https://accounts.google.com/o/oauth2/auth".into(),
    };
    let value = serde_json::to_value(&auth_event).unwrap();
    assert_eq!(value["type"], "authUrl");
    assert_eq!(value["instanceId"], "ag-1");
    assert_eq!(value["url"], "https://accounts.google.com/o/oauth2/auth");

    // Verify CommandFailureCode::ALL matches serde snake_case serialization without duplicates.
    let mut seen_codes = BTreeSet::new();
    for code in CommandFailureCode::ALL {
        let wire = serde_json::to_value(code).unwrap();
        assert_eq!(wire.as_str(), Some(code.as_str()));
        assert!(
            seen_codes.insert(code.as_str()),
            "duplicate CommandFailureCode wire value: {}",
            code.as_str()
        );
    }

    let envelope = CommandFailureEnvelope {
        code: CommandFailureCode::GitWriteLeaseBusy,
        error_id: "550e8400-e29b-41d4-a716-446655440000".into(),
        message: "当前工作区有正在执行的 Agent 写入轮次，暂不可执行 Git 写操作".into(),
    };
    let env_json = serde_json::to_value(&envelope).unwrap();
    assert_eq!(env_json["code"], "git_write_lease_busy");
    assert_eq!(env_json["errorId"], "550e8400-e29b-41d4-a716-446655440000");
    assert_eq!(
        env_json["message"],
        "当前工作区有正在执行的 Agent 写入轮次，暂不可执行 Git 写操作"
    );
}
