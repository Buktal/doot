//! Mutex-protected runtime state owning live connections, active turn buffers, monotonic
//! thread sequence counters, live subscriptions, snapshot overlays, and shared thread guards.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock, Weak},
};

use pamu_provider_api::{
    PermissionMode, ProviderAdapter, ProviderCapabilities, ProviderCommand, ProviderSettings,
    SessionContext, TurnInput, WorkspaceBinding,
};
use tokio::{
    sync::{Mutex, broadcast, mpsc, watch},
    task::AbortHandle,
};
use uuid::Uuid;

use crate::{
    RuntimeError,
    attachments::AttachmentManager,
    model::{
        FailureDetail, InteractionRequest, ReconciledTurn, Thread, ThreadChange, ThreadEvent,
        ThreadSnapshot, TurnQueueSummary, TurnStatus,
    },
    pull_requests::GitDeliveryExitSummaryProvider,
    storage::{HistoryPagePolicy, SearchPolicy, Store, TurnCheckpoint},
    support::now_epoch_millis,
    turn::live::{LiveTurnState, StreamingConfig},
    worktrees::{WorktreeExitSummaryProvider, WorktreeRemovalGate},
};

use super::{
    catalog::ProviderCatalogCache,
    connection::{ConnectionTask, run_connection, teardown_provider_connection},
    hooks::{CheckpointExitSummaryProvider, CheckpointLifecycleHook, LifecycleHooks},
    quota::{StorageQuotaConfig, StorageQuotaStatus},
    resolver::RuntimeInstanceResolver,
    write_lease::{QueuePositionUpdate, WriteLeaseRegistry},
};

/// Shared immutable and mutex-guarded state backing cloned `AgentRuntime` handles.
pub(super) struct RuntimeInner {
    pub providers: BTreeMap<&'static str, Arc<dyn ProviderAdapter>>,
    pub instance_resolver: Arc<dyn RuntimeInstanceResolver>,
    pub worktree_roots_provider: StdRwLock<Arc<dyn crate::workspace::ManagedWorktreeRootsProvider>>,
    pub worktree_removal_gate: StdRwLock<Arc<WorktreeRemovalGate>>,
    pub worktree_exit_provider: StdRwLock<Option<Arc<dyn WorktreeExitSummaryProvider>>>,
    pub checkpoint_exit_provider: StdRwLock<Option<Arc<dyn CheckpointExitSummaryProvider>>>,
    pub git_delivery_exit_provider: StdRwLock<Option<Arc<dyn GitDeliveryExitSummaryProvider>>>,
    pub checkpoint_hook: StdRwLock<Option<Arc<dyn CheckpointLifecycleHook>>>,
    pub reconciled_turns: Vec<ReconciledTurn>,
    pub streaming: StreamingConfig,
    pub attachments: AttachmentManager,
    pub quota_events: broadcast::Sender<StorageQuotaStatus>,
    pub lifecycle_hooks: StdMutex<LifecycleHooks>,
    pub state: Mutex<State>,
}

/// Mutable runtime state guarded by `RuntimeInner::state`.
pub(super) struct State {
    pub weak_inner: Weak<RuntimeInner>,
    pub store: Store,
    pub attachments: AttachmentManager,
    pub quota: StorageQuotaConfig,
    pub history_page: HistoryPagePolicy,
    pub search: SearchPolicy,
    pub quota_events: broadcast::Sender<StorageQuotaStatus>,
    pub last_quota_status: Option<StorageQuotaStatus>,
    pub connections: HashMap<Uuid, Connection>,
    pub live_turns: HashMap<Uuid, LiveTurnState>,
    pub live_turn_timers: HashMap<Uuid, LiveTurnTimers>,
    pub write_leases: WriteLeaseRegistry,
    pub catalog_cache: ProviderCatalogCache,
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
    pub provider_settings: ProviderSettings,
    pub workspace: PathBuf,
    pub negotiated_capabilities: Option<ProviderCapabilities>,
    pub active_secret_values: Vec<String>,
    pub supports_hot_switch_model: bool,
    pub supports_hot_switch_permission: bool,
    pub applied_permission_mode: PermissionMode,
    pub applied_model_id: Option<String>,
    pub applied_reasoning_effort: Option<String>,
    pub needs_restart: bool,
}

