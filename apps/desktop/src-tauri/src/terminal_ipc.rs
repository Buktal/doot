//! Tauri IPC command handlers for integrated terminal sessions: lifecycle creation/listing/stop/
//! restart/clear/close, input writing, PTY resizing, credit-gated streaming, and exact hub detach.

use std::sync::Arc;

use doot_agent_runtime::{
    AgentRuntime, TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES, TerminalSubscription,
    model::{CreateTerminalInput, TerminalSessionInfo, TerminalSnapshot, TerminalStreamEvent},
};
use tauri::{State, WebviewWindow, ipc::Channel};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::{
    ipc::{IpcSubscriptions, TerminalAckCredit, TerminalStreamEntry, ipc_error},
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

/// Attaches a live credit-gated channel stream to `terminal_id`, delivering the initial snapshot first
/// and forwarding bounded output, state-change, and backpressure resync frames without WebView flooding.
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
    let subscription = runtime.terminal_attach(terminal_id).map_err(ipc_error)?;
    let hub_subscription_id = subscription.subscription_id;
    let snapshot = subscription.snapshot.clone();
    let credit = Arc::new(TerminalAckCredit::default());
    let (cancel, cancelled) = oneshot::channel();

    // Register cancellation and real hub ID before sending the initial snapshot so duplicate IDs fail cleanly.
    subscriptions.insert_terminal(
        subscription_id,
        cancel,
        TerminalStreamEntry {
            terminal_id,
            hub_subscription_id,
            credit: Arc::clone(&credit),
        },
    )?;
    if let Err(error) = events.send(TerminalStreamEvent::Snapshot {
        snapshot: snapshot.clone(),
    }) {
        subscriptions.finish(subscription_id);
        let _ = runtime.terminal_detach(terminal_id, hub_subscription_id);
        return Err(error.to_string());
    }

    let runtime_handle = runtime.inner().clone();
    let subscriptions_handle = subscriptions.inner().clone();
    tokio::spawn(async move {
        forward_terminal_stream(
            subscription,
            cancelled,
            credit,
            TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES,
            |frame| events.send(frame).map_err(|_| ()),
        )
        .await;
        let _ = runtime_handle.terminal_detach(terminal_id, hub_subscription_id);
        subscriptions_handle.finish(subscription_id);
    });

    Ok(snapshot)
}

/// Detaches one terminal stream subscription using its mapped `SubscriberHub` ID without stopping the PTY.
#[tauri::command]
pub fn agent_terminal_detach(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    subscriptions: State<'_, IpcSubscriptions>,
    terminal_id: Uuid,
    subscription_id: Uuid,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    detach_registered_terminal(&runtime, &subscriptions, terminal_id, subscription_id)
}

