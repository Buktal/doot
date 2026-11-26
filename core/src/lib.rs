mod connection;
pub mod diagnostics;
mod error;
#[cfg(test)]
mod exit_tests;
mod export;
#[cfg(test)]
mod export_tests;
mod failure;
#[cfg(test)]
mod history_paging_tests;
#[cfg(test)]
mod interaction_tests;
mod live;
pub mod model;
mod search_index;
mod search_query;
#[cfg(test)]
mod search_tests;
mod storage_quota;
#[cfg(test)]
mod step11_capacity_tests;
#[cfg(test)]
mod storage_quota_tests;
mod store;
mod store_history;
mod store_threads;
#[cfg(test)]
mod streaming_tests;
mod terminal;
#[cfg(test)]
mod tests;
mod thread_ops;
#[cfg(test)]
mod thread_ops_tests;
mod turn_items;
mod workspace;

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Weak},
    time::Duration,
};

use connection::{ConnectionTask, run_connection, stop_watchdog};
use doot_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, SessionContext, WorkspaceBinding,
};
pub use error::RuntimeError;
use live::{LiveTurnState, StreamingConfig};
pub use live::{STREAM_BATCH_INTERVAL, STREAM_CHECKPOINT_INTERVAL};
use model::*;
pub use search_query::{
    SEARCH_CANDIDATE_LIMIT, SEARCH_FTS_MIN_CHARS, SEARCH_MAX_QUERY_CHARS, SEARCH_MAX_RESULTS,
    SEARCH_SHORT_SCAN_LIMIT, SEARCH_SNIPPET_MAX_CHARS,
};
pub use store::{
    INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_BY_RESTART_REASON,
    INTERRUPTED_UNSTARTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
};
pub use storage_quota::{
    DEFAULT_HISTORY_QUOTA_BYTES, DEFAULT_WARNING_THRESHOLD_PERCENT, HISTORY_QUOTA_ENV_VAR,
    StorageQuotaConfig,
};
use storage_quota::QUOTA_EVENT_CAPACITY;
use store::{Store, StoredWorkspace};
use store_history::HistoryPagePolicy;
pub use store_history::{HISTORY_PAGE_MAX_BYTES, HISTORY_PAGE_MAX_TURNS};
pub use store_threads::MAX_THREAD_TITLE_CHARS;
pub use terminal::{MAX_SNAPSHOT_PREVIEW_BYTES, MAX_STRUCTURED_ITEM_BYTES, MAX_TOOL_OUTPUT_BYTES};
use tokio::sync::{Mutex, broadcast, mpsc, watch};
use uuid::Uuid;
use workspace::{canonicalize_local_workspace, inspect_workspace, now_epoch_millis};

/// Per-thread broadcast buffer upper bound for live subscribers.
/// Slow subscribers that lag beyond this limit must re-fetch a sequenced snapshot.
pub const SUBSCRIPTION_BUFFER_CAPACITY: usize = 512;

/// Maximum graceful wait for active provider sessions to settle during runtime shutdown.
pub const RUNTIME_SHUTDOWN_DEADLINE: Duration = Duration::from_secs(9);

/// Reports whether runtime shutdown completed gracefully or required forced turn settlement.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ShutdownOutcome {
    pub graceful: bool,
    pub forced_turns: usize,
}

#[derive(Clone)]
pub struct AgentRuntime {
    inner: Arc<RuntimeInner>,
}

struct RuntimeInner {
    providers: BTreeMap<&'static str, Arc<dyn ProviderAdapter>>,
    reconciled_turns: Vec<ReconciledTurn>,
    streaming: StreamingConfig,
    quota_events: broadcast::Sender<StorageQuotaStatus>,
    state: Mutex<State>,
}

struct State {
    store: Store,
    quota: StorageQuotaConfig,
    quota_events: broadcast::Sender<StorageQuotaStatus>,
    last_quota_status: Option<StorageQuotaStatus>,
    connections: HashMap<Uuid, Connection>,
    live_turns: HashMap<Uuid, LiveTurnState>,
    thread_seqs: HashMap<Uuid, i64>,
    subscriptions: HashMap<Uuid, broadcast::Sender<ThreadEvent>>,
    deleting_threads: HashSet<Uuid>,
    shutting_down: bool,
}

struct Connection {
    generation: Uuid,
    commands: mpsc::Sender<ProviderCommand>,
    closed: watch::Receiver<()>,
    turn: Option<ActiveTurn>,
    // Preserves FIFO arrival order so snapshots and live deltas present the same queue head.
    requests: Vec<InteractionRequest>,
}