/// Bounded two-slot abort handle tracker for one thread's active streaming batch and checkpoint timers.
#[derive(Default)]
pub(super) struct LiveTurnTimers {
    pub batch: Option<AbortHandle>,
    pub checkpoint: Option<AbortHandle>,
}

impl LiveTurnTimers {
    /// Replaces and aborts any previously armed batch timer handle.
    pub(super) fn set_batch(&mut self, handle: AbortHandle) {
        if let Some(previous) = self.batch.replace(handle) {
            previous.abort();
        }
    }

    /// Replaces and aborts any previously armed checkpoint timer handle.
    pub(super) fn set_checkpoint(&mut self, handle: AbortHandle) {
        if let Some(previous) = self.checkpoint.replace(handle) {
            previous.abort();
        }
    }

    /// Aborts both active timer handles when a turn settles, is deleted, or shuts down.
    pub(super) fn abort_all(&mut self) {
        if let Some(handle) = self.batch.take() {
            handle.abort();
        }
        if let Some(handle) = self.checkpoint.take() {
            handle.abort();
        }
    }
}

impl Drop for State {
    /// Aborts any pending streaming timers when runtime state drops so detached tasks do not outlive the store lock.
    fn drop(&mut self) {
        self.abort_all_live_turn_timers();
    }
}

/// Active turn identifier and lifecycle state tracked on a live connection.
#[derive(Clone, Copy)]
pub(super) struct ActiveTurn {
    pub id: Uuid,
    pub status: TurnStatus,
}

impl State {
    /// Aborts and removes any pending streaming timers armed for `thread_id`.
    pub(super) fn abort_live_turn_timers(&mut self, thread_id: Uuid) {
        if let Some(mut timers) = self.live_turn_timers.remove(&thread_id) {
            timers.abort_all();
        }
    }

    /// Aborts and clears all pending streaming timers across all threads.
    pub(super) fn abort_all_live_turn_timers(&mut self) {
        for (_, mut timers) in self.live_turn_timers.drain() {
            timers.abort_all();
        }
    }

