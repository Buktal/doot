//! Exposes desktop shell IPC commands for settings, host metadata, and local log access.
//! Also provides first-frame theme helpers shared with window creation in startup.rs.

use serde::{Deserialize, Serialize};
use tauri::{Manager, Theme, WebviewWindow, window::Color};
use tauri_plugin_opener::OpenerExt;

use crate::{
    local_logs::LocalLogs,
    settings::{DesktopSettings, LanguagePreference, SettingsStore, ThemePreference},
    startup::require_main_window,
};

// Matches --sidebar tokens in apps/desktop/ui/App.css (#f0f0f0 light / #202020 dark) for zero-flash window creation.
const LIGHT_SHELL_BG: Color = Color(240, 240, 240, 255);
const DARK_SHELL_BG: Color = Color(32, 32, 32, 255);

/// Partial update sent by the UI when the user changes theme or language preferences.
/// Only desktop shell fields are accepted; window geometry is tracked exclusively by the host.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettingsPatch {
    pub theme: Option<ThemePreference>,
    pub language: Option<LanguagePreference>,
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
    Ok(window.app_handle().state::<SettingsStore>().current())
}

/// Persists a settings patch atomically and updates the native window theme immediately.
#[tauri::command]
pub fn shell_update_settings(
    window: WebviewWindow,
    patch: DesktopSettingsPatch,
) -> Result<DesktopSettings, &'static str> {
    require_main_window(&window)?;
    let updated = window
        .app_handle()
        .state::<SettingsStore>()
        .update(|settings| {
            if let Some(theme) = patch.theme {
                settings.theme = theme;
            }
            if let Some(language) = patch.language {
                settings.language = language;
            }
        })
        .map_err(|error| error.summary())?;
    let _ = window.set_theme(to_tauri_theme(updated.theme));
    Ok(updated)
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

/// Builds a pre-paint initialization script that sets `.dark` and `colorScheme` before first paint.
pub fn first_frame_theme_script(preference: ThemePreference) -> String {
    let mode = match preference {
        ThemePreference::System => "system",
        ThemePreference::Light => "light",
        ThemePreference::Dark => "dark",
    };
    format!(
        "(function(){{var m='{mode}';var d=m==='dark'||(m==='system'&&window.matchMedia('(prefers-color-scheme: dark)').matches);var r=document.documentElement;r.classList.toggle('dark',d);r.style.colorScheme=d?'dark':'light';}})();"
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
}
