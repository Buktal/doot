//! Exposes desktop shell IPC commands for settings, host metadata, local logs, executable picking, allowlisted provider docs, and controlled external URLs.
//! Also provides first-frame theme helpers shared with window creation in startup.rs.

use std::sync::Arc;

use doot_agent_runtime::{
    AgentRuntime,
    model::{PermissionMode, TerminalShellInfo},
    normalize_terminal_shell_input, resolve_terminal_shell, strip_outer_quotes,
};
use serde::{Deserialize, Serialize};
use tauri::{Manager, State, Theme, WebviewWindow, window::Color};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::{
    ipc::ipc_error,
    local_logs::LocalLogs,
    settings::{DesktopSettings, LanguagePreference, SettingsStore, ThemePreference},
    startup::require_main_window,
};

// Matches --sidebar tokens in apps/desktop/ui/App.css (#f0f0f0 light / #202020 dark) for zero-flash window creation.
const LIGHT_SHELL_BG: Color = Color(240, 240, 240, 255);
const DARK_SHELL_BG: Color = Color(32, 32, 32, 255);

/// Single-provider executable path update sent from the UI to persist or reset a CLI override.
/// Passing `None` or a blank string removes the custom override and returns to PATH auto-detection.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPathPatch {
    pub provider: String,
    pub executable_path: Option<String>,
}

/// Deserializes a JSON field distinguishing omitted (`None`), explicit `null` (`Some(None)`), and value (`Some(Some(T))`).
fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

/// Per-provider last successful turn defaults updated only after a turn submits cleanly.
/// Supports both explicit JSON `null` (`Some(None)`) and legacy `clear*` booleans to reset seeds back to default.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderDefaultsPatch {
    pub provider: String,
    pub last_permission_mode: Option<PermissionMode>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub last_model_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub last_reasoning_effort: Option<Option<String>>,
    #[serde(default)]
    pub clear_model_id: bool,
    #[serde(default)]
    pub clear_reasoning_effort: bool,
}

/// Partial update sent by the UI when the user changes preferences or provider CLI overrides.
/// Only desktop shell fields are accepted; window geometry is tracked exclusively by the host.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettingsPatch {
    pub theme: Option<ThemePreference>,
    pub language: Option<LanguagePreference>,
    pub provider_path: Option<ProviderPathPatch>,
    pub provider_defaults: Option<ProviderDefaultsPatch>,
    pub default_provider: Option<String>,
    pub default_provider_instance_id: Option<String>,
    pub onboarding_dismissed: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub terminal_shell: Option<Option<String>>,
    pub auto_check_updates: Option<bool>,
}

/// Read-only host diagnostics metadata surfaced in Settings and the About dialog.
/// Keeps log directory ownership on the host so the renderer never passes arbitrary paths.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    pub version: String,
    pub platform: &'static str,
    pub log_dir: Option<String>,
}

/// Returns the current persisted desktop shell settings to the main WebView.
#[tauri::command]
pub fn shell_get_settings(window: WebviewWindow) -> Result<DesktopSettings, &'static str> {
    require_main_window(&window)?;
    Ok(window.app_handle().state::<Arc<SettingsStore>>().current())
}

/// Persists a settings patch atomically and updates the native window theme immediately.
#[tauri::command]
pub fn shell_update_settings(
    window: WebviewWindow,
    patch: DesktopSettingsPatch,
) -> Result<DesktopSettings, &'static str> {
    require_main_window(&window)?;
    let (updated, ()) = window
        .app_handle()
        .state::<Arc<SettingsStore>>()
        .try_update::<(), crate::settings::SettingsError>(|settings| {
            apply_desktop_settings_patch(settings, patch)
        })
        .map_err(|error| error.summary())?;
    let _ = window.set_theme(to_tauri_theme(updated.theme));
    Ok(updated)
}

