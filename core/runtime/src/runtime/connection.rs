//! Drives provider connections and settles their active turns when they end.
//! Connection tasks do not keep the runtime alive.

use std::{
    sync::{Arc, Weak},
    time::Duration,
};

use pamu_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderSession, SessionContext,
};
use tokio::{
    sync::{mpsc, watch},
    time::{Instant, sleep_until},
};
use uuid::Uuid;

use crate::{
    checkpoints::TurnCheckpointSummary,
    model::TurnStatus,
    storage::{INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_EXIT_REASON},
};

use super::state::{ActiveTurn, RuntimeInner};

/// Maximum wait for the provider to acknowledge an interrupt before forced settlement.
pub const INTERRUPT_DEADLINE: Duration = Duration::from_secs(15);

/// Bounded wait for a deleted thread's active provider session to terminate before deleting SQLite rows.
const THREAD_DELETE_SHUTDOWN_DEADLINE: Duration = Duration::from_secs(5);

/// Interrupts an optional active turn, sends `Shutdown`, and waits up to the bounded deadline for exit.
pub(super) async fn teardown_provider_connection(
    active_turn: Option<ActiveTurn>,
    commands: mpsc::Sender<ProviderCommand>,
    mut closed: watch::Receiver<()>,
) {
    if let Some(turn) = active_turn {
        let _ = commands.try_send(ProviderCommand::Interrupt { turn_id: turn.id });
    }
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        commands.send(ProviderCommand::Shutdown),
    )
    .await;
    let _ = tokio::time::timeout(THREAD_DELETE_SHUTDOWN_DEADLINE, closed.changed()).await;
}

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

/// Captures a turn's post-turn `after` checkpoint off-lock while the turn still legitimately holds
/// its write lease, returning deferred `TurnCheckpointUpdated` summaries for synchronous broadcast
/// immediately after terminal `TurnState` and write-lease release.
async fn capture_post_turn_checkpoint_if_needed(
    runtime: &Arc<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
    turn_id: Uuid,
    status: TurnStatus,
) -> Vec<(Uuid, TurnCheckpointSummary)> {
    let hook = {
        let state = runtime.state.lock().await;
        let matching_turn = state
            .connections
            .get(&thread_id)
            .filter(|connection| connection.generation == generation)
            .and_then(|connection| connection.turn)
            .is_some_and(|turn| turn.id == turn_id);
        if !matching_turn {
            return Vec::new();
        }
        state.prepare_post_turn_checkpoint(thread_id, turn_id, status)
    };
    let Some(hook) = hook else {
        return Vec::new();
    };
    hook.capture_after(thread_id, turn_id, status).await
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
    let pending_turn = {
        let state = runtime.state.lock().await;
        state
            .connections
            .get(&thread_id)
            .filter(|connection| connection.generation == generation)
            .and_then(|connection| connection.turn)
    };
    let checkpoint_updates = if let Some(turn) = pending_turn
        && !closing
    {
        let status = if turn.status == TurnStatus::Stopping {
            TurnStatus::Interrupted
        } else {
            TurnStatus::Failed
        };
        capture_post_turn_checkpoint_if_needed(&runtime, thread_id, generation, turn.id, status)
            .await
    } else {
        Vec::new()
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
        state.broadcast_turn_checkpoints(thread_id, checkpoint_updates);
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
                        break "Pamu 会话已关闭".into();
                    };
                    let checkpoint_updates = match &event {
                        ProviderEvent::TurnFinished {
                            turn_id, status, ..
                        } if status.is_terminal() => {
                            capture_post_turn_checkpoint_if_needed(
                                &runtime_arc,
                                thread_id,
                                generation,
                                *turn_id,
                                *status,
                            )
                            .await
                        }
                        _ => Vec::new(),
                    };
                    let streaming = runtime_arc.streaming;
                    let mut state = runtime_arc.state.lock().await;
                    if let Err(error) =
                        state.receive(runtime, streaming, thread_id, generation, event)
                    {
                        break error.to_string();
                    }
                    state.broadcast_turn_checkpoints(thread_id, checkpoint_updates);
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
    let still_stopping = {
        let state = inner.state.lock().await;
        state
            .connections
            .get(&thread_id)
            .filter(|connection| connection.generation == generation)
            .and_then(|connection| connection.turn)
            .is_some_and(|turn| turn.id == turn_id && turn.status == TurnStatus::Stopping)
    };
    if !still_stopping {
        return;
    }
    let checkpoint_updates = capture_post_turn_checkpoint_if_needed(
        &inner,
        thread_id,
        generation,
        turn_id,
        TurnStatus::Interrupted,
    )
    .await;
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
    state.broadcast_turn_checkpoints(thread_id, checkpoint_updates);
    state.connections.remove(&thread_id);
}
