//! Multi-instance provider configuration contracts, typed per-driver configs, semantic accent presets,
//! secret-free patch DTOs, validation helpers, and the `ProviderInstanceResolver` runtime seam.
//!
//! Plaintext credentials NEVER appear in serialized `ProviderInstanceConfig` or `ProviderSettings`;
//! they live strictly inside `ResolvedRuntimeContext` (skipped by serde/ts-rs and redacted in Debug).

use std::{
    collections::{BTreeMap, HashSet},
    fmt,
    path::PathBuf,
};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{CONTRACTS_FILE, PermissionMode, ProviderSettings};

/// Upper bound on total persisted provider instances across built-in and generic ACP drivers.
pub const MAX_PROVIDER_INSTANCES: usize = 64;

/// Maximum length in bytes/chars of a provider instance identifier.
pub const MAX_INSTANCE_ID_LEN: usize = 64;

/// Maximum character count of a provider instance display name.
pub const MAX_DISPLAY_NAME_CHARS: usize = 64;

/// Maximum length of an environment variable name.
pub const MAX_ENV_VAR_NAME_LEN: usize = 128;

/// Maximum number of environment variable entries on a single provider instance.
pub const MAX_ENV_VARS_PER_INSTANCE: usize = 64;

/// Maximum length of a single path field inside driver config.
pub const MAX_CONFIG_PATH_LEN: usize = 4096;

/// Maximum number of custom model entries on a single provider instance.
pub const MAX_CUSTOM_MODELS_PER_INSTANCE: usize = 64;

/// Maximum number of literal command arguments on a generic ACP instance.
pub const MAX_ACP_COMMAND_ARGS: usize = 128;

/// Prefix shared by opaque 1:1 secret reference handles managed by `InstanceSecretStore`.
pub const SECRET_REF_PREFIX: &str = "sec_";

/// Ordered list of the five first-class built-in provider drivers that ship with default instances.
pub const BUILTIN_DRIVER_KINDS: &[ProviderDriverKind] = &[
    ProviderDriverKind::Claude,
    ProviderDriverKind::Codex,
    ProviderDriverKind::Antigravity,
    ProviderDriverKind::OpenCode,
    ProviderDriverKind::Pi,
];

/// Supported provider driver kinds converged to 5 built-in first-class drivers + 1 generic ACP driver.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Deserialize, Serialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum ProviderDriverKind {
    Claude,
    Codex,
    Antigravity,
    #[serde(rename = "opencode")]
    OpenCode,
    Pi,
    Acp,
}

impl ProviderDriverKind {
    /// Returns the canonical lowercase driver identifier shared across settings, SQLite, and adapters.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::OpenCode => "opencode",
            Self::Pi => "pi",
            Self::Acp => "acp",
        }
    }

    /// Parses a driver identifier string into its strongly typed `ProviderDriverKind`.
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "claude" => Some(Self::Claude),
            "codex" => Some(Self::Codex),
            "antigravity" => Some(Self::Antigravity),
            "opencode" => Some(Self::OpenCode),
            "pi" => Some(Self::Pi),
            "acp" => Some(Self::Acp),
            _ => None,
        }
    }

    /// Returns whether this driver is one of the five built-in first-class providers.
    pub const fn is_builtin(self) -> bool {
        !matches!(self, Self::Acp)
    }

    /// Returns the canonical default instance ID for built-in drivers, or `None` for generic ACP.
    pub const fn default_instance_id(self) -> Option<&'static str> {
        match self {
            Self::Claude => Some("claude"),
            Self::Codex => Some("codex"),
            Self::Antigravity => Some("antigravity"),
            Self::OpenCode => Some("opencode"),
            Self::Pi => Some("pi"),
            Self::Acp => None,
        }
    }

    /// Returns the default user-facing display name for this driver.
    pub const fn default_display_name(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::Antigravity => "Google Antigravity",
            Self::OpenCode => "OpenCode",
            Self::Pi => "Pi",
            Self::Acp => "Generic ACP",
        }
    }

    /// Returns the default semantic accent color token assigned when seeding a built-in instance.
    pub const fn default_accent_color(self) -> ProviderAccentColor {
        match self {
            Self::Claude => ProviderAccentColor::Orange,
            Self::Codex => ProviderAccentColor::Emerald,
            Self::Antigravity => ProviderAccentColor::Blue,
            Self::OpenCode => ProviderAccentColor::Violet,
            Self::Pi => ProviderAccentColor::Amber,
            Self::Acp => ProviderAccentColor::Slate,
        }
    }

    /// Builds a default empty `ProviderDriverConfig` matching this driver kind.
    pub fn default_config(self) -> ProviderDriverConfig {
        match self {
            Self::Claude => ProviderDriverConfig::Claude(ClaudeInstanceConfig::default()),
            Self::Codex => ProviderDriverConfig::Codex(CodexInstanceConfig::default()),
            Self::Antigravity => {
                ProviderDriverConfig::Antigravity(AntigravityInstanceConfig::default())
            }
            Self::OpenCode => ProviderDriverConfig::OpenCode(OpenCodeInstanceConfig::default()),
            Self::Pi => ProviderDriverConfig::Pi(PiInstanceConfig::default()),
            Self::Acp => ProviderDriverConfig::Acp(AcpInstanceConfig::default()),
        }
    }
}

