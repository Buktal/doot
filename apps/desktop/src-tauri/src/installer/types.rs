//! Re-exports built-in provider installer wire DTOs and event channel constants from the
//! single-source `pamu_agent_runtime::host_contracts` module.

pub use pamu_agent_runtime::host_contracts::{
    BuiltinDriver, InstallAction, InstallPlan, InstallSourceKind, InstallStage, InstallTaskHandle,
    InstallTaskSummary, InstallerSnapshot, ManualUpdateGuidance, PROVIDER_INSTALL_PROGRESS_EVENT,
    ProviderInstallProgressEvent, RecommendedInstallAction,
};