#[derive(Clone, Copy)]
struct ActiveTurn {
    id: Uuid,
    status: TurnStatus,
}

pub struct ThreadSubscription {
    pub snapshot: ThreadSnapshot,
    pub events: broadcast::Receiver<ThreadEvent>,
}

impl AgentRuntime {
    /// Opens the session store, registers providers, and initializes the runtime with default streaming intervals.
    pub fn open(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options(
            database_path,
            providers,
            StreamingConfig::default(),
            StorageQuotaConfig::from_env(),
        )
    }

    /// Opens the runtime with an explicit storage quota configuration for deterministic quota enforcement and testing.
    pub fn open_with_quota(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        quota: StorageQuotaConfig,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options(database_path, providers, StreamingConfig::default(), quota)
    }

    /// Opens the runtime with custom batch and checkpoint intervals for deterministic timing tests.
    #[cfg(test)]
    pub(crate) fn open_with_streaming(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        streaming: StreamingConfig,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options(
            database_path,
            providers,
            streaming,
            StorageQuotaConfig::from_env(),
        )
    }

    /// Opens the runtime with explicit streaming and storage quota configurations.
    fn open_with_options(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        streaming: StreamingConfig,
        quota: StorageQuotaConfig,
    ) -> Result<Self, RuntimeError> {
        let (store, reconciled_turns) = Store::open(database_path)?;
        let (quota_events, _) = broadcast::channel(QUOTA_EVENT_CAPACITY);
        Ok(Self {
            inner: Arc::new(RuntimeInner {
                providers: providers
                    .into_iter()
                    .map(|provider| (provider.description().id, provider))
                    .collect(),
                reconciled_turns,
                streaming,
                quota_events: quota_events.clone(),
                state: Mutex::new(State {
                    store,
                    quota,
                    quota_events,
                    last_quota_status: None,
                    connections: HashMap::new(),
                    live_turns: HashMap::new(),
                    thread_seqs: HashMap::new(),
                    subscriptions: HashMap::new(),
                    deleting_threads: HashSet::new(),
                    shutting_down: false,
                }),
            }),
        })
    }

    /// Returns the number of committed SQLite write transactions executed by this runtime.
    #[cfg(test)]
    pub(crate) async fn store_write_tx_count(&self) -> usize {
        self.inner.state.lock().await.store.write_tx_count()
    }

    /// Returns turns reconciled from unfinished states to `interrupted` when this runtime opened SQLite.
    pub fn reconciled_turns(&self) -> Vec<ReconciledTurn> {
        self.inner.reconciled_turns.clone()
    }

    /// Summarizes all currently active turns and pending interaction requests across live connections.
    pub async fn exit_summary(&self) -> RuntimeExitSummary {
        let state = self.inner.state.lock().await;
        let mut active_turns = Vec::new();
        let mut pending_interactions = Vec::new();
        let mut thread_ids: Vec<Uuid> = state.connections.keys().copied().collect();
        thread_ids.sort();

        for thread_id in thread_ids {
            let Some(connection) = state.connections.get(&thread_id) else {
                continue;
            };
            let thread = state.store.thread(thread_id).ok();
            let thread_title = thread.as_ref().and_then(|record| record.title.clone());
            let provider = thread
                .as_ref()
                .map(|record| record.provider.provider.clone())
                .unwrap_or_default();

            if let Some(turn) = connection.turn {
                active_turns.push(ActiveTurnSummary {
                    thread_id,
                    thread_title: thread_title.clone(),
                    provider,
                    turn_id: turn.id,
                    status: turn.status,
                    pending_requests: connection.requests.len(),
                });
            }

            for request in &connection.requests {
                let (kind, summary) = summarize_interaction_request(request);
                pending_interactions.push(PendingInteractionSummary {
                    thread_id,
                    thread_title: thread_title.clone(),
                    turn_id: request.turn_id,
                    request_id: request.id,
                    kind,
                    summary,
                });
            }
        }

        RuntimeExitSummary {
            shutting_down: state.shutting_down,
            active_turns,
            pending_interactions,
        }
    }

    /// Lists all registered provider descriptions.
    pub fn providers(&self) -> Vec<ProviderDescription> {
        self.inner
            .providers
            .values()
            .map(|provider| provider.description())
            .collect()
    }

    /// Preserves the probe result and attaches a diagnostic identifier to an unavailable provider.
    pub async fn probe(&self, settings: ProviderSettings) -> Result<ProviderStatus, RuntimeError> {
        let mut status = self.provider(&settings.provider)?.probe(settings).await;
        if let ProviderStatus::Unavailable { reason } = &mut status {
            let id = diagnostics::failure(diagnostics::stage::PROVIDER, "Provider 探测不可用");
            *reason = diagnostics::numbered_message(&*reason, id);
        }
        Ok(status)
    }

