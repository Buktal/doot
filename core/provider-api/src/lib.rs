// Provider contracts: the interfaces, commands, events, and shared interaction types that
// the orchestration core and protocol adapters jointly depend on. The contract crate has no
// protocol or persistence dependencies; Cargo enforces the dependency direction, with the
// core and adapters meeting only here.
pub mod instances;
pub mod util;

#[cfg(test)]
mod contracts_export;

use std::{collections::BTreeMap, fmt, future::Future, path::PathBuf, pin::Pin};

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use ts_rs::TS;
use uuid::Uuid;

pub use instances::{
    AcpDistributionKind, AcpInstanceConfig, AcpSourceKind, AntigravityAuthMethod,
    AntigravityInstanceConfig, BUILTIN_DRIVER_KINDS, ClaudeInstanceConfig, CodexInstanceConfig,
    CreateProviderInstanceInput, MAX_ACP_COMMAND_ARGS, MAX_CONFIG_PATH_LEN,
    MAX_CUSTOM_MODELS_PER_INSTANCE, MAX_DISPLAY_NAME_CHARS, MAX_ENV_VAR_NAME_LEN,
    MAX_ENV_VARS_PER_INSTANCE, MAX_INSTANCE_ID_LEN, MAX_PROVIDER_INSTANCES, OpenCodeInstanceConfig,
    PiInstanceConfig, ProviderAccentColor, ProviderDriverConfig, ProviderDriverKind,
    ProviderEnvVarEntry, ProviderEnvVarPatch, ProviderInstanceConfig, ProviderInstanceResolver,
    ResolvedProviderInstance, ResolvedRuntimeContext, SECRET_REF_PREFIX, SecretFieldPatch,
    UpdateProviderInstanceInput, compute_config_fingerprint, default_builtin_instances,
    is_valid_env_var_name, is_valid_instance_id, is_valid_secret_ref,
    validate_provider_instance_config,
};

// Contract export file name: this crate's TS types export into core/bindings/provider.ts via contracts_export.
pub(crate) const CONTRACTS_FILE: &str = "provider.ts";

pub type ProviderFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

// Adapter interface: describes capabilities, probes availability for instance settings, and opens or resumes a native session for a thread.
pub trait ProviderAdapter: Send + Sync {
    fn description(&self) -> ProviderDescription;
    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus>;
    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>>;

    // Normalizes instance settings: an empty server URL counts as unset; providers that declare no server URL support reject non-empty values. Adapters override for protocol-specific connection rules.
    fn normalize_settings(
        &self,
        mut settings: ProviderSettings,
    ) -> Result<ProviderSettings, String> {
        match settings.server_url.as_deref() {
            Some(url) if !url.trim().is_empty() => {
                if !self.description().supports_server_url {
                    return Err("此 Provider 不支持服务地址".into());
                }
            }
            _ => settings.server_url = None,
        }
        Ok(settings)
    }

    // Workspace semantics, decided on normalized settings: local directories are canonicalized and existence-checked by the runtime; remote-connected directories are interpreted remotely and only need to be non-empty.
    fn workspace_binding(&self, _settings: &ProviderSettings) -> WorkspaceBinding {
        WorkspaceBinding::Local
    }

    // On-demand discovery of available models and native slash commands for one workspace + provider instance.
    // Adapters that do not support catalog probing inherit this default empty result.
    fn list_catalog(
        &self,
        _workspace: PathBuf,
        _settings: ProviderSettings,
    ) -> ProviderFuture<Result<ProviderCatalog, String>> {
        Box::pin(async { Ok(ProviderCatalog::default()) })
    }
}

// Ownership of the workspace after normalization.
#[derive(Debug, PartialEq, Eq)]
pub enum WorkspaceBinding {
    Local,
    Remote,
}

// Context needed to open a session: workspace, instance settings, optional native session identifier,
// and the thread's initial execution settings (permission mode, optional model and reasoning effort).
pub struct SessionContext {
    pub workspace: PathBuf,
    pub settings: ProviderSettings,
    pub native_session: Option<String>,
    pub permission_mode: PermissionMode,
    pub model_id: Option<String>,
    pub reasoning_effort: Option<String>,
}

/// Controls read/write boundaries and approval enforcement for turns executed on a thread.
/// New threads default to `ReadOnly` so writes require explicit user authorization.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum PermissionMode {
    #[default]
    ReadOnly,
    Ask,
    AutoEdit,
    FullAccess,
}

