//! Coordinates desktop window close, explicit quit confirmation, bounded 15-second shutdown,
//! child process tree reclamation, and startup recovery reporting.

use std::{
    sync::atomic::{AtomicU8, Ordering},
    time::Duration,
};

use doot_agent_runtime::{AgentRuntime, diagnostics, diagnostics::stage, model::ReconciledTurn};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use crate::{
    antigravity_auth::AntigravityAuthManager,
    codex_auth_watcher::CodexAuthWatcher,
    installer::InstallerManager,
    ipc::IpcSubscriptions,
    run_marker::RunMarker,
    startup::{MAIN_WINDOW, Startup, focus_main_window, require_main_window},
    window_state::persist_current_window_state,
};

/// Total wall-clock budget for explicit desktop exit before the OS failsafe exits the host.
pub const EXIT_TOTAL_BUDGET: Duration = Duration::from_secs(15);

/// Event emitted to the main WebView when active turns or pending approvals require exit confirmation.
pub const EXIT_PROMPT_EVENT: &str = "doot://exit-requested";

/// Event emitted to the main WebView once shutdown begins so the dialog enters non-dismissible settling mode.
pub const EXIT_SETTLING_EVENT: &str = "doot://exit-settling";

const PHASE_IDLE: u8 = 0;
const PHASE_PROMPTING: u8 = 1;
const PHASE_SHUTTING_DOWN: u8 = 2;
const PHASE_READY_TO_EXIT: u8 = 3;

/// Determines how closing the main window behaves per platform and fullscreen state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowCloseBehavior {
    /// macOS fullscreen: exit native fullscreen first to avoid leaving an empty black Space.
    LeaveFullScreen,
    /// macOS normal window: hide to Dock so background turns stay alive until explicit Quit.
    HideWindow,
    /// Windows and Linux single-window shell: route through the unified exit barrier.
    RequestExit,
}

/// Classifies main-window close semantics (mirroring ZCode's desktopDarwinCloseBehavior.ts on macOS).
pub fn classify_window_close(is_macos: bool, is_fullscreen: bool) -> WindowCloseBehavior {
    if !is_macos {
        return WindowCloseBehavior::RequestExit;
    }
    if is_fullscreen {
        WindowCloseBehavior::LeaveFullScreen
    } else {
        WindowCloseBehavior::HideWindow
    }
}

/// Owns the single-transition desktop exit state machine shared across window, menu, and IPC handlers.
#[derive(Default)]
pub struct ExitCoordinator {
    phase: AtomicU8,
}

