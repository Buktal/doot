//! Starts storage and the main WebView in order, handles activation, and verifies UI readiness.
//! All startup failures use controlled summaries before any user-facing native prompt.

use std::{
    fs,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, AtomicU8, Ordering},
    },
    time::Duration,
};

use pamu_adapters::builtin_adapters;
use pamu_agent_runtime::diagnostics::stage;
pub use pamu_agent_runtime::host_contracts::UiFailure;
use pamu_agent_runtime::host_contracts::{
    GIT_CHANGED_EVENT, STORAGE_QUOTA_EVENT, WORKSPACE_DIRS_CHANGED_EVENT,
};
use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, GitService, RuntimeServices, WorkspaceFilesService,
    diagnostics,
};
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, WebviewWindow, WebviewWindowBuilder, path::BaseDirectory,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use uuid::Uuid;

use crate::{
    codex_auth_watcher::CodexAuthWatcher,
    command_entry::{HostCommandError, HostResult, MainWindow},
    exit,
    ipc::IpcSubscriptions,
    local_logs::LocalLogs,
    provider_instances::DesktopInstanceResolver,
    run_marker::RunMarker,
    secrets::InstanceSecretStore,
    settings::{PendingSettings, SettingsStore},
    shell_ipc,
    terminal_ipc::TerminalSubscriptions,
    window_state::{
        MIN_HEIGHT, MIN_WIDTH, attach_window_state_listener, available_monitor_rects,
        resolve_window_placement,
    },
};

pub(crate) const MAIN_WINDOW: &str = "main";
const DATABASE_FILE_NAME: &str = "agent.sqlite3";
const UI_TIMEOUT: Duration = Duration::from_secs(20);
const WAITING: u8 = 0;
const READY: u8 = 1;
const FAILED: u8 = 2;
// Overrides Tauri's default Windows window icon, which decodes entry 0 (16x16) of icon.ico and blurs on HiDPI taskbars.
#[cfg(not(target_os = "macos"))]
const WINDOW_ICON: tauri::image::Image<'_> = tauri::include_image!("icons/128x128.png");

/// Shares readiness and activation state between the host and main WebView commands.
#[derive(Default)]
pub struct Startup {
    phase: AtomicU8,
    pending_activation: AtomicBool,
}

impl Startup {
    // Returns whether this command performed the first successful readiness transition.
    fn mark_ready(&self) -> Result<bool, &'static str> {
        match self
            .phase
            .compare_exchange(WAITING, READY, Ordering::AcqRel, Ordering::Acquire)
        {
            Ok(_) => Ok(true),
            Err(READY) => Ok(false),
            Err(_) => Err("Pamu 启动失败"),
        }
    }

    // Reports whether the main WebView has completed its first render readiness handshake.
    pub fn is_ready(&self) -> bool {
        self.phase.load(Ordering::Acquire) == READY
    }

    // Claims a fatal failure once, optionally restricting it to startup.
    fn mark_failed(&self, startup_only: bool) -> Option<u8> {
        let mut current = self.phase.load(Ordering::Acquire);
        loop {
            if !(current == WAITING || (current == READY && !startup_only)) {
                return None;
            }
            match self.phase.compare_exchange_weak(
                current,
                FAILED,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(previous) => return Some(previous),
                Err(observed) => current = observed,
            }
        }
    }
}

/// Describes one host failure for diagnostics records and native prompts.
struct FailureNotice {
    stage: &'static str,
    phase: &'static str,
    summary: &'static str,
}

/// Chooses whether a native prompt ends the run or lets the session continue.
enum IssueSeverity {
    Fatal,
    Warning,
}

