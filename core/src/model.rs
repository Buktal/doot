use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

// Transitional re-export: contract types now live in pamu-provider-api; switch to direct imports once the protocol work packages migrate.
pub use pamu_provider_api::{
    AcpDistributionKind, AcpInstanceConfig, AcpSourceKind, AntigravityAuthMethod,
    AntigravityInstanceConfig, BUILTIN_DRIVER_KINDS, ClaudeInstanceConfig, CodexInstanceConfig,
    CreateProviderInstanceInput, ExecutionPlan, FailureCategory, FailureDetail, Interaction,
    InteractionOption, InteractionReply, InteractionRequest, MAX_ACP_COMMAND_ARGS,
    MAX_CONFIG_PATH_LEN, MAX_CUSTOM_MODELS_PER_INSTANCE, MAX_DISPLAY_NAME_CHARS,
    MAX_ENV_VAR_NAME_LEN, MAX_ENV_VARS_PER_INSTANCE, MAX_INSTANCE_ID_LEN, MAX_PROVIDER_INSTANCES,
    ModelInfo, OpenCodeInstanceConfig, PermissionMode, PiInstanceConfig, PlanStep, PlanStepStatus,
    ProviderAccentColor, ProviderAuthStatus, ProviderCapabilities, ProviderCatalog,
    ProviderCatalogSnapshot, ProviderDescription, ProviderDiagnosticItem,
    ProviderDiagnosticSeverity, ProviderDriverConfig, ProviderDriverKind, ProviderEnvVarEntry,
    ProviderEnvVarPatch, ProviderFailure, ProviderInstanceConfig, ProviderInstanceResolver,
    ProviderSettings, ProviderStatus, Question, QuestionAnswer, ResolvedProviderInstance,
    ResolvedRuntimeContext, SECRET_REF_PREFIX, SecretFieldPatch, SlashCommandInfo,
    SlashCommandSource, ToolCallStatus, ToolKind, TurnAttachmentDelivery, TurnAttachmentMeta,
    TurnAttachmentSource, TurnInput, TurnStatus, UpdateProviderInstanceInput, WorkspaceReference,
    WorkspaceReferenceKind, compute_config_fingerprint, default_builtin_instances,
    is_valid_env_var_name, is_valid_instance_id, is_valid_secret_ref,
    validate_provider_instance_config,
};

pub use crate::diagnostics_bundle::{
    DiagnosticBundleExportResult, DiagnosticBundleFileEntry, DiagnosticBundleFileExcerpt,
    DiagnosticBundlePreview, DiagnosticBundleRedactionSummary, DiagnosticBundleTimeRange,
};
pub use crate::git::{
    GitBranchListResult, GitBranchMutationKind, GitBranchMutationResult, GitChangeEntry,
    GitChangeKind, GitChangedEvent, GitCommitRequest, GitCommitResult, GitDiffResult, GitDiffScope,
    GitLocalBranch, GitOperationInProgress, GitStatusSnapshot, GitStatusSummary,
    GitUnavailableReason,
};
pub use crate::terminal::{
    CreateTerminalInput, TerminalSessionInfo, TerminalShellInfo, TerminalShellSource,
    TerminalSnapshot, TerminalStatus, TerminalStreamEvent,
};
pub use crate::updater::{
    DesktopUpdateDownloadProgress, DesktopUpdateErrorContext, DesktopUpdateInstallOutcome,
    DesktopUpdatePackagingKind, DesktopUpdateState, DesktopUpdateStatus,
};

// Contract export file name: UI-facing projection types from this crate export into core/bindings/runtime.ts.
pub(crate) const CONTRACTS_FILE: &str = "runtime.ts";

/// Payload sent over `agent_create_thread` to open a new thread in a workspace with optional overrides.
/// Exported to TypeScript as `CreateThreadInput` to match existing renderer callers.
#[derive(Clone, Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "CreateThreadInput", export_to = CONTRACTS_FILE)]
pub struct CreateThread {
    #[ts(type = "string")]
    pub workspace: PathBuf,
    pub provider: ProviderSettings,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub instance_id: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub model_id: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub reasoning_effort: Option<String>,
}