/// Semantic accent color preset IDs mapped to CSS design tokens in `apps/desktop/ui/App.css`.
/// Never uses raw hex literals so `bun run check:design` stays strictly enforced.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum ProviderAccentColor {
    Blue,
    Emerald,
    Amber,
    Rose,
    Violet,
    Cyan,
    Orange,
    Slate,
}

impl ProviderAccentColor {
    /// Returns the lowercase persisted token string for this accent preset.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Blue => "blue",
            Self::Emerald => "emerald",
            Self::Amber => "amber",
            Self::Rose => "rose",
            Self::Violet => "violet",
            Self::Cyan => "cyan",
            Self::Orange => "orange",
            Self::Slate => "slate",
        }
    }

    /// Parses a persisted accent color string back into its semantic enum variant.
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "blue" => Some(Self::Blue),
            "emerald" => Some(Self::Emerald),
            "amber" => Some(Self::Amber),
            "rose" => Some(Self::Rose),
            "violet" => Some(Self::Violet),
            "cyan" => Some(Self::Cyan),
            "orange" => Some(Self::Orange),
            "slate" => Some(Self::Slate),
            _ => None,
        }
    }
}

/// Supported authentication methods for Google Antigravity instances.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Deserialize, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum AntigravityAuthMethod {
    #[default]
    OauthPersonal,
    OauthBusiness,
    GeminiApiKey,
    AgentPlatform,
}

/// Source mode of a generic ACP instance; Step 13 executes `Local`, reserving `Registry` for Step 23.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Deserialize, Serialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum AcpSourceKind {
    #[default]
    Local,
    Registry,
}

/// Reserved distribution channel for Step 23 official ACP Registry entries.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum AcpDistributionKind {
    Binary,
    Npx,
    Uvx,
}

/// Typed persisted configuration for a Claude Code provider instance.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct ClaudeInstanceConfig {
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub home_path: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<String>,
}

/// Typed persisted configuration for a Codex provider instance.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct CodexInstanceConfig {
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub home_path: Option<String>,
    #[serde(default)]
    pub shadow_home_path: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<String>,
}

/// Typed persisted configuration for a Google Antigravity provider instance.
/// `api_key_secret_ref` holds only an opaque reference into `InstanceSecretStore`, never plaintext.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct AntigravityInstanceConfig {
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub auth_method: AntigravityAuthMethod,
    #[serde(default)]
    pub api_key_secret_ref: Option<String>,
    #[serde(default)]
    pub gcp_project: Option<String>,
    #[serde(default)]
    pub gcp_location: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<String>,
}

/// Typed persisted configuration for an OpenCode 2.x provider instance.
/// `server_password_secret_ref` holds only an opaque reference into `InstanceSecretStore`, never plaintext.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct OpenCodeInstanceConfig {
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub server_url: Option<String>,
    #[serde(default)]
    pub server_password_secret_ref: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<String>,
}

/// Typed persisted configuration for a Pi provider instance.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct PiInstanceConfig {
    #[serde(default)]
    pub binary_path: Option<String>,
    #[serde(default)]
    pub launch_args: Option<String>,
    #[serde(default)]
    pub custom_models: Vec<String>,
}

/// Typed persisted configuration for a generic ACP provider instance (`local` + Step 23 `registry` slots).
/// `command_args` is always an explicit literal argument vector and never shell-split.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct AcpInstanceConfig {
    #[serde(default)]
    pub source: AcpSourceKind,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub command_path: Option<String>,
    #[serde(default)]
    pub command_args: Vec<String>,
    #[serde(default)]
    pub auth_method_id: Option<String>,
    #[serde(default)]
    pub distribution: Option<AcpDistributionKind>,
    #[serde(default)]
    pub custom_models: Vec<String>,
}

