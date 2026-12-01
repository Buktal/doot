//! Extension seam separating generic local-command ACP execution from vendor-specific
//! ACP flavor crates (such as `pamu-adapter-antigravity`).

use std::{
    any::Any,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use agent_client_protocol::{
    Client,
    schema::ProtocolVersion,
    v1::schema::{AgentCapabilities, InitializeRequest},
};
use tokio::time::timeout;

use pamu_adapter_support::process::{self, CliProbeError};
use pamu_provider_api::{
    AcpSourceKind, PermissionMode, ProviderAuthStatus, ProviderCapabilities, ProviderCatalog,
    ProviderDriverConfig, ProviderFuture, ProviderSettings, ProviderStatus,
    ProviderUnavailableKind,
};

use crate::{HANDSHAKE, transport};

/// Inline image caps advertised when an ACP peer negotiates `promptCapabilities.image = true`.
pub const ACP_MAX_INLINE_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
pub const ACP_MAX_INLINE_TOTAL_BYTES: u64 = 50 * 1024 * 1024;

/// Concrete executable, literal argument vector, and environment mutations for spawning an ACP subprocess.
/// Carries an optional RAII `temp_guard` dropped after the subprocess exits (used by Antigravity run-temp cleanup).
#[derive(Clone, Debug)]
pub struct ResolvedAcpCommand {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub env_set: Vec<(String, String)>,
    pub env_remove: Vec<String>,
    pub temp_guard: Option<Arc<dyn Any + Send + Sync>>,
}

/// Extension hook allowing vendor flavors (e.g. Antigravity) to customize discovery, probing,
/// environment isolation, catalog refresh, runtime mode memory, and capability refinement while
/// sharing the ACP v1 session engine.
pub trait AcpFlavor: Send + Sync {
    /// Returns the registered provider driver identifier (e.g. `"acp"` or `"antigravity"`).
    fn id(&self) -> &'static str;

    /// Returns the human-readable driver display name.
    fn name(&self) -> &'static str;

    /// Returns the honest static capability baseline advertised before a live `initialize` handshake.
    fn baseline_capabilities(&self) -> ProviderCapabilities;

    /// Resolves the concrete executable, literal argument vector, and process environment for `settings`.
    fn resolve_command(
        &self,
        settings: &ProviderSettings,
    ) -> Result<ResolvedAcpCommand, CliProbeError>;

    /// Probes availability, version, auth status, and optional negotiated capabilities for `settings`.
    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus>;

    /// Optional flavor-specific catalog probe (returns `None` to use the generic ACP catalog probe).
    fn list_catalog(
        &self,
        _workspace: PathBuf,
        _settings: ProviderSettings,
    ) -> Option<ProviderFuture<Result<ProviderCatalog, String>>> {
        None
    }

    /// Optional flavor hook invoked when ACP `session/new` or `session/resume` reports advertised mode IDs.
    fn on_session_modes_observed(&self, _settings: &ProviderSettings, _modes: &[String]) {}

    /// Selects the target ACP `session/set_mode` identifier for `permission_mode`.
    /// Defaults to `read_only_mode` under `PermissionMode::ReadOnly` and `default_mode` otherwise.
    fn preferred_acp_session_mode(
        &self,
        _settings: &ProviderSettings,
        permission_mode: PermissionMode,
        default_mode: Option<&str>,
        read_only_mode: Option<&str>,
    ) -> Option<String> {
        if permission_mode == PermissionMode::ReadOnly {
            read_only_mode.map(str::to_string)
        } else {
            default_mode.map(str::to_string)
        }
    }

    /// Optional flavor hook refining negotiated capabilities after ACP `initialize`.
    fn refine_capabilities(
        &self,
        negotiated: ProviderCapabilities,
        _agent_caps: &AgentCapabilities,
    ) -> ProviderCapabilities {
        negotiated
    }
}

/// Computes honest runtime capabilities from a flavor baseline plus ACP `initialize` `AgentCapabilities`.
pub fn negotiate_initialize_capabilities(
    baseline: ProviderCapabilities,
    agent_caps: &AgentCapabilities,
) -> ProviderCapabilities {
    let image_inline = agent_caps.prompt_capabilities.image;
    let resume = agent_caps.load_session || agent_caps.session_capabilities.resume.is_some();
    ProviderCapabilities {
        text_streaming: true,
        tool_progress: baseline.tool_progress,
        interrupt: true,
        approval: true,
        question: false,
        resume,
        image_inline,
        pdf_inline: false,
        max_inline_attachment_bytes: image_inline.then_some(ACP_MAX_INLINE_IMAGE_BYTES),
        max_inline_total_bytes: image_inline.then_some(ACP_MAX_INLINE_TOTAL_BYTES),
        model_catalog: baseline.model_catalog,
        slash_commands: baseline.slash_commands,
        hot_switch_model: baseline.hot_switch_model,
        hot_switch_permission: baseline.hot_switch_permission,
    }
}

/// Resolves a user-supplied executable path or bare command name on `PATH` / `~/.local/bin`.
pub fn resolve_acp_entry(path: &Path) -> Option<PathBuf> {
    process::native_entry(path)
        .or_else(|| process::node_script_entry(path))
        .or_else(|| process::cmd_shim_entry(path))
}

/// Resolves a custom command string that may be either a file path or a bare command name in `PATH`.
pub(crate) fn resolve_local_command_path(raw: &str) -> Result<PathBuf, CliProbeError> {
    let cleaned = process::sanitize_configured_path(Some(Path::new(raw)))
        .ok_or_else(|| "请填写有效的本地 ACP 可执行命令路径".to_string())?;
    let looks_like_path = cleaned.is_absolute()
        || cleaned.components().count() > 1
        || raw.contains('/')
        || raw.contains('\\');
    if looks_like_path {
        return resolve_acp_entry(&cleaned).ok_or_else(|| CliProbeError {
            kind: ProviderUnavailableKind::ExecutableNotFound,
            message: format!("找不到可执行的 ACP 命令：{}", cleaned.display()),
        });
    }
    let fallbacks: Vec<PathBuf> = process::local_bin_dir().into_iter().collect();
    let name = cleaned
        .to_str()
        .ok_or_else(|| "ACP 命令名称无法用 UTF-8 表示".to_string())?;
    process::resolve_executable_with_fallbacks(name, None, &fallbacks, resolve_acp_entry)
}

/// Applies resolved literal args, env removals, and env additions onto a `tokio::process::Command`.
pub fn build_spawn_command(
    resolved: &ResolvedAcpCommand,
    workspace: Option<&Path>,
) -> Result<tokio::process::Command, String> {
    let mut command = process::cli_command(&resolved.executable)?;
    command.args(&resolved.args);
    if let Some(dir) = workspace {
        command.current_dir(dir);
    }
    for key in &resolved.env_remove {
        command.env_remove(key);
    }
    for (key, value) in &resolved.env_set {
        command.env(key, value);
    }
    Ok(command)
}

/// Conservative baseline capabilities for generic ACP local instances prior to `initialize` handshake.
pub const GENERIC_ACP_BASELINE_CAPABILITIES: ProviderCapabilities = ProviderCapabilities {
    text_streaming: true,
    tool_progress: false,
    interrupt: true,
    approval: true,
    question: false,
    resume: false,
    image_inline: false,
    pdf_inline: false,
    max_inline_attachment_bytes: None,
    max_inline_total_bytes: None,
    model_catalog: false,
    slash_commands: false,
    hot_switch_model: false,
    hot_switch_permission: false,
};

/// Generic ACP flavor executing arbitrary user-configured `local` commands with literal argument arrays.
/// Reserves `AcpSourceKind::Registry` cleanly for Step 23.
pub struct GenericLocalFlavor;

impl AcpFlavor for GenericLocalFlavor {
    /// Returns the registered driver identifier for generic local ACP instances.
    fn id(&self) -> &'static str {
        "acp"
    }

    /// Returns the display name for generic local ACP instances.
    fn name(&self) -> &'static str {
        "Generic ACP"
    }

    /// Returns the conservative pre-negotiation capability baseline for generic ACP peers.
    fn baseline_capabilities(&self) -> ProviderCapabilities {
        GENERIC_ACP_BASELINE_CAPABILITIES
    }

    /// Resolves the configured local command path, literal arguments, and custom environment.
    fn resolve_command(
        &self,
        settings: &ProviderSettings,
    ) -> Result<ResolvedAcpCommand, CliProbeError> {
        let (command_str, args) = match &settings.driver_config {
            Some(ProviderDriverConfig::Acp(cfg)) => {
                if cfg.source == AcpSourceKind::Registry {
                    return Err(
                        "通用 ACP Registry 在线目录将在后续版本支持，当前请使用本地自定义命令模式"
                            .into(),
                    );
                }
                let cmd = cfg
                    .command_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| {
                        settings
                            .executable_path
                            .as_deref()
                            .and_then(|p| p.to_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                    })
                    .ok_or_else(|| "请为通用 ACP 实例配置本地可执行命令".to_string())?;
                (cmd, cfg.command_args.clone())
            }
            _ => {
                let cmd = settings
                    .executable_path
                    .as_deref()
                    .and_then(|p| p.to_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .ok_or_else(|| "请为通用 ACP 实例配置本地可执行命令".to_string())?;
                (cmd, Vec::new())
            }
        };

        let executable = resolve_local_command_path(&command_str)?;
        Ok(ResolvedAcpCommand {
            executable,
            args,
            env_set: settings.runtime.environment.clone(),
            env_remove: Vec::new(),
            temp_guard: None,
        })
    }

    /// Probes generic ACP readiness via a short-lived `initialize` handshake and returns negotiated capabilities.
    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        let baseline = self.baseline_capabilities();
        let resolved = self.resolve_command(&settings);
        Box::pin(async move {
            let resolved = match resolved {
                Ok(cmd) => cmd,
                Err(error) => return ProviderStatus::unavailable_kind(error.kind, error.message),
            };
            match probe_via_initialize(&resolved, baseline).await {
                Ok((version, capabilities)) => ProviderStatus::Available {
                    version,
                    executable_path: Some(resolved.executable),
                    auth: ProviderAuthStatus::Unknown { detail: None },
                    diagnostics: None,
                    capabilities: Some(capabilities),
                },
                Err(error) => ProviderStatus::unavailable_kind(error.kind, error.message),
            }
        })
    }
}