/// Partial execution settings patch for one thread (`apply_on_next_turn`).
/// Uses double-option fields so JSON distinguishes omitted keys from explicit `null` resets.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadExecutionSettingsPatch {
    #[serde(default)]
    #[ts(optional)]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default, with = "crate::host_contracts::double_option")]
    #[ts(optional, type = "string | null")]
    pub model_id: Option<Option<String>>,
    #[serde(default, with = "crate::host_contracts::double_option")]
    #[ts(optional, type = "string | null")]
    pub reasoning_effort: Option<Option<String>>,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct Workspace {
    pub id: Uuid,
    #[ts(type = "string")]
    pub path: PathBuf,
    pub name: String,
    pub available: bool,
    pub is_git_repo: bool,
    pub git_branch: Option<String>,
    #[ts(type = "number")]
    pub last_opened_at: i64,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct Thread {
    pub id: Uuid,
    pub workspace_id: Option<Uuid>,
    #[ts(type = "string")]
    pub workspace: PathBuf,
    pub provider: ProviderSettings,
    pub instance_id: String,
    pub instance_display_name: Option<String>,
    pub instance_accent_color: Option<ProviderAccentColor>,
    #[serde(default)]
    pub instance_deleted: bool,
    pub title: Option<String>,
    pub title_locked: bool,
    pub native_session: Option<String>,
    pub permission_mode: PermissionMode,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
    #[ts(type = "number | null")]
    pub pinned_at: Option<i64>,
    #[ts(type = "number | null")]
    pub archived_at: Option<i64>,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number")]
    pub updated_at: i64,
}

/// Impact summary displayed before permanently deleting a local thread.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadDeletePreview {
    pub thread_id: Uuid,
    pub thread_title: Option<String>,
    pub provider: String,
    #[ts(type = "number")]
    pub local_turn_count: u64,
    pub has_active_turn: bool,
    pub pending_interaction_count: usize,
    pub has_native_session: bool,
    pub is_archived: bool,
}

/// Outcome reported after permanently deleting a local thread and running incremental vacuum.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct DeleteThreadResult {
    pub thread_id: Uuid,
    pub stopped_active_turn: bool,
    pub closed_pending_interactions: usize,
    #[ts(type = "number")]
    pub reclaimed_pages: u64,
}

/// Sort order supported when listing archived threads in Archive Management.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ArchivedThreadSort {
    #[default]
    UpdatedAt,
    CreatedAt,
}

/// Filter and ordering parameters for listing archived threads.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ArchivedThreadsQuery {
    pub workspace_id: Option<Uuid>,
    pub query: Option<String>,
    #[serde(default)]
    pub sort: ArchivedThreadSort,
}

/// Aggregated impact summary displayed before permanently deleting a batch of threads.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct BatchThreadDeletePreview {
    pub thread_count: usize,
    #[ts(type = "number")]
    pub total_local_turn_count: u64,
    pub native_session_count: usize,
    pub active_turn_count: usize,
    pub pending_interaction_count: usize,
}

/// Outcome reported after batch-deleting archived threads and reclaiming freed SQLite pages.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct BatchDeleteThreadsResult {
    pub deleted_thread_ids: Vec<Uuid>,
    pub skipped_thread_ids: Vec<Uuid>,
    #[ts(type = "number")]
    pub reclaimed_pages: u64,
}

/// Ordered execution item within a turn.
/// For completed tool and reasoning items inside `ThreadSnapshot`, large text fields are capped
/// to compact previews (`<= 4 KiB`) and `has_more_detail` signals on-demand IPC loading.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum TurnItem {
    AssistantText {
        id: String,
        text: String,
        #[ts(type = "number")]
        created_at: i64,
    },
    Reasoning {
        id: String,
        text: String,
        truncated: bool,
        has_more_detail: bool,
        #[ts(type = "number")]
        created_at: i64,
        #[ts(type = "number | null")]
        completed_at: Option<i64>,
    },
    ToolCall {
        id: String,
        call_id: String,
        tool_kind: ToolKind,
        tool_name: String,
        title: String,
        status: ToolCallStatus,
        command: Option<String>,
        input: Option<String>,
        input_truncated: bool,
        output: Option<String>,
        output_truncated: bool,
        result: Option<String>,
        result_truncated: bool,
        exit_code: Option<i32>,
        error: Option<String>,
        has_more_detail: bool,
        #[ts(type = "number")]
        started_at: i64,
        #[ts(type = "number | null")]
        completed_at: Option<i64>,
    },
    PlanUpdate {
        id: String,
        explanation: Option<String>,
        steps: Vec<PlanStep>,
        #[ts(type = "number")]
        created_at: i64,
    },
    Failure {
        id: String,
        detail: FailureDetail,
        #[ts(type = "number")]
        created_at: i64,
    },
}