/// Initializes diagnostics, then opens storage on a background worker.
pub fn initialize(app: &AppHandle) {
    let run_id = Uuid::new_v4();
    app.manage(crate::local_logs::start(app, run_id));
    app.manage(crate::updater::UpdateManager::new(app.clone()));
    std::panic::set_hook(Box::new(|_| {
        diagnostics::failure(stage::HOST, "桌面宿主发生异常");
    }));
    diagnostics::info(stage::STARTUP, "开始启动 Pamu");

    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = open_storage(&app, run_id);
        let host = app.clone();
        let _ = app.run_on_main_thread(move || match result {
            Ok((settings, secrets, resolver, services)) => {
                create_main_window(&host, settings, secrets, resolver, services)
            }
            Err(summary) => {
                fail_startup(
                    &host,
                    FailureNotice {
                        stage: stage::STORAGE,
                        phase: "用户数据",
                        summary,
                    },
                );
            }
        });
    });
}

type OpenedStorage = (
    Arc<SettingsStore>,
    Arc<InstanceSecretStore>,
    Arc<DesktopInstanceResolver>,
    RuntimeServices,
);

// Opens desktop settings, restricted secret store, and session database, then writes the run marker while locked.
fn open_storage(app: &AppHandle, run_id: Uuid) -> Result<OpenedStorage, &'static str> {
    let data = app
        .path()
        .app_data_dir()
        .map_err(|_| "无法确定 Pamu 用户数据目录")?;
    let bridge = app
        .path()
        .resolve("providers/claude-bridge.mjs", BaseDirectory::Resource)
        .map_err(|_| "无法定位随安装包提供的 Provider 资源")?;
    let (settings, secrets, resolver, services) = open_storage_at(&data, bridge)?;
    crate::antigravity_auth::sweep_startup_temp_dirs(&data);

    match RunMarker::start(&data, run_id) {
        Ok(marker) => {
            app.manage(marker);
        }
        Err(_) => {
            diagnostics::failure(stage::STARTUP, "无法记录本次运行状态");
        }
    }
    diagnostics::info(stage::STORAGE, "已打开用户设置与会话数据库");
    Ok((settings, secrets, resolver, services))
}

// Inspects settings read-only, opens SQLite with a deferred instance resolver, and commits settings
// only after both version gates pass so higher-version files are never modified on disk.
fn open_storage_at(
    data: &std::path::Path,
    bridge: std::path::PathBuf,
) -> Result<OpenedStorage, &'static str> {
    fs::create_dir_all(data).map_err(|_| "无法创建 Pamu 用户数据目录")?;
    let pending_settings = PendingSettings::inspect(data).map_err(|error| error.summary())?;
    let settings_slot = Arc::new(OnceLock::new());
    let secrets = Arc::new(InstanceSecretStore::new(data));
    let resolver = Arc::new(DesktopInstanceResolver::new_deferred(
        data.to_path_buf(),
        settings_slot.clone(),
        secrets.clone(),
    ));
    let services = RuntimeServices::open_with_resolver(
        &data.join(DATABASE_FILE_NAME),
        builtin_adapters(bridge),
        resolver.clone(),
    )
    .map_err(|error| error.summary())?;
    let settings = Arc::new(pending_settings.commit().map_err(|error| error.summary())?);
    let _ = settings_slot.set(settings.clone());
    Ok((settings, secrets, resolver, services))
}

// Builds the configured main window with pre-paint theme, restored bounds, and platform chrome.
fn create_main_window(
    app: &AppHandle,
    settings: Arc<SettingsStore>,
    secrets: Arc<InstanceSecretStore>,
    resolver: Arc<DesktopInstanceResolver>,
    services: RuntimeServices,
) {
    let initial = settings.current();
    let monitors = available_monitor_rects(app);
    let placement = resolve_window_placement(initial.window, &monitors);
    spawn_storage_quota_forwarder(app.clone(), services.runtime.clone());
    spawn_workspace_dirs_forwarder(app.clone(), services.workspace_files.clone());
    spawn_git_changed_forwarder(app.clone(), services.git.clone());
    app.manage(CodexAuthWatcher::start(
        app.clone(),
        settings.clone(),
        services.runtime.clone(),
    ));
    app.manage(settings);
    app.manage(secrets);
    app.manage(resolver);
    app.manage(services.runtime);
    app.manage(services.terminals);
    app.manage(services.git);
    app.manage(services.workspace_files);
    app.manage(services.attachments);
    app.manage(IpcSubscriptions::default());
    app.manage(TerminalSubscriptions::default());
    #[cfg(target_os = "macos")]
    install_macos_menu(app);

    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|config| config.label == MAIN_WINDOW);
    let window = config.and_then(|config| build_main_window(app, config, &initial, placement));
    let Some(window) = window else {
        fail_startup(
            app,
            FailureNotice {
                stage: stage::WINDOW,
                phase: "创建主窗口",
                summary: "无法创建 Pamu 主窗口",
            },
        );
        return;
    };
    if placement.maximized {
        let _ = window.maximize();
    }
    attach_window_state_listener(&window);

    diagnostics::info(stage::WINDOW, "已创建主窗口");
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(UI_TIMEOUT).await;
        let host = app.clone();
        let _ = app.run_on_main_thread(move || {
            fail_startup(
                &host,
                FailureNotice {
                    stage: stage::UI,
                    phase: "首屏就绪",
                    summary: "等待 Pamu 首屏就绪超时",
                },
            );
        });
    });
}