/// Discriminated union holding the strongly typed configuration block for one provider driver.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(tag = "driver", rename_all = "lowercase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum ProviderDriverConfig {
    Claude(ClaudeInstanceConfig),
    Codex(CodexInstanceConfig),
    Antigravity(AntigravityInstanceConfig),
    #[serde(rename = "opencode")]
    OpenCode(OpenCodeInstanceConfig),
    Pi(PiInstanceConfig),
    Acp(AcpInstanceConfig),
}

impl ProviderDriverConfig {
    /// Returns the driver kind corresponding to this typed config variant.
    pub const fn driver(&self) -> ProviderDriverKind {
        match self {
            Self::Claude(_) => ProviderDriverKind::Claude,
            Self::Codex(_) => ProviderDriverKind::Codex,
            Self::Antigravity(_) => ProviderDriverKind::Antigravity,
            Self::OpenCode(_) => ProviderDriverKind::OpenCode,
            Self::Pi(_) => ProviderDriverKind::Pi,
            Self::Acp(_) => ProviderDriverKind::Acp,
        }
    }

    /// Returns the configured binary or local ACP command path override, if any.
    pub fn binary_or_command_path(&self) -> Option<&str> {
        match self {
            Self::Claude(cfg) => cfg.binary_path.as_deref(),
            Self::Codex(cfg) => cfg.binary_path.as_deref(),
            Self::Antigravity(cfg) => cfg.binary_path.as_deref(),
            Self::OpenCode(cfg) => cfg.binary_path.as_deref(),
            Self::Pi(cfg) => cfg.binary_path.as_deref(),
            Self::Acp(cfg) => cfg.command_path.as_deref(),
        }
    }

    /// Sets or clears the primary binary/command path override on this typed config.
    pub fn set_binary_or_command_path(&mut self, path: Option<String>) {
        match self {
            Self::Claude(cfg) => cfg.binary_path = path,
            Self::Codex(cfg) => cfg.binary_path = path,
            Self::Antigravity(cfg) => cfg.binary_path = path,
            Self::OpenCode(cfg) => cfg.binary_path = path,
            Self::Pi(cfg) => cfg.binary_path = path,
            Self::Acp(cfg) => cfg.command_path = path,
        }
    }

    /// Returns the configured external server URL (OpenCode only).
    pub fn server_url(&self) -> Option<&str> {
        match self {
            Self::OpenCode(cfg) => cfg.server_url.as_deref(),
            _ => None,
        }
    }

    /// Collects any opaque `secretRef` handles owned directly inside this driver config.
    pub fn secret_refs(&self) -> Vec<&str> {
        match self {
            Self::Antigravity(cfg) => cfg.api_key_secret_ref.as_deref().into_iter().collect(),
            Self::OpenCode(cfg) => cfg
                .server_password_secret_ref
                .as_deref()
                .into_iter()
                .collect(),
            _ => Vec::new(),
        }
    }

    /// Returns a cloned copy with all `secretRef` fields cleared (used when cloning an instance or persisting snapshots).
    pub fn without_secret_refs(&self) -> Self {
        let mut cloned = self.clone();
        match &mut cloned {
            Self::Antigravity(cfg) => cfg.api_key_secret_ref = None,
            Self::OpenCode(cfg) => cfg.server_password_secret_ref = None,
            _ => {}
        }
        cloned
    }
}

/// One persisted environment variable binding on a provider instance.
/// Sensitive entries NEVER store plaintext `value`; they carry only an opaque `secret_ref`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct ProviderEnvVarEntry {
    pub name: String,
    #[serde(default)]
    pub sensitive: bool,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub secret_ref: Option<String>,
}

/// Three-state patch payload for sensitive fields (`apiKey`, `serverPassword`, sensitive env vars)
/// so edits preserve existing stored secrets unless explicitly replaced or cleared.
#[derive(Clone, Default, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum SecretFieldPatch {
    #[default]
    Keep,
    Set {
        value: String,
    },
    Clear,
}

impl fmt::Debug for SecretFieldPatch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Keep => write!(f, "SecretFieldPatch::Keep"),
            Self::Set { .. } => write!(f, "SecretFieldPatch::Set([REDACTED])"),
            Self::Clear => write!(f, "SecretFieldPatch::Clear"),
        }
    }
}