/// Applies a validated `DesktopSettingsPatch` in memory before atomic disk persistence.
fn apply_desktop_settings_patch(
    settings: &mut DesktopSettings,
    patch: DesktopSettingsPatch,
) -> Result<(), crate::settings::SettingsError> {
    if let Some(theme) = patch.theme {
        settings.theme = theme;
    }
    if let Some(language) = patch.language {
        settings.language = language;
    }
    if let Some(provider_patch) = patch.provider_path {
        apply_provider_path_patch(settings, provider_patch);
    }
    if let Some(defaults_patch) = patch.provider_defaults {
        apply_provider_defaults_patch(settings, defaults_patch);
    }
    if let Some(default_id) = patch
        .default_provider_instance_id
        .or(patch.default_provider)
    {
        let trimmed = default_id.trim();
        settings.default_provider_instance_id = (!trimmed.is_empty()).then(|| trimmed.to_string());
    }
    if let Some(dismissed) = patch.onboarding_dismissed {
        settings.onboarding_dismissed = dismissed;
    }
    if let Some(terminal_shell_update) = patch.terminal_shell {
        settings.terminal_shell = normalize_terminal_shell_input(terminal_shell_update.as_deref())
            .map_err(|_| crate::settings::SettingsError::InvalidSettings)?;
    }
    if let Some(auto_check_updates) = patch.auto_check_updates {
        settings.auto_check_updates = auto_check_updates;
    }
    Ok(())
}

/// Returns resolved default terminal shell precedence info (env override, setting, and auto-detect).
#[tauri::command]
pub fn shell_get_terminal_shell_info(
    window: WebviewWindow,
) -> Result<TerminalShellInfo, &'static str> {
    require_main_window(&window)?;
    let configured = window
        .app_handle()
        .state::<Arc<SettingsStore>>()
        .current()
        .terminal_shell;
    Ok(resolve_terminal_shell(configured.as_deref()))
}

/// Opens a native single-file dialog with optional Windows executable filters and returns the selected path.
async fn pick_single_executable_file(
    window: &WebviewWindow,
    #[cfg_attr(not(target_os = "windows"), allow(unused_variables))] filter_label: &str,
    #[cfg_attr(not(target_os = "windows"), allow(unused_variables))] extensions: &[&str],
) -> Result<Option<String>, &'static str> {
    let (tx, rx) = oneshot::channel();
    let dialog = window.app_handle().dialog().file().set_parent(window);
    #[cfg(target_os = "windows")]
    let dialog = dialog
        .add_filter(filter_label, extensions)
        .add_filter("All Files", &["*"]);
    dialog.pick_file(move |selection| {
        let _ = tx.send(selection);
    });
    let selection = rx.await.map_err(|_| "无法读取文件选择结果")?;
    Ok(selection.and_then(file_path_to_string))
}

/// Opens a native single-file dialog so the user can pick a custom terminal shell executable.
#[tauri::command]
pub async fn shell_pick_terminal_shell(
    window: WebviewWindow,
) -> Result<Option<String>, &'static str> {
    require_main_window(&window)?;
    pick_single_executable_file(&window, "Shell Executable", &["exe", "cmd", "bat"]).await
}

/// Normalizes and applies a single provider executable path patch onto the matching provider instance.
fn apply_provider_path_patch(settings: &mut DesktopSettings, patch: ProviderPathPatch) {
    let instance_id = patch.provider.trim();
    let cleaned = patch
        .executable_path
        .as_deref()
        .map(strip_outer_quotes)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if let Some(instance) = settings.provider_instances.get_mut(instance_id) {
        instance.config.set_binary_or_command_path(cleaned);
    }
}

/// Applies per-instance last successful turn defaults (permission mode, model, reasoning effort).
fn apply_provider_defaults_patch(settings: &mut DesktopSettings, patch: ProviderDefaultsPatch) {
    let instance_id = patch.provider.trim();
    let Some(entry) = settings.provider_instances.get_mut(instance_id) else {
        return;
    };
    if let Some(mode) = patch.last_permission_mode {
        entry.last_permission_mode = Some(mode);
    }
    if patch.clear_model_id {
        entry.last_model_id = None;
    } else if let Some(model_update) = patch.last_model_id {
        entry.last_model_id = model_update.and_then(|model_id| {
            let trimmed = model_id.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        });
    }
    if patch.clear_reasoning_effort {
        entry.last_reasoning_effort = None;
    } else if let Some(effort_update) = patch.last_reasoning_effort {
        entry.last_reasoning_effort = effort_update.and_then(|effort| {
            let trimmed = effort.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        });
    }
}