// Forwards runtime storage quota status transitions to the primary WebView.
fn spawn_storage_quota_forwarder(app: AppHandle, runtime: AgentRuntime) {
    let mut receiver = runtime.subscribe_storage_quota();
    tauri::async_runtime::spawn(async move {
        loop {
            match receiver.recv().await {
                Ok(status) => {
                    let _ = app.emit_to(MAIN_WINDOW, STORAGE_QUOTA_EVENT, status);
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    if let Ok(status) = runtime.storage_quota_status().await {
                        let _ = app.emit_to(MAIN_WINDOW, STORAGE_QUOTA_EVENT, status);
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

// Forwards debounced expanded-directory filesystem change events to the primary WebView.
fn spawn_workspace_dirs_forwarder(app: AppHandle, workspace_files: WorkspaceFilesService) {
    let mut receiver = workspace_files.subscribe_directories_changed();
    tauri::async_runtime::spawn(async move {
        loop {
            match receiver.recv().await {
                Ok(event) => {
                    let _ = app.emit_to(MAIN_WINDOW, WORKSPACE_DIRS_CHANGED_EVENT, event);
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

// Forwards debounced Git metadata change notifications to the primary WebView.
fn spawn_git_changed_forwarder(app: AppHandle, git: GitService) {
    let mut receiver = git.subscribe_changed();
    tauri::async_runtime::spawn(async move {
        loop {
            match receiver.recv().await {
                Ok(event) => {
                    let _ = app.emit_to(MAIN_WINDOW, GIT_CHANGED_EVENT, event);
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

// Applies platform titlebar chrome, pre-paint theme injection, and validated bounds before show.
fn build_main_window(
    app: &AppHandle,
    config: &tauri::utils::config::WindowConfig,
    initial: &crate::settings::DesktopSettings,
    placement: crate::window_state::WindowPlacement,
) -> Option<WebviewWindow> {
    let mut builder = WebviewWindowBuilder::from_config(app, config)
        .ok()?
        .initialization_script(shell_ipc::first_frame_theme_script(initial.theme))
        .on_navigation(|url| is_allowed_webview_navigation(url, cfg!(debug_assertions)))
        .theme(shell_ipc::to_tauri_theme(initial.theme))
        .inner_size(placement.width as f64, placement.height as f64)
        .min_inner_size(MIN_WIDTH as f64, MIN_HEIGHT as f64);
    if let Some((x, y)) = placement.position {
        builder = builder.position(x as f64, y as f64);
    } else {
        builder = builder.center();
    }
    if let Some(background) = shell_ipc::window_background_color(initial.theme) {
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

// Installs the native macOS menu bar (including standard Edit shortcuts) and forwards actions to the main window.
#[cfg(target_os = "macos")]
fn install_macos_menu(app: &AppHandle) {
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
        crate::settings::LanguagePreference::EnUs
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
                exit::request_exit(host);
            } else if matches!(id, ACTION_ABOUT | ACTION_SETTINGS | ACTION_TOGGLE_SIDEBAR) {
                let _ = host.emit_to(MAIN_WINDOW, MENU_ACTION_EVENT, id);
            }
        });
    }
}

/// Uses the dialog plugin's native backend when an AppHandle could not be built.
pub fn show_host_initialization_failure() -> ! {
    let id = Uuid::new_v4();
    let message =
        diagnostics::numbered_message("阶段：初始化桌面宿主\n无法初始化 Pamu 桌面宿主", id);
    eprintln!("{message}");
    rfd::MessageDialog::new()
        .set_title("Pamu 启动失败")
        .set_description(message)
        .set_level(rfd::MessageLevel::Error)
        .show();
    std::process::exit(1);
}

/// Restores and focuses the primary window or coalesces requests during startup.
pub fn activate(app: &AppHandle) {
    let host = app.clone();
    let _ = app.run_on_main_thread(move || {
        let startup = host.state::<Startup>();
        match startup.phase.load(Ordering::Acquire) {
            WAITING => startup.pending_activation.store(true, Ordering::Release),
            READY => focus_main_window(&host),
            _ => {}
        }
    });
}

// Restores the window using the official Tauri window operations.
pub(crate) fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        if window
            .unminimize()
            .and_then(|()| window.show())
            .and_then(|()| window.set_focus())
            .is_ok()
        {
            diagnostics::info(stage::ACTIVATION, "已唤起已有主窗口");
        } else {
            diagnostics::failure(stage::ACTIVATION, "无法唤起已有主窗口");
        }
    }
}

/// Acknowledges the first React render and its round trip to the desktop host.
#[tauri::command]
pub fn main_window_ready(main: MainWindow) -> HostResult<()> {
    let app = main.app_handle();
    let startup = app.state::<Startup>();
    if startup.mark_ready().map_err(|summary| {
        HostCommandError::host(
            CommandFailureCode::HostCommandFailed,
            stage::STARTUP,
            summary,
        )
    })? {
        diagnostics::info(stage::READY, "首屏已就绪");
        if startup.pending_activation.swap(false, Ordering::AcqRel) {
            focus_main_window(app);
        }
        if let Some(id) = app.state::<LocalLogs>().log_failure_id {
            show_issue(
                app,
                "Pamu 日志不可用",
                &FailureNotice {
                    stage: stage::LOGGING,
                    phase: "本地日志",
                    summary: "无法写入本地日志",
                },
                id,
                IssueSeverity::Warning,
            );
        }
    }
    Ok(())
}

/// Records a UI failure without retaining exception data from scripts or React.
#[tauri::command]
pub fn report_ui_failure(main: MainWindow, kind: UiFailure) -> HostResult<Uuid> {
    let app = main.app_handle();
    let summary = match kind {
        UiFailure::Render => "Pamu 界面渲染失败",
        UiFailure::Recoverable => "Pamu 界面从渲染异常中恢复",
        UiFailure::Script => "Pamu 界面脚本发生异常",
        UiFailure::UnhandledRejection => "Pamu 界面异步操作发生异常",
    };
    if matches!(kind, UiFailure::Render) {
        let notice = FailureNotice {
            stage: stage::UI,
            phase: "界面渲染",
            summary,
        };
        return fail_after_ready(app, notice).ok_or_else(|| {
            HostCommandError::host(
                CommandFailureCode::HostCommandFailed,
                stage::UI,
                "Pamu 已报告界面失败",
            )
        });
    }
    Ok(diagnostics::failure(stage::UI, summary))
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        main_window_ready,
        report_ui_failure,
    ]
);

// Permits only same-origin Tauri bundle navigations (plus the configured Vite dev server in debug builds).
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

// Makes a startup-phase failure fatal and visible once.
fn fail_startup(app: &AppHandle, notice: FailureNotice) -> Option<Uuid> {
    fail_once(app, notice, true)
}

// Reports a UI failure that may arrive after the first screen became ready.
fn fail_after_ready(app: &AppHandle, notice: FailureNotice) -> Option<Uuid> {
    fail_once(app, notice, false)
}

// Makes the first fatal failure visible even when no WebView or log file is available.
fn fail_once(app: &AppHandle, notice: FailureNotice, startup_only: bool) -> Option<Uuid> {
    let previous = app.state::<Startup>().mark_failed(startup_only)?;
    let id = diagnostics::failure(notice.stage, notice.summary);
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.hide();
    }
    let title = if previous == READY {
        "Pamu 界面错误"
    } else {
        "Pamu 启动失败"
    };
    show_issue(app, title, &notice, id, IssueSeverity::Fatal);
    Some(id)
}

// Shows a native prompt with the incident number and an available system log directory.
fn show_issue(
    app: &AppHandle,
    title: &str,
    notice: &FailureNotice,
    id: Uuid,
    severity: IssueSeverity,
) {
    let fatal = matches!(severity, IssueSeverity::Fatal);
    let logs = app.state::<LocalLogs>();
    let mut message = diagnostics::numbered_message(
        format_args!("阶段：{}\n{}", notice.phase, notice.summary),
        id,
    );
    if fatal && logs.log_failure_id.is_some() {
        message.push_str("\n本地日志不可写。");
    }
    let directory = logs.directory.clone();
    let dismiss = if fatal { "退出" } else { "继续" };
    let buttons = if let Some(path) = &directory {
        message.push_str(&format!("\n\n日志目录：\n{}", path.display()));
        MessageDialogButtons::OkCancelCustom("打开日志目录".into(), dismiss.into())
    } else {
        MessageDialogButtons::OkCustom(dismiss.into())
    };
    let kind = if fatal {
        MessageDialogKind::Error
    } else {
        MessageDialogKind::Warning
    };
    let host = app.clone();
    app.dialog()
        .message(message)
        .title(title)
        .kind(kind)
        .buttons(buttons)
        .show(move |open| {
            if open && let Some(path) = directory {
                let _ = host
                    .opener()
                    .open_path(path.to_string_lossy(), None::<&str>);
            }
            if fatal {
                exit::allow_immediate_exit(&host);
                host.exit(1);
            }
        });
}

/// Handles operating-system reopen events, guarded exit requests, and finalizes the run on normal exit.
pub fn on_event(app: &AppHandle, event: RunEvent) {
    match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => activate(app),
        RunEvent::ExitRequested { api, .. } => {
            if !app.state::<exit::ExitCoordinator>().is_ready_to_exit() {
                api.prevent_exit();
                exit::request_exit(app);
            }
        }
        RunEvent::Exit => exit::finalize_on_host_exit(app),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::{DesktopSettings, SETTINGS_FILE_NAME};
    use pamu_agent_runtime::diagnostics::UNSUPPORTED_DATA_VERSION_SUMMARY;

    // Patches SQLite's documented 4-byte big-endian user_version field at header offset 60.
    fn write_sqlite_user_version(path: &std::path::Path, version: u32) {
        let mut bytes = fs::read(path).unwrap();
        assert!(bytes.len() >= 64);
        bytes[60..64].copy_from_slice(&version.to_be_bytes());
        fs::write(path, bytes).unwrap();
    }

    // Confirms duplicates are harmless and a startup timeout cannot follow readiness.
    #[test]
    fn readiness_disarms_timeout() {
        let state = Startup::default();
        assert_eq!(state.mark_ready(), Ok(true));
        assert_eq!(state.mark_ready(), Ok(false));
        assert_eq!(state.mark_failed(true), None);
        assert_eq!(state.mark_failed(false), Some(READY));
        assert_eq!(state.mark_failed(false), None);
    }

    // Confirms an unsupported settings version aborts startup before touching SQLite.
    #[test]
    fn newer_settings_abort_before_opening_database() {
        let dir = tempfile::tempdir().unwrap();
        let settings_path = dir.path().join(SETTINGS_FILE_NAME);
        let raw = r#"{"version": 99}"#;
        fs::write(&settings_path, raw).unwrap();

        let error = match open_storage_at(dir.path(), dir.path().join("claude-bridge.mjs")) {
            Ok(_) => panic!("expected startup storage to reject newer settings version"),
            Err(summary) => summary,
        };
        assert_eq!(error, UNSUPPORTED_DATA_VERSION_SUMMARY);
        assert!(!dir.path().join(DATABASE_FILE_NAME).exists());
        assert_eq!(fs::read_to_string(&settings_path).unwrap(), raw);
    }

    // Confirms a newer SQLite version aborts startup without quarantining or mutating settings.json.
    #[test]
    fn newer_database_aborts_without_modifying_either_file() {
        let dir = tempfile::tempdir().unwrap();
        let bridge = dir.path().join("claude-bridge.mjs");
        {
            let (_settings, _secrets, _resolver, runtime) =
                open_storage_at(dir.path(), bridge.clone()).unwrap();
            drop(runtime);
        }
        let db_path = dir.path().join(DATABASE_FILE_NAME);
        write_sqlite_user_version(&db_path, 99);
        let db_before = fs::read(&db_path).unwrap();

        // Plant corrupt settings to prove inspection does not quarantine before SQLite passes version checks.
        let settings_path = dir.path().join(SETTINGS_FILE_NAME);
        let raw_settings = "{ corrupt before version gate";
        fs::write(&settings_path, raw_settings).unwrap();

        let error = match open_storage_at(dir.path(), bridge) {
            Ok(_) => panic!("expected startup storage to reject newer database version"),
            Err(summary) => summary,
        };
        assert_eq!(error, UNSUPPORTED_DATA_VERSION_SUMMARY);
        assert_eq!(fs::read(&db_path).unwrap(), db_before);
        assert_eq!(fs::read_to_string(&settings_path).unwrap(), raw_settings);
    }

    // Confirms corrupt settings are isolated while startup still opens the session database.
    #[test]
    fn corrupt_settings_still_allow_opening_storage() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(SETTINGS_FILE_NAME), "not-json").unwrap();

        let (settings, _secrets, _resolver, _runtime) =
            open_storage_at(dir.path(), dir.path().join("claude-bridge.mjs")).unwrap();
        assert_eq!(settings.current(), DesktopSettings::default());
        assert!(dir.path().join(DATABASE_FILE_NAME).exists());
    }

    // Verifies the WebView navigation guard allows only same-origin app URLs and blocks external top-level jumps.
    #[test]
    fn webview_navigation_guard_blocks_cross_origin_and_unsafe_targets() {
        let parse = |raw: &str| tauri::Url::parse(raw).unwrap();

        assert!(is_allowed_webview_navigation(&parse("about:blank"), false));
        assert!(is_allowed_webview_navigation(
            &parse("tauri://localhost/index.html"),
            false
        ));
        assert!(is_allowed_webview_navigation(
            &parse("http://tauri.localhost/"),
            false
        ));
        assert!(is_allowed_webview_navigation(
            &parse("https://tauri.localhost/thread"),
            false
        ));
        assert!(is_allowed_webview_navigation(
            &parse("http://localhost:1420/"),
            true
        ));
        assert!(is_allowed_webview_navigation(
            &parse("http://127.0.0.1:1420/"),
            true
        ));
        assert!(is_allowed_webview_navigation(
            &parse("http://[::1]:1420/"),
            true
        ));
        assert!(!is_allowed_webview_navigation(&parse("about:srcdoc"), true));

        assert!(!is_allowed_webview_navigation(
            &parse("http://localhost:1420/"),
            false
        ));
        assert!(!is_allowed_webview_navigation(
            &parse("http://localhost:9999/"),
            true
        ));
        assert!(!is_allowed_webview_navigation(
            &parse("https://example.com/"),
            true
        ));
        assert!(!is_allowed_webview_navigation(
            &parse("https://tauri.localhost.evil.com/"),
            true
        ));
        assert!(!is_allowed_webview_navigation(
            &parse("file:///etc/passwd"),
            true
        ));
        assert!(!is_allowed_webview_navigation(
            &parse("javascript:alert(1)"),
            true
        ));
        assert!(!is_allowed_webview_navigation(
            &parse("data:text/html,hi"),
            true
        ));
        assert!(!is_allowed_webview_navigation(
            &parse("mailto:user@example.com"),
            true
        ));
    }
}