/// Write-time environment variable patch item accepted by create/update instance commands.
#[derive(Clone, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct ProviderEnvVarPatch {
    pub name: String,
    #[serde(default)]
    pub sensitive: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<SecretFieldPatch>,
}

impl fmt::Debug for ProviderEnvVarPatch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProviderEnvVarPatch")
            .field("name", &self.name)
            .field("sensitive", &self.sensitive)
            .field(
                "value",
                &if self.sensitive {
                    Some("[REDACTED]")
                } else {
                    self.value.as_deref()
                },
            )
            .field("secret", &self.secret)
            .finish()
    }
}

/// Helper returning `true` for serde defaults on `ProviderInstanceConfig::enabled`.
const fn default_true() -> bool {
    true
}

/// Persisted, secret-free configuration of one named Provider Instance in `settings.json` and IPC responses.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct ProviderInstanceConfig {
    pub id: String,
    pub driver: ProviderDriverKind,
    pub display_name: String,
    #[serde(default)]
    pub accent_color: Option<ProviderAccentColor>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub builtin_default: bool,
    #[serde(default)]
    pub environment: Vec<ProviderEnvVarEntry>,
    pub config: ProviderDriverConfig,
    #[serde(default)]
    pub last_permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub last_model_id: Option<String>,
    #[serde(default)]
    pub last_reasoning_effort: Option<String>,
}

impl ProviderInstanceConfig {
    /// Collects every opaque `secretRef` owned by this instance (both driver-specific and env entries).
    pub fn owned_secret_refs(&self) -> Vec<String> {
        let mut refs: Vec<String> = self
            .config
            .secret_refs()
            .into_iter()
            .map(str::to_string)
            .collect();
        for entry in &self.environment {
            if let Some(secret_ref) = &entry.secret_ref {
                refs.push(secret_ref.clone());
            }
        }
        refs
    }
}

/// Request payload for creating a new custom or multi-account provider instance via host IPC.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct CreateProviderInstanceInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub driver: ProviderDriverKind,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_color: Option<ProviderAccentColor>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub environment: Vec<ProviderEnvVarPatch>,
    pub config: ProviderDriverConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<SecretFieldPatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_password: Option<SecretFieldPatch>,
}

/// Request payload for updating an existing provider instance via host IPC.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct UpdateProviderInstanceInput {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accent_color: Option<Option<ProviderAccentColor>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<Vec<ProviderEnvVarPatch>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<ProviderDriverConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<SecretFieldPatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_password: Option<SecretFieldPatch>,
}

/// Ephemeral in-memory runtime context hydrated server-side by `ProviderInstanceResolver`
/// right before probing, listing catalogs, or opening a session.
/// NEVER serialized to JSON, SQLite, IPC, or plaintext debug logs.
#[derive(Clone, Default)]
pub struct ResolvedRuntimeContext {
    /// Resolved non-secret and secret environment variables injected into spawned subprocesses.
    pub environment: Vec<(String, String)>,
    /// Resolved OpenCode external server Basic Auth password (memory-only).
    pub server_password: Option<String>,
    /// Resolved Google Antigravity API key (memory-only).
    pub api_key: Option<String>,
    /// Doot user data directory (`<data_dir>`) for isolated profiles, version caches, and temp dirs.
    pub data_dir: Option<PathBuf>,
    /// Deterministic non-secret fingerprint distinguishing instance configs in catalog caches.
    pub config_fingerprint: Option<String>,
    /// Active plaintext secret values owned by this instance so runtime redactors scrub reflections.
    pub secret_values: Vec<String>,
}

impl fmt::Debug for ResolvedRuntimeContext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let env_keys: Vec<&str> = self
            .environment
            .iter()
            .map(|(key, _)| key.as_str())
            .collect();
        f.debug_struct("ResolvedRuntimeContext")
            .field("environment_keys", &env_keys)
            .field(
                "server_password",
                &self.server_password.as_ref().map(|_| "[REDACTED]"),
            )
            .field("api_key", &self.api_key.as_ref().map(|_| "[REDACTED]"))
            .field("data_dir", &self.data_dir)
            .field("config_fingerprint", &self.config_fingerprint)
            .field("secret_count", &self.secret_values.len())
            .finish()
    }
}

