//! Desktop host Tauri IPC commands for offline redacted diagnostic bundle preview and atomic `.zip` export.
//! Strictly offline (zero network calls), guarded by `require_main_window`, and drops transient secrets immediately.

use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use doot_agent_runtime::{
    AgentRuntime, BuiltDiagnosticBundle, DIAGNOSTIC_BUNDLE_MAX_BYTES, DiagnosticBundleBuilder,
    DiagnosticBundleExportResult, DiagnosticBundleInput, DiagnosticBundlePreview,
    DiagnosticProviderEnvSnapshot, DiagnosticProviderSnapshot, DiagnosticSettingsSnapshot,
    diagnostics::{self, numbered_message, stage},
    model::{ProviderDriverConfig, ProviderInstanceConfig},
};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::{
    fs_atomic::rename_with_retry,
    local_logs::LocalLogs,
    secrets::InstanceSecretStore,
    settings::{DesktopSettings, LanguagePreference, SettingsStore, ThemePreference},
    startup::require_main_window,
};

/// Generates an in-memory redacted diagnostic bundle preview without writing any user-facing export file.
#[tauri::command]
pub async fn shell_preview_diagnostic_bundle(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
) -> Result<DiagnosticBundlePreview, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let built = build_host_diagnostic_bundle(window.app_handle(), runtime.inner()).await?;
    Ok(built.preview)
}

/// Builds a redacted diagnostic `.zip`, prompts for a native Save path, and writes the archive atomically offline.
#[tauri::command]
pub async fn shell_export_diagnostic_bundle(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
) -> Result<DiagnosticBundleExportResult, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let built = build_host_diagnostic_bundle(window.app_handle(), runtime.inner()).await?;

    let (tx, rx) = oneshot::channel();
    window
        .app_handle()
        .dialog()
        .file()
        .set_parent(&window)
        .set_file_name(&built.preview.suggested_file_name)
        .add_filter("ZIP Archive", &["zip"])
        .save_file(move |selection| {
            let _ = tx.send(selection);
        });

    let selection = rx.await.map_err(|_| {
        let error_id = diagnostics::failure(stage::DIAGNOSTICS, "无法读取诊断包保存路径");
        numbered_message("无法读取诊断包保存路径", error_id)
    })?;

    let Some(FilePath::Path(target_path)) = selection else {
        return Ok(DiagnosticBundleExportResult {
            saved: false,
            file_path: None,
            bytes_written: 0,
            truncated: built.preview.truncated,
            included_events: built.preview.included_events,
            omitted_events: built.preview.omitted_events,
        });
    };

    let bytes = built.zip_bytes;
    let bytes_written = bytes.len() as u64;
    let write_target = target_path.clone();
    tokio::task::spawn_blocking(move || write_zip_atomically(&write_target, &bytes))
        .await
        .map_err(|_| {
            let error_id = diagnostics::failure(stage::DIAGNOSTICS, "诊断包写入任务异常中止");
            numbered_message("无法保存诊断包", error_id)
        })?
        .map_err(|_| {
            let error_id = diagnostics::failure(stage::DIAGNOSTICS, "无法将诊断包写入目标路径");
            numbered_message(
                "无法将诊断包写入所选位置，请检查目录写入权限后重试",
                error_id,
            )
        })?;

    diagnostics::info(stage::DIAGNOSTICS, "已离线导出脱敏诊断包");
    Ok(DiagnosticBundleExportResult {
        saved: true,
        file_path: Some(target_path.to_string_lossy().into_owned()),
        bytes_written,
        truncated: built.preview.truncated,
        included_events: built.preview.included_events,
        omitted_events: built.preview.omitted_events,
    })
}

/// Collects host state + transient secrets and executes `DiagnosticBundleBuilder::build` off the async executor.
async fn build_host_diagnostic_bundle(
    app: &AppHandle,
    runtime: &AgentRuntime,
) -> Result<BuiltDiagnosticBundle, String> {
    // Flush active buffered diagnostic records to disk before reading rotated logs.
    log::logger().flush();

    let local_logs = app.state::<LocalLogs>();
    let log_dir = local_logs.directory.clone();
    let run_id = local_logs.run_id.to_string();
    let log_failure_id = local_logs.log_failure_id.map(|id| id.to_string());
    let app_version = app.package_info().version.to_string();

    let settings_snapshot = app.state::<Arc<SettingsStore>>().current();
    let owned_refs: Vec<String> = settings_snapshot
        .provider_instances
        .values()
        .flat_map(ProviderInstanceConfig::owned_secret_refs)
        .collect();
    let known_secrets = app
        .state::<Arc<InstanceSecretStore>>()
        .collect_all_secret_values(&owned_refs);

    let workspace_roots: Vec<PathBuf> = runtime
        .workspaces()
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|workspace| workspace.path)
        .collect();

    let generated_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    let input = DiagnosticBundleInput {
        app_version,
        run_id,
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        packaging: detect_packaging_kind().to_string(),
        generated_at_ms,
        home_dir: resolve_user_home_dir(),
        log_dir,
        log_failure_id,
        workspace_roots,
        known_secrets,
        settings: build_settings_snapshot(&settings_snapshot),
        providers: settings_snapshot
            .provider_instances
            .values()
            .map(build_provider_snapshot)
            .collect(),
        max_bytes: DIAGNOSTIC_BUNDLE_MAX_BYTES,
    };

    tokio::task::spawn_blocking(move || DiagnosticBundleBuilder::build(input))
        .await
        .map_err(|_| {
            let error_id = diagnostics::failure(stage::DIAGNOSTICS, "诊断包构建任务异常中止");
            numbered_message("无法生成诊断包", error_id)
        })?
        .map_err(|error| {
            let error_id = diagnostics::failure(stage::DIAGNOSTICS, error.summary());
            numbered_message(error.summary(), error_id)
        })
}

