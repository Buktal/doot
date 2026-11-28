//! Least-privilege Tauri IPC commands exposing the host-owned desktop auto-updater.
//! All commands verify the caller is the primary desktop window before delegating to `UpdateManager`.

use doot_agent_runtime::model::{DesktopUpdateInstallOutcome, DesktopUpdateState};
use tauri::{Manager, WebviewWindow};

use crate::{startup::require_main_window, updater::UpdateManager};

/// Returns the current host-owned desktop auto-updater state snapshot.
#[tauri::command]
pub fn shell_get_update_state(window: WebviewWindow) -> Result<DesktopUpdateState, &'static str> {
    require_main_window(&window)?;
    let Some(manager) = window.app_handle().try_state::<UpdateManager>() else {
        return Err("更新服务尚未初始化");
    };
    Ok(manager.get_state())
}

/// Checks the configured update manifest endpoint for a newer signed Doot release.
#[tauri::command]
pub async fn shell_check_for_updates(
    window: WebviewWindow,
) -> Result<DesktopUpdateState, &'static str> {
    require_main_window(&window)?;
    let Some(manager) = window.app_handle().try_state::<UpdateManager>() else {
        return Err("更新服务尚未初始化");
    };
    Ok(manager.check_for_updates().await)
}

/// Downloads the discovered update artifact and verifies its Ed25519 signature before marking it ready.
#[tauri::command]
pub async fn shell_download_update(
    window: WebviewWindow,
) -> Result<DesktopUpdateState, &'static str> {
    require_main_window(&window)?;
    let Some(manager) = window.app_handle().try_state::<UpdateManager>() else {
        return Err("更新服务尚未初始化");
    };
    Ok(manager.download_update().await)
}

/// Runs safe-exit confirmation/settlement and installs a verified update before restarting Doot.
#[tauri::command]
pub async fn shell_install_update_and_restart(
    window: WebviewWindow,
    confirmed: Option<bool>,
) -> Result<DesktopUpdateInstallOutcome, &'static str> {
    require_main_window(&window)?;
    let Some(manager) = window.app_handle().try_state::<UpdateManager>() else {
        return Err("更新服务尚未初始化");
    };
    Ok(manager
        .install_update_and_restart(confirmed.unwrap_or(false))
        .await)
}
