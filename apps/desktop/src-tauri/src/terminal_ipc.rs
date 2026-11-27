//! Tauri IPC command handlers for integrated terminal sessions: lifecycle creation/listing/stop/
//! restart/clear/close, input writing, PTY resizing, and channel-backed live attach/detach streaming.

use std::sync::Arc;

use doot_agent_runtime::{
    AgentRuntime,
    model::{CreateTerminalInput, TerminalSessionInfo, TerminalSnapshot, TerminalStreamEvent},
};
use tauri::{State, WebviewWindow, ipc::Channel};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::{
    ipc::{IpcSubscriptions, ipc_error},
    settings::SettingsStore,
    startup::require_main_window,
};

/// Creates and spawns a new interactive terminal session within a registered local workspace.
#[tauri::command]
pub async fn agent_terminal_create(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    settings: State<'_, Arc<SettingsStore>>,
    input: CreateTerminalInput,
) -> Result<TerminalSessionInfo, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let configured_shell = settings.current().terminal_shell;
    runtime
        .terminal_create(input, configured_shell)
        .await
        .map_err(ipc_error)
}

/// Lists all open terminal sessions (optionally filtered to a single workspace).
#[tauri::command]
pub fn agent_terminal_list(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Option<Uuid>,
) -> Result<Vec<TerminalSessionInfo>, String> {
    require_main_window(&window).map_err(str::to_string)?;
    Ok(runtime.terminal_list(workspace_id))
}

/// Attaches a live channel stream to `terminal_id`, delivering the initial sequenced snapshot first
/// and forwarding subsequent bounded output, state-change, and backpressure resync frames.
#[tauri::command]
pub async fn agent_terminal_attach(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    subscriptions: State<'_, IpcSubscriptions>,
    terminal_id: Uuid,
    subscription_id: Uuid,
    events: Channel<TerminalStreamEvent>,
) -> Result<TerminalSnapshot, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let mut subscription = runtime.terminal_attach(terminal_id).map_err(ipc_error)?;
    let snapshot = subscription.snapshot.clone();
    let (cancel, mut cancelled) = oneshot::channel();

    // Register cancellation before sending the initial snapshot so duplicate IDs fail cleanly.
    subscriptions.insert(subscription_id, cancel)?;
    if let Err(error) = events.send(TerminalStreamEvent::Snapshot {
        snapshot: snapshot.clone(),
    }) {
        subscriptions.finish(subscription_id);
        return Err(error.to_string());
    }

    let subscriptions_handle = subscriptions.inner().clone();
    tokio::spawn(async move {
        loop {
            let next = tokio::select! {
                _ = &mut cancelled => break,
                event = subscription.recv() => event,
            };
            let Some(frame) = next else {
                break;
            };
            let is_closed = matches!(frame, TerminalStreamEvent::Closed { .. });
            if events.send(frame).is_err() || is_closed {
                break;
            }
        }
        subscriptions_handle.finish(subscription_id);
    });

    Ok(snapshot)
}

/// Detaches one terminal stream subscription without stopping or clearing the underlying PTY.
#[tauri::command]
pub fn agent_terminal_detach(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    subscriptions: State<'_, IpcSubscriptions>,
    terminal_id: Uuid,
    subscription_id: Uuid,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    subscriptions.remove(subscription_id)?;
    let _ = runtime.terminal_detach(terminal_id, subscription_id);
    Ok(())
}

/// Writes validated UTF-8 input (<= 64 KiB) to a running terminal session.
#[tauri::command]
pub async fn agent_terminal_write(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    terminal_id: Uuid,
    data: String,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .terminal_write(terminal_id, data)
        .await
        .map_err(ipc_error)
}

/// Resizes an open terminal session's PTY grid dimensions.
#[tauri::command]
pub async fn agent_terminal_resize(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    terminal_id: Uuid,
    cols: u16,
    rows: u16,
) -> Result<TerminalSessionInfo, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .terminal_resize(terminal_id, cols, rows)
        .await
        .map_err(ipc_error)
}

/// Gracefully stops a running terminal session and force-reclaims its process tree on timeout.
#[tauri::command]
pub async fn agent_terminal_stop(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    terminal_id: Uuid,
) -> Result<TerminalSessionInfo, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.terminal_stop(terminal_id).await.map_err(ipc_error)
}

/// Restarts a terminal session in place using the latest configured/resolved shell.
#[tauri::command]
pub async fn agent_terminal_restart(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    settings: State<'_, Arc<SettingsStore>>,
    terminal_id: Uuid,
) -> Result<TerminalSessionInfo, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let configured_shell = settings.current().terminal_shell;
    runtime
        .terminal_restart(terminal_id, configured_shell)
        .await
        .map_err(ipc_error)
}

/// Clears the retained in-memory scrollback history for one terminal session.
#[tauri::command]
pub fn agent_terminal_clear(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    terminal_id: Uuid,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.terminal_clear(terminal_id).map_err(ipc_error)
}

/// Terminates and removes one terminal session, reclaiming its entire OS process tree.
#[tauri::command]
pub async fn agent_terminal_close(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    terminal_id: Uuid,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.terminal_close(terminal_id).await.map_err(ipc_error)
}