    /// Lists all registered local workspaces enriched with live availability and Git branch metadata.
    pub async fn workspaces(&self) -> Result<Vec<Workspace>, RuntimeError> {
        let stored = self.inner.state.lock().await.store.list_workspaces()?;
        Ok(stored.into_iter().map(hydrate_workspace).collect())
    }

    /// Canonicalizes and registers a local workspace directory, deduplicating physical aliases.
    pub async fn register_workspace(&self, path: PathBuf) -> Result<Workspace, RuntimeError> {
        let canonical = canonicalize_local_workspace(&path)?;
        let now_ms = now_epoch_millis();
        let stored = self
            .inner
            .state
            .lock()
            .await
            .store
            .upsert_workspace(&canonical, now_ms)?;
        Ok(hydrate_workspace(stored))
    }

    /// Relocates a registered workspace and all of its threads to a new canonical local directory.
    pub async fn relocate_workspace(
        &self,
        workspace_id: Uuid,
        path: PathBuf,
    ) -> Result<Workspace, RuntimeError> {
        let canonical = canonicalize_local_workspace(&path)?;
        let now_ms = now_epoch_millis();
        let stored = self.inner.state.lock().await.store.relocate_workspace(
            workspace_id,
            &canonical,
            now_ms,
        )?;
        Ok(hydrate_workspace(stored))
    }

    /// Removes a registered workspace from the recent list when it has no bound threads.
    pub async fn remove_workspace(&self, workspace_id: Uuid) -> Result<(), RuntimeError> {
        self.inner
            .state
            .lock()
            .await
            .store
            .remove_workspace(workspace_id)
    }

    /// Creates and persists a new thread bound to a workspace and provider instance.
    pub async fn create_thread(&self, input: CreateThread) -> Result<Thread, RuntimeError> {
        // Connection rules belong to each adapter: settings normalization failures surface as an invalid server URL, and the workspace follows local or remote semantics.
        let adapter = self.provider(&input.provider.provider)?;
        let mut provider = adapter
            .normalize_settings(input.provider)
            .map_err(|_| RuntimeError::InvalidServerUrl)?;
        let (canonical_workspace, workspace) = match adapter.workspace_binding(&provider) {
            WorkspaceBinding::Remote => {
                if input.workspace.as_os_str().is_empty() {
                    return Err(RuntimeError::WorkspaceNotFound);
                }
                (None, input.workspace)
            }
            WorkspaceBinding::Local => {
                let canonical = canonicalize_local_workspace(&input.workspace)?;
                let path = canonical.path.clone();
                (Some(canonical), path)
            }
        };
        if let Some(path) = provider.executable_path.as_mut() {
            if path.as_os_str().is_empty() {
                provider.executable_path = None;
            } else if !path.is_absolute() {
                *path = std::path::absolute(&*path)?;
            }
        }
        let now_ms = now_epoch_millis();
        let mut thread = Thread {
            id: Uuid::new_v4(),
            workspace_id: None,
            workspace,
            provider,
            title: None,
            title_locked: false,
            native_session: None,
            pinned_at: None,
            archived_at: None,
            created_at: now_ms,
            updated_at: now_ms,
        };
        let mut state = self.inner.state.lock().await;
        if state.shutting_down {
            return Err(RuntimeError::ShuttingDown);
        }
        state.ensure_writable_quota()?;
        state.store.insert_thread_with_workspace(
            canonical_workspace.as_ref(),
            &mut thread,
            now_ms,
        )?;
        state.publish_quota_if_changed();
        Ok(thread)
    }

    /// Lists all persisted threads ordered by most recently updated first.
    pub async fn threads(&self) -> Result<Vec<Thread>, RuntimeError> {
        self.inner.state.lock().await.store.list_threads()
    }

    /// Searches active (non-archived) threads across titles, user prompts, and assistant responses.
    /// Uses FTS5 trigram for >= 3-char queries and bounded newest-doc scanning for 1-2-char queries.
    pub async fn search_threads(
        &self,
        query: ThreadSearchQuery,
    ) -> Result<ThreadSearchResponse, RuntimeError> {
        self.inner.state.lock().await.store.search_threads(&query)
    }

