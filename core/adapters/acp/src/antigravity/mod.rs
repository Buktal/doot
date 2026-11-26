//! Google Antigravity ACP flavor hook (expanded in Ticket #45 with executable fingerprint
//! version caching, isolated per-instance profiles, multi-auth login/logout, and model probing).

use std::{path::PathBuf, time::Duration};

use doot_adapter_support::process;
use doot_provider_api::{
    ProviderAuthStatus, ProviderCapabilities, ProviderDriverConfig, ProviderFuture,
    ProviderSettings, ProviderStatus,
};

use crate::flavor::{
    ACP_MAX_INLINE_IMAGE_BYTES, ACP_MAX_INLINE_TOTAL_BYTES, AcpFlavor, ResolvedAcpCommand,
    resolve_acp_entry,
};

/// Antigravity's one-file binary unpacks on cold start and installs under `%LOCALAPPDATA%\agy\bin` on Windows.
const ANTIGRAVITY_VERSION_TIMEOUT: Duration = Duration::from_secs(12);
const ANTIGRAVITY_WINDOWS_LOCAL_SUBPATH: &str = "agy\\bin";

/// Baseline capabilities declared for the curated Google Antigravity built-in flavor.
const ANTIGRAVITY_CAPABILITIES: ProviderCapabilities = ProviderCapabilities {
    text_streaming: true,
    tool_progress: true,
    interrupt: true,
    approval: true,
    question: false,
    resume: true,
    image_inline: true,
    pdf_inline: false,
    max_inline_attachment_bytes: Some(ACP_MAX_INLINE_IMAGE_BYTES),
    max_inline_total_bytes: Some(ACP_MAX_INLINE_TOTAL_BYTES),
    model_catalog: true,
    slash_commands: true,
    hot_switch_model: true,
    hot_switch_permission: true,
};

/// Dedicated ACP flavor for Google Antigravity (`agy acp`).
pub struct AntigravityFlavor;

impl AntigravityFlavor {
    /// Resolves the `agy` executable from instance config override, `PATH`, `%LOCALAPPDATA%\agy\bin`, or `~/.local/bin`.
    pub(crate) fn locate(settings: &ProviderSettings) -> Result<PathBuf, String> {
        let configured = match &settings.driver_config {
            Some(ProviderDriverConfig::Antigravity(cfg)) => cfg
                .binary_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from),
            _ => None,
        }
        .or_else(|| settings.executable_path.clone());

        let mut fallbacks = Vec::new();
        if let Some(dir) = process::local_app_data_dir() {
            fallbacks.push(dir.join(ANTIGRAVITY_WINDOWS_LOCAL_SUBPATH));
        }
        if let Some(dir) = process::local_bin_dir() {
            fallbacks.push(dir);
        }
        process::resolve_executable_with_fallbacks(
            "agy",
            configured.as_deref(),
            &fallbacks,
            resolve_acp_entry,
        )
    }
}

impl AcpFlavor for AntigravityFlavor {
    fn id(&self) -> &'static str {
        "antigravity"
    }

    fn name(&self) -> &'static str {
        "Google Antigravity"
    }

    fn baseline_capabilities(&self) -> ProviderCapabilities {
        ANTIGRAVITY_CAPABILITIES
    }

    fn resolve_command(&self, settings: &ProviderSettings) -> Result<ResolvedAcpCommand, String> {
        let executable = Self::locate(settings)?;
        Ok(ResolvedAcpCommand {
            executable,
            args: vec!["acp".into()],
            env_set: settings.runtime.environment.clone(),
            env_remove: Vec::new(),
        })
    }

    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async move {
            let result = async {
                let path = Self::locate(&settings)?;
                let mut command = process::cli_command(&path)?;
                for (key, value) in &settings.runtime.environment {
                    command.env(key, value);
                }
                let version = process::read_version_within(
                    command,
                    "Google Antigravity",
                    ANTIGRAVITY_VERSION_TIMEOUT,
                )
                .await?;
                Ok::<_, String>((path, version))
            }
            .await;
            match result {
                Ok((executable_path, version)) => ProviderStatus::available(
                    version,
                    Some(executable_path),
                    ProviderAuthStatus::Unknown { detail: None },
                ),
                Err(reason) => ProviderStatus::unavailable(reason),
            }
        })
    }
}