    /// Rejects mutating operations once runtime shutdown has begun.
    pub(super) fn ensure_not_shutting_down(&self) -> Result<(), RuntimeError> {
        if self.shutting_down {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ShuttingDown,
            ));
        }
        Ok(())
    }

    /// Rejects reads or mutations against a thread currently undergoing hard deletion.
    pub(super) fn ensure_thread_visible(&self, thread_id: Uuid) -> Result<(), RuntimeError> {
        if self.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ));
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
        let mut snapshot =
            self.store
                .snapshot_page(thread_id, requests, live_turn.as_ref(), self.history_page)?;
        if let Some(&mem_seq) = self.thread_seqs.get(&thread_id) {
            snapshot.seq = snapshot.seq.max(mem_seq);
        }
        if let Some(live) = self.live_turns.get(&thread_id)
            && let Some(plan) = live.latest_plan()
        {
            snapshot.plan = Some(plan.clone());
        }
        if let Some(connection) = self.connections.get(&thread_id) {
            snapshot.capabilities = connection.negotiated_capabilities;
        }
        Ok(snapshot)
    }

    /// Updates a turn's status, queue summary, and terminal metadata, broadcasting `TurnState` and persisting atomically.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn set_status(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        status: TurnStatus,
        queue: Option<TurnQueueSummary>,
        error: Option<String>,
        failure: Option<FailureDetail>,
        completed_at: Option<i64>,
    ) -> Result<(), RuntimeError> {
        if let Some(live) = self.live_turns.get_mut(&thread_id)
            && live.turn_id() == turn_id
        {
            live.apply_status(
                status,
                queue.clone(),
                error.clone(),
                failure.clone(),
                completed_at,
            );
        }
        let seq = self.broadcast_change(
            thread_id,
            ThreadChange::TurnState {
                turn_id,
                status,
                queue,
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
            self.abort_live_turn_timers(thread_id);
        }
        if let Some(connection) = self.connections.get_mut(&thread_id) {
            connection.turn =
                (!status.is_terminal() && status != TurnStatus::Queued).then_some(ActiveTurn {
                    id: turn_id,
                    status,
                });
        }
        Ok(())
    }

    /// Returns whether `thread_id` already has an executing or queued turn.
    pub(super) fn has_active_or_queued_turn(&self, thread_id: Uuid) -> bool {
        self.connections
            .get(&thread_id)
            .is_some_and(|connection| connection.turn.is_some())
            || self.write_leases.has_queued_turn(thread_id)
    }

    /// Builds a `TurnQueueSummary` enriched with the lease holder's current thread title.
    pub(super) fn build_queue_summary(
        &self,
        position: usize,
        holder_thread_id: Uuid,
    ) -> TurnQueueSummary {
        let holder_thread_title = self
            .store
            .thread(holder_thread_id)
            .ok()
            .and_then(|thread| thread.title);
        TurnQueueSummary {
            position,
            holder_thread_id,
            holder_thread_title,
        }
    }

    /// Broadcasts updated queue positions and holder info to still-queued turns after a queue shift.
    pub(super) fn publish_queue_updates(&mut self, updates: Vec<QueuePositionUpdate>) {
        for update in updates {
            let summary = self.build_queue_summary(update.position, update.holder_thread_id);
            if let Some(live) = self.live_turns.get_mut(&update.thread_id)
                && live.turn_id() == update.turn_id
            {
                live.set_queue(Some(summary.clone()));
            }
            let _ = self.broadcast_change(
                update.thread_id,
                ThreadChange::TurnState {
                    turn_id: update.turn_id,
                    status: TurnStatus::Queued,
                    queue: Some(summary),
                    error: None,
                    failure: None,
                    completed_at: None,
                },
            );
        }
    }

    /// Sends a `Starting` turn to its thread's provider connection, spawning the connection if needed.
    /// Tears down and reconnects preserving `native_session` whenever an idle connection was marked
    /// dirty, its instance config fingerprint changed, or the adapter does not support hot-switching.
    /// Returns `false` if dispatching failed immediately and the turn was settled as `Failed`.
    pub(super) fn dispatch_turn_to_provider(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        record: Thread,
        runtime_settings: ProviderSettings,
        provider: Arc<dyn ProviderAdapter>,
        input: TurnInput,
    ) -> Result<bool, RuntimeError> {
        let should_restart = self.connections.get(&thread_id).is_some_and(|conn| {
            let fingerprint_changed = conn.provider_settings.runtime.config_fingerprint
                != runtime_settings.runtime.config_fingerprint;
            conn.turn.is_none()
                && (conn.needs_restart
                    || fingerprint_changed
                    || (!conn.supports_hot_switch_model
                        && (conn.applied_model_id != input.model_id
                            || conn.applied_reasoning_effort != input.reasoning_effort))
                    || (!conn.supports_hot_switch_permission
                        && conn.applied_permission_mode != input.permission_mode))
        });
        if should_restart && let Some(stale) = self.connections.remove(&thread_id) {
            tokio::spawn(teardown_provider_connection(
                None,
                stale.commands,
                stale.closed,
            ));
        }

        let weak_inner = self.weak_inner.clone();
        let capabilities = provider.description().capabilities;
        let connection = self.connections.entry(thread_id).or_insert_with(|| {
            let generation = Uuid::new_v4();
            let (commands, rx) = mpsc::channel(64);
            let (close_signal, closed) = watch::channel(());
            let mut cached_settings = runtime_settings.sanitized();
            cached_settings.runtime.config_fingerprint =
                runtime_settings.runtime.config_fingerprint.clone();
            let active_secret_values = runtime_settings.runtime.secret_values.clone();
            let workspace = record.execution_root().to_path_buf();
            let context = SessionContext {
                settings: runtime_settings,
                workspace: workspace.clone(),
                native_session: record.native_session,
                permission_mode: input.permission_mode,
                model_id: input.model_id.clone(),
                reasoning_effort: input.reasoning_effort.clone(),
            };
            tokio::spawn(run_connection(ConnectionTask {
                runtime: weak_inner,
                thread_id,
                generation,
                provider,
                context,
                input: rx,
                _close_signal: close_signal,
            }));
            Connection {
                generation,
                commands,
                closed,
                turn: None,
                requests: Vec::new(),
                provider_settings: cached_settings,
                workspace,
                negotiated_capabilities: None,
                active_secret_values,
                supports_hot_switch_model: capabilities.hot_switch_model,
                supports_hot_switch_permission: capabilities.hot_switch_permission,
                applied_permission_mode: input.permission_mode,
                applied_model_id: input.model_id.clone(),
                applied_reasoning_effort: input.reasoning_effort.clone(),
                needs_restart: false,
            }
        });
        connection.applied_permission_mode = input.permission_mode;
        connection.applied_model_id = input.model_id.clone();
        connection.applied_reasoning_effort = input.reasoning_effort.clone();
        connection.needs_restart = false;
        connection.turn = Some(ActiveTurn {
            id: turn_id,
            status: TurnStatus::Starting,
        });
        if connection
            .commands
            .try_send(ProviderCommand::Start { turn_id, input })
            .is_err()
        {
            self.finish(
                thread_id,
                turn_id,
                TurnStatus::Failed,
                Some("Provider 连接已断开".into()),
                None,
            )?;
            return Ok(false);
        }
        Ok(true)
    }

    /// Releases any write lease held by `thread_id` (optionally matching `turn_id`) and promotes
    /// the next valid FIFO queued turn in the same physical workspace directory.
    pub(super) fn release_write_lease_and_promote(
        &mut self,
        thread_id: Uuid,
        expected_turn_id: Option<Uuid>,
    ) {
        let Some(outcome) = self
            .write_leases
            .release_holder(thread_id, expected_turn_id)
        else {
            return;
        };
        self.publish_queue_updates(outcome.queue_updates);
        if let Some(next) = outcome.promoted {
            self.promote_queued_turn(next);
        }
    }

    /// Releases a transient external (local Git) write lease and promotes any newly unblocked FIFO waiters.
    pub(super) fn release_external_write_lease_and_promote(&mut self, lease_id: Uuid) {
        let outcomes = self.write_leases.release_external_lease(lease_id);
        for outcome in outcomes {
            self.publish_queue_updates(outcome.queue_updates);
            if let Some(next) = outcome.promoted {
                self.promote_queued_turn(next);
            }
        }
    }

    /// Validates thread mutability, archive status, turn-id idempotency, and writable storage quota.
    /// Returns `Ok(None)` when `turn_id` is an idempotent duplicate retry of the same prompt.
    pub(super) fn validate_send_turn_state(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        prompt: &str,
    ) -> Result<Option<Thread>, RuntimeError> {
        self.ensure_thread_mutable(thread_id)?;
        let record = self.store.thread(thread_id)?;
        if record.archived_at.is_some() {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ArchivedThreadReadOnly,
            ));
        }
        if let Some(previous) = self.store.turn(thread_id, turn_id)? {
            return (previous.prompt == prompt)
                .then_some(None)
                .ok_or(RuntimeError::Core(
                    crate::error::RuntimeCoreError::CommandConflict,
                ));
        }
        self.ensure_writable_quota()?;
        Ok(Some(record))
    }

    /// Releases a non-runnable promoted write-lease holder and returns the next promoted waiter, if any.
    fn release_and_advance_queued_turn(
        &mut self,
        next: &super::write_lease::QueuedWriteTurn,
    ) -> Option<super::write_lease::QueuedWriteTurn> {
        let outcome = self
            .write_leases
            .release_holder(next.thread_id, Some(next.turn_id))?;
        self.publish_queue_updates(outcome.queue_updates);
        outcome.promoted
    }

    /// Transitions a newly promoted queued turn to `Starting` atomically under the write lease,
    /// advancing past non-runnable waiters, then resolves instance settings outside the runtime mutex.
    fn promote_queued_turn(&mut self, mut next: super::write_lease::QueuedWriteTurn) {
        loop {
            if self.shutting_down || self.deleting_threads.contains(&next.thread_id) {
                let Some(following) = self.release_and_advance_queued_turn(&next) else {
                    return;
                };
                next = following;
                continue;
            }
            let record = match self.store.thread(next.thread_id) {
                Ok(record) if record.archived_at.is_none() => record,
                _ => {
                    let Some(following) = self.release_and_advance_queued_turn(&next) else {
                        return;
                    };
                    next = following;
                    continue;
                }
            };
            if self
                .set_status(
                    next.thread_id,
                    next.turn_id,
                    TurnStatus::Starting,
                    None,
                    None,
                    None,
                    None,
                )
                .is_err()
            {
                let Some(following) = self.release_and_advance_queued_turn(&next) else {
                    return;
                };
                next = following;
                continue;
            }
            tokio::spawn(finish_promoted_turn_dispatch(
                self.weak_inner.clone(),
                next,
                record,
            ));
            return;
        }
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

/// Resolves provider instance settings for a promoted write-lease turn outside the global runtime mutex,
/// then re-validates turn liveness and dispatches (or fails and advances the queue) under the lock.
async fn finish_promoted_turn_dispatch(
    weak_inner: Weak<RuntimeInner>,
    next: super::write_lease::QueuedWriteTurn,
    record: Thread,
) {
    let Some(inner) = weak_inner.upgrade() else {
        return;
    };
    let resolved = inner.instance_resolver.resolve_for_turn(&record);
    let checkpoint_hook = inner
        .checkpoint_hook
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let is_local_workspace = resolved.as_ref().ok().is_some_and(|settings| {
        inner
            .providers
            .get(settings.provider.as_str())
            .is_some_and(|provider| provider.workspace_binding(settings) == WorkspaceBinding::Local)
    });
    let captured_before = if is_local_workspace
        && next.input.permission_mode.requires_write_lease()
        && record.provider.server_url.is_none()
        && let Some(hook) = checkpoint_hook.as_ref()
    {
        hook.capture_before(
            next.thread_id,
            next.turn_id,
            record.workspace_id,
            record.execution_root().to_path_buf(),
        )
        .await;
        true
    } else {
        false
    };
    let mut state = inner.state.lock().await;
    if state.shutting_down
        || state.deleting_threads.contains(&next.thread_id)
        || !state.live_turns.get(&next.thread_id).is_some_and(|live| {
            live.turn_id() == next.turn_id && live.status() == TurnStatus::Starting
        })
    {
        drop(state);
        if captured_before && let Some(hook) = checkpoint_hook {
            hook.abort_before(next.thread_id, next.turn_id).await;
        }
        return;
    }
    let runtime_settings = match resolved {
        Ok(settings) => settings,
        Err(error) => {
            let _ = state.finish(
                next.thread_id,
                next.turn_id,
                TurnStatus::Failed,
                Some(error.to_string()),
                None,
            );
            return;
        }
    };
    let Some(provider) = inner
        .providers
        .get(runtime_settings.provider.as_str())
        .cloned()
    else {
        let _ = state.finish(
            next.thread_id,
            next.turn_id,
            TurnStatus::Failed,
            Some("Provider 未接入".into()),
            None,
        );
        return;
    };
    let _ = state.dispatch_turn_to_provider(
        next.thread_id,
        next.turn_id,
        record,
        runtime_settings,
        provider,
        next.input,
    );
}