impl PermissionMode {
    /// Returns the persisted lowercase snake_case identifier for this permission mode.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::Ask => "ask",
            Self::AutoEdit => "auto_edit",
            Self::FullAccess => "full_access",
        }
    }

    /// Restores a permission mode from its persisted string representation.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "read_only" => Some(Self::ReadOnly),
            "ask" => Some(Self::Ask),
            "auto_edit" => Some(Self::AutoEdit),
            "full_access" => Some(Self::FullAccess),
            _ => None,
        }
    }

    /// Returns whether turns executing under this permission mode may mutate workspace files
    /// and therefore require an exclusive per-directory write lease.
    pub fn requires_write_lease(self) -> bool {
        !matches!(self, Self::ReadOnly)
    }
}

/// Origin of a turn attachment staged by the user.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum TurnAttachmentSource {
    #[default]
    Picker,
    Drop,
    Paste,
    OversizedText,
}

/// Delivery strategy used to transmit a claimed attachment to the provider.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum TurnAttachmentDelivery {
    InlineImage,
    InlinePdf,
    #[default]
    PathReference,
}

/// Lightweight metadata describing one claimed turn attachment without storing raw binary payloads in SQLite.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct TurnAttachmentMeta {
    pub id: String,
    pub file_name: String,
    pub mime_type: String,
    #[ts(type = "number")]
    pub size_bytes: u64,
    #[serde(default)]
    pub source: TurnAttachmentSource,
    #[serde(default)]
    pub delivery: TurnAttachmentDelivery,
    #[serde(default)]
    pub claimed_path: Option<String>,
    #[serde(default)]
    pub thumbnail_data_url: Option<String>,
}

/// Discriminates whether a structured workspace reference targets a file or a directory.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum WorkspaceReferenceKind {
    #[default]
    File,
    Directory,
}

/// Lightweight structured reference pointing to a validated file or directory inside the thread workspace.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct WorkspaceReference {
    pub relative_path: String,
    pub label: String,
    #[serde(default)]
    pub kind: WorkspaceReferenceKind,
}

/// Unified per-turn execution input carrying prompt text, attachments, workspace references,
/// effective permission mode, and optional model/reasoning overrides.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct TurnInput {
    pub prompt: String,
    #[serde(default)]
    pub attachments: Vec<TurnAttachmentMeta>,
    #[serde(default)]
    pub references: Vec<WorkspaceReference>,
    #[serde(default)]
    pub permission_mode: PermissionMode,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
}

// An open native session: a command entry point and an ordered event stream.
pub struct ProviderSession {
    pub commands: mpsc::Sender<ProviderCommand>,
    pub events: mpsc::Receiver<ProviderEvent>,
}

/// Secret-free provider connection settings serialized across IPC and SQLite, paired with an
/// ephemeral `runtime` context hydrated server-side immediately before invoking an adapter.
#[derive(Clone, Default, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderSettings {
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
    #[ts(type = "string | null")]
    pub executable_path: Option<PathBuf>,
    pub server_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver_config: Option<ProviderDriverConfig>,
    /// Server-side hydrated secrets, environment variables, and `data_dir`.
    /// Never serialized to JSON, SQLite, or IPC, and redacted in `Debug`.
    #[serde(skip)]
    #[ts(skip)]
    pub runtime: ResolvedRuntimeContext,
}

impl ProviderSettings {
    /// Builds minimal provider settings targeting `provider` with no path or runtime overrides.
    pub fn new(provider: impl Into<String>) -> Self {
        Self {
            provider: provider.into(),
            ..Self::default()
        }
    }

    /// Returns the effective canonical instance identifier, falling back to `provider`.
    pub fn effective_instance_id(&self) -> &str {
        self.instance_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .unwrap_or(&self.provider)
    }

    /// Returns a secret-free copy with `runtime` cleared for persistence or IPC responses.
    pub fn sanitized(&self) -> Self {
        Self {
            provider: self.provider.clone(),
            instance_id: self.instance_id.clone(),
            executable_path: self.executable_path.clone(),
            server_url: self.server_url.clone(),
            driver_config: self
                .driver_config
                .as_ref()
                .map(ProviderDriverConfig::without_secret_refs),
            runtime: ResolvedRuntimeContext::default(),
        }
    }
}