impl TurnItem {
    /// Returns the stable item identifier within its parent turn.
    pub fn id(&self) -> &str {
        match self {
            Self::AssistantText { id, .. }
            | Self::Reasoning { id, .. }
            | Self::ToolCall { id, .. }
            | Self::PlanUpdate { id, .. }
            | Self::Failure { id, .. } => id,
        }
    }

    /// Returns the persisted lowercase kind tag matching `TurnItem`'s serde discriminator.
    pub fn kind_str(&self) -> &'static str {
        match self {
            Self::AssistantText { .. } => "assistant_text",
            Self::Reasoning { .. } => "reasoning",
            Self::ToolCall { .. } => "tool_call",
            Self::PlanUpdate { .. } => "plan_update",
            Self::Failure { .. } => "failure",
        }
    }

    /// Returns the creation/start epoch millisecond timestamp for this item.
    pub fn created_at(&self) -> i64 {
        match self {
            Self::AssistantText { created_at, .. }
            | Self::Reasoning { created_at, .. }
            | Self::PlanUpdate { created_at, .. }
            | Self::Failure { created_at, .. } => *created_at,
            Self::ToolCall { started_at, .. } => *started_at,
        }
    }

    /// Returns the optional completion epoch millisecond timestamp for this item.
    pub fn completed_at(&self) -> Option<i64> {
        match self {
            Self::Reasoning { completed_at, .. } | Self::ToolCall { completed_at, .. } => {
                *completed_at
            }
            Self::AssistantText { .. } | Self::PlanUpdate { .. } | Self::Failure { .. } => None,
        }
    }

    /// Returns the persisted lifecycle status string for tool items, or `None` for other variants.
    pub fn status_str(&self) -> Option<&'static str> {
        match self {
            Self::ToolCall { status, .. } => Some(status.as_str()),
            _ => None,
        }
    }
}

/// Full retained payload for one historical reasoning or tool item fetched via `get_turn_item_detail`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum TurnItemDetail {
    Reasoning {
        item_id: String,
        text: String,
        truncated: bool,
    },
    ToolCall {
        item_id: String,
        input: Option<String>,
        input_truncated: bool,
        output: Option<String>,
        output_truncated: bool,
        result: Option<String>,
        result_truncated: bool,
        error: Option<String>,
    },
}

/// Identifies which streaming text field on a turn item is targeted by `ThreadChange::TurnItemDelta`.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum TurnItemDeltaField {
    ReasoningText,
    ToolOutput,
}

/// Live queue metadata describing a `Queued` turn waiting on a workspace write lease.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct TurnQueueSummary {
    pub position: usize,
    pub holder_thread_id: Uuid,
    pub holder_thread_title: Option<String>,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct Turn {
    pub id: Uuid,
    pub prompt: String,
    pub response: String,
    pub status: TurnStatus,
    pub permission_mode: PermissionMode,
    pub attachments: Vec<TurnAttachmentMeta>,
    pub references: Vec<WorkspaceReference>,
    pub queue: Option<TurnQueueSummary>,
    pub error: Option<String>,
    pub items: Vec<TurnItem>,
    pub failure: Option<FailureDetail>,
    #[ts(type = "number")]
    pub started_at: i64,
    #[ts(type = "number | null")]
    pub completed_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadSnapshot {
    pub thread: Thread,
    // Sequence numbers travel as JSON numbers; override ts-rs's default bigint mapping for i64.
    #[ts(type = "number")]
    pub seq: i64,
    pub turns: Vec<Turn>,
    pub requests: Vec<InteractionRequest>,
    pub plan: Option<ExecutionPlan>,
    #[serde(default)]
    pub capabilities: Option<ProviderCapabilities>,
    pub older_cursor: Option<String>,
    pub has_more_history: bool,
    #[ts(type = "number")]
    pub total_turn_count: u64,
}

/// Direction for cursor-based thread history pagination.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum HistoryPageDirection {
    #[default]
    Older,
    Newer,
}