/// Resolved snapshot of one configured provider instance returned by `ProviderInstanceResolver`.
#[derive(Clone, Debug)]
pub struct ResolvedProviderInstance {
    pub instance_id: String,
    pub display_name: String,
    pub accent_color: Option<ProviderAccentColor>,
    pub enabled: bool,
    /// Secret-free settings snapshot suitable for SQLite thread persistence and UI responses.
    pub sanitized_settings: ProviderSettings,
    /// Full runtime settings with hydrated in-memory secrets, environment, and `data_dir`.
    pub runtime_settings: ProviderSettings,
}

/// Host-supplied seam resolving an `instance_id` into secret-free metadata and hydrated runtime settings.
/// Keeps `doot-agent-runtime` decoupled from `settings.json` and `InstanceSecretStore`.
pub trait ProviderInstanceResolver: Send + Sync {
    /// Resolves `instance_id`, returning `Err` when the instance does not exist or cannot load secrets.
    fn resolve(&self, instance_id: &str) -> Result<ResolvedProviderInstance, String>;

    /// Checks whether `instance_id` currently exists in the host's configured instance table.
    fn exists(&self, instance_id: &str) -> bool {
        self.resolve(instance_id).is_ok()
    }
}

/// Builds the five default built-in provider instances seeded on fresh initialization (never seeds `acp`).
pub fn default_builtin_instances() -> BTreeMap<String, ProviderInstanceConfig> {
    let mut map = BTreeMap::new();
    for &driver in BUILTIN_DRIVER_KINDS {
        let id = driver
            .default_instance_id()
            .expect("built-in drivers always have a default instance ID")
            .to_string();
        map.insert(
            id.clone(),
            ProviderInstanceConfig {
                id,
                driver,
                display_name: driver.default_display_name().to_string(),
                accent_color: Some(driver.default_accent_color()),
                enabled: true,
                builtin_default: true,
                environment: Vec::new(),
                config: driver.default_config(),
                last_permission_mode: None,
                last_model_id: None,
                last_reasoning_effort: None,
            },
        );
    }
    map
}

/// Validates an instance identifier against `^[a-zA-Z][a-zA-Z0-9_-]*$` with max length 64.
pub fn is_valid_instance_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_INSTANCE_ID_LEN
        && bytes[0].is_ascii_alphabetic()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-' || *byte == b'_')
}

/// Validates an environment variable name against `^[a-zA-Z_][a-zA-Z0-9_]*$` with max length 128.
pub fn is_valid_env_var_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= MAX_ENV_VAR_NAME_LEN
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
}

/// Validates an opaque `secretRef` handle (`sec_` followed by 8..=60 lowercase ASCII `[a-z0-9_-]`).
/// Strictly prevents directory traversal or path injection inside `<data_dir>/secrets/`.
pub fn is_valid_secret_ref(secret_ref: &str) -> bool {
    let Some(rest) = secret_ref.strip_prefix(SECRET_REF_PREFIX) else {
        return false;
    };
    (8..=60).contains(&rest.len())
        && rest
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-'))
}

/// Checks whether a bounded single-line optional string (path, project ID, model ID, etc.) is valid.
fn is_valid_optional_text(value: Option<&str>, max_len: usize) -> bool {
    value.is_none_or(|raw| {
        let trimmed = raw.trim();
        !trimmed.is_empty()
            && raw.len() <= max_len
            && !raw.chars().any(|ch| matches!(ch, '\0' | '\r' | '\n'))
    })
}