/// Probes a local ACP command via a short-lived ACP v1 `initialize` handshake to verify protocol
/// readiness, read `agentInfo.version`, and return honest negotiated capabilities.
async fn probe_via_initialize(
    resolved: &ResolvedAcpCommand,
    baseline: ProviderCapabilities,
) -> Result<(String, ProviderCapabilities), CliProbeError> {
    let command = build_spawn_command(resolved, None).map_err(|message| CliProbeError {
        kind: ProviderUnavailableKind::LaunchFailed,
        message,
    })?;
    let (mut child, stdin, stdout) =
        process::spawn_piped(command).map_err(|message| CliProbeError {
            kind: ProviderUnavailableKind::LaunchFailed,
            message,
        })?;
    let peer = transport::bridge(stdin, stdout);

    let handshake = timeout(HANDSHAKE, async {
        Client
            .v1()
            .name("Pamu")
            .connect_with(peer, async |cx| {
                cx.send_request(InitializeRequest::new(ProtocolVersion::V1))
                    .block_task()
                    .await
            })
            .await
    })
    .await;

    if timeout(Duration::from_secs(2), child.wait()).await.is_err() {
        let _ = child.kill_tree().await;
    }

    match handshake {
        Ok(Ok(response)) => {
            let version = response
                .agent_info
                .as_ref()
                .map(|info| info.version.trim().to_string())
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| "ACP v1".into());
            let capabilities =
                negotiate_initialize_capabilities(baseline, &response.agent_capabilities);
            Ok((version, capabilities))
        }
        Ok(Err(error)) => Err(CliProbeError::other(format!("ACP 握手探测失败：{error}"))),
        Err(_) => Err(CliProbeError::other("ACP 握手探测超时")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies that subprocess launch failures during generic ACP handshake probing preserve
    /// `ProviderUnavailableKind::LaunchFailed` rather than collapsing to `Other`.
    #[tokio::test]
    async fn probe_via_initialize_reports_launch_failed_when_executable_cannot_spawn() {
        let missing =
            std::env::temp_dir().join(format!("pamu-acp-missing-probe-{}", std::process::id()));
        let resolved = ResolvedAcpCommand {
            executable: missing,
            args: Vec::new(),
            env_set: Vec::new(),
            env_remove: Vec::new(),
            temp_guard: None,
        };
        let error = probe_via_initialize(&resolved, GenericLocalFlavor.baseline_capabilities())
            .await
            .expect_err("missing executable must fail to launch");
        assert_eq!(error.kind, ProviderUnavailableKind::LaunchFailed);
    }
}
