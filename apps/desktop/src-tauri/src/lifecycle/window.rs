//! Primary window construction, pre-paint theme injection, navigation guard, native macOS menu,
//! and multi-monitor window bounds restoration and debounced persistence.

use std::{
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use tauri::{
    AppHandle, Manager, Theme, WebviewWindow, WebviewWindowBuilder, WindowEvent, window::Color,
};

use super::exit::{ExitCoordinator, WindowCloseBehavior, classify_window_close, request_exit};
use crate::host_store::settings::{DesktopSettings, SettingsStore, ThemePreference, WindowState};

/// Label identifying the desktop host's primary WebView window.
pub(crate) const MAIN_WINDOW: &str = "main";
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
// Matches --sidebar tokens in apps/desktop/ui/App.css (#f0f0f0 light / #202020 dark) for zero-flash window creation.
const LIGHT_SHELL_BG: Color = Color(240, 240, 240, 255);
const DARK_SHELL_BG: Color = Color(32, 32, 32, 255);
// Overrides Tauri's default Windows window icon, which decodes entry 0 (16x16) of icon.ico and blurs on HiDPI taskbars.
#[cfg(not(target_os = "macos"))]
const WINDOW_ICON: tauri::image::Image<'_> = tauri::include_image!("icons/128x128.png");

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

/// Applies platform titlebar chrome, pre-paint theme injection, navigation guard, and validated bounds before show.
pub(super) fn build_main_window(
    app: &AppHandle,
    config: &tauri::utils::config::WindowConfig,
    initial: &DesktopSettings,
    placement: WindowPlacement,
) -> Option<WebviewWindow> {
    let mut builder = WebviewWindowBuilder::from_config(app, config)
        .ok()?
        .initialization_script(first_frame_theme_script(initial.theme))
        .on_navigation(|url| is_allowed_webview_navigation(url, cfg!(debug_assertions)))
        .theme(to_tauri_theme(initial.theme))
        .inner_size(placement.width as f64, placement.height as f64)
        .min_inner_size(MIN_WIDTH as f64, MIN_HEIGHT as f64);
    if let Some((x, y)) = placement.position {
        builder = builder.position(x as f64, y as f64);
    } else {
        builder = builder.center();
    }
    if let Some(background) = window_background_color(initial.theme) {
        builder = builder.background_color(background);
    }
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.decorations(false).icon(WINDOW_ICON).ok()?;
    }
    builder.build().ok()
}

/// Installs the native macOS menu bar (including standard Edit shortcuts) and forwards actions to the main window.
#[cfg(target_os = "macos")]
pub(super) fn install_macos_menu(app: &AppHandle) {
    use pamu_agent_runtime::host_contracts::{MENU_ACTION_EVENT, MenuAction};
    use tauri::{
        Emitter,
        menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    };
    const ACTION_ABOUT: &str = MenuAction::OpenAbout.as_str();
    const ACTION_SETTINGS: &str = MenuAction::OpenSettings.as_str();
    const ACTION_TOGGLE_SIDEBAR: &str = MenuAction::ToggleSidebar.as_str();
    const ACTION_QUIT: &str = "quit-app";

    let english = matches!(
        app.state::<Arc<SettingsStore>>().current().language,
        crate::host_store::settings::LanguagePreference::EnUs
    );
    let (
        about_label,
        settings_label,
        quit_label,
        edit_label,
        view_label,
        toggle_label,
        window_label,
    ) = if english {
        (
            "About Pamu",
            "Settings…",
            "Quit Pamu",
            "Edit",
            "View",
            "Toggle Sidebar",
            "Window",
        )
    } else {
        (
            "关于 Pamu",
            "设置…",
            "退出 Pamu",
            "编辑",
            "视图",
            "切换侧栏",
            "窗口",
        )
    };

    let Ok(about) = MenuItem::with_id(app, ACTION_ABOUT, about_label, true, None::<&str>) else {
        return;
    };
    let Ok(settings) = MenuItem::with_id(
        app,
        ACTION_SETTINGS,
        settings_label,
        true,
        Some("CmdOrCtrl+,"),
    ) else {
        return;
    };
    let Ok(quit) = MenuItem::with_id(app, ACTION_QUIT, quit_label, true, Some("CmdOrCtrl+Q"))
    else {
        return;
    };
    let Ok(toggle) = MenuItem::with_id(
        app,
        ACTION_TOGGLE_SIDEBAR,
        toggle_label,
        true,
        Some("CmdOrCtrl+B"),
    ) else {
        return;
    };
    let (Ok(sep1), Ok(sep2), Ok(hide)) = (
        PredefinedMenuItem::separator(app),
        PredefinedMenuItem::separator(app),
        PredefinedMenuItem::hide(app, None),
    ) else {
        return;
    };
    let (Ok(undo), Ok(redo), Ok(edit_sep), Ok(cut), Ok(copy), Ok(paste), Ok(select_all)) = (
        PredefinedMenuItem::undo(app, None),
        PredefinedMenuItem::redo(app, None),
        PredefinedMenuItem::separator(app),
        PredefinedMenuItem::cut(app, None),
        PredefinedMenuItem::copy(app, None),
        PredefinedMenuItem::paste(app, None),
        PredefinedMenuItem::select_all(app, None),
    ) else {
        return;
    };
    let Ok(app_menu) = Submenu::with_items(
        app,
        "Pamu",
        true,
        &[&about, &sep1, &settings, &sep2, &hide, &quit],
    ) else {
        return;
    };
    let Ok(edit_menu) = Submenu::with_items(
        app,
        edit_label,
        true,
        &[&undo, &redo, &edit_sep, &cut, &copy, &paste, &select_all],
    ) else {
        return;
    };
    let Ok(view_menu) = Submenu::with_items(app, view_label, true, &[&toggle]) else {
        return;
    };
    let (Ok(minimize), Ok(close_window)) = (
        PredefinedMenuItem::minimize(app, None),
        PredefinedMenuItem::close_window(app, None),
    ) else {
        return;
    };
    let Ok(window_menu) = Submenu::with_items(app, window_label, true, &[&minimize, &close_window])
    else {
        return;
    };
    let Ok(menu) = Menu::with_items(app, &[&app_menu, &edit_menu, &view_menu, &window_menu]) else {
        return;
    };
    if app.set_menu(menu).is_ok() {
        app.on_menu_event(|host, event| {
            let id = event.id().as_ref();
            if id == ACTION_QUIT {
                super::exit::request_exit(host);
            } else if matches!(id, ACTION_ABOUT | ACTION_SETTINGS | ACTION_TOGGLE_SIDEBAR) {
                let _ = host.emit_to(MAIN_WINDOW, MENU_ACTION_EVENT, id);
            }
        });
    }
}

/// Permits only same-origin Tauri bundle navigations (plus the configured Vite dev server in debug builds).
pub(crate) fn is_allowed_webview_navigation(url: &tauri::Url, is_dev: bool) -> bool {
    const DEV_SERVER_PORT: u16 = 1420;
    match url.scheme() {
        "about" => url.as_str() == "about:blank",
        "tauri" => url.host_str() == Some("localhost") && url.port().is_none(),
        "http" | "https" if url.host_str() == Some("tauri.localhost") && url.port().is_none() => {
            true
        }
        "http" if is_dev => {
            matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
                && url.port() == Some(DEV_SERVER_PORT)
        }
        _ => false,
    }
}

/// Converts a Pamu theme preference to Tauri's optional native window theme override.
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
pub fn available_monitor_rects(app: &AppHandle) -> Vec<MonitorRect> {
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
