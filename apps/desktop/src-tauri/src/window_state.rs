//! Restores and persists main window bounds with multi-monitor safety and debounced writes.
//! Bounds outside every connected display work area fall back to a centered window on launch.

use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use tauri::{Manager, WebviewWindow, WindowEvent};

use crate::{
    exit::{ExitCoordinator, WindowCloseBehavior, classify_window_close, request_exit},
    settings::{SettingsStore, WindowState},
};

/// Default window width in logical pixels on first launch.
pub const DEFAULT_WIDTH: u32 = 1120;
/// Default window height in logical pixels on first launch.
pub const DEFAULT_HEIGHT: u32 = 740;
/// Minimum allowed window width in logical pixels.
pub const MIN_WIDTH: u32 = 800;
/// Minimum allowed window height in logical pixels.
pub const MIN_HEIGHT: u32 = 560;

const SAVE_DEBOUNCE: Duration = Duration::from_millis(300);
// Require a reachable titlebar strip inside an available monitor before reusing saved coordinates.
const TITLEBAR_PROBE_WIDTH: i32 = 100;
const TITLEBAR_PROBE_HEIGHT: i32 = 24;

/// Logical work area rectangle of one connected display monitor.
/// Used to verify saved window coordinates remain reachable after display changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorRect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// Validated window placement applied when constructing the primary desktop window.
/// A `None` position instructs the builder to center the window on the active monitor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowPlacement {
    pub width: u32,
    pub height: u32,
    pub position: Option<(i32, i32)>,
    pub maximized: bool,
}

/// Resolves persisted window bounds against connected displays and minimum size constraints.
pub fn resolve_window_placement(
    saved: Option<WindowState>,
    monitors: &[MonitorRect],
) -> WindowPlacement {
    let Some(state) = saved else {
        return WindowPlacement {
            width: DEFAULT_WIDTH,
            height: DEFAULT_HEIGHT,
            position: None,
            maximized: false,
        };
    };
    let width = state.width.max(MIN_WIDTH);
    let height = state.height.max(MIN_HEIGHT);
    let position =
        is_titlebar_reachable(state.x, state.y, width, monitors).then_some((state.x, state.y));
    WindowPlacement {
        width,
        height,
        position,
        maximized: state.maximized,
    }
}

/// Collects logical work areas for all monitors currently reported by the host windowing layer.
pub fn available_monitor_rects(app: &tauri::AppHandle) -> Vec<MonitorRect> {
    let Ok(monitors) = app.available_monitors() else {
        return Vec::new();
    };
    monitors
        .into_iter()
        .map(|monitor| {
            let scale = monitor.scale_factor().max(1.0);
            let area = monitor.work_area();
            MonitorRect {
                x: (area.position.x as f64 / scale).round() as i32,
                y: (area.position.y as f64 / scale).round() as i32,
                width: (area.size.width as f64 / scale).round().max(1.0) as u32,
                height: (area.size.height as f64 / scale).round().max(1.0) as u32,
            }
        })
        .collect()
}

/// Persists debounced window geometry on move/resize and routes close requests through the exit barrier.
pub fn attach_window_state_listener(window: &WebviewWindow) {
    let generation = Arc::new(AtomicU64::new(0));
    let handle = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            generation.fetch_add(1, Ordering::AcqRel);
            persist_current_window_state(&handle);
            let app = handle.app_handle();
            if app.state::<ExitCoordinator>().is_ready_to_exit() {
                return;
            }
            api.prevent_close();
            let is_fullscreen = handle.is_fullscreen().unwrap_or(false);
            match classify_window_close(cfg!(target_os = "macos"), is_fullscreen) {
                WindowCloseBehavior::LeaveFullScreen => {
                    let _ = handle.set_fullscreen(false);
                }
                WindowCloseBehavior::HideWindow => {
                    let _ = handle.hide();
                }
                WindowCloseBehavior::RequestExit => {
                    request_exit(app);
                }
            }
        }
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            let next = generation.fetch_add(1, Ordering::AcqRel) + 1;
            let current_gen = Arc::clone(&generation);
            let win = handle.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(SAVE_DEBOUNCE).await;
                if current_gen.load(Ordering::Acquire) != next {
                    return;
                }
                persist_current_window_state(&win);
            });
        }
        _ => {}
    });
}