    /// Returns a sequenced snapshot merging SQLite history with any live in-memory active turn state.
    pub async fn snapshot(&self, thread_id: Uuid) -> Result<ThreadSnapshot, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if state.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::ThreadNotFound);
        }
        state.snapshot(thread_id)
    }

    /// Loads one bounded historical turn page strictly older or newer than `cursor`.
    pub async fn get_thread_history_page(
        &self,
        thread_id: Uuid,
        cursor: String,
        direction: HistoryPageDirection,
    ) -> Result<ThreadHistoryPage, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if state.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::ThreadNotFound);
        }
        state.flush_pending_deltas(thread_id)?;
        let seq = state.current_seq(thread_id)?;
        let live_turn = state
            .live_turns
            .get(&thread_id)
            .map(|live| live.to_snapshot_turn());
        state.store.history_page(
            thread_id,
            &cursor,
            direction,
            seq,
            live_turn.as_ref(),
            HistoryPagePolicy::default(),
        )
    }

    /// Loads a bounded contiguous history window anchored on `turn_id` for cross-page search jumps.
    pub async fn get_thread_history_around_turn(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Result<ThreadHistoryPage, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if state.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::ThreadNotFound);
        }
        state.flush_pending_deltas(thread_id)?;
        let seq = state.current_seq(thread_id)?;
        let live_turn = state
            .live_turns
            .get(&thread_id)
            .map(|live| live.to_snapshot_turn());
        state.store.history_around_turn(
            thread_id,
            turn_id,
            seq,
            live_turn.as_ref(),
            HistoryPagePolicy::default(),
        )
    }

    /// Loads the full retained payload (up to 64 KiB / 32 KiB) of one reasoning or tool item on demand.
    pub async fn get_turn_item_detail(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        item_id: &str,
    ) -> Result<TurnItemDetail, RuntimeError> {
        let state = self.inner.state.lock().await;
        let _ = state.store.thread(thread_id)?;
        if let Some(live) = state.live_turns.get(&thread_id)
            && live.turn_id == turn_id
            && let Some(detail) = live.get_item_detail(item_id)
        {
            return Ok(detail);
        }
        state
            .store
            .get_turn_item_detail(thread_id, turn_id, item_id)?
            .ok_or(RuntimeError::TurnItemNotFound)
    }

    /// Subscribes to live sequenced thread events starting immediately after the returned snapshot.
    pub async fn subscribe(&self, thread_id: Uuid) -> Result<ThreadSubscription, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if state.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::ThreadNotFound);
        }
        let snapshot = state.snapshot(thread_id)?;
        let events = state
            .subscriptions
            .entry(thread_id)
            .or_insert_with(|| broadcast::channel(SUBSCRIPTION_BUFFER_CAPACITY).0)
            .subscribe();
        Ok(ThreadSubscription { snapshot, events })
    }

    /// Submits one idempotent user prompt turn to the thread's provider session.
    pub async fn send(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        prompt: String,
    ) -> Result<(), RuntimeError> {
        if prompt.trim().is_empty() {
            return Err(RuntimeError::EmptyMessage);
        }
        let mut state = self.inner.state.lock().await;
        if state.shutting_down {
            return Err(RuntimeError::ShuttingDown);
        }
        if state.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::ThreadNotFound);
        }
        let record = state.store.thread(thread_id)?;
        if record.archived_at.is_some() {
            return Err(RuntimeError::ArchivedThreadReadOnly);
        }
        if let Some(previous) = state.store.turn(thread_id, turn_id)? {
            return (previous.prompt == prompt)
                .then_some(())
                .ok_or(RuntimeError::CommandConflict);
        }
        state.ensure_writable_quota()?;
        let provider = self.provider(&record.provider.provider)?;
        if state
            .connections
            .get(&thread_id)
            .is_some_and(|connection| connection.turn.is_some())
        {
            return Err(RuntimeError::TurnInProgress);
        }

        let now_ms = now_epoch_millis();
        let turn = Turn {
            id: turn_id,
            prompt: prompt.clone(),
            response: String::new(),
            status: TurnStatus::Starting,
            error: None,
            items: Vec::new(),
            failure: None,
            started_at: now_ms,
            completed_at: None,
        };
        let seq =
            state.broadcast_change(thread_id, ThreadChange::TurnAdded { turn: turn.clone() })?;
        state.store.insert_turn(thread_id, &turn, seq, now_ms)?;
        state.publish_quota_if_changed();
        state
            .live_turns
            .insert(thread_id, LiveTurnState::new(&turn));

        let connection = state.connections.entry(thread_id).or_insert_with(|| {
            let generation = Uuid::new_v4();
            let (commands, input) = mpsc::channel(64);
            let (close_signal, closed) = watch::channel(());
            let context = SessionContext {
                settings: record.provider,
                workspace: record.workspace,
                native_session: record.native_session,
            };
            tokio::spawn(run_connection(ConnectionTask {
                runtime: Arc::downgrade(&self.inner),
                thread_id,
                generation,
                provider,
                context,
                input,
                _close_signal: close_signal,
            }));
            Connection {
                generation,
                commands,
                closed,
                turn: None,
                requests: Vec::new(),
            }
        });
        connection.turn = Some(ActiveTurn {
            id: turn_id,
            status: TurnStatus::Starting,
        });
        if connection
            .commands
            .try_send(ProviderCommand::Start { turn_id, prompt })
            .is_err()
        {
            state.finish(
                thread_id,
                turn_id,
                TurnStatus::Failed,
                Some("Provider 连接已断开".into()),
                None,
            )?;
        }
        Ok(())
    }

    /// Requests cancellation of an active turn and starts the forced settlement watchdog.
    pub async fn interrupt(&self, thread_id: Uuid, turn_id: Uuid) -> Result<(), RuntimeError> {
        let mut state = self.inner.state.lock().await;
        let connection = state
            .connections
            .get(&thread_id)
            .ok_or(RuntimeError::TurnNotActive)?;
        let turn = connection
            .turn
            .filter(|turn| turn.id == turn_id)
            .ok_or(RuntimeError::TurnNotActive)?;
        if turn.status == TurnStatus::Stopping {
            return Ok(());
        }
        let generation = connection.generation;
        let commands = connection.commands.clone();
        state.flush_pending_deltas(thread_id)?;
        state.set_status(thread_id, turn_id, TurnStatus::Stopping, None, None, None)?;
        state.close_requests(thread_id)?;
        if commands
            .try_send(ProviderCommand::Interrupt { turn_id })
            .is_err()
        {
            state.finish(thread_id, turn_id, TurnStatus::Interrupted, None, None)?;
        } else {
            tokio::spawn(stop_watchdog(
                Arc::downgrade(&self.inner),
                thread_id,
                generation,
                turn_id,
            ));
        }
        Ok(())
    }

    /// Delivers a validated reply to an open interaction request and closes it.
    pub async fn respond(
        &self,
        thread_id: Uuid,
        request_id: Uuid,
        reply: InteractionReply,
    ) -> Result<(), RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if state.shutting_down {
            return Err(RuntimeError::ShuttingDown);
        }
        if state.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::ThreadNotFound);
        }
        if state.store.thread(thread_id)?.archived_at.is_some() {
            return Err(RuntimeError::ArchivedThreadReadOnly);
        }
        let connection = state
            .connections
            .get(&thread_id)
            .ok_or(RuntimeError::RequestClosed)?;
        let request = connection
            .requests
            .iter()
            .find(|request| request.id == request_id)
            .ok_or(RuntimeError::RequestClosed)?;
        if !request.interaction.accepts(&reply) {
            return Err(RuntimeError::InvalidReply);
        }
        connection
            .commands
            .try_send(ProviderCommand::Respond { request_id, reply })
            .map_err(|_| RuntimeError::ConnectionUnavailable)?;
        state.close_request(thread_id, request_id)
    }

    /// Stops accepting new work, closes pending interactions, waits up to `RUNTIME_SHUTDOWN_DEADLINE`
    /// for active sessions to exit cleanly, and forcefully settles any remaining turns on timeout.
    pub async fn shutdown(&self) -> ShutdownOutcome {
        let connections = {
            let mut state = self.inner.state.lock().await;
            state.shutting_down = true;
            let thread_ids: Vec<Uuid> = state.connections.keys().copied().collect();
            for thread_id in thread_ids {
                let _ = state.close_requests(thread_id);
            }
            state
                .connections
                .values()
                .map(|connection| (connection.commands.clone(), connection.closed.clone()))
                .collect::<Vec<_>>()
        };

        let graceful = tokio::time::timeout(RUNTIME_SHUTDOWN_DEADLINE, async {
            let mut handles = Vec::with_capacity(connections.len());
            for (commands, mut closed) in connections {
                handles.push(tokio::spawn(async move {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(2),
                        commands.send(ProviderCommand::Shutdown),
                    )
                    .await;
                    let _ = closed.changed().await;
                }));
            }
            for handle in handles {
                let _ = handle.await;
            }
        })
        .await
        .is_ok();

        let mut forced_turns = 0usize;
        let mut state = self.inner.state.lock().await;
        let remaining_threads: Vec<Uuid> = state.connections.keys().copied().collect();
        for thread_id in remaining_threads {
            let active_turn = state
                .connections
                .get(&thread_id)
                .and_then(|connection| connection.turn);
            let _ = state.close_requests(thread_id);
            if let Some(turn) = active_turn {
                let reason = if turn.status == TurnStatus::Starting {
                    INTERRUPTED_UNSTARTED_BY_EXIT_REASON
                } else {
                    INTERRUPTED_BY_EXIT_REASON
                };
                let _ = state.finish(
                    thread_id,
                    turn.id,
                    TurnStatus::Interrupted,
                    Some(reason.into()),
                    None,
                );
                forced_turns += 1;
            }
            state.connections.remove(&thread_id);
        }

        ShutdownOutcome {
            graceful: graceful && forced_turns == 0,
            forced_turns,
        }
    }

    /// Resolves a registered provider adapter by identifier.
    fn provider(&self, id: &str) -> Result<Arc<dyn ProviderAdapter>, RuntimeError> {
        self.inner
            .providers
            .get(id)
            .cloned()
            .ok_or_else(|| RuntimeError::UnknownProvider(id.into()))
    }
}