/// Validates one persisted `ProviderInstanceConfig` for bounds, driver match, env safety, and secret-ref format.
pub fn validate_provider_instance_config(instance: &ProviderInstanceConfig) -> Result<(), String> {
    if !is_valid_instance_id(&instance.id) {
        return Err("Provider 实例 ID 格式无效".into());
    }
    let trimmed_name = instance.display_name.trim();
    if trimmed_name.is_empty()
        || trimmed_name.chars().count() > MAX_DISPLAY_NAME_CHARS
        || trimmed_name.chars().any(char::is_control)
    {
        return Err("Provider 实例名称无效或超过 64 个字符".into());
    }
    if instance.config.driver() != instance.driver {
        return Err("Provider 实例配置与驱动类型不匹配".into());
    }
    if instance.builtin_default && instance.driver.default_instance_id() != Some(instance.id.as_str())
    {
        return Err("内置默认实例标识不匹配".into());
    }
    if instance.environment.len() > MAX_ENV_VARS_PER_INSTANCE {
        return Err("单个 Provider 实例的环境变量数量超过上限".into());
    }
    let mut env_names = HashSet::new();
    for entry in &instance.environment {
        if !is_valid_env_var_name(&entry.name) {
            return Err(format!("环境变量名无效：{}", entry.name));
        }
        if !env_names.insert(entry.name.as_str()) {
            return Err(format!("存在重复的环境变量：{}", entry.name));
        }
        if entry.sensitive {
            if entry.value.is_some() {
                return Err("敏感环境变量禁止以明文保存在设置中".into());
            }
            if let Some(secret_ref) = entry.secret_ref.as_deref()
                && !is_valid_secret_ref(secret_ref)
            {
                return Err("敏感环境变量凭据引用无效".into());
            }
        } else if entry.secret_ref.is_some() {
            return Err("非敏感环境变量不应携带凭据引用".into());
        }
    }
    if !is_valid_optional_text(instance.last_model_id.as_deref(), 256) {
        return Err("默认模型标识无效".into());
    }
    if !is_valid_optional_text(instance.last_reasoning_effort.as_deref(), 64) {
        return Err("默认推理强度标识无效".into());
    }
    validate_driver_config(&instance.config)
}

/// Validates driver-specific configuration bounds and opaque secret references.
fn validate_driver_config(config: &ProviderDriverConfig) -> Result<(), String> {
    let check_models = |models: &[String]| -> Result<(), String> {
        if models.len() > MAX_CUSTOM_MODELS_PER_INSTANCE {
            return Err("自定义模型数量超过上限".into());
        }
        for model in models {
            if !is_valid_optional_text(Some(model.as_str()), 256) {
                return Err("自定义模型标识无效".into());
            }
        }
        Ok(())
    };

    match config {
        ProviderDriverConfig::Claude(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.home_path.as_deref(), MAX_CONFIG_PATH_LEN)
            {
                return Err("Claude 实例路径配置无效".into());
            }
            check_models(&cfg.custom_models)
        }
        ProviderDriverConfig::Codex(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.home_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.shadow_home_path.as_deref(), MAX_CONFIG_PATH_LEN)
            {
                return Err("Codex 实例路径配置无效".into());
            }
            check_models(&cfg.custom_models)
        }
        ProviderDriverConfig::Antigravity(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.gcp_project.as_deref(), 256)
                || !is_valid_optional_text(cfg.gcp_location.as_deref(), 128)
            {
                return Err("Antigravity 实例配置无效".into());
            }
            if let Some(secret_ref) = cfg.api_key_secret_ref.as_deref()
                && !is_valid_secret_ref(secret_ref)
            {
                return Err("Antigravity API Key 凭据引用无效".into());
            }
            check_models(&cfg.custom_models)
        }
        ProviderDriverConfig::OpenCode(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.server_url.as_deref(), MAX_CONFIG_PATH_LEN)
            {
                return Err("OpenCode 实例配置无效".into());
            }
            if let Some(secret_ref) = cfg.server_password_secret_ref.as_deref()
                && !is_valid_secret_ref(secret_ref)
            {
                return Err("OpenCode 服务密码凭据引用无效".into());
            }
            check_models(&cfg.custom_models)
        }
        ProviderDriverConfig::Pi(cfg) => {
            if !is_valid_optional_text(cfg.binary_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.launch_args.as_deref(), MAX_CONFIG_PATH_LEN)
            {
                return Err("Pi 实例配置无效".into());
            }
            check_models(&cfg.custom_models)
        }
        ProviderDriverConfig::Acp(cfg) => {
            if !is_valid_optional_text(cfg.agent_id.as_deref(), 128)
                || !is_valid_optional_text(cfg.command_path.as_deref(), MAX_CONFIG_PATH_LEN)
                || !is_valid_optional_text(cfg.auth_method_id.as_deref(), 128)
            {
                return Err("通用 ACP 实例配置无效".into());
            }
            if cfg.command_args.len() > MAX_ACP_COMMAND_ARGS {
                return Err("通用 ACP 启动参数数量超过上限".into());
            }
            for arg in &cfg.command_args {
                if arg.len() > MAX_CONFIG_PATH_LEN || arg.contains('\0') {
                    return Err("通用 ACP 启动参数包含非法字符或超长".into());
                }
            }
            check_models(&cfg.custom_models)
        }
    }
}

/// Incremental FNV-1a 64-bit hasher used to produce deterministic non-secret config fingerprints.
struct Fnv1a(u64);

