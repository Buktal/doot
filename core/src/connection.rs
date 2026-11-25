//! Drives provider connections and settles their active turns when they end.
//! Connection tasks do not keep the runtime alive.

use std::{
    sync::{Arc, Weak},
    time::Duration,
};

use doot_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderFailure, ProviderSession,
    SessionContext,
};
use tokio::{
    sync::{mpsc, watch},
    time::{Instant, sleep_until},
};
use uuid::Uuid;

use super::{
    INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_EXIT_REASON, RuntimeError, RuntimeInner,
    State, ThreadChange, TurnStatus, diagnostics,
    failure::{DEFAULT_TURN_FAILURE_SUMMARY, build_failure_detail},
    workspace::now_epoch_millis,
};

/// Maximum wait for the provider to acknowledge an interrupt before forced settlement.
pub(super) const INTERRUPT_DEADLINE: Duration = Duration::from_secs(15);

/// Owns one provider connection and signals the runtime when it closes.
pub(super) struct ConnectionTask {
    pub runtime: Weak<RuntimeInner>,
    pub thread_id: Uuid,
    pub generation: Uuid,
    pub provider: Arc<dyn ProviderAdapter>,
    pub context: SessionContext,
    pub input: mpsc::Receiver<ProviderCommand>,
    pub _close_signal: watch::Sender<()>,
}

/// Opens the provider and settles an active turn if the connection ends.
pub(super) async fn run_connection(task: ConnectionTask) {
    let ConnectionTask {
        runtime,
        thread_id,
        generation,
        provider,
        context,
        input,
        _close_signal,
    } = task;
    let (reason, closing) = match provider.connect(context).await {
        Ok(session) => forward_messages(session, input, &runtime, thread_id, generation).await,
        Err(error) => (error, false),
    };
    let Some(runtime) = runtime.upgrade() else {
        return;
    };
    let mut state = runtime.state.lock().await;
    let Some(connection) = state
        .connections
        .get(&thread_id)
        .filter(|connection| connection.generation == generation)
    else {
        return;
    };
    if let Some(turn) = connection.turn {
        let (status, error) = if closing {
            let reason = if turn.status == TurnStatus::Starting {
                INTERRUPTED_UNSTARTED_BY_EXIT_REASON
            } else {
                INTERRUPTED_BY_EXIT_REASON
            };
            (TurnStatus::Interrupted, Some(reason.into()))
        } else if turn.status == TurnStatus::Stopping {
            (TurnStatus::Interrupted, None)
        } else {
            (TurnStatus::Failed, Some(reason))
        };
        let _ = state.finish(thread_id, turn.id, status, error, None);
    }
    state.connections.remove(&thread_id);
}

/// Relays commands and provider events until either end closes or fails.
async fn forward_messages(
    mut session: ProviderSession,
    mut input: mpsc::Receiver<ProviderCommand>,
    runtime: &Weak<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
) -> (String, bool) {
    let mut closing = false;
    let reason = loop {
        tokio::select! {
            command = input.recv(), if !closing => {
                let command = command.unwrap_or(ProviderCommand::Shutdown);
                closing = matches!(command, ProviderCommand::Shutdown);
                if session.commands.send_timeout(command, Duration::from_secs(5)).await.is_err() {
                    break "Provider 无法接收命令".into();
                }
            }
            event = session.events.recv() => match event {
                Some(ProviderEvent::Disconnected { reason }) => break reason,
                Some(event) => {
                    let Some(runtime_arc) = runtime.upgrade() else {
                        break "Doot 会话已关闭".into();
                    };
                    let streaming = runtime_arc.streaming;
                    if let Err(error) = runtime_arc
                        .state
                        .lock()
                        .await
                        .receive(runtime, streaming, thread_id, generation, event)
                    {
                        break error.to_string();
                    }
                }
                None => break "Provider 连接已关闭".into(),
            }
        }
    };
    (reason, closing)
}

/// Settles a turn and reclaims its connection when the interrupt deadline expires.
pub(super) async fn stop_watchdog(
    inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
    turn_id: Uuid,
) {
    sleep_until(Instant::now() + INTERRUPT_DEADLINE).await;
    let Some(inner) = inner.upgrade() else {
        return;
    };
    let mut state = inner.state.lock().await;
    let Some(connection) = state
        .connections
        .get(&thread_id)
        .filter(|connection| connection.generation == generation)
    else {
        return;
    };
    if !connection
        .turn
        .is_some_and(|turn| turn.id == turn_id && turn.status == TurnStatus::Stopping)
    {
        return;
    }
    let _ = state.finish(thread_id, turn_id, TurnStatus::Interrupted, None, None);
    state.connections.remove(&thread_id);
}

impl State {
    /// Flushes queued deltas, settles open items, builds redacted failure detail when failed,
    /// links provider failures to the diagnostic stream, and persists final turn state.
    pub(super) fn finish(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        status: TurnStatus,
        mut error: Option<String>,
        provider_failure: Option<ProviderFailure>,
    ) -> Result<(), RuntimeError> {
        let now_ms = now_epoch_millis();
        self.flush_pending_deltas(thread_id)?;

        let error_id = (status == TurnStatus::Failed)
            .then(|| diagnostics::failure(diagnostics::stage::PROVIDER, DEFAULT_TURN_FAILURE_SUMMARY));
        let failure_detail = if let Some(id) = error_id {
            let detail = build_failure_detail(
                provider_failure,
                error.as_deref(),
                DEFAULT_TURN_FAILURE_SUMMARY,
                id,
            );
            error = Some(diagnostics::numbered_message(&detail.summary, id));
            Some(detail)
        } else {
            None
        };

        let result = (|| {
            self.close_requests(thread_id)?;
            let settled_items = self
                .live_turns
                .get_mut(&thread_id)
                .filter(|live| live.turn_id == turn_id)
                .map(|live| live.settle_open_items(status, now_ms))
                .unwrap_or_default();
            for item in settled_items {
                self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item })?;
            }
            if let Some(detail) = failure_detail.clone() {
                if let Some(item) = self
                    .live_turns
                    .get_mut(&thread_id)
                    .filter(|live| live.turn_id == turn_id)
                    .map(|live| live.record_failure_item(detail, now_ms))
                {
                    self.broadcast_change(
                        thread_id,
                        ThreadChange::TurnItemUpserted { turn_id, item },
                    )?;
                }
            }
            self.set_status(
                thread_id,
                turn_id,
                status,
                error,
                failure_detail,
                Some(now_ms),
            )
        })();

        result.inspect_err(|_| {
            diagnostics::failure_with_id(
                diagnostics::stage::RUNTIME,
                error_id.unwrap_or_else(Uuid::new_v4),
                "无法保存轮次终态",
            );
        })
    }
}
