//! Tauri IPC command handlers for integrated terminal sessions: lifecycle creation/listing/stop/
//! restart/clear/close, input writing, PTY resizing, credit-gated streaming, and exact hub detach.
//! Owns terminal stream backpressure accounting (`TerminalAckCredit`) and `TerminalSubscriptions`.

use std::{
    collections::{HashMap, hash_map::Entry},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use pamu_agent_runtime::{
    AgentRuntime, CommandFailureCode, TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES, TerminalSubscription,
    diagnostics::stage,
    model::{CreateTerminalInput, TerminalSessionInfo, TerminalSnapshot, TerminalStreamEvent},
};
use tauri::{State, ipc::Channel};
use tokio::sync::{Notify, oneshot};
use uuid::Uuid;

use crate::{
    command_entry::{HostCommandError, HostResult, MainWindow},
    settings::SettingsStore,
};

/// Tracks unacknowledged output bytes in flight over one Tauri terminal IPC channel.
/// Pauses forwarding `Output` frames once unacked bytes hit `TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES`
/// so a stalled WebView triggers Rust's 256 KiB `SubscriberHub` backpressure resync.
#[derive(Default)]
pub(crate) struct TerminalAckCredit {
    unacked_bytes: AtomicUsize,
    notify: Notify,
}

impl TerminalAckCredit {
    /// Adds newly forwarded output byte count to the in-flight unacked window.
    pub(crate) fn record_sent(&self, bytes: usize) -> usize {
        self.unacked_bytes.fetch_add(bytes, Ordering::AcqRel) + bytes
    }

    /// Credits acknowledged output bytes consumed by the renderer and wakes a paused forwarder.
    pub(crate) fn ack(&self, acked_bytes: usize) {
        if acked_bytes == 0 {
            return;
        }
        let mut current = self.unacked_bytes.load(Ordering::Acquire);
        loop {
            let next = current.saturating_sub(acked_bytes);
            match self.unacked_bytes.compare_exchange_weak(
                current,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(actual) => current = actual,
            }
        }
        self.notify.notify_waiters();
    }

    /// Resets unacked accounting to zero (used after forwarding a `ResyncRequired` control frame).
    pub(crate) fn reset(&self) {
        self.unacked_bytes.store(0, Ordering::Release);
        self.notify.notify_waiters();
    }

    /// Returns the current count of unacknowledged output bytes in flight.
    pub(crate) fn unacked(&self) -> usize {
        self.unacked_bytes.load(Ordering::Acquire)
    }

    /// Reports whether output forwarding must pause until the renderer acknowledges prior chunks.
    pub(crate) fn is_paused(&self, limit: usize) -> bool {
        self.unacked() >= limit
    }

    /// Waits asynchronously until `unacked_bytes` drops strictly below `limit`.
    pub(crate) async fn wait_below_limit(&self, limit: usize) {
        loop {
            let notified = self.notify.notified();
            if self.unacked() < limit {
                return;
            }
            notified.await;
        }
    }
}

/// Metadata linking one client terminal `subscription_id` to its cancel handle, `SubscriberHub` ID, and ack credit.
struct TerminalStreamEntry {
    cancel: oneshot::Sender<()>,
    terminal_id: Uuid,
    hub_subscription_id: Uuid,
    credit: Arc<TerminalAckCredit>,
}

/// Managed registry owning active terminal IPC stream cancellations, hub ID mappings, and ack credit windows.
#[derive(Clone, Default)]
pub struct TerminalSubscriptions {
    entries: Arc<Mutex<HashMap<Uuid, TerminalStreamEntry>>>,
}

impl TerminalSubscriptions {
    /// Registers a terminal stream cancellation alongside its real `SubscriberHub` ID and ack credit.
    fn insert(
        &self,
        subscription_id: Uuid,
        cancel: oneshot::Sender<()>,
        terminal_id: Uuid,
        hub_subscription_id: Uuid,
        credit: Arc<TerminalAckCredit>,
    ) -> HostResult<()> {
        let mut entries = self.entries.lock().map_err(|_| {
            HostCommandError::host(
                CommandFailureCode::SubscriptionStateUnavailable,
                stage::HOST,
                "终端订阅状态不可用",
            )
        })?;
        let Entry::Vacant(slot) = entries.entry(subscription_id) else {
            return Err(HostCommandError::host(
                CommandFailureCode::SubscriptionConflict,
                stage::HOST,
                "订阅 ID 已存在",
            ));
        };
        slot.insert(TerminalStreamEntry {
            cancel,
            terminal_id,
            hub_subscription_id,
            credit,
        });
        Ok(())
    }

    /// Cancels and removes one terminal subscription, returning its registered `(terminal_id, hub_subscription_id)`.
    fn remove(&self, subscription_id: Uuid) -> HostResult<Option<(Uuid, Uuid)>> {
        let entry = {
            let mut entries = self.entries.lock().map_err(|_| {
                HostCommandError::host(
                    CommandFailureCode::SubscriptionStateUnavailable,
                    stage::HOST,
                    "终端订阅状态不可用",
                )
            })?;
            entries.remove(&subscription_id)
        };
        if let Some(item) = entry {
            let _ = item.cancel.send(());
            Ok(Some((item.terminal_id, item.hub_subscription_id)))
        } else {
            Ok(None)
        }
    }

    /// Credits acknowledged renderer bytes to an active terminal subscription if still registered.
    fn ack(&self, subscription_id: Uuid, acked_bytes: usize) {
        let credit = self
            .entries
            .lock()
            .ok()
            .and_then(|entries| entries.get(&subscription_id).map(|e| Arc::clone(&e.credit)));
        if let Some(credit) = credit {
            credit.ack(acked_bytes);
        }
    }

    /// Removes a finished terminal subscription entry without signalling cancellation.
    fn finish(&self, subscription_id: Uuid) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.remove(&subscription_id);
        }
    }

    /// Cancels all active terminal stream subscriptions during desktop shutdown.
    pub fn cancel_all(&self) {
        if let Ok(mut entries) = self.entries.lock() {
            for (_, entry) in entries.drain() {
                let _ = entry.cancel.send(());
            }
        }
    }
}