impl fmt::Debug for ProviderSettings {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProviderSettings")
            .field("provider", &self.provider)
            .field("instance_id", &self.instance_id)
            .field("executable_path", &self.executable_path)
            .field("server_url", &self.server_url)
            .field("driver_config", &self.driver_config)
            .field("runtime", &self.runtime)
            .finish()
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderCapabilities {
    pub text_streaming: bool,
    #[serde(default)]
    pub tool_progress: bool,
    pub interrupt: bool,
    pub approval: bool,
    pub question: bool,
    pub resume: bool,
    pub image_inline: bool,
    pub pdf_inline: bool,
    #[ts(type = "number | null")]
    pub max_inline_attachment_bytes: Option<u64>,
    #[ts(type = "number | null")]
    pub max_inline_total_bytes: Option<u64>,
    pub model_catalog: bool,
    pub slash_commands: bool,
    pub hot_switch_model: bool,
    pub hot_switch_permission: bool,
}

/// One model advertised by a provider catalog, including optional vision capability and reasoning effort levels.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ModelInfo {
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub supports_vision: bool,
    #[serde(default)]
    pub effort_levels: Vec<String>,
    #[serde(default)]
    pub default_effort: Option<String>,
}

/// Origin of a slash command entry surfaced in the composer `/` completion popover.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum SlashCommandSource {
    #[default]
    Native,
    Local,
}

/// One slash command advertised by a provider or provided locally by the desktop UI.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct SlashCommandInfo {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub argument_hint: Option<String>,
    #[serde(default)]
    pub source: SlashCommandSource,
}

/// Raw models and native slash commands returned by a provider adapter catalog probe.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderCatalog {
    #[serde(default)]
    pub models: Vec<ModelInfo>,
    #[serde(default)]
    pub slash_commands: Vec<SlashCommandInfo>,
}

/// Cached per-(provider instance, workspace) catalog snapshot returned to the desktop UI.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderCatalogSnapshot {
    pub models: Vec<ModelInfo>,
    pub slash_commands: Vec<SlashCommandInfo>,
    #[ts(type = "number | null")]
    pub fetched_at: Option<i64>,
    pub stale: bool,
    pub error: Option<String>,
}

#[derive(Clone, Copy, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderDescription {
    pub id: &'static str,
    pub name: &'static str,
    pub capabilities: ProviderCapabilities,
    pub supports_server_url: bool,
}

/// Account authentication status reported independently of CLI launchability.
/// Keeps unknown or unsupported probes distinct from confirmed unauthenticated states.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ProviderAuthStatus {
    Authenticated {
        label: Option<String>,
        account: Option<String>,
    },
    Unauthenticated {
        detail: Option<String>,
    },
    Unknown {
        detail: Option<String>,
    },
}

/// Severity classification for one structured provider readiness diagnostic item.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ProviderDiagnosticSeverity {
    Info,
    Warning,
    Error,
}

/// Structured readiness diagnostic emitted by provider probes (e.g. Claude Node/Bridge/CLI checks,
/// OpenCode 1.x upgrade guidance, Pi launchArgs validation, or Antigravity profile warnings).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderDiagnosticItem {
    pub code: String,
    pub severity: ProviderDiagnosticSeverity,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Structured classification of an `Unavailable` provider probe outcome, produced where the
/// failure message is formatted so the frontend branches on machine data instead of matching display text.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ProviderUnavailableKind {
    /// A custom executable path was configured but no runnable CLI exists at it.
    ExecutableNotFound,
    /// No executable was configured and the CLI name was not found on `PATH`.
    NotOnPath,
    /// An executable resolved but failed to launch or answer its version probe.
    LaunchFailed,
    /// Any other unavailability (protocol handshake, prerequisite tooling, or timeout).
    Other,
}

/// Probe result separating CLI executable availability from account login status.
/// Only `Available` carries version, resolved path, independent auth state, and optional negotiated capabilities.
#[derive(Clone, Debug, Serialize, TS)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ProviderStatus {
    Available {
        version: String,
        #[ts(type = "string | null")]
        executable_path: Option<PathBuf>,
        auth: ProviderAuthStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diagnostics: Option<Vec<ProviderDiagnosticItem>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        capabilities: Option<ProviderCapabilities>,
    },
    Unavailable {
        kind: ProviderUnavailableKind,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diagnostics: Option<Vec<ProviderDiagnosticItem>>,
    },
}