/// Atomically writes `bytes` to `target` via a sibling `.tmp` file, `sync_all`, and retried rename.
/// Always cleans up the temporary sibling file on any failure so partial `.zip` files are never left behind.
pub(crate) fn write_zip_atomically(target: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = target
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let temp_path = parent.join(format!(".doot-diag-{}.tmp", Uuid::new_v4().simple()));

    let write_result = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(error);
    }

    if let Err(error) = rename_with_retry(&temp_path, target) {
        let _ = fs::remove_file(&temp_path);
        return Err(error);
    }
    Ok(())
}

/// Identifies the current desktop packaging format (`dev`, `nsis`, `dmg`, `appimage`, or `deb`).
fn detect_packaging_kind() -> &'static str {
    if cfg!(debug_assertions) {
        return "dev";
    }
    #[cfg(target_os = "windows")]
    {
        "nsis"
    }
    #[cfg(target_os = "macos")]
    {
        "dmg"
    }
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("APPIMAGE").is_some() {
            "appimage"
        } else {
            "deb"
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        "unknown"
    }
}

/// Resolves the current OS user home directory for `~` path redaction.
fn resolve_user_home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .filter(|val| !val.is_empty())
            .map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME")
            .filter(|val| !val.is_empty())
            .map(PathBuf::from)
    }
}

/// Projects `DesktopSettings` into the whitelisted `DiagnosticSettingsSnapshot` structure.
fn build_settings_snapshot(settings: &DesktopSettings) -> DiagnosticSettingsSnapshot {
    DiagnosticSettingsSnapshot {
        version: settings.version,
        theme: match settings.theme {
            ThemePreference::System => "system",
            ThemePreference::Light => "light",
            ThemePreference::Dark => "dark",
        }
        .to_string(),
        language: match settings.language {
            LanguagePreference::System => "system",
            LanguagePreference::ZhCn => "zh-cn",
            LanguagePreference::EnUs => "en-us",
        }
        .to_string(),
        window_maximized: settings.window.map(|w| w.maximized),
        default_provider_instance_id: settings.default_provider_instance_id.clone(),
        onboarding_dismissed: settings.onboarding_dismissed,
        terminal_shell: settings.terminal_shell.clone(),
        provider_instance_count: settings.provider_instances.len(),
    }
}