/// Returns application version, runtime OS identifier, and the writable log directory if available.
#[tauri::command]
pub fn shell_host_info(window: WebviewWindow) -> Result<HostInfo, &'static str> {
    require_main_window(&window)?;
    let app = window.app_handle();
    let log_dir = app
        .state::<LocalLogs>()
        .directory
        .as_ref()
        .map(|path| path.to_string_lossy().into_owned());
    Ok(HostInfo {
        version: app.package_info().version.to_string(),
        platform: host_platform(),
        log_dir,
    })
}

/// Opens the host-owned diagnostic log directory in the system file manager.
#[tauri::command]
pub fn shell_open_log_dir(window: WebviewWindow) -> Result<(), &'static str> {
    require_main_window(&window)?;
    let app = window.app_handle();
    let Some(path) = app.state::<LocalLogs>().directory.clone() else {
        return Err("本地日志目录当前不可用");
    };
    app.opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(|_| "无法打开本地日志目录")
}

/// Opens a registered workspace file or directory with the OS default application after enforcing the workspace path boundary.
#[tauri::command]
pub async fn shell_open_workspace_path(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    relative_path: String,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    let canonical = runtime
        .resolve_workspace_entry_path(workspace_id, relative_path)
        .await
        .map_err(ipc_error)?;
    window
        .app_handle()
        .opener()
        .open_path(canonical.to_string_lossy(), None::<&str>)
        .map_err(|_| "无法使用系统默认应用打开该路径".to_string())
}

/// Reveals a registered workspace file or directory in the OS file manager after enforcing the workspace path boundary.
#[tauri::command]
pub async fn shell_reveal_workspace_path(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    relative_path: String,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    let canonical = runtime
        .resolve_workspace_entry_path(workspace_id, relative_path)
        .await
        .map_err(ipc_error)?;
    window
        .app_handle()
        .opener()
        .reveal_item_in_dir(&canonical)
        .map_err(|_| "无法在系统文件管理器中定位该路径".to_string())
}

/// Opens a native single-file dialog so the user can pick a local CLI executable path.
#[tauri::command]
pub async fn shell_pick_provider_executable(
    window: WebviewWindow,
) -> Result<Option<String>, &'static str> {
    require_main_window(&window)?;
    pick_single_executable_file(
        &window,
        "CLI Executable",
        &["exe", "cmd", "bat", "js", "mjs", "cjs"],
    )
    .await
}

/// Opens a native folder dialog so the user can choose or relocate a local workspace directory.
#[tauri::command]
pub async fn shell_pick_workspace_directory(
    window: WebviewWindow,
) -> Result<Option<String>, &'static str> {
    require_main_window(&window)?;
    let (tx, rx) = oneshot::channel();
    window
        .app_handle()
        .dialog()
        .file()
        .set_parent(&window)
        .pick_folder(move |selection| {
            let _ = tx.send(selection);
        });
    let selection = rx.await.map_err(|_| "无法读取目录选择结果")?;
    Ok(selection.and_then(file_path_to_string))
}

/// Opens a native multi-file dialog so the user can pick one or more local files to stage as turn attachments.
#[tauri::command]
pub async fn shell_pick_attachments(window: WebviewWindow) -> Result<Vec<String>, &'static str> {
    require_main_window(&window)?;
    let (tx, rx) = oneshot::channel();
    window
        .app_handle()
        .dialog()
        .file()
        .set_parent(&window)
        .pick_files(move |selection| {
            let _ = tx.send(selection);
        });
    let selection = rx.await.map_err(|_| "无法读取附件文件选择结果")?;
    Ok(selection
        .unwrap_or_default()
        .into_iter()
        .filter_map(file_path_to_string)
        .collect())
}