impl ExitCoordinator {
    // Transitions from IDLE into PROMPTING when active work requires confirmation.
    pub fn begin_prompt(&self) -> bool {
        self.phase
            .compare_exchange(
                PHASE_IDLE,
                PHASE_PROMPTING,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
    }

    // Cancels an active exit confirmation prompt if shutdown has not started.
    pub fn cancel_prompt(&self) -> bool {
        self.phase
            .compare_exchange(
                PHASE_PROMPTING,
                PHASE_IDLE,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
    }

    // Claims shutdown ownership once from either IDLE or PROMPTING; returns false if already shutting down.
    pub fn begin_shutdown(&self) -> bool {
        let mut current = self.phase.load(Ordering::Acquire);
        loop {
            if !matches!(current, PHASE_IDLE | PHASE_PROMPTING) {
                return false;
            }
            match self.phase.compare_exchange_weak(
                current,
                PHASE_SHUTTING_DOWN,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return true,
                Err(observed) => current = observed,
            }
        }
    }

    // Marks shutdown complete so Tauri's ExitRequested and CloseRequested allow immediate exit.
    pub fn mark_ready_to_exit(&self) {
        self.phase.store(PHASE_READY_TO_EXIT, Ordering::Release);
    }

    // Restores IDLE if an update installer handoff fails before process exit so normal exit remains functional.
    pub(crate) fn abort_shutdown_on_install_failure(&self) {
        let mut current = self.phase.load(Ordering::Acquire);
        loop {
            if !matches!(current, PHASE_SHUTTING_DOWN | PHASE_READY_TO_EXIT) {
                return;
            }
            match self.phase.compare_exchange_weak(
                current,
                PHASE_IDLE,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return,
                Err(observed) => current = observed,
            }
        }
    }

    // Returns whether shutdown is already running or finished.
    pub fn is_shutting_down(&self) -> bool {
        matches!(
            self.phase.load(Ordering::Acquire),
            PHASE_SHUTTING_DOWN | PHASE_READY_TO_EXIT
        )
    }

    // Returns whether the host may allow OS window close and process exit without interception.
    pub fn is_ready_to_exit(&self) -> bool {
        self.phase.load(Ordering::Acquire) == PHASE_READY_TO_EXIT
    }
}

/// Marks the coordinator ready for immediate exit before fatal startup/UI termination.
pub fn allow_immediate_exit(app: &AppHandle) {
    app.state::<ExitCoordinator>().mark_ready_to_exit();
}

/// Evaluates whether active work exists and either starts bounded shutdown immediately or prompts the user.
pub fn request_exit(app: &AppHandle) {
    let coordinator = app.state::<ExitCoordinator>();
    if coordinator.is_shutting_down() {
        return;
    }

    let host = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(runtime) = host.try_state::<AgentRuntime>() else {
            execute_shutdown(host);
            return;
        };

        let ui_ready = host.state::<Startup>().is_ready();
        let summary = runtime.exit_summary().await;
        if !summary.has_pending_work() || !ui_ready {
            execute_shutdown(host);
            return;
        }

        let coordinator = host.state::<ExitCoordinator>();
        let _ = coordinator.begin_prompt();
        let show_host = host.clone();
        let _ = host.run_on_main_thread(move || {
            focus_main_window(&show_host);
        });
        if host
            .emit_to(MAIN_WINDOW, EXIT_PROMPT_EVENT, &summary)
            .is_err()
        {
            execute_shutdown(host);
        }
    });
}

/// Runs the bounded 15-second shutdown sequence once: stop accepting new work, wait up to 9s for
/// graceful runtime settlement, forcefully reclaim verified child process trees, clear run marker, and exit.
pub fn execute_shutdown(app: AppHandle) {
    if !app.state::<ExitCoordinator>().begin_shutdown() {
        return;
    }

    diagnostics::info(stage::EXIT, "开始执行安全退出");
    let _ = app.emit_to(MAIN_WINDOW, EXIT_SETTLING_EVENT, ());

    // Hard 15-second OS watchdog prevents any hung thread or WebView from trapping the desktop process.
    std::thread::spawn(|| {
        std::thread::sleep(EXIT_TOTAL_BUDGET);
        let reclaimed = doot_adapters::reclaim_managed_processes();
        diagnostics::failure(
            stage::EXIT,
            if reclaimed > 0 {
                "退出总预算到期，已强制回收残留子进程"
            } else {
                "退出总预算到期，强制结束宿主进程"
            },
        );
        log::logger().flush();
        std::process::exit(0);
    });

    tauri::async_runtime::spawn(async move {
        let flush_host = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(window) = flush_host.get_webview_window(MAIN_WINDOW) {
                persist_current_window_state(&window);
            }
        });

        settle_and_reclaim_host_resources(&app).await;

        app.state::<ExitCoordinator>().mark_ready_to_exit();
        diagnostics::info(stage::EXIT, "安全退出结算完成");
        log::logger().flush();
        app.exit(0);
    });
}

// Stops live IPC streams, cancels active auth flows and installers, settles runtime sessions within the 9s window, reclaims verified children, and clears RunMarker.
pub(crate) async fn settle_and_reclaim_host_resources(app: &AppHandle) {
    if let Some(subscriptions) = app.try_state::<IpcSubscriptions>() {
        subscriptions.cancel_all();
    }
    if let Some(auth_manager) = app.try_state::<AntigravityAuthManager>() {
        auth_manager.cancel_all();
    }
    if let Some(watcher) = app.try_state::<CodexAuthWatcher>() {
        watcher.stop();
    }

    if let Some(installer) = app.try_state::<InstallerManager>() {
        installer.cancel_all_and_wait().await;
    }

    if let Some(runtime) = app.try_state::<AgentRuntime>() {
        let outcome = runtime.shutdown().await;
        if !outcome.graceful || outcome.forced_turns > 0 {
            diagnostics::info(stage::EXIT, "运行时关闭超时，已强制结算在途轮次");
        }
    }

    let reclaimed = doot_adapters::reclaim_managed_processes();
    if reclaimed > 0 {
        diagnostics::info(stage::EXIT, "已回收残留的受管子进程树");
    }

    if let Some(marker) = app.try_state::<RunMarker>()
        && marker.finish().is_err()
    {
        diagnostics::failure(stage::EXIT, "无法清除本次运行标记");
    }
}