impl ProviderStatus {
    /// Builds a basic `Available` status without extra diagnostics or capability overrides.
    pub fn available(
        version: impl Into<String>,
        executable_path: Option<PathBuf>,
        auth: ProviderAuthStatus,
    ) -> Self {
        Self::Available {
            version: version.into(),
            executable_path,
            auth,
            diagnostics: None,
            capabilities: None,
        }
    }

    /// Builds a basic `Unavailable` status without structured diagnostic items, classifying as `Other`.
    pub fn unavailable(reason: impl Into<String>) -> Self {
        Self::unavailable_kind(ProviderUnavailableKind::Other, reason)
    }

    /// Builds an `Unavailable` status with an explicit structured unavailability classification.
    pub fn unavailable_kind(kind: ProviderUnavailableKind, reason: impl Into<String>) -> Self {
        Self::Unavailable {
            kind,
            reason: reason.into(),
            diagnostics: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum TurnStatus {
    Queued,
    Starting,
    Running,
    Stopping,
    Completed,
    Interrupted,
    Failed,
}

impl TurnStatus {
    // Whether this is a terminal turn state; no further events are accepted for the turn afterwards.
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Interrupted | Self::Failed)
    }

    // String form shared by persistence and the wire protocol.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Stopping => "stopping",
            Self::Completed => "completed",
            Self::Interrupted => "interrupted",
            Self::Failed => "failed",
        }
    }

    // Restores from a persisted string; returns None on mismatch so the caller chooses error handling.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "queued" => Some(Self::Queued),
            "starting" => Some(Self::Starting),
            "running" => Some(Self::Running),
            "stopping" => Some(Self::Stopping),
            "completed" => Some(Self::Completed),
            "interrupted" => Some(Self::Interrupted),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct InteractionOption {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct Question {
    pub id: String,
    pub prompt: String,
    pub options: Vec<InteractionOption>,
    pub multiple: bool,
    pub allows_text: bool,
    #[serde(default)]
    pub sensitive: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum Interaction {
    Approval {
        title: String,
        detail: String,
        options: Vec<InteractionOption>,
    },
    Question {
        questions: Vec<Question>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct InteractionRequest {
    pub id: Uuid,
    pub turn_id: Uuid,
    #[serde(flatten)]
    pub interaction: Interaction,
}

#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum QuestionAnswer {
    Choices { option_ids: Vec<String> },
    Text { text: String },
}

#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum InteractionReply {
    Choose {
        option_id: String,
    },
    Answer {
        answers: BTreeMap<String, QuestionAnswer>,
    },
    Dismiss,
}

impl Interaction {
    // Validates that a reply matches the interaction: Dismiss always passes, approvals require a listed option, and questions require a valid answer for every question.
    pub fn accepts(&self, reply: &InteractionReply) -> bool {
        match (self, reply) {
            (_, InteractionReply::Dismiss) => true,
            (Self::Approval { options, .. }, InteractionReply::Choose { option_id }) => {
                options.iter().any(|option| option.id == *option_id)
            }
            (Self::Question { questions }, InteractionReply::Answer { answers }) => {
                answers.len() == questions.len()
                    && questions
                        .iter()
                        .all(|question| match answers.get(&question.id) {
                            Some(QuestionAnswer::Text { text }) => {
                                question.allows_text && !text.trim().is_empty()
                            }
                            Some(QuestionAnswer::Choices { option_ids }) => {
                                !option_ids.is_empty()
                                    && (question.multiple || option_ids.len() == 1)
                                    && option_ids.iter().all(|id| {
                                        question.options.iter().any(|option| &option.id == id)
                                    })
                            }
                            None => false,
                        })
            }
            _ => false,
        }
    }
}

#[derive(Debug, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ProviderCommand {
    Start {
        turn_id: Uuid,
        input: TurnInput,
    },
    Interrupt {
        turn_id: Uuid,
    },
    Respond {
        request_id: Uuid,
        reply: InteractionReply,
    },
    Shutdown,
}

/// Stable cross-provider tool classification used for grouping, icons, and summary copy.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ToolKind {
    Command,
    FileRead,
    FileChange,
    Search,
    Web,
    Mcp,
    Other,
}

/// Lifecycle state of a single tool invocation within a turn.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ToolCallStatus {
    Running,
    Completed,
    Failed,
    Interrupted,
}

impl ToolCallStatus {
    /// Returns the persisted lowercase identifier for this tool call status.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
        }
    }
}

