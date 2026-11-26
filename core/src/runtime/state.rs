//! Mutex-protected runtime state owning live connections, active turn buffers, monotonic
//! thread sequence counters, live subscriptions, snapshot overlays, and shared thread guards.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Arc,
};

use doot_provider_api::{ProviderAdapter, ProviderCommand};
use tokio::sync::{Mutex, broadcast, mpsc, watch};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{
        FailureDetail, InteractionRequest, ReconciledTurn, StorageQuotaStatus, ThreadChange,
        ThreadEvent, ThreadSnapshot, TurnStatus,
    },
    storage::{HistoryPagePolicy, SearchPolicy, Store, TurnCheckpoint},
    time::now_epoch_millis,
    turn::live::{LiveTurnState, StreamingConfig},
};

use super::quota::StorageQuotaConfig;

/// Shared immutable and mutex-guarded state backing cloned `AgentRuntime` handles.
pub(super) struct RuntimeInner {
    pub providers: BTreeMap<&'static str, Arc<dyn ProviderAdapter>>,
    pub reconciled_turns: Vec<ReconciledTurn>,
    pub streaming: StreamingConfig,
    pub quota_events: broadcast::Sender<StorageQuotaStatus>,
    pub state: Mutex<State>,
}

/// Mutable runtime state guarded by `RuntimeInner::state`.
pub(super) struct State {
    pub store: Store,
    pub quota: StorageQuotaConfig,
    pub history_page: HistoryPagePolicy,
    pub search: SearchPolicy,
    pub quota_events: broadcast::Sender<StorageQuotaStatus>,
    pub last_quota_status: Option<StorageQuotaStatus>,
    pub connections: HashMap<Uuid, Connection>,
    pub live_turns: HashMap<Uuid, LiveTurnState>,
    pub thread_seqs: HashMap<Uuid, i64>,
    pub subscriptions: HashMap<Uuid, broadcast::Sender<ThreadEvent>>,
    pub deleting_threads: HashSet<Uuid>,
    pub shutting_down: bool,
}

/// Active provider connection bookkeeping for one thread.
pub(super) struct Connection {
    pub generation: Uuid,
    pub commands: mpsc::Sender<ProviderCommand>,
    pub closed: watch::Receiver<()>,
    pub turn: Option<ActiveTurn>,
    // Preserves FIFO arrival order so snapshots and live deltas present the same queue head.
    pub requests: Vec<InteractionRequest>,
}

/// Active turn identifier and lifecycle state tracked on a live connection.
#[derive(Clone, Copy)]
pub(super) struct ActiveTurn {
    pub id: Uuid,
    pub status: TurnStatus,
}

impl State {
    /// Rejects mutating operations once runtime shutdown has begun.
    pub(super) fn ensure_not_shutting_down(&self) -> Result<(), RuntimeError> {
        if self.shutting_down {
            return Err(RuntimeError::ShuttingDown);
        }
        Ok(())
    }