/// Performs synchronous safety-net cleanup if `RunEvent::Exit` fires without going through `execute_shutdown`.
pub fn finalize_on_host_exit(app: &AppHandle) {
    if !app.state::<ExitCoordinator>().is_ready_to_exit() {
        tauri::async_runtime::block_on(settle_and_reclaim_host_resources(app));
    }
    diagnostics::info(stage::EXIT, "Doot 进程已退出");
    log::logger().flush();
}

/// Initiates the unified exit barrier from explicit UI actions or `Mod+Q`.
#[tauri::command]
pub fn shell_request_exit(window: WebviewWindow) -> Result<(), &'static str> {
    require_main_window(&window)?;
    request_exit(window.app_handle());
    Ok(())
}

/// Dismisses an active exit confirmation prompt so the user stays in the workbench.
#[tauri::command]
pub fn shell_cancel_exit(window: WebviewWindow) -> Result<(), &'static str> {
    require_main_window(&window)?;
    window
        .app_handle()
        .state::<ExitCoordinator>()
        .cancel_prompt();
    Ok(())
}

/// Confirms exit from the confirmation dialog and starts bounded 15-second shutdown.
#[tauri::command]
pub fn shell_confirm_exit(window: WebviewWindow) -> Result<(), &'static str> {
    require_main_window(&window)?;
    execute_shutdown(window.app_handle().clone());
    Ok(())
}

/// Returns turns reconciled from unfinished states to `interrupted` when this run opened SQLite.
#[tauri::command]
pub fn shell_startup_recovery(window: WebviewWindow) -> Result<Vec<ReconciledTurn>, &'static str> {
    require_main_window(&window)?;
    let app = window.app_handle();
    Ok(app
        .try_state::<AgentRuntime>()
        .map(|runtime| runtime.reconciled_turns())
        .unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Verifies ExitCoordinator handles prompt/cancel, idempotent shutdown, and prevents cancel after shutdown starts.
    #[test]
    fn coordinator_enforces_single_shutdown_transition() {
        let coordinator = ExitCoordinator::default();
        assert!(!coordinator.is_shutting_down());
        assert!(!coordinator.is_ready_to_exit());

        assert!(coordinator.begin_prompt());
        assert!(!coordinator.begin_prompt());
        assert!(coordinator.cancel_prompt());
        assert!(!coordinator.cancel_prompt());

        assert!(coordinator.begin_prompt());
        assert!(coordinator.begin_shutdown());
        assert!(coordinator.is_shutting_down());
        assert!(!coordinator.cancel_prompt());
        assert!(!coordinator.begin_shutdown());

        coordinator.mark_ready_to_exit();
        assert!(coordinator.is_ready_to_exit());

        coordinator.abort_shutdown_on_install_failure();
        assert!(!coordinator.is_shutting_down());
        assert!(!coordinator.is_ready_to_exit());
        assert!(coordinator.begin_shutdown());
    }

    // Verifies platform window close classification mirrors macOS Dock hide and Windows/Linux exit barrier semantics.
    #[test]
    fn classifies_window_close_behavior_by_platform_and_fullscreen() {
        assert_eq!(
            classify_window_close(true, true),
            WindowCloseBehavior::LeaveFullScreen
        );
        assert_eq!(
            classify_window_close(true, false),
            WindowCloseBehavior::HideWindow
        );
        assert_eq!(
            classify_window_close(false, false),
            WindowCloseBehavior::RequestExit
        );
        assert_eq!(
            classify_window_close(false, true),
            WindowCloseBehavior::RequestExit
        );
    }
}