/// Creates and spawns a new interactive terminal session within a registered local workspace.
#[tauri::command]
pub async fn agent_terminal_create(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    settings: State<'_, Arc<SettingsStore>>,
    input: CreateTerminalInput,
) -> HostResult<TerminalSessionInfo> {
    let configured_shell = settings.current().terminal_shell;
    runtime
        .terminal_create(input, configured_shell)
        .await
        .map_err(HostCommandError::from)
}

/// Lists all open terminal sessions (optionally filtered to a single workspace).
#[tauri::command]
pub fn agent_terminal_list(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Option<Uuid>,
) -> HostResult<Vec<TerminalSessionInfo>> {
    Ok(runtime.terminal_list(workspace_id))
}

/// Attaches a live credit-gated channel stream to `terminal_id`, delivering the initial snapshot first
/// and forwarding bounded output, state-change, and backpressure resync frames without WebView flooding.
#[tauri::command]
pub async fn agent_terminal_attach(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    subscriptions: State<'_, TerminalSubscriptions>,
    terminal_id: Uuid,
    subscription_id: Uuid,
    events: Channel<TerminalStreamEvent>,
) -> HostResult<TerminalSnapshot> {
    let subscription = runtime
        .terminal_attach(terminal_id)
        .map_err(HostCommandError::from)?;
    let hub_subscription_id = subscription.subscription_id;
    let snapshot = subscription.snapshot.clone();
    let credit = Arc::new(TerminalAckCredit::default());
    let (cancel, cancelled) = oneshot::channel();

    // Register cancellation and real hub ID before sending the initial snapshot so duplicate IDs fail cleanly.
    subscriptions.insert(
        subscription_id,
        cancel,
        terminal_id,
        hub_subscription_id,
        Arc::clone(&credit),
    )?;
    if let Err(error) = events.send(TerminalStreamEvent::Snapshot {
        snapshot: snapshot.clone(),
    }) {
        subscriptions.finish(subscription_id);
        let _ = runtime.terminal_detach(terminal_id, hub_subscription_id);
        return Err(HostCommandError::host_with_message(
            CommandFailureCode::HostCommandFailed,
            stage::HOST,
            "无法发送终端初始快照",
            error.to_string(),
        ));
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
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    subscriptions: State<'_, TerminalSubscriptions>,
    terminal_id: Uuid,
    subscription_id: Uuid,
) -> HostResult<()> {
    detach_registered_terminal(&runtime, &subscriptions, terminal_id, subscription_id)
}

/// Acknowledges consumed output bytes from the WebView renderer to release IPC backpressure credit.
#[tauri::command]
pub fn agent_terminal_ack(
    _main: MainWindow,
    subscriptions: State<'_, TerminalSubscriptions>,
    subscription_id: Uuid,
    acked_bytes: usize,
) -> HostResult<()> {
    subscriptions.ack(subscription_id, acked_bytes);
    Ok(())
}

/// Writes validated UTF-8 input (<= 64 KiB) to a running terminal session.
#[tauri::command]
pub async fn agent_terminal_write(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    terminal_id: Uuid,
    data: String,
) -> HostResult<()> {
    runtime
        .terminal_write(terminal_id, data)
        .await
        .map_err(HostCommandError::from)
}

/// Resizes an open terminal session's PTY grid dimensions.
#[tauri::command]
pub async fn agent_terminal_resize(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    terminal_id: Uuid,
    cols: u16,
    rows: u16,
) -> HostResult<TerminalSessionInfo> {
    runtime
        .terminal_resize(terminal_id, cols, rows)
        .await
        .map_err(HostCommandError::from)
}

/// Gracefully stops a running terminal session and force-reclaims its process tree on timeout.
#[tauri::command]
pub async fn agent_terminal_stop(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    terminal_id: Uuid,
) -> HostResult<TerminalSessionInfo> {
    runtime
        .terminal_stop(terminal_id)
        .await
        .map_err(HostCommandError::from)
}

/// Restarts a terminal session in place using the latest configured/resolved shell.
#[tauri::command]
pub async fn agent_terminal_restart(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    settings: State<'_, Arc<SettingsStore>>,
    terminal_id: Uuid,
) -> HostResult<TerminalSessionInfo> {
    let configured_shell = settings.current().terminal_shell;
    runtime
        .terminal_restart(terminal_id, configured_shell)
        .await
        .map_err(HostCommandError::from)
}

/// Clears the retained in-memory scrollback history for one terminal session.
#[tauri::command]
pub fn agent_terminal_clear(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    terminal_id: Uuid,
) -> HostResult<()> {
    runtime
        .terminal_clear(terminal_id)
        .map_err(HostCommandError::from)
}

/// Terminates and removes one terminal session, reclaiming its entire OS process tree.
#[tauri::command]
pub async fn agent_terminal_close(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    terminal_id: Uuid,
) -> HostResult<()> {
    runtime
        .terminal_close(terminal_id)
        .await
        .map_err(HostCommandError::from)
}

/// Cancels a client subscription and detaches its exact `SubscriberHub` subscription ID from `AgentRuntime`.
fn detach_registered_terminal(
    runtime: &AgentRuntime,
    subscriptions: &TerminalSubscriptions,
    fallback_terminal_id: Uuid,
    subscription_id: Uuid,
) -> HostResult<()> {
    if let Some((registered_terminal_id, hub_subscription_id)) =
        subscriptions.remove(subscription_id)?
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

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT = "terminal" => [
        agent_terminal_create,
        agent_terminal_list,
        agent_terminal_attach,
        agent_terminal_detach,
        agent_terminal_ack,
        agent_terminal_write,
        agent_terminal_resize,
        agent_terminal_stop,
        agent_terminal_restart,
        agent_terminal_clear,
        agent_terminal_close,
    ]
);

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use pamu_agent_runtime::{RuntimeOptions, TerminalPolicy};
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

    /// Verifies `TerminalAckCredit` enforces its byte cap, saturates over-acks, resets cleanly, and wakes waiters.
    #[tokio::test]
    async fn credit_window_pauses_at_limit_saturates_acks_and_wakes_waiter() {
        let credit = Arc::new(TerminalAckCredit::default());
        let limit = 1024usize;

        assert_eq!(credit.unacked(), 0);
        assert!(!credit.is_paused(limit));

        assert_eq!(credit.record_sent(600), 600);
        assert!(!credit.is_paused(limit));

        assert_eq!(credit.record_sent(424), 1024);
        assert!(credit.is_paused(limit));

        // Zero-byte ack must not unblock a paused credit window.
        credit.ack(0);
        assert!(credit.is_paused(limit));

        let waiter_credit = Arc::clone(&credit);
        let waiter = tokio::spawn(async move {
            waiter_credit.wait_below_limit(limit).await;
        });

        // Yield so waiter registers on `Notify`, then release partial credit to wake it.
        tokio::task::yield_now().await;
        credit.ack(256);
        tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("credit release must wake paused waiter")
            .unwrap();
        assert_eq!(credit.unacked(), 768);
        assert!(!credit.is_paused(limit));

        // Over-acking must saturate cleanly at zero without underflowing.
        credit.ack(10_000);
        assert_eq!(credit.unacked(), 0);

        // Reset clears a saturated window immediately.
        credit.record_sent(2048);
        assert!(credit.is_paused(limit));
        credit.reset();
        assert_eq!(credit.unacked(), 0);
        assert!(!credit.is_paused(limit));
    }

    /// Verifies `TerminalSubscriptions` rejects duplicate IDs, routes acks to the matching credit, and cancels all on shutdown.
    #[test]
    fn terminal_subscriptions_rejects_duplicates_routes_acks_and_cancels_all() {
        let registry = TerminalSubscriptions::default();
        let sub_a = Uuid::new_v4();
        let sub_b = Uuid::new_v4();
        let term_id = Uuid::new_v4();
        let hub_a = Uuid::new_v4();
        let hub_b = Uuid::new_v4();
        let credit_a = Arc::new(TerminalAckCredit::default());
        let credit_b = Arc::new(TerminalAckCredit::default());
        credit_a.record_sent(512);
        credit_b.record_sent(512);

        let (cancel_a_tx, mut cancel_a_rx) = oneshot::channel();
        let (cancel_b_tx, mut cancel_b_rx) = oneshot::channel();
        registry
            .insert(sub_a, cancel_a_tx, term_id, hub_a, Arc::clone(&credit_a))
            .unwrap();
        registry
            .insert(sub_b, cancel_b_tx, term_id, hub_b, Arc::clone(&credit_b))
            .unwrap();

        // Duplicate client subscription ID must fail with a numbered `HostCommandError`.
        let (dup_tx, _dup_rx) = oneshot::channel();
        let dup_err = registry
            .insert(
                sub_a,
                dup_tx,
                term_id,
                Uuid::new_v4(),
                Arc::new(TerminalAckCredit::default()),
            )
            .expect_err("duplicate subscription ID must fail");
        assert_eq!(dup_err.code(), CommandFailureCode::SubscriptionConflict);
        assert!(!dup_err.envelope().error_id.is_empty());

        // Ack routes exclusively to `sub_a`, leaving `sub_b` untouched.
        registry.ack(sub_a, 200);
        assert_eq!(credit_a.unacked(), 312);
        assert_eq!(credit_b.unacked(), 512);

        // Shutdown cancels every remaining terminal stream subscription.
        registry.cancel_all();
        assert!(cancel_a_rx.try_recv().is_ok());
        assert!(cancel_b_rx.try_recv().is_ok());
    }

    /// Verifies explicit client detach resolves and detaches the real `SubscriberHub` subscription ID.
    #[tokio::test]
    async fn detach_uses_mapped_hub_subscription_id_rather_than_client_id() {
        let db_dir = tempfile::tempdir().unwrap();
        let ws_dir = tempfile::tempdir().unwrap();
        let runtime = AgentRuntime::open_with_options(
            &db_dir.path().join("agent.sqlite3"),
            Vec::<Arc<dyn pamu_provider_api::ProviderAdapter>>::new(),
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

        let subscriptions = TerminalSubscriptions::default();
        let (cancel_tx, mut cancel_rx) = oneshot::channel();
        subscriptions
            .insert(
                client_subscription_id,
                cancel_tx,
                session.terminal_id,
                hub_subscription_id,
                Arc::new(TerminalAckCredit::default()),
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
            Vec::<Arc<dyn pamu_provider_api::ProviderAdapter>>::new(),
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
