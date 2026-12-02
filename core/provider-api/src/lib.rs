//! Provider contracts: the interfaces, commands, events, and shared interaction types that
//! the orchestration core and protocol adapters jointly depend on. The contract crate has no
//! protocol or persistence dependencies; Cargo enforces the dependency direction, with the
//! core and adapters meeting only here.

mod adapter;
pub mod instances;
mod interactions;
mod protocol;
mod turn;
pub mod util;

#[cfg(test)]
mod contracts_export;

/// Contract export file name consumed by `ts-rs` attributes across this crate to emit `packages/contracts/provider.ts`.
pub(crate) const CONTRACTS_FILE: &str = "provider.ts";

pub use adapter::{
    ModelInfo, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCatalog,
    ProviderCatalogSnapshot, ProviderDescription, ProviderDiagnosticItem,
    ProviderDiagnosticSeverity, ProviderFuture, ProviderSession, ProviderSettings, ProviderStatus,
    ProviderUnavailableKind, SessionContext, SlashCommandInfo, SlashCommandSource,
    WorkspaceBinding,
};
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
pub use interactions::{
    Interaction, InteractionOption, InteractionReply, InteractionRequest, Question, QuestionAnswer,
};
pub use protocol::{ProviderCommand, ProviderEvent};
pub use turn::{
    ExecutionPlan, FailureCategory, FailureDetail, PermissionMode, PlanStep, PlanStepStatus,
    ProviderFailure, ToolCallStatus, ToolKind, TurnAttachmentDelivery, TurnAttachmentMeta,
    TurnAttachmentSource, TurnInput, TurnStatus, WorkspaceReference, WorkspaceReferenceKind,
};
