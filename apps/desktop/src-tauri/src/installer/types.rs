//! Wire DTOs and domain enums for the built-in provider installer & in-place updater engine.
//! Serves as the single source of truth mirrored by `apps/desktop/ui/agent/installer.ts`.

use doot_agent_runtime::model::{ProviderDriverKind, ProviderStatus};
use serde::{Deserialize, Serialize};

/// Tauri event channel carrying throttled install/upgrade lifecycle updates to the main WebView.
pub const PROVIDER_INSTALL_PROGRESS_EVENT: &str = "doot://provider-install-progress";

/// Built-in provider drivers supported by Doot's one-click install and in-place upgrade engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BuiltinDriver {
    Claude,
    Codex,
    Antigravity,
    #[serde(rename = "opencode")]
    OpenCode,
    Pi,
}

impl BuiltinDriver {
    /// Parses a driver identifier into one of the five supported built-in providers.
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "claude" => Ok(Self::Claude),
            "codex" => Ok(Self::Codex),
            "antigravity" => Ok(Self::Antigravity),
            "opencode" => Ok(Self::OpenCode),
            "pi" => Ok(Self::Pi),
            "acp" => Err("通用 ACP 实例不支持内置一键安装，请直接填写本地可执行命令".into()),
            other => Err(format!("不支持内置安装或升级的 Provider：{other}")),
        }
    }

    /// Returns the canonical lowercase driver identifier string.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::OpenCode => "opencode",
            Self::Pi => "pi",
        }
    }

    /// Returns the corresponding `ProviderDriverKind` enum value.
    pub const fn driver_kind(self) -> ProviderDriverKind {
        match self {
            Self::Claude => ProviderDriverKind::Claude,
            Self::Codex => ProviderDriverKind::Codex,
            Self::Antigravity => ProviderDriverKind::Antigravity,
            Self::OpenCode => ProviderDriverKind::OpenCode,
            Self::Pi => ProviderDriverKind::Pi,
        }
    }

    /// Returns the human-readable display name used in progress summaries and guidance messages.
    pub const fn display_name(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::Antigravity => "Google Antigravity",
            Self::OpenCode => "OpenCode",
            Self::Pi => "Pi",
        }
    }

    /// Returns the primary CLI executable base name for discovery on `PATH` and vendor directories.
    pub const fn binary_name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "agy",
            Self::OpenCode => "opencode",
            Self::Pi => "pi",
        }
    }

    /// Returns the official npm package name for drivers distributed through npm-compatible managers.
    pub const fn npm_package(self) -> Option<&'static str> {
        match self {
            Self::Claude => Some("@anthropic-ai/claude-code"),
            Self::Codex => Some("@openai/codex"),
            Self::Antigravity => None,
            Self::OpenCode => Some("opencode-ai"),
            Self::Pi => Some("@earendil-works/pi-coding-agent"),
        }
    }
}

/// Lifecycle action executed by the built-in installer engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InstallAction {
    Install,
    Upgrade,
}

/// Stage of an install or upgrade task reported across `doot://provider-install-progress`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InstallStage {
    Queued,
    Running,
    Output,
    Succeeded,
    Failed,
    Cancelled,
}

/// Detected installation origin determining whether Doot can upgrade in place or must guide manually.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstallSourceKind {
    NotInstalled,
    CliSelfUpdate,
    NpmGlobal,
    PnpmGlobal,
    BunGlobal,
    HomebrewFormula,
    HomebrewCask,
    ManualExternal,
}

/// High-level action recommended by `inspect_provider_install_plan`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecommendedInstallAction {
    Install,
    Upgrade,
    ManualOnly,
}

/// Honest read-only fallback instructions surfaced when an installation is owned by an external manager.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManualUpdateGuidance {
    pub manager: String,
    pub command: String,
    pub reason: String,
}

/// Inspection result describing current CLI detection, upgrade source, and recommended action.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallPlan {
    pub driver: String,
    pub instance_id: Option<String>,
    pub installed: bool,
    pub binary_path: Option<String>,
    pub resolved_path: Option<String>,
    pub source: InstallSourceKind,
    pub recommended_action: RecommendedInstallAction,
    pub install_channel_label: String,
    pub manual_guidance: Option<ManualUpdateGuidance>,
}

/// Immediate acknowledgement returned when enqueueing an install or upgrade task.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallTaskHandle {
    pub task_id: String,
    pub driver: String,
    pub instance_id: Option<String>,
    pub action: InstallAction,
    pub stage: InstallStage,
    pub queue_position: usize,
}

/// Summary of an active, queued, or recently finished installer task.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallTaskSummary {
    pub task_id: String,
    pub driver: String,
    pub instance_id: Option<String>,
    pub action: InstallAction,
    pub stage: InstallStage,
    pub last_message: Option<String>,
    pub error: Option<String>,
    pub manual_fallback: Option<ManualUpdateGuidance>,
    pub started_at_ms: u64,
    pub updated_at_ms: u64,
}

/// Point-in-time snapshot of the global serial installer queue and bounded 64 KiB log tail.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallerSnapshot {
    pub active: Option<InstallTaskSummary>,
    pub queued: Vec<InstallTaskSummary>,
    pub recent: Option<InstallTaskSummary>,
    pub log_lines: Vec<String>,
    pub log_truncated: bool,
}

/// Throttled progress event emitted on `doot://provider-install-progress`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInstallProgressEvent {
    pub task_id: String,
    pub driver: String,
    pub instance_id: Option<String>,
    pub action: InstallAction,
    pub stage: InstallStage,
    pub message: Option<String>,
    pub error: Option<String>,
    pub manual_fallback: Option<ManualUpdateGuidance>,
    pub refreshed_status: Option<ProviderStatus>,
    pub timestamp_ms: u64,
}