/// Opens an allowlisted official provider documentation URL in the default system browser.
#[tauri::command]
pub fn shell_open_provider_docs(
    window: WebviewWindow,
    provider_id: String,
) -> Result<(), &'static str> {
    require_main_window(&window)?;
    let Some(url) = allowlisted_provider_docs_url(&provider_id) else {
        return Err("不支持的 Provider 文档入口");
    };
    window
        .app_handle()
        .opener()
        .open_url(url, None::<&str>)
        .map_err(|_| "无法打开官方文档链接")
}

/// Validates and opens an external `http:`, `https:`, or `mailto:` URL in the OS default handler.
#[tauri::command]
pub fn shell_open_external_url(window: WebviewWindow, url: String) -> Result<(), &'static str> {
    require_main_window(&window)?;
    let validated = validate_external_url(&url)?;
    window
        .app_handle()
        .opener()
        .open_url(validated, None::<&str>)
        .map_err(|_| "无法在系统浏览器中打开外部链接")
}

/// Validates that an untrusted URL string uses only `http`, `https`, or `mailto` with a well-formed target.
pub fn validate_external_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err("仅允许打开格式有效的 http、https 或 mailto 链接");
    }
    let parsed = tauri::Url::parse(trimmed)
        .map_err(|_| "仅允许打开格式有效的 http、https 或 mailto 链接")?;
    match parsed.scheme() {
        "http" | "https" => {
            if !parsed.has_host() {
                return Err("仅允许打开包含有效域名的 http 或 https 链接");
            }
        }
        "mailto" => {
            if parsed.path().trim().is_empty() {
                return Err("仅允许打开包含收件地址的 mailto 链接");
            }
        }
        _ => return Err("仅允许打开 http、https 或 mailto 协议链接"),
    }
    Ok(parsed.into())
}

/// Returns the static official documentation URL for a supported provider identifier.
fn allowlisted_provider_docs_url(provider_id: &str) -> Option<&'static str> {
    match provider_id {
        "codex" => Some("https://developers.openai.com/codex/cli"),
        "claude" => Some("https://docs.anthropic.com/en/docs/claude-code/overview"),
        "antigravity" => Some("https://antigravity.google/docs/cli/acp"),
        "opencode" => Some("https://opencode.ai/docs"),
        "pi" => Some("https://github.com/badlogic/pi-mono"),
        _ => None,
    }
}

/// Converts a desktop dialog file selection into an owned UTF-8 path string.
fn file_path_to_string(path: FilePath) -> Option<String> {
    match path {
        FilePath::Path(path_buf) => Some(path_buf.to_string_lossy().into_owned()),
        FilePath::Url(_) => None,
    }
}

/// Converts a Doot theme preference to Tauri's optional native window theme override.
pub fn to_tauri_theme(preference: ThemePreference) -> Option<Theme> {
    match preference {
        ThemePreference::System => None,
        ThemePreference::Light => Some(Theme::Light),
        ThemePreference::Dark => Some(Theme::Dark),
    }
}

/// Selects a matching pre-paint window background color when the theme is explicitly fixed.
pub fn window_background_color(preference: ThemePreference) -> Option<Color> {
    match preference {
        ThemePreference::System => None,
        ThemePreference::Light => Some(LIGHT_SHELL_BG),
        ThemePreference::Dark => Some(DARK_SHELL_BG),
    }
}

/// Builds a pre-paint initialization script that safely applies `.dark` even if `documentElement` is not yet parsed.
pub fn first_frame_theme_script(preference: ThemePreference) -> String {
    let mode = match preference {
        ThemePreference::System => "system",
        ThemePreference::Light => "light",
        ThemePreference::Dark => "dark",
    };
    format!(
        "(function(){{var m='{mode}';function a(){{var r=document.documentElement;if(!r)return false;var d=m==='dark'||(m==='system'&&window.matchMedia('(prefers-color-scheme: dark)').matches);r.classList.toggle('dark',d);r.style.colorScheme=d?'dark':'light';return true;}}if(!a()){{document.addEventListener('DOMContentLoaded',a,{{once:true}});}}}})();"
    )
}