    /// Rejects reads or mutations against a thread currently undergoing hard deletion.
    pub(super) fn ensure_thread_visible(&self, thread_id: Uuid) -> Result<(), RuntimeError> {
        if self.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::ThreadNotFound);
        }
        Ok(())
    }

    /// Rejects mutating operations when the runtime is shutting down or the thread is being deleted.
    pub(super) fn ensure_thread_mutable(&self, thread_id: Uuid) -> Result<(), RuntimeError> {
        self.ensure_not_shutting_down()?;
        self.ensure_thread_visible(thread_id)
    }

    /// Returns the authoritative monotonic sequence number for `thread_id`, seeding from SQLite on first access.
    pub(super) fn current_seq(&mut self, thread_id: Uuid) -> Result<i64, RuntimeError> {
        if let Some(&seq) = self.thread_seqs.get(&thread_id) {
            return Ok(seq);
        }
        let seq = self.store.thread_seq(thread_id)?;
        self.thread_seqs.insert(thread_id, seq);
        Ok(seq)
    }

    /// Commits a pre-persisted metadata sequence update into memory and broadcasts it to live subscribers.
    pub(super) fn publish_metadata_update(
        &mut self,
        thread_id: Uuid,
        next_seq: i64,
        change: ThreadChange,
    ) {
        self.thread_seqs.insert(thread_id, next_seq);
        if let Some(subscribers) = self.subscriptions.get(&thread_id) {
            let _ = subscribers.send(ThreadEvent {
                seq: next_seq,
                change,
            });
        }
    }

    /// Advances the thread's in-memory `seq` and broadcasts one change to live subscribers without writing SQLite.
    pub(super) fn broadcast_change(
        &mut self,
        thread_id: Uuid,
        change: ThreadChange,
    ) -> Result<i64, RuntimeError> {
        let next_seq = self.current_seq(thread_id)? + 1;
        self.thread_seqs.insert(thread_id, next_seq);
        if let Some(subscribers) = self.subscriptions.get(&thread_id) {
            let _ = subscribers.send(ThreadEvent {
                seq: next_seq,
                change,
            });
        }
        Ok(next_seq)
    }

    /// Flushes all coalesced in-memory deltas for `thread_id` to live subscribers without committing SQLite.
    pub(super) fn flush_pending_deltas(&mut self, thread_id: Uuid) -> Result<(), RuntimeError> {
        let changes = match self.live_turns.get_mut(&thread_id) {
            Some(live) if live.has_pending_deltas() => live.drain_pending_changes(),
            _ => return Ok(()),
        };
        for change in changes {
            self.broadcast_change(thread_id, change)?;
        }
        Ok(())
    }

    /// Persists the live turn's dirty response, items, optional plan, and current `seq` in one SQLite transaction.
    pub(super) fn persist_live_turn(&mut self, thread_id: Uuid) -> Result<(), RuntimeError> {
        let seq = self.current_seq(thread_id)?;
        let now_ms = now_epoch_millis();
        let Some(live) = self.live_turns.get_mut(&thread_id) else {
            return Ok(());
        };
        if !live.is_dirty_for_disk() {
            return Ok(());
        }
        let dirty_items = live.collect_dirty_items();
        let checkpoint = live.as_checkpoint(&dirty_items);
        self.store
            .persist_turn_checkpoint(thread_id, &checkpoint, seq, now_ms)?;
        live.mark_persisted();
        self.publish_quota_if_changed();
        Ok(())
    }

    /// Builds a consistent bounded latest-page snapshot by flushing queued deltas and overlaying live active turn state.
    pub(super) fn snapshot(&mut self, thread_id: Uuid) -> Result<ThreadSnapshot, RuntimeError> {
        self.flush_pending_deltas(thread_id)?;
        let requests = self
            .connections
            .get(&thread_id)
            .map(|connection| connection.requests.clone())
            .unwrap_or_default();
        let live_turn = self
            .live_turns
            .get(&thread_id)
            .map(LiveTurnState::to_snapshot_turn);
        let mut snapshot = self.store.snapshot_page(
            thread_id,
            requests,
            live_turn.as_ref(),
            self.history_page,
        )?;
        if let Some(&mem_seq) = self.thread_seqs.get(&thread_id) {
            snapshot.seq = snapshot.seq.max(mem_seq);
        }
        if let Some(live) = self.live_turns.get(&thread_id)
            && let Some(plan) = live.latest_plan()
        {
            snapshot.plan = Some(plan.clone());
        }
        Ok(snapshot)
    }

    /// Updates a turn's status (and terminal metadata), broadcasts `TurnState`, and persists atomically.
    pub(super) fn set_status(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        status: TurnStatus,
        error: Option<String>,
        failure: Option<FailureDetail>,
        completed_at: Option<i64>,
    ) -> Result<(), RuntimeError> {
        if let Some(live) = self.live_turns.get_mut(&thread_id)
            && live.turn_id() == turn_id
        {
            live.apply_status(status, error.clone(), failure.clone(), completed_at);
        }
        let seq = self.broadcast_change(
            thread_id,
            ThreadChange::TurnState {
                turn_id,
                status,
                error: error.clone(),
                failure: failure.clone(),
                completed_at,
            },
        )?;
        if self.live_turns.contains_key(&thread_id) {
            self.persist_live_turn(thread_id)?;
        } else {
            let now_ms = now_epoch_millis();
            let checkpoint = TurnCheckpoint {
                turn_id,
                response: "",
                status,
                error: error.as_deref(),
                failure: failure.as_ref(),
                completed_at,
                items: &[],
                plan: None,
            };
            self.store
                .persist_turn_checkpoint(thread_id, &checkpoint, seq, now_ms)?;
            self.publish_quota_if_changed();
        }
        if status.is_terminal() {
            self.live_turns.remove(&thread_id);
        }
        if let Some(connection) = self.connections.get_mut(&thread_id) {
            connection.turn = (!status.is_terminal()).then_some(ActiveTurn {
                id: turn_id,
                status,
            });
        }
        Ok(())
    }

    /// Closes one pending interaction request, broadcasts `InteractionClosed`, and persists `seq`.
    pub(super) fn close_request(
        &mut self,
        thread_id: Uuid,
        request_id: Uuid,
    ) -> Result<(), RuntimeError> {
        if let Some(connection) = self.connections.get_mut(&thread_id)
            && let Some(index) = connection
                .requests
                .iter()
                .position(|request| request.id == request_id)
        {
            connection.requests.remove(index);
            self.flush_pending_deltas(thread_id)?;
            let seq =
                self.broadcast_change(thread_id, ThreadChange::InteractionClosed { request_id })?;
            if self
                .live_turns
                .get(&thread_id)
                .is_some_and(LiveTurnState::is_dirty_for_disk)
            {
                self.persist_live_turn(thread_id)?;
            } else {
                self.store
                    .persist_seq_only(thread_id, seq, now_epoch_millis())?;
            }
        }
        Ok(())
    }

    /// Closes all pending interaction requests currently open on `thread_id`.
    pub(super) fn close_requests(&mut self, thread_id: Uuid) -> Result<(), RuntimeError> {
        let request_ids = self
            .connections
            .get(&thread_id)
            .map(|connection| {
                connection
                    .requests
                    .iter()
                    .map(|request| request.id)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for request_id in request_ids {
            self.close_request(thread_id, request_id)?;
        }
        Ok(())
    }
}
