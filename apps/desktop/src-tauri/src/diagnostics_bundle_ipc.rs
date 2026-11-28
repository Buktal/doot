//! Desktop host Tauri IPC commands for offline redacted diagnostic bundle preview and atomic `.zip` export.
//! Strictly offline (zero network calls), guarded by `require_main_window`, caches the exact previewed `.zip`
//! for atomic export (bounded to one archive <= 10 MiB), and drops transient secrets immediately.

use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use doot_agent_runtime::{
    AgentRuntime, BuiltDiagnosticBundle, DIAGNOSTIC_BUNDLE_MAX_BYTES, DiagnosticBundleBuilder,
    DiagnosticBundleExportResult, DiagnosticBundleInput, DiagnosticBundlePreview,
    DiagnosticProviderEnvSnapshot, DiagnosticProviderProbeSummary, DiagnosticProviderSnapshot,
    DiagnosticSettingsSnapshot,
    diagnostics::{self, numbered_message, stage},
    model::{DesktopUpdatePackagingKind, ProviderDriverConfig, ProviderInstanceConfig},
};
use doot_provider_api::{ProviderAuthStatus, ProviderStatus};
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
    updater::packaging::detect_packaging,
};

/// Single-slot bounded cache retaining the exact `.zip` bytes (`<= 10 MiB`) built for the active preview dialog.
/// Cleared immediately after a successful export or overwritten on the next preview refresh.
#[derive(Default)]
pub struct DiagnosticBundlePreviewCache {
    cached: Mutex<Option<BuiltDiagnosticBundle>>,
}

impl DiagnosticBundlePreviewCache {
    /// Stores the latest built diagnostic bundle, replacing any previous preview archive.
    pub(crate) fn store(&self, built: BuiltDiagnosticBundle) {
        let mut guard = self
            .cached
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(built);
    }

    /// Clones the currently previewed bundle so a cancelled save dialog can still retry exporting the exact preview.
    pub(crate) fn snapshot(&self) -> Option<(DiagnosticBundlePreview, Vec<u8>)> {
        let guard = self
            .cached
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .as_ref()
            .map(|built| (built.preview.clone(), built.zip_bytes.clone()))
    }

    /// Clears the cached preview archive to release memory after a completed export.
    pub(crate) fn clear(&self) {
        let mut guard = self
            .cached
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = None;
    }
}

/// Session-scoped in-memory cache storing secret-free provider probe summaries for `providers.redacted.json`.
#[derive(Default)]
pub struct ProviderProbeSummaryCache {
    summaries: Mutex<HashMap<String, DiagnosticProviderProbeSummary>>,
}

impl ProviderProbeSummaryCache {
    /// Records the latest redacted probe summary for `instance_id` after `agent_probe_instance` completes.
    pub(crate) fn record(&self, instance_id: &str, status: &ProviderStatus) {
        let summary = summarize_provider_status(status);
        let mut guard = self
            .summaries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert(instance_id.to_string(), summary);
    }

    /// Returns the cached probe summary for `instance_id`, or `"not_probed"` if never probed this session.
    pub(crate) fn get(&self, instance_id: &str) -> DiagnosticProviderProbeSummary {
        let guard = self
            .summaries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.get(instance_id).cloned().unwrap_or_default()
    }
}

/// Projects a live `ProviderStatus` into a secret-free `DiagnosticProviderProbeSummary` (dropping account identifiers).
pub(crate) fn summarize_provider_status(status: &ProviderStatus) -> DiagnosticProviderProbeSummary {
    match status {
        ProviderStatus::Available {
            version,
            auth,
            diagnostics: items,
            ..
        } => {
            let (auth_state, reason) = match auth {
                ProviderAuthStatus::Authenticated { .. } => ("authenticated", None),
                ProviderAuthStatus::Unauthenticated { detail } => {
                    ("unauthenticated", detail.clone())
                }
                ProviderAuthStatus::Unknown { detail } => ("unknown", detail.clone()),
            };
            DiagnosticProviderProbeSummary {
                status: "available".to_string(),
                version: Some(version.clone()),
                auth_state: Some(auth_state.to_string()),
                reason,
                diagnostic_codes: items
                    .as_ref()
                    .map(|list| list.iter().map(|item| item.code.clone()).collect())
                    .unwrap_or_default(),
            }
        }
        ProviderStatus::Unavailable {
            reason,
            diagnostics: items,
        } => DiagnosticProviderProbeSummary {
            status: "unavailable".to_string(),
            version: None,
            auth_state: None,
            reason: Some(reason.clone()),
            diagnostic_codes: items
                .as_ref()
                .map(|list| list.iter().map(|item| item.code.clone()).collect())
                .unwrap_or_default(),
        },
    }
}