/// Progress state of one step in a thread-level execution plan.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum PlanStepStatus {
    Pending,
    InProgress,
    Completed,
}

/// One step in a thread-level execution plan maintained across turns.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct PlanStep {
    pub id: String,
    pub content: String,
    pub status: PlanStepStatus,
}

/// Thread-level structured execution plan persisted across turns.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ExecutionPlan {
    pub explanation: Option<String>,
    pub steps: Vec<PlanStep>,
    #[ts(type = "number")]
    pub updated_at: i64,
}

/// Structured category for a turn-level failure.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum FailureCategory {
    Auth,
    RateLimit,
    Network,
    Provider,
    Process,
    Internal,
    Unknown,
}

/// Provider-reported structured failure payload prior to runtime redaction and error numbering.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct ProviderFailure {
    pub category: FailureCategory,
    pub code: Option<String>,
    pub summary: String,
    pub detail: Option<String>,
    pub retryable: bool,
}

/// Runtime-normalized, redacted, and error-numbered diagnostic record for a turn-level failure.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct FailureDetail {
    pub category: FailureCategory,
    pub code: Option<String>,
    pub summary: String,
    pub error_id: Uuid,
    pub retryable: bool,
    pub raw_detail: Option<String>,
    pub raw_detail_truncated: bool,
}

// Event ordering contract (enforced by the runtime State; violating events are dropped silently):
// - SessionBound: at most once per connection, before all turn events on that connection
// - TurnStarted: at most once per turn, before that turn's streaming/tool/plan/interaction events
// - TextDelta / ReasoningDelta / ToolCall* / PlanUpdated: only while the turn is alive
// - InteractionOpened / InteractionClosed come in pairs; an Opened arriving after the turn
//   ended is dropped
// - TurnFinished: exactly once per turn, terminating it; in-flight interactions and running tool
//   calls settle with the turn
// - Disconnected: the connection-level terminal state and the last event on that connection
// The single terminal-state rule lives in the shared adapter turn skeleton: any turn in
// stopping resolves to Interrupted.
#[derive(Debug, Deserialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export_to = CONTRACTS_FILE)]
pub enum ProviderEvent {
    SessionBound {
        turn_id: Uuid,
        native_session: String,
    },
    TurnStarted {
        turn_id: Uuid,
    },
    TextDelta {
        turn_id: Uuid,
        text: String,
    },
    ReasoningDelta {
        turn_id: Uuid,
        item_id: String,
        text: String,
    },
    ReasoningCompleted {
        turn_id: Uuid,
        item_id: String,
    },
    ToolCallStarted {
        turn_id: Uuid,
        call_id: String,
        kind: ToolKind,
        tool_name: String,
        title: String,
        #[serde(default)]
        command: Option<String>,
        #[serde(default)]
        input: Option<String>,
    },
    ToolCallUpdated {
        turn_id: Uuid,
        call_id: String,
        #[serde(default)]
        kind: Option<ToolKind>,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        command: Option<String>,
        #[serde(default)]
        input: Option<String>,
        #[serde(default)]
        status: Option<ToolCallStatus>,
    },
    ToolCallOutputDelta {
        turn_id: Uuid,
        call_id: String,
        chunk: String,
    },
    ToolCallCompleted {
        turn_id: Uuid,
        call_id: String,
        status: ToolCallStatus,
        #[serde(default)]
        output: Option<String>,
        #[serde(default)]
        result: Option<String>,
        #[serde(default)]
        exit_code: Option<i32>,
        #[serde(default)]
        error: Option<String>,
    },
    PlanUpdated {
        turn_id: Uuid,
        #[serde(default)]
        explanation: Option<String>,
        steps: Vec<PlanStep>,
    },
    InteractionOpened {
        request: InteractionRequest,
    },
    InteractionClosed {
        request_id: Uuid,
    },
    TurnFinished {
        turn_id: Uuid,
        status: TurnStatus,
        error: Option<String>,
        #[serde(default)]
        failure: Option<ProviderFailure>,
    },
    CatalogUpdated {
        #[serde(default)]
        models: Option<Vec<ModelInfo>>,
        #[serde(default)]
        slash_commands: Option<Vec<SlashCommandInfo>>,
    },
    CapabilitiesUpdated {
        capabilities: ProviderCapabilities,
    },
    Disconnected {
        reason: String,
    },
}