impl State {
    /// Returns the authoritative monotonic sequence number for `thread_id`, seeding from SQLite on first access.
    pub(crate) fn current_seq(&mut self, thread_id: Uuid) -> Result<i64, RuntimeError> {
        if let Some(&seq) = self.thread_seqs.get(&thread_id) {
            return Ok(seq);
        }
        let seq = self.store.thread_seq(thread_id)?;
        self.thread_seqs.insert(thread_id, seq);
        Ok(seq)
    }

    /// Commits a pre-persisted metadata sequence update into memory and broadcasts it to live subscribers.
    pub(crate) fn publish_metadata_update(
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
    pub(crate) fn broadcast_change(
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
    pub(crate) fn flush_pending_deltas(&mut self, thread_id: Uuid) -> Result<(), RuntimeError> {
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
    pub(crate) fn persist_live_turn(&mut self, thread_id: Uuid) -> Result<(), RuntimeError> {
        let seq = self.current_seq(thread_id)?;
        let now_ms = now_epoch_millis();
        let Some(live) = self.live_turns.get_mut(&thread_id) else {
            return Ok(());
        };
        if !live.dirty_for_disk {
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
    fn snapshot(&mut self, thread_id: Uuid) -> Result<ThreadSnapshot, RuntimeError> {
        self.flush_pending_deltas(thread_id)?;
        let requests = self
            .connections
            .get(&thread_id)
            .map(|connection| connection.requests.clone())
            .unwrap_or_default();
        let live_turn = self
            .live_turns
            .get(&thread_id)
            .map(|live| live.to_snapshot_turn());
        let mut snapshot = self.store.snapshot_page(
            thread_id,
            requests,
            live_turn.as_ref(),
            HistoryPagePolicy::default(),
        )?;
        if let Some(&mem_seq) = self.thread_seqs.get(&thread_id) {
            snapshot.seq = snapshot.seq.max(mem_seq);
        }
        if let Some(live) = self.live_turns.get(&thread_id)
            && let Some(plan) = &live.latest_plan
        {
            snapshot.plan = Some(plan.clone());
        }
        Ok(snapshot)
    }

    /// Updates a turn's status (and terminal metadata), broadcasts `TurnState`, and persists atomically.
    pub(crate) fn set_status(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        status: TurnStatus,
        error: Option<String>,
        failure: Option<FailureDetail>,
        completed_at: Option<i64>,
    ) -> Result<(), RuntimeError> {
        if let Some(live) = self.live_turns.get_mut(&thread_id)
            && live.turn_id == turn_id
        {
            live.status = status;
            live.error = error.clone();
            live.failure = failure.clone();
            live.completed_at = completed_at;
            live.dirty_for_disk = true;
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
            let checkpoint = store::TurnCheckpoint {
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
    pub(crate) fn close_request(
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
                .is_some_and(|l| l.dirty_for_disk)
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
    pub(crate) fn close_requests(&mut self, thread_id: Uuid) -> Result<(), RuntimeError> {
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

    /// Handles the periodic ~90ms batch timer callback by broadcasting coalesced streaming deltas.
    fn on_batch_timer(&mut self, thread_id: Uuid, turn_id: Uuid) {
        let Some(live) = self.live_turns.get_mut(&thread_id) else {
            return;
        };
        if live.turn_id != turn_id {
            return;
        }
        live.batch_timer_scheduled = false;
        let _ = self.flush_pending_deltas(thread_id);
    }

    /// Handles the periodic ~2s checkpoint timer callback by persisting dirty live turn state to SQLite.
    fn on_checkpoint_timer(&mut self, thread_id: Uuid, turn_id: Uuid) {
        let Some(live) = self.live_turns.get_mut(&thread_id) else {
            return;
        };
        if live.turn_id != turn_id {
            return;
        }
        live.checkpoint_timer_scheduled = false;
        if live.dirty_for_disk {
            let _ = self.persist_live_turn(thread_id);
        }
    }

    /// Schedules one-shot batch broadcast and periodic checkpoint timers for `thread_id` if not already armed.
    fn ensure_live_timers(
        &mut self,
        weak_inner: &Weak<RuntimeInner>,
        streaming: StreamingConfig,
        thread_id: Uuid,
        turn_id: Uuid,
    ) {
        let Some(live) = self.live_turns.get_mut(&thread_id) else {
            return;
        };
        if live.turn_id != turn_id {
            return;
        }
        if !live.batch_timer_scheduled && live.has_pending_deltas() {
            live.batch_timer_scheduled = true;
            let weak = weak_inner.clone();
            let delay = streaming.batch_interval;
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                let Some(inner) = weak.upgrade() else {
                    return;
                };
                inner.state.lock().await.on_batch_timer(thread_id, turn_id);
            });
        }
        if !live.checkpoint_timer_scheduled && live.dirty_for_disk {
            live.checkpoint_timer_scheduled = true;
            let weak = weak_inner.clone();
            let delay = streaming.checkpoint_interval;
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                let Some(inner) = weak.upgrade() else {
                    return;
                };
                inner
                    .state
                    .lock()
                    .await
                    .on_checkpoint_timer(thread_id, turn_id);
            });
        }
    }

    /// Flushes queued streaming deltas, broadcasts one `TurnItemUpserted` event, and checkpoints to SQLite.
    fn upsert_turn_item_and_persist(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        item: TurnItem,
    ) -> Result<(), RuntimeError> {
        self.flush_pending_deltas(thread_id)?;
        self.broadcast_change(thread_id, ThreadChange::TurnItemUpserted { turn_id, item })?;
        self.persist_live_turn(thread_id)
    }

    /// Processes one incoming provider event for the active turn of the matching connection generation.
    pub(crate) fn receive(
        &mut self,
        weak_inner: &Weak<RuntimeInner>,
        streaming: StreamingConfig,
        thread_id: Uuid,
        generation: Uuid,
        event: ProviderEvent,
    ) -> Result<(), RuntimeError> {
        let Some(connection) = self
            .connections
            .get(&thread_id)
            .filter(|c| c.generation == generation)
        else {
            return Ok(());
        };
        let Some(turn) = connection.turn else {
            return Ok(());
        };
        let now_ms = now_epoch_millis();
        match event {
            ProviderEvent::SessionBound {
                turn_id,
                native_session,
            } if turn_id == turn.id => {
                self.store.bind_session(thread_id, &native_session)?;
            }
            ProviderEvent::TurnStarted { turn_id }
                if turn_id == turn.id && turn.status == TurnStatus::Starting =>
            {
                self.flush_pending_deltas(thread_id)?;
                self.set_status(thread_id, turn_id, TurnStatus::Running, None, None, None)?;
            }
            ProviderEvent::TextDelta { turn_id, text }
                if turn_id == turn.id && !text.is_empty() =>
            {
                if let Some(live) = self.live_turns.get_mut(&thread_id) {
                    live.push_text_delta(&text, now_ms);
                }
                self.ensure_live_timers(weak_inner, streaming, thread_id, turn_id);
            }
            ProviderEvent::ReasoningDelta {
                turn_id,
                item_id,
                text,
            } if turn_id == turn.id && !text.is_empty() => {
                let created = self
                    .live_turns
                    .get_mut(&thread_id)
                    .and_then(|live| live.push_reasoning_delta(&item_id, &text, now_ms));
                if let Some(item) = created {
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item)?;
                } else {
                    self.ensure_live_timers(weak_inner, streaming, thread_id, turn_id);
                }
            }
            ProviderEvent::ReasoningCompleted { turn_id, item_id } if turn_id == turn.id => {
                let completed = self
                    .live_turns
                    .get_mut(&thread_id)
                    .and_then(|live| live.complete_reasoning(&item_id, now_ms));
                if let Some(item) = completed {
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item)?;
                }
            }
            ProviderEvent::ToolCallStarted {
                turn_id,
                call_id,
                kind,
                tool_name,
                title,
                command,
                input,
            } if turn_id == turn.id => {
                let started = self.live_turns.get_mut(&thread_id).map(|live| {
                    live.start_tool_call(call_id, kind, tool_name, title, command, input, now_ms)
                });
                if let Some(item) = started {
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item)?;
                }
            }
            ProviderEvent::ToolCallUpdated {
                turn_id,
                call_id,
                kind,
                title,
                command,
                input,
                status,
            } if turn_id == turn.id => {
                let updated = self.live_turns.get_mut(&thread_id).and_then(|live| {
                    live.update_tool_call(&call_id, kind, title, command, input, status, now_ms)
                });
                if let Some(item) = updated {
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item)?;
                }
            }
            ProviderEvent::ToolCallOutputDelta {
                turn_id,
                call_id,
                chunk,
            } if turn_id == turn.id && !chunk.is_empty() => {
                let changed = self
                    .live_turns
                    .get_mut(&thread_id)
                    .is_some_and(|live| live.push_tool_output_delta(&call_id, &chunk));
                if changed {
                    self.ensure_live_timers(weak_inner, streaming, thread_id, turn_id);
                }
            }
            ProviderEvent::ToolCallCompleted {
                turn_id,
                call_id,
                status,
                output,
                result,
                exit_code,
                error,
            } if turn_id == turn.id => {
                let completed = self.live_turns.get_mut(&thread_id).and_then(|live| {
                    live.complete_tool_call(
                        &call_id, status, output, result, exit_code, error, now_ms,
                    )
                });
                if let Some(item) = completed {
                    self.upsert_turn_item_and_persist(thread_id, turn_id, item)?;
                }
            }
            ProviderEvent::PlanUpdated {
                turn_id,
                explanation,
                steps,
            } if turn_id == turn.id => {
                let recorded = self
                    .live_turns
                    .get_mut(&thread_id)
                    .map(|live| live.record_plan_update(explanation, steps, now_ms));
                if let Some((plan, item)) = recorded {
                    self.flush_pending_deltas(thread_id)?;
                    self.broadcast_change(
                        thread_id,
                        ThreadChange::TurnItemUpserted { turn_id, item },
                    )?;
                    self.broadcast_change(thread_id, ThreadChange::PlanUpdated { plan })?;
                    self.persist_live_turn(thread_id)?;
                }
            }
            ProviderEvent::InteractionOpened { request }
                if request.turn_id == turn.id
                    && !self.shutting_down
                    && turn.status != TurnStatus::Stopping
                    && !connection
                        .requests
                        .iter()
                        .any(|existing| existing.id == request.id) =>
            {
                self.flush_pending_deltas(thread_id)?;
                let seq = self.broadcast_change(
                    thread_id,
                    ThreadChange::InteractionOpened {
                        request: request.clone(),
                    },
                )?;
                if self
                    .live_turns
                    .get(&thread_id)
                    .is_some_and(|l| l.dirty_for_disk)
                {
                    self.persist_live_turn(thread_id)?;
                } else {
                    self.store.persist_seq_only(thread_id, seq, now_ms)?;
                }
                self.connections
                    .get_mut(&thread_id)
                    .unwrap()
                    .requests
                    .push(request);
            }
            ProviderEvent::InteractionClosed { request_id } => {
                self.close_request(thread_id, request_id)?;
            }
            ProviderEvent::TurnFinished {
                turn_id,
                status,
                error,
                failure,
            } if turn_id == turn.id && status.is_terminal() => {
                let resolved_error =
                    if self.shutting_down && status == TurnStatus::Interrupted && error.is_none() {
                        Some(
                            if turn.status == TurnStatus::Starting {
                                INTERRUPTED_UNSTARTED_BY_EXIT_REASON
                            } else {
                                INTERRUPTED_BY_EXIT_REASON
                            }
                            .into(),
                        )
                    } else {
                        error
                    };
                self.finish(thread_id, turn_id, status, resolved_error, failure)?;
            }
            _ => {}
        }
        Ok(())
    }
}

/// Extracts a typed interaction kind and display summary from a pending interaction request.
fn summarize_interaction_request(request: &InteractionRequest) -> (PendingInteractionKind, String) {
    match &request.interaction {
        Interaction::Approval { title, .. } => (PendingInteractionKind::Approval, title.clone()),
        Interaction::Question { questions } => {
            let summary = questions
                .first()
                .map(|question| question.prompt.clone())
                .unwrap_or_default();
            (PendingInteractionKind::Question, summary)
        }
    }
}

/// Combines a persisted workspace record with live directory availability and Git metadata.
fn hydrate_workspace(stored: StoredWorkspace) -> Workspace {
    let probe = inspect_workspace(&stored.path);
    Workspace {
        id: stored.id,
        path: stored.path,
        name: stored.name,
        available: probe.available,
        is_git_repo: probe.is_git_repo,
        git_branch: probe.git_branch,
        last_opened_at: stored.last_opened_at,
    }
}