/// Generates an in-memory redacted diagnostic bundle preview and caches its exact `.zip` bytes for export.
#[tauri::command]
pub async fn shell_preview_diagnostic_bundle(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    cache: State<'_, DiagnosticBundlePreviewCache>,
) -> Result<DiagnosticBundlePreview, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let built = build_host_diagnostic_bundle(window.app_handle(), runtime.inner()).await?;
    let preview = built.preview.clone();
    cache.store(built);
    Ok(preview)
}

/// Prompts for a native Save path and atomically writes the exact previewed redacted diagnostic `.zip` offline.
#[tauri::command]
pub async fn shell_export_diagnostic_bundle(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    cache: State<'_, DiagnosticBundlePreviewCache>,
) -> Result<DiagnosticBundleExportResult, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let (preview, zip_bytes) = match cache.snapshot() {
        Some(cached) => cached,
        None => {
            let built = build_host_diagnostic_bundle(window.app_handle(), runtime.inner()).await?;
            let preview = built.preview.clone();
            let bytes = built.zip_bytes.clone();
            cache.store(built);
            (preview, bytes)
        }
    };

    let (tx, rx) = oneshot::channel();
    window
        .app_handle()
        .dialog()
        .file()
        .set_parent(&window)
        .set_file_name(&preview.suggested_file_name)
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
            truncated: preview.truncated,
            included_events: preview.included_events,
            omitted_events: preview.omitted_events,
        });
    };

    let bytes_written = zip_bytes.len() as u64;
    let write_target = target_path.clone();
    tokio::task::spawn_blocking(move || write_zip_atomically(&write_target, &zip_bytes))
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

    cache.clear();
    diagnostics::info(stage::DIAGNOSTICS, "已离线导出脱敏诊断包");
    Ok(DiagnosticBundleExportResult {
        saved: true,
        file_path: Some(target_path.to_string_lossy().into_owned()),
        bytes_written,
        truncated: preview.truncated,
        included_events: preview.included_events,
        omitted_events: preview.omitted_events,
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

    let probe_cache = app.try_state::<ProviderProbeSummaryCache>();
    let providers: Vec<DiagnosticProviderSnapshot> = settings_snapshot
        .provider_instances
        .values()
        .map(|instance| {
            let probe_summary = probe_cache
                .as_ref()
                .map(|cache| cache.get(&instance.id))
                .unwrap_or_default();
            build_provider_snapshot(instance, probe_summary)
        })
        .collect();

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
        packaging: packaging_kind_label(detect_packaging(false).kind).to_string(),
        generated_at_ms,
        home_dir: resolve_user_home_dir(),
        log_dir,
        log_failure_id,
        workspace_roots,
        known_secrets,
        settings: build_settings_snapshot(&settings_snapshot),
        providers,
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

/// Maps the shared updater `DesktopUpdatePackagingKind` classifier into the `environment.json` string label.
fn packaging_kind_label(kind: DesktopUpdatePackagingKind) -> &'static str {
    match kind {
        DesktopUpdatePackagingKind::Nsis => "nsis",
        DesktopUpdatePackagingKind::Dmg => "dmg",
        DesktopUpdatePackagingKind::Appimage => "appimage",
        DesktopUpdatePackagingKind::Deb => "deb",
        DesktopUpdatePackagingKind::Dev => "dev",
        DesktopUpdatePackagingKind::Unknown => "unknown",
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
        auto_check_updates: settings.auto_check_updates,
        provider_instance_count: settings.provider_instances.len(),
    }
}

/// Projects one `ProviderInstanceConfig` and its latest probe summary into a secret-free `DiagnosticProviderSnapshot`.
fn build_provider_snapshot(
    instance: &ProviderInstanceConfig,
    probe_summary: DiagnosticProviderProbeSummary,
) -> DiagnosticProviderSnapshot {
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
        probe_summary,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use doot_agent_runtime::model::{
        OpenCodeInstanceConfig, ProviderDriverKind, ProviderEnvVarEntry,
    };
    use doot_provider_api::{ProviderDiagnosticItem, ProviderDiagnosticSeverity};

    /// Verifies atomic `.zip` write replaces existing files cleanly and leaves zero `.tmp` residue on success or failure.
    #[test]
    fn writes_zip_atomically_and_cleans_temp_file_on_error() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("doot-diagnostics.zip");

        write_zip_atomically(&target, b"PK\x03\x04first").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"PK\x03\x04first");

        write_zip_atomically(&target, b"PK\x03\x04second").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"PK\x03\x04second");

        let blocking_dir = dir.path().join("cannot-overwrite-dir");
        fs::create_dir_all(&blocking_dir).unwrap();
        assert!(write_zip_atomically(&blocking_dir, b"PK\x03\x04fail").is_err());

        let missing_parent_target = dir.path().join("missing-dir").join("aborted.zip");
        assert!(write_zip_atomically(&missing_parent_target, b"PK\x03\x04aborted").is_err());
        assert!(!missing_parent_target.exists());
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

    /// Verifies `DiagnosticBundlePreviewCache` serves the exact previewed `.zip` bytes until cleared.
    #[test]
    fn preview_cache_preserves_exact_previewed_zip_bytes_across_log_mutations() {
        let dir = tempfile::tempdir().unwrap();
        let log_dir = dir.path().join("logs");
        fs::create_dir_all(&log_dir).unwrap();
        fs::write(
            log_dir.join("doot.log"),
            r#"{"timestamp_ms":1764315000000,"level":"INFO","summary":"before preview"}"#,
        )
        .unwrap();

        let input = DiagnosticBundleInput {
            app_version: "0.1.0".to_string(),
            run_id: "run-1".to_string(),
            os: "windows".to_string(),
            arch: "x86_64".to_string(),
            packaging: "nsis".to_string(),
            generated_at_ms: 1_764_315_900_000,
            home_dir: None,
            log_dir: Some(log_dir.clone()),
            log_failure_id: None,
            workspace_roots: vec![],
            known_secrets: vec![],
            settings: DiagnosticSettingsSnapshot::default(),
            providers: vec![],
            max_bytes: DIAGNOSTIC_BUNDLE_MAX_BYTES,
        };
        let built = DiagnosticBundleBuilder::build(input).unwrap();
        let expected_bytes = built.zip_bytes.clone();

        let cache = DiagnosticBundlePreviewCache::default();
        cache.store(built);

        // Mutate disk logs after preview; export snapshot must still return the exact previewed bytes.
        fs::write(
            log_dir.join("doot.log"),
            r#"{"timestamp_ms":1764315999000,"level":"ERROR","summary":"after preview mutation"}"#,
        )
        .unwrap();

        let (preview, exported_bytes) = cache.snapshot().expect("cached preview present");
        assert_eq!(preview.included_events, 1);
        assert_eq!(exported_bytes, expected_bytes);

        cache.clear();
        assert!(cache.snapshot().is_none());
    }

    /// Verifies `build_provider_snapshot` and `ProviderProbeSummaryCache` strip secrets and personal account identifiers.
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

        let probe_cache = ProviderProbeSummaryCache::default();
        assert_eq!(probe_cache.get(&instance.id).status, "not_probed");
        probe_cache.record(
            &instance.id,
            &ProviderStatus::Available {
                version: "1.2.0".to_string(),
                executable_path: Some(PathBuf::from("/Users/secretuser/bin/opencode")),
                auth: ProviderAuthStatus::Authenticated {
                    label: Some("OAuth".to_string()),
                    account: Some("alice@private-corp.com".to_string()),
                },
                diagnostics: Some(vec![ProviderDiagnosticItem {
                    code: "cli_ready".to_string(),
                    severity: ProviderDiagnosticSeverity::Info,
                    summary: "ready".to_string(),
                    detail: None,
                }]),
                capabilities: None,
            },
        );

        let snap = build_provider_snapshot(&instance, probe_cache.get(&instance.id));
        assert!(snap.has_server_password);
        assert_eq!(snap.probe_summary.status, "available");
        assert_eq!(snap.probe_summary.version.as_deref(), Some("1.2.0"));
        assert_eq!(
            snap.probe_summary.auth_state.as_deref(),
            Some("authenticated")
        );
        assert_eq!(snap.probe_summary.diagnostic_codes, vec!["cli_ready"]);

        let serialized = serde_json::to_string(&snap).unwrap();
        assert!(!serialized.contains("should-never-appear"));
        assert!(!serialized.contains("sec_0123456789abcdef"));
        assert!(!serialized.contains("sec_fedcba9876543210"));
        assert!(!serialized.contains("alice@private-corp.com"));
        assert!(!serialized.contains("/Users/secretuser"));
        assert!(serialized.contains("HTTP_PROXY"));
    }
}