/// Projects one `ProviderInstanceConfig` into a secret-free `DiagnosticProviderSnapshot`.
fn build_provider_snapshot(instance: &ProviderInstanceConfig) -> DiagnosticProviderSnapshot {
    let executable_path;
    let mut home_path = None;
    let mut shadow_home_path = None;
    let mut server_url = None;
    let mut auth_method = None;
    let mut has_api_key = false;
    let mut has_server_password = false;
    let mut launch_args = Vec::new();
    let custom_models;

    match &instance.config {
        ProviderDriverConfig::Claude(cfg) => {
            executable_path = cfg.binary_path.clone();
            home_path = cfg.home_path.clone();
            custom_models = cfg.custom_models.clone();
        }
        ProviderDriverConfig::Codex(cfg) => {
            executable_path = cfg.binary_path.clone();
            home_path = cfg.home_path.clone();
            shadow_home_path = cfg.shadow_home_path.clone();
            custom_models = cfg.custom_models.clone();
        }
        ProviderDriverConfig::Antigravity(cfg) => {
            executable_path = cfg.binary_path.clone();
            auth_method = Some(format!("{:?}", cfg.auth_method).to_ascii_lowercase());
            has_api_key = cfg.api_key_secret_ref.is_some();
            custom_models = cfg.custom_models.clone();
        }
        ProviderDriverConfig::OpenCode(cfg) => {
            executable_path = cfg.binary_path.clone();
            server_url = cfg.server_url.clone();
            has_server_password = cfg.server_password_secret_ref.is_some();
            custom_models = cfg.custom_models.clone();
        }
        ProviderDriverConfig::Pi(cfg) => {
            executable_path = cfg.binary_path.clone();
            if let Some(args) = &cfg.launch_args {
                launch_args.push(args.clone());
            }
            custom_models = cfg.custom_models.clone();
        }
        ProviderDriverConfig::Acp(cfg) => {
            executable_path = cfg.command_path.clone();
            launch_args = cfg.command_args.clone();
            auth_method = cfg.auth_method_id.clone();
            custom_models = cfg.custom_models.clone();
        }
    }

    let environment = instance
        .environment
        .iter()
        .map(|entry| DiagnosticProviderEnvSnapshot {
            name: entry.name.clone(),
            sensitive: entry.sensitive,
            configured: if entry.sensitive {
                entry.secret_ref.is_some()
            } else {
                entry.value.as_deref().is_some_and(|v| !v.is_empty())
            },
            // Never copy sensitive values or secret_ref tokens into the diagnostic snapshot.
            value: if entry.sensitive {
                None
            } else {
                entry.value.clone()
            },
        })
        .collect();

    DiagnosticProviderSnapshot {
        id: instance.id.clone(),
        driver: instance.driver.as_str().to_string(),
        display_name: instance.display_name.clone(),
        enabled: instance.enabled,
        builtin_default: instance.builtin_default,
        executable_path,
        home_path,
        shadow_home_path,
        server_url,
        auth_method,
        has_api_key,
        has_server_password,
        launch_args,
        custom_models,
        environment,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use doot_agent_runtime::model::{
        OpenCodeInstanceConfig, ProviderDriverKind, ProviderEnvVarEntry,
    };

    /// Verifies atomic `.zip` write replaces existing files cleanly and leaves zero `.tmp` residue on success or failure.
    #[test]
    fn writes_zip_atomically_and_cleans_temp_file_on_error() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("doot-diagnostics.zip");

        write_zip_atomically(&target, b"PK\x03\x04first").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"PK\x03\x04first");

        // Overwrite atomically.
        write_zip_atomically(&target, b"PK\x03\x04second").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"PK\x03\x04second");

        // Failing rename (target is an existing directory) must clean up temp sibling file.
        let blocking_dir = dir.path().join("cannot-overwrite-dir");
        fs::create_dir_all(&blocking_dir).unwrap();
        assert!(write_zip_atomically(&blocking_dir, b"PK\x03\x04fail").is_err());

        // Failing open into a missing parent directory must error cleanly without creating target or `.tmp`.
        let missing_parent_target = dir.path().join("missing-dir").join("aborted.zip");
        assert!(write_zip_atomically(&missing_parent_target, b"PK\x03\x04aborted").is_err());
        assert!(!missing_parent_target.exists());
        // Previously committed archive stays intact after unrelated interrupted writes.
        assert_eq!(fs::read(&target).unwrap(), b"PK\x03\x04second");

        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "found leftover temp files: {leftovers:?}"
        );
    }

    /// Verifies `build_provider_snapshot` strips sensitive env values and secret references while keeping safe flags.
    #[test]
    fn provider_snapshot_never_exposes_secret_refs_or_sensitive_env_values() {
        let instance = ProviderInstanceConfig {
            id: "opencode-custom".to_string(),
            driver: ProviderDriverKind::OpenCode,
            display_name: "Remote".to_string(),
            accent_color: None,
            enabled: true,
            builtin_default: false,
            environment: vec![
                ProviderEnvVarEntry {
                    name: "SECRET_TOKEN".to_string(),
                    sensitive: true,
                    value: Some("should-never-appear".to_string()),
                    secret_ref: Some("sec_0123456789abcdef".to_string()),
                },
                ProviderEnvVarEntry {
                    name: "HTTP_PROXY".to_string(),
                    sensitive: false,
                    value: Some("http://localhost:8080".to_string()),
                    secret_ref: None,
                },
            ],
            config: ProviderDriverConfig::OpenCode(OpenCodeInstanceConfig {
                binary_path: None,
                server_url: Some("https://opencode.local:4096".to_string()),
                server_password_secret_ref: Some("sec_fedcba9876543210".to_string()),
                custom_models: vec![],
            }),
            last_permission_mode: None,
            last_model_id: None,
            last_reasoning_effort: None,
        };

        let snap = build_provider_snapshot(&instance);
        assert!(snap.has_server_password);
        let serialized = serde_json::to_string(&snap).unwrap();
        assert!(!serialized.contains("should-never-appear"));
        assert!(!serialized.contains("sec_0123456789abcdef"));
        assert!(!serialized.contains("sec_fedcba9876543210"));
        assert!(serialized.contains("HTTP_PROXY"));
    }
}