/// Acknowledges consumed output bytes from the WebView renderer to release IPC backpressure credit.
#[tauri::command]
pub fn agent_terminal_ack(
    window: WebviewWindow,
    subscriptions: State<'_, IpcSubscriptions>,
    subscription_id: Uuid,
    acked_bytes: usize,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    subscriptions.ack_terminal(subscription_id, acked_bytes);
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

/// Cancels a client subscription and detaches its exact `SubscriberHub` subscription ID from `AgentRuntime`.
fn detach_registered_terminal(
    runtime: &AgentRuntime,
    subscriptions: &IpcSubscriptions,
    fallback_terminal_id: Uuid,
    subscription_id: Uuid,
) -> Result<(), String> {
    if let Some((registered_terminal_id, hub_subscription_id)) =
        subscriptions.remove_terminal(subscription_id)?
    {
        let _ = runtime.terminal_detach(registered_terminal_id, hub_subscription_id);
    } else {
        let _ = runtime.terminal_detach(fallback_terminal_id, subscription_id);
    }
    Ok(())
}

/// Forwards terminal stream events into `send_frame` with credit-based output backpressure.
/// Pauses popping `Output` chunks once `credit.unacked() >= max_unacked_bytes`, while still delivering
/// urgent `ResyncRequired` and `Closed` control frames immediately without deadlocking.
async fn forward_terminal_stream<F>(
    mut subscription: TerminalSubscription,
    mut cancelled: oneshot::Receiver<()>,
    credit: Arc<TerminalAckCredit>,
    max_unacked_bytes: usize,
    mut send_frame: F,
) where
    F: FnMut(TerminalStreamEvent) -> Result<(), ()>,
{
    loop {
        let next = if credit.is_paused(max_unacked_bytes) {
            tokio::select! {
                _ = &mut cancelled => break,
                _ = credit.wait_below_limit(max_unacked_bytes) => continue,
                event = subscription.recv_control_only() => event,
            }
        } else {
            tokio::select! {
                _ = &mut cancelled => break,
                event = subscription.recv() => event,
            }
        };

        let Some(frame) = next else {
            break;
        };

        match &frame {
            TerminalStreamEvent::Output { data, .. } => {
                credit.record_sent(data.len());
            }
            TerminalStreamEvent::ResyncRequired { .. } => {
                credit.reset();
            }
            _ => {}
        }

        let is_closed = matches!(frame, TerminalStreamEvent::Closed { .. });
        if send_frame(frame).is_err() || is_closed {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use doot_agent_runtime::{RuntimeOptions, TerminalPolicy};
    use tokio::sync::mpsc;

    use super::*;

    /// Returns a fast deterministic local shell for terminal IPC unit tests.
    fn test_shell() -> String {
        if cfg!(windows) {
            "cmd.exe".to_string()
        } else {
            "/bin/sh".to_string()
        }
    }

    /// Returns the native line ending for sending commands to the test shell.
    fn nl() -> &'static str {
        if cfg!(windows) { "\r\n" } else { "\n" }
    }

    /// Verifies explicit client detach resolves and detaches the real `SubscriberHub` subscription ID.
    #[tokio::test]
    async fn detach_uses_mapped_hub_subscription_id_rather_than_client_id() {
        let db_dir = tempfile::tempdir().unwrap();
        let ws_dir = tempfile::tempdir().unwrap();
        let runtime = AgentRuntime::open_with_options(
            &db_dir.path().join("agent.sqlite3"),
            Vec::<Arc<dyn doot_provider_api::ProviderAdapter>>::new(),
            RuntimeOptions::default(),
        )
        .unwrap();
        let workspace = runtime
            .register_workspace(ws_dir.path().to_path_buf())
            .await
            .unwrap();
        let session = runtime
            .terminal_create(
                CreateTerminalInput {
                    workspace_id: workspace.id,
                    cwd: None,
                    shell: Some(test_shell()),
                    label: None,
                    cols: Some(80),
                    rows: Some(24),
                },
                None,
            )
            .await
            .unwrap();

        let mut subscription = runtime.terminal_attach(session.terminal_id).unwrap();
        let hub_subscription_id = subscription.subscription_id;
        let client_subscription_id = Uuid::new_v4();
        assert_ne!(client_subscription_id, hub_subscription_id);

        let subscriptions = IpcSubscriptions::default();
        let (cancel_tx, mut cancel_rx) = oneshot::channel();
        subscriptions
            .insert_terminal(
                client_subscription_id,
                cancel_tx,
                TerminalStreamEntry {
                    terminal_id: session.terminal_id,
                    hub_subscription_id,
                    credit: Arc::new(TerminalAckCredit::default()),
                },
            )
            .unwrap();

        detach_registered_terminal(
            &runtime,
            &subscriptions,
            session.terminal_id,
            client_subscription_id,
        )
        .unwrap();

        // Cancellation fires AND the underlying `SubscriberHub` queue is removed immediately.
        assert!(cancel_rx.try_recv().is_ok());
        let next = tokio::time::timeout(Duration::from_secs(2), subscription.recv())
            .await
            .expect("detached subscription must terminate immediately");
        assert!(next.is_none());

        runtime.terminal_shutdown_all().await;
    }

    /// Verifies the IPC credit gate pauses `Output` forwarding at the unacked ceiling, resumes on ack,
    /// and forwards `ResyncRequired` immediately (resetting unacked credit) when a stalled WebView overflows the hub.
    #[tokio::test]
    async fn credit_gate_pauses_output_wakes_on_ack_and_forwards_resync_without_deadlock() {
        let db_dir = tempfile::tempdir().unwrap();
        let ws_dir = tempfile::tempdir().unwrap();
        let credit_limit = 512usize;
        let runtime = AgentRuntime::open_with_options(
            &db_dir.path().join("agent.sqlite3"),
            Vec::<Arc<dyn doot_provider_api::ProviderAdapter>>::new(),
            RuntimeOptions {
                terminal: TerminalPolicy {
                    subscriber_max_pending_bytes: credit_limit,
                    ..TerminalPolicy::default()
                },
                ..RuntimeOptions::default()
            },
        )
        .unwrap();
        let workspace = runtime
            .register_workspace(ws_dir.path().to_path_buf())
            .await
            .unwrap();
        let session = runtime
            .terminal_create(
                CreateTerminalInput {
                    workspace_id: workspace.id,
                    cwd: None,
                    shell: Some(test_shell()),
                    label: None,
                    cols: Some(120),
                    rows: Some(30),
                },
                None,
            )
            .await
            .unwrap();

        let subscription = runtime.terminal_attach(session.terminal_id).unwrap();
        let credit = Arc::new(TerminalAckCredit::default());
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let (frame_tx, mut frame_rx) = mpsc::unbounded_channel();

        let forward_task = tokio::spawn(forward_terminal_stream(
            subscription,
            cancel_rx,
            Arc::clone(&credit),
            credit_limit,
            move |frame| frame_tx.send(frame).map_err(|_| ()),
        ));

        // 1. Pre-fill credit to exact cap so `Output` forwarding is paused while the renderer is stalled.
        credit.record_sent(credit_limit);
        assert!(credit.is_paused(credit_limit));

        // Emit output larger than `credit_limit`: because `Output` is paused, the hub overflows -> `ResyncRequired`!
        let payload = "X".repeat(credit_limit + 256);
        runtime
            .terminal_write(session.terminal_id, format!("echo {payload}{}", nl()))
            .await
            .unwrap();

        let mut saw_resync = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while tokio::time::Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(remaining, frame_rx.recv()).await {
                Ok(Some(TerminalStreamEvent::ResyncRequired { dropped_bytes, .. })) => {
                    assert!(dropped_bytes > credit_limit);
                    saw_resync = true;
                    break;
                }
                Ok(Some(_)) => {}
                Ok(None) | Err(_) => break,
            }
        }
        assert!(
            saw_resync,
            "stalled IPC credit gate must immediately forward ResyncRequired without deadlocking"
        );
        // ResyncRequired must reset unacked credit back to 0 so normal streaming can continue.
        assert_eq!(credit.unacked(), 0);

        // 2. Verify pause -> ack -> wake resumes normal `Output` forwarding cleanly.
        credit.record_sent(credit_limit);
        assert!(credit.is_paused(credit_limit));
        runtime
            .terminal_write(session.terminal_id, format!("echo ACK_WAKE_OK{}", nl()))
            .await
            .unwrap();
        credit.ack(credit_limit);
        assert!(!credit.is_paused(credit_limit));

        let mut saw_marker = false;
        let wake_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while tokio::time::Instant::now() < wake_deadline {
            let remaining = wake_deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(remaining, frame_rx.recv()).await {
                Ok(Some(TerminalStreamEvent::Output { data, .. })) => {
                    if data.contains("ACK_WAKE_OK") {
                        saw_marker = true;
                        break;
                    }
                }
                Ok(Some(_)) => {}
                Ok(None) | Err(_) => break,
            }
        }
        assert!(
            saw_marker,
            "acking unacked bytes must wake the forwarder and deliver subsequent Output frames"
        );

        let _ = cancel_tx.send(());
        let _ = forward_task.await;
        runtime.terminal_shutdown_all().await;
    }
}