/// One bounded page or target-anchored window of historical turns for a thread.
#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadHistoryPage {
    pub thread_id: Uuid,
    #[ts(type = "number")]
    pub seq: i64,
    pub turns: Vec<Turn>,
    pub older_cursor: Option<String>,
    pub has_more_history: bool,
    pub newer_cursor: Option<String>,
    pub has_newer_history: bool,
    #[ts(type = "number")]
    pub total_turn_count: u64,
    pub anchor_turn_id: Option<Uuid>,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ThreadChange {
    TurnAdded {
        turn: Turn,
    },
    TextDelta {
        turn_id: Uuid,
        item_id: String,
        text: String,
    },
    TurnItemUpserted {
        turn_id: Uuid,
        item: TurnItem,
    },
    TurnItemDelta {
        turn_id: Uuid,
        item_id: String,
        field: TurnItemDeltaField,
        text: String,
        replace: bool,
        truncated: bool,
    },
    PlanUpdated {
        plan: ExecutionPlan,
    },
    TurnState {
        turn_id: Uuid,
        status: TurnStatus,
        queue: Option<TurnQueueSummary>,
        error: Option<String>,
        failure: Option<FailureDetail>,
        #[ts(type = "number | null")]
        completed_at: Option<i64>,
    },
    InteractionOpened {
        request: InteractionRequest,
    },
    InteractionClosed {
        request_id: Uuid,
    },
    ThreadMetadataUpdated {
        title: Option<String>,
        title_locked: bool,
        #[ts(type = "number | null")]
        pinned_at: Option<i64>,
        #[ts(type = "number | null")]
        archived_at: Option<i64>,
        permission_mode: PermissionMode,
        model_id: Option<String>,
        reasoning_effort: Option<String>,
    },
    CapabilitiesUpdated {
        capabilities: ProviderCapabilities,
    },
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadEvent {
    #[ts(type = "number")]
    pub seq: i64,
    pub change: ThreadChange,
}

/// Tagged stream frame pushed from runtime IPC subscriptions to the desktop UI.
#[derive(Clone, Debug, Serialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
#[allow(clippy::large_enum_variant)]
pub enum StreamMessage {
    Snapshot { snapshot: ThreadSnapshot },
    Event(ThreadEvent),
}

/// Summary of one in-flight turn reported before confirming desktop exit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ActiveTurnSummary {
    pub thread_id: Uuid,
    pub thread_title: Option<String>,
    pub provider: String,
    pub turn_id: Uuid,
    pub status: TurnStatus,
    pub pending_requests: usize,
}

/// Discriminates pending user interaction categories reported before desktop exit.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum PendingInteractionKind {
    Approval,
    Question,
}

/// Summary of one pending user approval or question request blocking clean exit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct PendingInteractionSummary {
    pub thread_id: Uuid,
    pub thread_title: Option<String>,
    pub turn_id: Uuid,
    pub request_id: Uuid,
    pub kind: PendingInteractionKind,
    pub summary: String,
}

/// Upper bound on unsaved file buffer summaries retained simultaneously by the host exit/update barrier.
pub const MAX_UNSAVED_EXIT_BUFFERS: usize = 128;

/// Summary of one unsaved in-memory file buffer registered by the renderer with the host exit and update barriers.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct UnsavedFileBufferSummary {
    pub workspace_id: Uuid,
    pub workspace_name: Option<String>,
    pub relative_path: String,
    #[serde(default)]
    pub has_conflict: bool,
    #[serde(default)]
    pub missing_on_disk: bool,
}

/// Snapshot of active turns, pending interactions, and unsaved editor buffers queried by the desktop exit barrier.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct RuntimeExitSummary {
    pub shutting_down: bool,
    pub active_turns: Vec<ActiveTurnSummary>,
    pub pending_interactions: Vec<PendingInteractionSummary>,
    #[serde(default)]
    pub unsaved_files: Vec<UnsavedFileBufferSummary>,
}

impl RuntimeExitSummary {
    /// Returns whether any active turn, pending interaction, or unsaved file buffer requires user exit confirmation.
    pub fn has_pending_work(&self) -> bool {
        !self.active_turns.is_empty()
            || !self.pending_interactions.is_empty()
            || !self.unsaved_files.is_empty()
    }
}

/// Describes one unfinished turn reconciled to `interrupted` when reopening the database.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ReconciledTurn {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub previous_status: TurnStatus,
    pub has_native_session: bool,
}

/// Request payload for full-text search across active (non-archived) threads.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadSearchQuery {
    pub query: String,
    pub workspace_id: Option<Uuid>,
    pub limit: Option<usize>,
}