/// Returns the normalized platform key mirrored by apps/desktop/ui/agent/shell.ts.
fn host_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        "windows"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies each theme preference generates a deterministic pre-paint initialization script.
    #[test]
    fn builds_first_frame_theme_script_for_each_mode() {
        assert!(first_frame_theme_script(ThemePreference::Dark).contains("var m='dark'"));
        assert!(first_frame_theme_script(ThemePreference::Light).contains("var m='light'"));
        assert!(first_frame_theme_script(ThemePreference::System).contains("var m='system'"));
    }

    /// Verifies provider path patches strip quotes, persist non-empty paths, and clear paths on the instance.
    #[test]
    fn normalizes_and_clears_provider_path_patches() {
        let mut settings = DesktopSettings::default();
        apply_provider_path_patch(
            &mut settings,
            ProviderPathPatch {
                provider: " codex ".into(),
                executable_path: Some(r#"  "C:\Tools\codex.exe"  "#.into()),
            },
        );
        assert_eq!(
            settings
                .provider_instances
                .get("codex")
                .and_then(|instance| instance.config.binary_or_command_path()),
            Some(r"C:\Tools\codex.exe")
        );

        apply_provider_path_patch(
            &mut settings,
            ProviderPathPatch {
                provider: "codex".into(),
                executable_path: Some("   ".into()),
            },
        );
        assert_eq!(
            settings
                .provider_instances
                .get("codex")
                .and_then(|instance| instance.config.binary_or_command_path()),
            None
        );
    }

    /// Verifies saving model/effort defaults and resetting them to `null` (Default) persists `None` across JSON patches.
    #[test]
    fn saves_preserves_and_clears_provider_defaults_via_json_null() {
        let mut settings = DesktopSettings::default();

        // 1. Persist permission mode, model, and effort seed.
        let save_patch: DesktopSettingsPatch = serde_json::from_str(
            r#"{"providerDefaults":{"provider":"codex","lastPermissionMode":"auto_edit","lastModelId":"o3","lastReasoningEffort":"high"}}"#,
        )
        .unwrap();
        apply_provider_defaults_patch(&mut settings, save_patch.provider_defaults.unwrap());
        let saved = settings.provider_instances.get("codex").unwrap();
        assert_eq!(saved.last_permission_mode, Some(PermissionMode::AutoEdit));
        assert_eq!(saved.last_model_id.as_deref(), Some("o3"));
        assert_eq!(saved.last_reasoning_effort.as_deref(), Some("high"));

        // 2. Omitting model/effort fields preserves existing saved values.
        let partial_patch: DesktopSettingsPatch = serde_json::from_str(
            r#"{"providerDefaults":{"provider":"codex","lastPermissionMode":"ask"}}"#,
        )
        .unwrap();
        apply_provider_defaults_patch(&mut settings, partial_patch.provider_defaults.unwrap());
        let preserved = settings.provider_instances.get("codex").unwrap();
        assert_eq!(preserved.last_permission_mode, Some(PermissionMode::Ask));
        assert_eq!(preserved.last_model_id.as_deref(), Some("o3"));
        assert_eq!(preserved.last_reasoning_effort.as_deref(), Some("high"));

        // 3. Explicit JSON `null` clears model/effort back to `None` (Default) without requiring `clear*` flags.
        let reset_patch: DesktopSettingsPatch = serde_json::from_str(
            r#"{"providerDefaults":{"provider":"codex","lastPermissionMode":"ask","lastModelId":null,"lastReasoningEffort":null}}"#,
        )
        .unwrap();
        apply_provider_defaults_patch(&mut settings, reset_patch.provider_defaults.unwrap());
        let cleared = settings.provider_instances.get("codex").unwrap();
        assert_eq!(cleared.last_permission_mode, Some(PermissionMode::Ask));
        assert_eq!(cleared.last_model_id, None);
        assert_eq!(cleared.last_reasoning_effort, None);
    }

    /// Verifies external provider documentation lookup allows only static official URLs.
    #[test]
    fn allowlists_only_known_provider_docs_urls() {
        assert_eq!(
            allowlisted_provider_docs_url("codex"),
            Some("https://developers.openai.com/codex/cli")
        );
        assert_eq!(
            allowlisted_provider_docs_url("claude"),
            Some("https://docs.anthropic.com/en/docs/claude-code/overview")
        );
        assert_eq!(
            allowlisted_provider_docs_url("antigravity"),
            Some("https://antigravity.google/docs/cli/acp")
        );
        assert_eq!(allowlisted_provider_docs_url("https://evil.example"), None);
        assert_eq!(allowlisted_provider_docs_url(""), None);
    }

    /// Verifies controlled external URL validation accepts only http, https, and mailto URLs.
    #[test]
    fn validates_external_url_allowlist_and_rejects_unsafe_schemes() {
        assert_eq!(
            validate_external_url("https://example.com/docs?q=1#top"),
            Ok("https://example.com/docs?q=1#top".into())
        );
        assert_eq!(
            validate_external_url("  HTTP://Example.COM/path  "),
            Ok("http://example.com/path".into())
        );
        assert_eq!(
            validate_external_url("mailto:support@example.com?subject=Doot"),
            Ok("mailto:support@example.com?subject=Doot".into())
        );

        for rejected in [
            "javascript:alert(1)",
            "JAVASCRIPT:void(0)",
            "file:///C:/Windows/win.ini",
            "file:///etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
            "blob:https://example.com/123",
            "about:blank",
            "https://",
            "mailto:",
            "mailto:   ",
            "not-a-url",
            "",
            "   ",
            "https://example.com/\nnewline",
        ] {
            assert!(
                validate_external_url(rejected).is_err(),
                "expected external URL validator to reject {rejected:?}"
            );
        }
    }

    /// Verifies `terminalShell` JSON patch distinguishes omitted, explicit `null`, trimmed value, and invalid input.
    #[test]
    fn patches_terminal_shell_with_three_state_json_semantics() {
        let mut settings = DesktopSettings::default();

        // Set trimmed/unquoted path.
        let set_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"terminalShell":"  \"C:\\Tools\\pwsh.exe\"  "}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, set_patch).unwrap();
        assert_eq!(
            settings.terminal_shell.as_deref(),
            Some(r"C:\Tools\pwsh.exe")
        );

        // Omitting `terminalShell` preserves saved value.
        let omit_patch: DesktopSettingsPatch = serde_json::from_str(r#"{"theme":"dark"}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, omit_patch).unwrap();
        assert_eq!(
            settings.terminal_shell.as_deref(),
            Some(r"C:\Tools\pwsh.exe")
        );

        // Explicit JSON `null` clears back to auto-detect (`None`).
        let clear_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"terminalShell":null}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, clear_patch).unwrap();
        assert_eq!(settings.terminal_shell, None);

        // Newline or NUL characters are rejected cleanly.
        let bad_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"terminalShell":"pwsh\n--bad"}"#).unwrap();
        assert!(apply_desktop_settings_patch(&mut settings, bad_patch).is_err());
    }

    /// Verifies `autoCheckUpdates` JSON patch toggles cleanly and stays untouched when omitted.
    #[test]
    fn patches_auto_check_updates_flag() {
        let mut settings = DesktopSettings::default();
        assert!(settings.auto_check_updates);

        let disable_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"autoCheckUpdates":false}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, disable_patch).unwrap();
        assert!(!settings.auto_check_updates);

        let omit_patch: DesktopSettingsPatch = serde_json::from_str(r#"{"theme":"dark"}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, omit_patch).unwrap();
        assert!(!settings.auto_check_updates);

        let enable_patch: DesktopSettingsPatch =
            serde_json::from_str(r#"{"autoCheckUpdates":true}"#).unwrap();
        apply_desktop_settings_patch(&mut settings, enable_patch).unwrap();
        assert!(settings.auto_check_updates);
    }
}