impl Fnv1a {
    /// Initializes the FNV-1a 64-bit offset basis.
    fn new() -> Self {
        Self(0xcbf29ce484222325)
    }

    /// Feeds one byte slice terminated by a delimiter byte to prevent boundary ambiguity.
    fn feed(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            self.0 ^= u64::from(byte);
            self.0 = self.0.wrapping_mul(0x100000001b3);
        }
        self.0 ^= 0xff;
        self.0 = self.0.wrapping_mul(0x100000001b3);
    }

    /// Feeds an optional string with a presence tag byte.
    fn feed_opt(&mut self, opt: Option<&str>) {
        match opt {
            Some(value) => {
                self.feed(&[1]);
                self.feed(value.as_bytes());
            }
            None => self.feed(&[0]),
        }
    }

    /// Feeds a length-prefixed list of strings.
    fn feed_vec(&mut self, items: &[String]) {
        self.feed(&(items.len() as u64).to_le_bytes());
        for item in items {
            self.feed(item.as_bytes());
        }
    }

    /// Finalizes the 64-bit hash as a 16-character lowercase hex string.
    fn finish(self) -> String {
        format!("{:016x}", self.0)
    }
}

/// Computes a deterministic non-secret FNV-1a hex fingerprint for an instance's persisted config + env descriptors.
/// Used by Rust and TS catalog caches so config edits immediately invalidate stale cache entries.
pub fn compute_config_fingerprint(
    driver: ProviderDriverKind,
    config: &ProviderDriverConfig,
    environment: &[ProviderEnvVarEntry],
) -> String {
    let mut hasher = Fnv1a::new();
    hasher.feed(driver.as_str().as_bytes());
    match config {
        ProviderDriverConfig::Claude(cfg) => {
            hasher.feed(b"claude");
            hasher.feed_opt(cfg.binary_path.as_deref());
            hasher.feed_opt(cfg.home_path.as_deref());
            hasher.feed_vec(&cfg.custom_models);
        }
        ProviderDriverConfig::Codex(cfg) => {
            hasher.feed(b"codex");
            hasher.feed_opt(cfg.binary_path.as_deref());
            hasher.feed_opt(cfg.home_path.as_deref());
            hasher.feed_opt(cfg.shadow_home_path.as_deref());
            hasher.feed_vec(&cfg.custom_models);
        }
        ProviderDriverConfig::Antigravity(cfg) => {
            hasher.feed(b"antigravity");
            hasher.feed_opt(cfg.binary_path.as_deref());
            hasher.feed(format!("{:?}", cfg.auth_method).as_bytes());
            hasher.feed_opt(cfg.api_key_secret_ref.as_deref());
            hasher.feed_opt(cfg.gcp_project.as_deref());
            hasher.feed_opt(cfg.gcp_location.as_deref());
            hasher.feed_vec(&cfg.custom_models);
        }
        ProviderDriverConfig::OpenCode(cfg) => {
            hasher.feed(b"opencode");
            hasher.feed_opt(cfg.binary_path.as_deref());
            hasher.feed_opt(cfg.server_url.as_deref());
            hasher.feed_opt(cfg.server_password_secret_ref.as_deref());
            hasher.feed_vec(&cfg.custom_models);
        }
        ProviderDriverConfig::Pi(cfg) => {
            hasher.feed(b"pi");
            hasher.feed_opt(cfg.binary_path.as_deref());
            hasher.feed_opt(cfg.launch_args.as_deref());
            hasher.feed_vec(&cfg.custom_models);
        }
        ProviderDriverConfig::Acp(cfg) => {
            hasher.feed(b"acp");
            hasher.feed(format!("{:?}", cfg.source).as_bytes());
            hasher.feed_opt(cfg.agent_id.as_deref());
            hasher.feed_opt(cfg.command_path.as_deref());
            hasher.feed_vec(&cfg.command_args);
            hasher.feed_opt(cfg.auth_method_id.as_deref());
            hasher.feed_opt(cfg.distribution.map(|d| match d {
                AcpDistributionKind::Binary => "binary",
                AcpDistributionKind::Npx => "npx",
                AcpDistributionKind::Uvx => "uvx",
            }));
            hasher.feed_vec(&cfg.custom_models);
        }
    }

    let mut sorted_env: Vec<&ProviderEnvVarEntry> = environment.iter().collect();
    sorted_env.sort_by(|a, b| a.name.cmp(&b.name));
    for entry in sorted_env {
        hasher.feed(entry.name.as_bytes());
        hasher.feed(&[u8::from(entry.sensitive)]);
        if entry.sensitive {
            hasher.feed_opt(entry.secret_ref.as_deref());
        } else {
            hasher.feed_opt(entry.value.as_deref());
        }
    }
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies fresh default built-in instances seed exactly the 5 first-class providers and never seed `acp`.
    #[test]
    fn default_builtin_instances_seed_five_builtins_and_no_acp() {
        let defaults = default_builtin_instances();
        let keys: Vec<&str> = defaults.keys().map(String::as_str).collect();
        assert_eq!(keys, vec!["antigravity", "claude", "codex", "opencode", "pi"]);
        assert!(!defaults.contains_key("acp"));
        for instance in defaults.values() {
            assert!(instance.enabled);
            assert!(instance.builtin_default);
            assert!(validate_provider_instance_config(instance).is_ok());
        }
    }

    /// Verifies instance ID, env var name, secretRef, and sensitive-value-forbidden validation rules.
    #[test]
    fn validates_instance_identifiers_env_vars_and_secret_safety() {
        assert!(is_valid_instance_id("claude"));
        assert!(is_valid_instance_id("claude_work-2"));
        assert!(!is_valid_instance_id(""));
        assert!(!is_valid_instance_id("1invalid"));
        assert!(!is_valid_instance_id("bad/path"));
        assert!(!is_valid_instance_id(&"a".repeat(MAX_INSTANCE_ID_LEN + 1)));

        assert!(is_valid_env_var_name("OPENAI_API_KEY"));
        assert!(is_valid_env_var_name("_LOCAL_VAR_2"));
        assert!(!is_valid_env_var_name("2BAD"));
        assert!(!is_valid_env_var_name("BAD-NAME"));

        assert!(is_valid_secret_ref("sec_0123456789abcdef"));
        assert!(!is_valid_secret_ref("sec_../escape"));
        assert!(!is_valid_secret_ref("raw_secret"));

        let mut bad = default_builtin_instances().remove("claude").unwrap();
        bad.environment.push(ProviderEnvVarEntry {
            name: "ANTHROPIC_API_KEY".into(),
            sensitive: true,
            value: Some("sk-ant-plaintext-forbidden".into()),
            secret_ref: Some("sec_0123456789abcdef".into()),
        });
        assert!(validate_provider_instance_config(&bad).is_err());
    }

    /// Verifies runtime secrets never appear in `ProviderSettings` `Debug` output or sanitized copies.
    #[test]
    fn provider_settings_never_exposes_runtime_secrets_in_debug_or_sanitized() {
        let mut settings = ProviderSettings::new("opencode");
        settings.instance_id = Some("opencode-remote".into());
        settings.runtime.server_password = Some("ultra-secret-password".into());
        settings.runtime.api_key = Some("AIza-ultra-secret-key".into());
        settings
            .runtime
            .environment
            .push(("MY_TOKEN".into(), "tok-super-secret".into()));
        settings
            .runtime
            .secret_values
            .push("tok-super-secret".into());

        let debug = format!("{settings:?}");
        for secret in [
            "ultra-secret-password",
            "AIza-ultra-secret-key",
            "tok-super-secret",
        ] {
            assert!(!debug.contains(secret), "secret leaked into Debug: {secret}");
        }

        let sanitized = settings.sanitized();
        assert!(sanitized.runtime.server_password.is_none());
        assert!(sanitized.runtime.api_key.is_none());
        assert!(sanitized.runtime.environment.is_empty());
        assert!(sanitized.runtime.secret_values.is_empty());
    }

    /// Verifies config fingerprint changes when driver config or secretRef changes.
    #[test]
    fn config_fingerprint_distinguishes_distinct_configs() {
        let cfg1 = ProviderDriverConfig::Claude(ClaudeInstanceConfig {
            binary_path: None,
            home_path: Some("/home/personal/.claude".into()),
            custom_models: vec![],
        });
        let cfg2 = ProviderDriverConfig::Claude(ClaudeInstanceConfig {
            binary_path: None,
            home_path: Some("/home/work/.claude".into()),
            custom_models: vec![],
        });
        let fp1 = compute_config_fingerprint(ProviderDriverKind::Claude, &cfg1, &[]);
        let fp2 = compute_config_fingerprint(ProviderDriverKind::Claude, &cfg2, &[]);
        assert_ne!(fp1, fp2);
    }
}