/// Identifies which indexed source matched a thread search hit.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ThreadSearchMatchKind {
    Title,
    User,
    Assistant,
}

/// Reports which execution strategy served a thread search query.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ThreadSearchMode {
    Empty,
    FtsTrigram,
    ShortScan,
}

/// One title or message hit returned by workspace/global thread full-text search.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadSearchHit {
    pub thread_id: Uuid,
    pub workspace_id: Option<Uuid>,
    pub workspace_name: Option<String>,
    pub workspace_path: String,
    pub thread_title: Option<String>,
    pub turn_id: Option<Uuid>,
    pub kind: ThreadSearchMatchKind,
    pub snippet: String,
    #[ts(type = "number")]
    pub matched_at: i64,
    #[ts(type = "number")]
    pub thread_updated_at: i64,
}

/// Bounded response returned by `AgentRuntime::search_threads`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadSearchResponse {
    pub query: String,
    pub mode: ThreadSearchMode,
    pub hits: Vec<ThreadSearchHit>,
    pub truncated: bool,
    pub degraded_short_query: bool,
}

/// Severity level of local SQLite history storage consumption relative to the configured quota.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum StorageQuotaLevel {
    Normal,
    Warning,
    Exceeded,
}

/// Real-time snapshot of local SQLite history storage usage and read-only quota gate state.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct StorageQuotaStatus {
    pub level: StorageQuotaLevel,
    #[ts(type = "number")]
    pub used_bytes: u64,
    #[ts(type = "number")]
    pub limit_bytes: u64,
    #[ts(type = "number")]
    pub warning_bytes: u64,
    #[ts(type = "number")]
    pub total_file_bytes: u64,
    #[ts(type = "number")]
    pub reclaimable_bytes: u64,
    pub usage_ratio: f64,
    pub read_only: bool,
}

/// Supported output formats for single-thread full history export.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ThreadExportFormat {
    Markdown,
    Json,
}

/// Serialized full-thread export payload generated by `AgentRuntime`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ExportedThreadContent {
    pub thread_id: Uuid,
    pub format: ThreadExportFormat,
    pub suggested_file_name: String,
    pub content: String,
    #[ts(type = "number")]
    pub turn_count: u64,
}

/// Outcome returned by the desktop host after saving an exported thread via the native save dialog.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ThreadExportResult {
    pub saved: bool,
    pub file_path: Option<String>,
    pub format: ThreadExportFormat,
    #[ts(type = "number")]
    pub turn_count: u64,
    #[ts(type = "number")]
    pub bytes_written: u64,
}

/// Request payload for Phase-1 staging of one attachment into the managed staging area.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum StageAttachmentInput {
    LocalFile {
        path: String,
        #[serde(default)]
        source: TurnAttachmentSource,
    },
    InlineBytes {
        file_name: String,
        mime_type: Option<String>,
        data_base64: String,
        #[serde(default)]
        source: TurnAttachmentSource,
    },
    Text {
        file_name: Option<String>,
        text: String,
        #[serde(default)]
        source: TurnAttachmentSource,
    },
}

/// Lightweight handle returned once Phase-1 staging completes for a pending attachment.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct StagedAttachment {
    pub id: String,
    pub file_name: String,
    pub mime_type: String,
    #[ts(type = "number")]
    pub size_bytes: u64,
    pub source: TurnAttachmentSource,
    pub thumbnail_data_url: Option<String>,
}

/// Summary of expired `.part` fragments and unclaimed staged files removed by an expiration sweep.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentSweepReport {
    pub removed_parts: usize,
    pub removed_staged: usize,
}

/// One indexed file or directory inside a canonical local workspace returned by `@` reference search.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceFileEntry {
    pub relative_path: String,
    pub label: String,
    pub kind: WorkspaceReferenceKind,
}

/// Bounded response returned by `AgentRuntime::search_workspace_files`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceFileSearchResponse {
    pub query: String,
    pub entries: Vec<WorkspaceFileEntry>,
    pub truncated: bool,
    pub rescanned: bool,
}

/// Structured reason categorizing why a workspace reference failed pre-submit validation.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorkspaceReferenceIssue {
    Missing,
    OutOfWorkspace,
    Unreadable,
}

/// Per-reference validation status returned before turn submission.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceReferenceValidation {
    pub relative_path: String,
    pub valid: bool,
    pub kind: Option<WorkspaceReferenceKind>,
    pub issue: Option<WorkspaceReferenceIssue>,
}

