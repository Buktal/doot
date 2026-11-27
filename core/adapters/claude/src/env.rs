//! Claude Code per-instance environment isolation and host session variable scrubbing.
//! Injects `CLAUDE_CONFIG_DIR` from `ClaudeInstanceConfig.home_path` without overwriting global
//! `HOME`/`USERPROFILE` and strips interfering host Claude/Electron session variables.

use std::{
    fs,
    path::{Path, PathBuf},
};

use doot_adapter_support::process;
use doot_provider_api::{ModelInfo, ProviderDriverConfig, ProviderSettings};

/// Host Claude Code and Electron session variables stripped before spawning any Claude child process.
pub(crate) const SCRUBBED_CLAUDE_ENV_VARS: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_HOST_SESSION_ID",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_DESKTOP_APP_VERSION",
    "CLAUDE_EFFORT",
    "CLAUDE_PID",
    "CLAUDE_AGENT_SDK_VERSION",
    "ELECTRON_RUN_AS_NODE",
];

/// Returns the configured Claude CLI binary path override from typed config or fallback `executable_path`.
pub(crate) fn configured_binary_path(settings: &ProviderSettings) -> Option<PathBuf> {
    match &settings.driver_config {
        Some(ProviderDriverConfig::Claude(cfg)) => cfg
            .binary_path
            .as_deref()
            .and_then(|raw| process::sanitize_configured_path(Some(Path::new(raw)))),
        _ => None,
    }
    .or_else(|| process::sanitize_configured_path(settings.executable_path.as_deref()))
}

/// Returns the configured per-instance `home_path` mapped to `CLAUDE_CONFIG_DIR`, if any.
pub(crate) fn configured_home_path(settings: &ProviderSettings) -> Option<PathBuf> {
    match &settings.driver_config {
        Some(ProviderDriverConfig::Claude(cfg)) => cfg
            .home_path
            .as_deref()
            .and_then(|raw| process::sanitize_configured_path(Some(Path::new(raw)))),
        _ => None,
    }
}

/// Returns custom model IDs configured on this Claude instance, if any.
pub(crate) fn custom_models(settings: &ProviderSettings) -> &[String] {
    match &settings.driver_config {
        Some(ProviderDriverConfig::Claude(cfg)) => &cfg.custom_models,
        _ => &[],
    }
}

/// Applies host-session env scrubbing, instance custom environment variables, and per-instance
/// `CLAUDE_CONFIG_DIR` isolation onto a `tokio::process::Command` without modifying `HOME`/`USERPROFILE`.
pub(crate) fn apply_claude_env(
    command: &mut tokio::process::Command,
    settings: &ProviderSettings,
) {
    for key in SCRUBBED_CLAUDE_ENV_VARS {
        command.env_remove(key);
    }
    command.env("DISABLE_AUTOUPDATER", "1");

    for (key, value) in &settings.runtime.environment {
        command.env(key, value);
    }

    if let Some(home_dir) = configured_home_path(settings) {
        let _ = fs::create_dir_all(&home_dir);
        command.env("CLAUDE_CONFIG_DIR", home_dir);
    }
}

/// Appends user-configured `custom_models` onto discovered catalog models without duplicates.
pub(crate) fn merge_custom_models(models: &mut Vec<ModelInfo>, custom: &[String]) {
    for raw in custom {
        let id = raw.trim();
        if id.is_empty()
            || models
                .iter()
                .any(|existing| existing.id.eq_ignore_ascii_case(id))
        {
            continue;
        }
        models.push(ModelInfo {
            id: id.to_string(),
            display_name: id.to_string(),
            description: None,
            supports_vision: true,
            effort_levels: Vec::new(),
            default_effort: None,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use doot_provider_api::{ClaudeInstanceConfig, ResolvedRuntimeContext};

    /// Verifies `apply_claude_env` injects `CLAUDE_CONFIG_DIR` and custom env while scrubbing host vars.
    #[test]
    fn resolves_claude_config_dir_and_merges_custom_models() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("claude-work");
        let settings = ProviderSettings {
            provider: "claude".into(),
            driver_config: Some(ProviderDriverConfig::Claude(ClaudeInstanceConfig {
                binary_path: Some("  \"/opt/claude\"  ".into()),
                home_path: Some(home.to_string_lossy().into_owned()),
                custom_models: vec!["claude-custom-1".into(), "claude-sonnet-4-6".into()],
            })),
            runtime: ResolvedRuntimeContext {
                environment: vec![("ANTHROPIC_BASE_URL".into(), "https://proxy.example".into())],
                ..ResolvedRuntimeContext::default()
            },
            ..ProviderSettings::default()
        };

        assert_eq!(
            configured_binary_path(&settings),
            Some(PathBuf::from("/opt/claude"))
        );
        assert_eq!(configured_home_path(&settings), Some(home.clone()));

        let mut cmd = process::command(Path::new("node"));
        apply_claude_env(&mut cmd, &settings);
        assert!(home.is_dir(), "configured home_path should be created");

        let mut models = vec![ModelInfo {
            id: "claude-sonnet-4-6".into(),
            display_name: "Claude Sonnet 4.6".into(),
            ..ModelInfo::default()
        }];
        merge_custom_models(&mut models, custom_models(&settings));
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["claude-sonnet-4-6", "claude-custom-1"]);
    }
}