/// Snapshots the window's logical bounds and maximized state into `SettingsStore`.
pub(crate) fn persist_current_window_state(window: &WebviewWindow) {
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    let scale = window.scale_factor().unwrap_or(1.0).max(1.0);
    let Ok(size) = window.inner_size() else {
        return;
    };
    let Ok(pos) = window.outer_position() else {
        return;
    };
    let width = (size.width as f64 / scale).round() as u32;
    let height = (size.height as f64 / scale).round() as u32;
    if width < MIN_WIDTH || height < MIN_HEIGHT {
        return;
    }
    let x = (pos.x as f64 / scale).round() as i32;
    let y = (pos.y as f64 / scale).round() as i32;

    let store = window.app_handle().state::<Arc<SettingsStore>>();
    let _ = store.update(|settings| {
        if maximized {
            // Preserve the last non-maximized size and position so restoring returns cleanly.
            let previous = settings.window.unwrap_or(WindowState {
                width: DEFAULT_WIDTH,
                height: DEFAULT_HEIGHT,
                x,
                y,
                maximized: true,
            });
            settings.window = Some(WindowState {
                maximized: true,
                ..previous
            });
        } else {
            settings.window = Some(WindowState {
                width,
                height,
                x,
                y,
                maximized: false,
            });
        }
    });
}

/// Checks whether a draggable strip near the top-left of the saved window sits on any monitor.
fn is_titlebar_reachable(x: i32, y: i32, width: u32, monitors: &[MonitorRect]) -> bool {
    let probe_w = i32::try_from(width)
        .unwrap_or(TITLEBAR_PROBE_WIDTH)
        .min(TITLEBAR_PROBE_WIDTH);
    let right = x.saturating_add(probe_w);
    let bottom = y.saturating_add(TITLEBAR_PROBE_HEIGHT);
    monitors.iter().any(|monitor| {
        let mon_right = monitor
            .x
            .saturating_add(i32::try_from(monitor.width).unwrap_or(i32::MAX));
        let mon_bottom = monitor
            .y
            .saturating_add(i32::try_from(monitor.height).unwrap_or(i32::MAX));
        x < mon_right && right > monitor.x && y < mon_bottom && bottom > monitor.y
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies first launch uses default dimensions and centered placement.
    #[test]
    fn defaults_when_no_window_state_is_saved() {
        let placement = resolve_window_placement(None, &[]);
        assert_eq!(placement.width, DEFAULT_WIDTH);
        assert_eq!(placement.height, DEFAULT_HEIGHT);
        assert_eq!(placement.position, None);
        assert!(!placement.maximized);
    }

    /// Verifies saved coordinates restore when reachable and clamp dimensions to minimum bounds.
    #[test]
    fn restores_reachable_window_and_clamps_small_dimensions() {
        let monitors = [MonitorRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        }];
        let saved = WindowState {
            width: 400,
            height: 300,
            x: 160,
            y: 90,
            maximized: true,
        };
        let placement = resolve_window_placement(Some(saved), &monitors);
        assert_eq!(placement.width, MIN_WIDTH);
        assert_eq!(placement.height, MIN_HEIGHT);
        assert_eq!(placement.position, Some((160, 90)));
        assert!(placement.maximized);
    }

    /// Verifies off-screen coordinates from a disconnected monitor fall back to centered placement.
    #[test]
    fn centers_window_when_saved_monitor_is_disconnected() {
        let monitors = [MonitorRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        }];
        let saved = WindowState {
            width: 1200,
            height: 760,
            x: 2400,
            y: 200,
            maximized: false,
        };
        let placement = resolve_window_placement(Some(saved), &monitors);
        assert_eq!(placement.width, 1200);
        assert_eq!(placement.height, 760);
        assert_eq!(placement.position, None);
    }
}