/// One direct child file or directory returned by single-level lazy workspace directory listing.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceDirectoryEntry {
    pub relative_path: String,
    pub name: String,
    pub kind: WorkspaceReferenceKind,
    #[ts(type = "number | null")]
    pub size_bytes: Option<u64>,
    pub hidden: bool,
    pub ignored: bool,
    pub is_symlink: bool,
}

/// Bounded single-level directory listing response for one canonical local workspace.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceDirectoryListing {
    pub relative_dir: String,
    pub entries: Vec<WorkspaceDirectoryEntry>,
    pub truncated: bool,
    pub max_entries: usize,
}

/// Dominant line ending style detected in a workspace UTF-8 text file.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorkspaceLineEnding {
    #[default]
    Lf,
    Crlf,
}

/// Bounded read-only file preview response enforcing the 8 MiB hard upper bound.
/// Text over 8 MiB returns a safe 256 KiB UTF-8 prefix; raster images <= 8 MiB return base64 data;
/// SVG <= 8 MiB is returned as UTF-8 text (`extension: Some("svg")`) so UI can toggle preview/source.
/// Non-truncated UTF-8 text includes a SHA-256 content revision, modification timestamp, UTF-8 BOM
/// flag, and detected line ending convention to support optimistic-locked editing up to 2 MiB.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorkspaceFilePreview {
    Text {
        relative_path: String,
        content: String,
        #[ts(type = "number")]
        byte_length: u64,
        line_count: usize,
        truncated: bool,
        #[ts(type = "number")]
        limit_bytes: u64,
        extension: Option<String>,
        revision: Option<String>,
        #[ts(type = "number | null")]
        modified_unix_ms: Option<i64>,
        has_utf8_bom: bool,
        line_ending: WorkspaceLineEnding,
    },
    Image {
        relative_path: String,
        mime_type: String,
        #[ts(type = "number")]
        byte_length: u64,
        data_base64: String,
    },
    TooLargeImage {
        relative_path: String,
        mime_type: String,
        #[ts(type = "number")]
        byte_length: u64,
        #[ts(type = "number")]
        limit_bytes: u64,
    },
    Binary {
        relative_path: String,
        #[ts(type = "number")]
        byte_length: u64,
        extension: Option<String>,
        mime_type: Option<String>,
    },
}

/// Debounced filesystem change notification emitted for watched expanded workspace directories.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceDirectoriesChangedEvent {
    pub workspace_id: Uuid,
    pub relative_dirs: Vec<String>,
}

/// Request payload for optimistic-locked atomic workspace file writes.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WriteWorkspaceFileRequest {
    pub workspace_id: Uuid,
    pub relative_path: String,
    pub content: String,
    pub expected_revision: Option<String>,
    #[serde(default)]
    pub has_utf8_bom: bool,
    #[serde(default)]
    pub line_ending: WorkspaceLineEnding,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub allow_create_if_missing: bool,
}

/// Bounded snapshot of the current on-disk file returned when an optimistic-locked write hits a revision conflict.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorkspaceFileConflictDiskContent {
    Text {
        content: String,
        has_utf8_bom: bool,
        line_ending: WorkspaceLineEnding,
    },
    TooLarge {
        #[ts(type = "number")]
        limit_bytes: u64,
    },
    Binary,
}

/// Reason a target workspace file path could not be updated because its filesystem identity changed.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorkspaceFilePathChangeReason {
    Deleted,
    ReplacedByDirectory,
    NotRegularFile,
}

/// Discriminated result returned by optimistic-locked atomic workspace file writes.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorkspaceFileWriteResult {
    Saved {
        relative_path: String,
        revision: String,
        #[ts(type = "number")]
        byte_length: u64,
        #[ts(type = "number | null")]
        modified_unix_ms: Option<i64>,
        has_utf8_bom: bool,
        line_ending: WorkspaceLineEnding,
    },
    Conflict {
        relative_path: String,
        current_revision: String,
        #[ts(type = "number")]
        current_byte_length: u64,
        #[ts(type = "number | null")]
        current_modified_unix_ms: Option<i64>,
        disk_content: WorkspaceFileConflictDiskContent,
    },
    PathChanged {
        relative_path: String,
        reason: WorkspaceFilePathChangeReason,
    },
}
