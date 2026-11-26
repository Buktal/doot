//! Top-level `AgentRuntime` orchestration interface, configuration options, workspace/provider
//! commands, history pagination, turn submission, interruption, interaction replies, export, and shutdown.

mod catalog;
mod connection;
mod dispatch;
mod quota;
mod state;
mod thread_ops;
mod write_lease;

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use doot_provider_api::{ProviderAdapter, ProviderCommand, TurnInput, WorkspaceBinding};
use tokio::sync::{Mutex, broadcast};
use uuid::Uuid;

use crate::{
    RuntimeError,
    attachments::{AttachmentManager, PERIODIC_SWEEP_INTERVAL, STAGED_FILE_TTL, STAGED_PART_TTL},
    diagnostics,
    export::{format_thread_json, format_thread_markdown, sanitize_export_file_name},
    model::*,
    storage::{
        HistoryPagePolicy, INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_EXIT_REASON,
        SearchPolicy, Store, StoredWorkspace,
    },
    time::now_epoch_millis,
    turn::live::{LiveTurnState, StreamingConfig},
    workspace::{canonicalize_local_workspace, inspect_workspace},
    workspace_files::{
        WorkspaceFileIndexCache, validate_remote_workspace_references,
        validate_workspace_references as validate_workspace_references_sync,
    },
};

pub use self::catalog::{
    CatalogCachePolicy, DEFAULT_CATALOG_TTL, MAX_CATALOG_WORKSPACES_PER_PROVIDER,
};
pub use self::connection::INTERRUPT_DEADLINE;
pub use self::quota::{
    DEFAULT_HISTORY_QUOTA_BYTES, DEFAULT_WARNING_THRESHOLD_PERCENT, HISTORY_QUOTA_ENV_VAR,
    StorageQuotaConfig,
};
use self::{
    catalog::ProviderCatalogCache,
    connection::stop_watchdog,
    quota::QUOTA_EVENT_CAPACITY,
    state::{RuntimeInner, State},
    write_lease::{LeaseAcquisition, WriteLeaseRegistry, lease_key_for_thread},
};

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

/// Configurable policies injected when opening `AgentRuntime`.
/// Production hosts use `Default` (or `open` / `open_with_quota`); tests configure tighter limits
/// through the same public seam without touching internal state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RuntimeOptions {
    pub streaming: StreamingConfig,
    pub quota: StorageQuotaConfig,
    pub history_page: HistoryPagePolicy,
    pub search: SearchPolicy,
    pub catalog: CatalogCachePolicy,
}

impl Default for RuntimeOptions {
    /// Builds production runtime options, reading `DOOT_HISTORY_QUOTA_BYTES` when configured.
    fn default() -> Self {
        Self {
            streaming: StreamingConfig::default(),
            quota: StorageQuotaConfig::from_env(),
            history_page: HistoryPagePolicy::default(),
            search: SearchPolicy::default(),
            catalog: CatalogCachePolicy::default(),
        }
    }
}

/// Primary host-independent runtime handle shared across Tauri IPC and integration tests.
#[derive(Clone)]
pub struct AgentRuntime {
    inner: Arc<RuntimeInner>,
}

/// Sequenced latest-page snapshot paired with a live broadcast receiver for subsequent thread events.
pub struct ThreadSubscription {
    pub snapshot: ThreadSnapshot,
    pub events: broadcast::Receiver<ThreadEvent>,
}

impl AgentRuntime {
    /// Opens the session store, registers providers, and initializes the runtime with default options.
    pub fn open(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options(database_path, providers, RuntimeOptions::default())
    }

    /// Opens the runtime with an explicit storage quota configuration for deterministic quota enforcement and testing.
    pub fn open_with_quota(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        quota: StorageQuotaConfig,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options(
            database_path,
            providers,
            RuntimeOptions {
                quota,
                ..RuntimeOptions::default()
            },
        )
    }

    /// Opens the runtime with explicit streaming, storage quota, pagination, and search policies.
    pub fn open_with_options(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        options: RuntimeOptions,
    ) -> Result<Self, RuntimeError> {
        let (store, reconciled_turns) = Store::open(database_path)?;
        let attachments = AttachmentManager::for_database(database_path);
        // Perform a non-fatal startup sweep of expired `.part` (>1h) and unclaimed staged (>24h) files.
        let _ = attachments.sweep_expired(STAGED_PART_TTL, STAGED_FILE_TTL);
        let (quota_events, _) = broadcast::channel(QUOTA_EVENT_CAPACITY);
        let providers = providers
            .into_iter()
            .map(|provider| (provider.description().id, provider))
            .collect::<BTreeMap<_, _>>();
        let inner = Arc::new_cyclic(|weak_inner| RuntimeInner {
            providers,
            reconciled_turns,
            streaming: options.streaming,
            attachments: attachments.clone(),
            quota_events: quota_events.clone(),
            workspace_file_index: Arc::new(std::sync::Mutex::new(
                WorkspaceFileIndexCache::default(),
            )),
            state: Mutex::new(State {
                weak_inner: weak_inner.clone(),
                store,
                attachments,
                quota: options.quota,
                history_page: options.history_page,
                search: options.search,
                quota_events,
                last_quota_status: None,
                connections: HashMap::new(),
                live_turns: HashMap::new(),
                write_leases: WriteLeaseRegistry::default(),
                catalog_cache: ProviderCatalogCache::new(options.catalog),
                thread_seqs: HashMap::new(),
                subscriptions: HashMap::new(),
                deleting_threads: HashSet::new(),
                shutting_down: false,
            }),
        });
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let weak = Arc::downgrade(&inner);
            handle.spawn(async move {
                let mut ticker = tokio::time::interval(PERIODIC_SWEEP_INTERVAL);
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    let Some(inner) = weak.upgrade() else {
                        break;
                    };
                    let attachments = inner.attachments.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        let _ = attachments.sweep_expired(STAGED_PART_TTL, STAGED_FILE_TTL);
                    })
                    .await;
                }
            });
        }
        Ok(Self { inner })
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

        for (thread_id, turn_id) in state.write_leases.all_queued() {
            let thread = state.store.thread(thread_id).ok();
            let thread_title = thread.as_ref().and_then(|record| record.title.clone());
            let provider = thread
                .as_ref()
                .map(|record| record.provider.provider.clone())
                .unwrap_or_default();
            active_turns.push(ActiveTurnSummary {
                thread_id,
                thread_title,
                provider,
                turn_id,
                status: TurnStatus::Queued,
                pending_requests: 0,
            });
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

    /// Searches files and directories inside a local workspace for `@` reference completion.
    /// Enforces `realpath` boundary checks, excludes `.git` and ignored dirs, and rescans once on zero hits.
    pub async fn search_workspace_files(
        &self,
        workspace_path: PathBuf,
        query: String,
        force_rescan: bool,
        limit: Option<usize>,
    ) -> Result<WorkspaceFileSearchResponse, RuntimeError> {
        let index = self.inner.workspace_file_index.clone();
        tokio::task::spawn_blocking(move || {
            let mut guard = index
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.search(&workspace_path, &query, force_rescan, limit)
        })
        .await
        .map_err(|_| {
            RuntimeError::Io(std::io::Error::other("workspace file search task failed"))
        })?
    }

    /// Batch-validates structured workspace references for `realpath` boundary, existence, and readability.
    pub async fn validate_workspace_references(
        &self,
        workspace_path: PathBuf,
        references: Vec<WorkspaceReference>,
    ) -> Result<Vec<WorkspaceReferenceValidation>, RuntimeError> {
        tokio::task::spawn_blocking(move || {
            validate_workspace_references_sync(&workspace_path, &references)
        })
        .await
        .map_err(|_| {
            RuntimeError::Io(std::io::Error::other(
                "workspace reference validation task failed",
            ))
        })?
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
            permission_mode: input.permission_mode.unwrap_or_default(),
            model_id: input
                .model_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
            reasoning_effort: input
                .reasoning_effort
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
            pinned_at: None,
            archived_at: None,
            created_at: now_ms,
            updated_at: now_ms,
        };
        let mut state = self.inner.state.lock().await;
        state.ensure_not_shutting_down()?;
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
        let state = self.inner.state.lock().await;
        state.store.search_threads_with_policy(&query, state.search)
    }

    /// Returns a sequenced snapshot merging SQLite history with any live in-memory active turn state.
    pub async fn snapshot(&self, thread_id: Uuid) -> Result<ThreadSnapshot, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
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
        state.ensure_thread_visible(thread_id)?;
        state.flush_pending_deltas(thread_id)?;
        let seq = state.current_seq(thread_id)?;
        let live_turn = state
            .live_turns
            .get(&thread_id)
            .map(LiveTurnState::to_snapshot_turn);
        let policy = state.history_page;
        state.store.history_page(
            thread_id,
            &cursor,
            direction,
            seq,
            live_turn.as_ref(),
            policy,
        )
    }

    /// Loads a bounded contiguous history window anchored on `turn_id` for cross-page search jumps.
    pub async fn get_thread_history_around_turn(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
    ) -> Result<ThreadHistoryPage, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        state.flush_pending_deltas(thread_id)?;
        let seq = state.current_seq(thread_id)?;
        let live_turn = state
            .live_turns
            .get(&thread_id)
            .map(LiveTurnState::to_snapshot_turn);
        let policy = state.history_page;
        state
            .store
            .history_around_turn(thread_id, turn_id, seq, live_turn.as_ref(), policy)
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
            && live.turn_id() == turn_id
            && let Some(detail) = live.get_item_detail(item_id)
        {
            return Ok(detail);
        }
        state
            .store
            .get_turn_item_detail(thread_id, turn_id, item_id)?
            .ok_or(RuntimeError::TurnItemNotFound)
    }

    /// Exports one thread's complete chronological history (active or archived) as Markdown or JSON.
    /// Always permitted while storage quota is exceeded so users can back up data before deleting.
    pub async fn export_thread_content(
        &self,
        thread_id: Uuid,
        format: ThreadExportFormat,
    ) -> Result<ExportedThreadContent, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        state.flush_pending_deltas(thread_id)?;
        let mut record = state.store.load_full_thread_for_export(thread_id)?;
        if let Some(live) = state.live_turns.get(&thread_id) {
            // Use unprojected `to_full_turn` so completed tool calls/reasoning in a live turn are not capped to 4 KiB previews.
            let live_turn = live.to_full_turn();
            if let Some(slot) = record.turns.iter_mut().find(|turn| turn.id == live_turn.id) {
                *slot = live_turn;
            } else {
                record.turns.push(live_turn);
            }
            if let Some(plan) = live.latest_plan() {
                record.plan = Some(plan.clone());
            }
        }
        drop(state);

        let exported_at = now_epoch_millis();
        let content = match format {
            ThreadExportFormat::Markdown => format_thread_markdown(&record, exported_at),
            ThreadExportFormat::Json => format_thread_json(&record, exported_at)?,
        };
        let suggested_file_name =
            sanitize_export_file_name(record.thread.title.as_deref(), thread_id, format);

        Ok(ExportedThreadContent {
            thread_id,
            format,
            suggested_file_name,
            content,
            turn_count: record.turns.len() as u64,
        })
    }

    /// Subscribes to live sequenced thread events starting immediately after the returned snapshot.
    pub async fn subscribe(&self, thread_id: Uuid) -> Result<ThreadSubscription, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.ensure_thread_visible(thread_id)?;
        let snapshot = state.snapshot(thread_id)?;
        let events = state
            .subscriptions
            .entry(thread_id)
            .or_insert_with(|| broadcast::channel(SUBSCRIPTION_BUFFER_CAPACITY).0)
            .subscribe();
        Ok(ThreadSubscription { snapshot, events })
    }

    /// Submits one idempotent user prompt turn using the thread's persisted execution settings.
    pub async fn send(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        prompt: String,
    ) -> Result<(), RuntimeError> {
        let (permission_mode, model_id, reasoning_effort) = {
            let state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
            let record = state.store.thread(thread_id)?;
            (record.permission_mode, record.model_id, record.reasoning_effort)
        };
        self.send_turn(
            thread_id,
            turn_id,
            TurnInput {
                prompt,
                attachments: Vec::new(),
                references: Vec::new(),
                permission_mode,
                model_id,
                reasoning_effort,
            },
        )
        .await
    }

    /// Submits one idempotent structured turn input, claiming any staged attachments, enforcing per-physical-workspace
    /// FIFO write leases for mutating permission modes, and rolling back claimed files on persistence failure.
    pub async fn send_turn(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        mut input: TurnInput,
    ) -> Result<(), RuntimeError> {
        if input.prompt.trim().is_empty()
            && input.attachments.is_empty()
            && input.references.is_empty()
        {
            return Err(RuntimeError::EmptyMessage);
        }
        let mut state = self.inner.state.lock().await;
        state.ensure_thread_mutable(thread_id)?;
        let record = state.store.thread(thread_id)?;
        if record.archived_at.is_some() {
            return Err(RuntimeError::ArchivedThreadReadOnly);
        }
        if let Some(previous) = state.store.turn(thread_id, turn_id)? {
            return (previous.prompt == input.prompt)
                .then_some(())
                .ok_or(RuntimeError::CommandConflict);
        }
        state.ensure_writable_quota()?;
        let provider = self.provider(&record.provider.provider)?;
        if state.has_active_or_queued_turn(thread_id) {
            return Err(RuntimeError::TurnInProgress);
        }
        if !input.references.is_empty() {
            match provider.workspace_binding(&record.provider) {
                WorkspaceBinding::Local => {
                    let results =
                        validate_workspace_references_sync(&record.workspace, &input.references)?;
                    if results.iter().any(|item| !item.valid) {
                        return Err(RuntimeError::InvalidWorkspaceReference);
                    }
                }
                WorkspaceBinding::Remote => {
                    validate_remote_workspace_references(&input.references)?;
                }
            }
        }

        let claimed_batch = state.attachments.claim_for_turn(
            thread_id,
            &input.attachments,
            provider.description().capabilities,
        )?;
        input.attachments = claimed_batch.attachments.clone();

        let now_ms = now_epoch_millis();
        let lease_result = if input.permission_mode.requires_write_lease() {
            let identity_key = lease_key_for_thread(&record);
            Some(state.write_leases.acquire_or_enqueue(
                identity_key,
                thread_id,
                turn_id,
                input.clone(),
            ))
        } else {
            None
        };

        let (initial_status, queue_summary) = match lease_result {
            Some(LeaseAcquisition::Queued {
                position,
                holder_thread_id,
            }) => (
                TurnStatus::Queued,
                Some(state.build_queue_summary(position, holder_thread_id)),
            ),
            _ => (TurnStatus::Starting, None),
        };

        let turn = Turn {
            id: turn_id,
            prompt: input.prompt.clone(),
            response: String::new(),
            status: initial_status,
            permission_mode: input.permission_mode,
            attachments: input.attachments.clone(),
            references: input.references.clone(),
            queue: queue_summary,
            error: None,
            items: Vec::new(),
            failure: None,
            started_at: now_ms,
            completed_at: None,
        };
        let seq =
            state.broadcast_change(thread_id, ThreadChange::TurnAdded { turn: turn.clone() })?;
        if let Err(error) = state.store.insert_turn(thread_id, &turn, seq, now_ms) {
            // Roll back claimed attachment copies and any acquired/queued write lease if SQLite insert failed.
            state.attachments.rollback_claimed(&claimed_batch);
            if initial_status == TurnStatus::Queued {
                if let Some((_, updates)) = state.write_leases.remove_queued(thread_id, Some(turn_id))
                {
                    state.publish_queue_updates(updates);
                }
            } else if input.permission_mode.requires_write_lease() {
                state.release_write_lease_and_promote(thread_id, Some(turn_id));
            }
            return Err(error);
        }
        state.attachments.commit_claimed(&claimed_batch);
        state.publish_quota_if_changed();
        state
            .live_turns
            .insert(thread_id, LiveTurnState::new(&turn));

        if initial_status == TurnStatus::Queued {
            return Ok(());
        }

        state.dispatch_turn_to_provider(thread_id, turn_id, record, provider, input)?;
        Ok(())
    }

    /// Phase 1: stages one attachment (local file, inline bytes, or oversized text) into `attachments/staged/`.
    /// Enforces the 1 GiB storage quota read-only gate, 50 MiB limit, and per-scope concurrency of 2.
    pub async fn stage_attachment(
        &self,
        scope_key: String,
        staging_id: Option<String>,
        input: StageAttachmentInput,
    ) -> Result<StagedAttachment, RuntimeError> {
        {
            let mut state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            state.ensure_writable_quota()?;
        }
        self.inner
            .attachments
            .stage(scope_key, staging_id, input)
            .await
    }

    /// Cancels an in-flight staging job or deletes an already-staged pending attachment and its sidecar.
    pub async fn cancel_staged_attachment(&self, attachment_id: &str) -> Result<(), RuntimeError> {
        let attachments = self.inner.attachments.clone();
        let id = attachment_id.to_string();
        tokio::task::spawn_blocking(move || attachments.cancel_staged(&id))
            .await
            .map_err(|_| RuntimeError::AttachmentInvalid("取消附件暂存任务失败".into()))?
    }

    /// Reads an image attachment preview as a `data:<mime>;base64,...` URL from claimed or staged storage.
    pub async fn get_attachment_preview(
        &self,
        thread_id: Option<Uuid>,
        attachment_id: &str,
    ) -> Result<Option<String>, RuntimeError> {
        let attachments = self.inner.attachments.clone();
        let id = attachment_id.to_string();
        tokio::task::spawn_blocking(move || attachments.read_preview(thread_id, &id))
            .await
            .map_err(|_| RuntimeError::AttachmentInvalid("读取附件预览失败".into()))?
    }

    /// Sweeps expired staging fragments (>1h `.part`) and unclaimed staged files (>24h).
    pub async fn sweep_expired_attachments(&self) -> Result<AttachmentSweepReport, RuntimeError> {
        self.sweep_expired_attachments_with_ttl(STAGED_PART_TTL, STAGED_FILE_TTL)
            .await
    }

    /// Sweeps expired staging fragments and unclaimed staged files using explicit TTL thresholds.
    pub async fn sweep_expired_attachments_with_ttl(
        &self,
        part_ttl: Duration,
        staged_ttl: Duration,
    ) -> Result<AttachmentSweepReport, RuntimeError> {
        let attachments = self.inner.attachments.clone();
        tokio::task::spawn_blocking(move || attachments.sweep_expired(part_ttl, staged_ttl))
            .await
            .map_err(|_| RuntimeError::AttachmentInvalid("清理过期暂存附件失败".into()))?
    }

    /// Requests cancellation of an active or queued turn.
    /// Queued turns dequeue and settle immediately as `Interrupted` without waiting on a provider.
    pub async fn interrupt(&self, thread_id: Uuid, turn_id: Uuid) -> Result<(), RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if let Some((_, queue_updates)) = state.write_leases.remove_queued(thread_id, Some(turn_id)) {
            let now_ms = now_epoch_millis();
            state.set_status(
                thread_id,
                turn_id,
                TurnStatus::Interrupted,
                None,
                None,
                None,
                Some(now_ms),
            )?;
            state.publish_queue_updates(queue_updates);
            return Ok(());
        }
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
        state.set_status(
            thread_id,
            turn_id,
            TurnStatus::Stopping,
            None,
            None,
            None,
            None,
        )?;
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
        state.ensure_thread_mutable(thread_id)?;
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
            // Drain and settle every queued write turn first so releasing live leases never wakes waiters during exit.
            let queued = state.write_leases.drain_all_queued();
            let now_ms = now_epoch_millis();
            for entry in queued {
                let _ = state.set_status(
                    entry.thread_id,
                    entry.turn_id,
                    TurnStatus::Interrupted,
                    None,
                    Some(INTERRUPTED_UNSTARTED_BY_EXIT_REASON.into()),
                    None,
                    Some(now_ms),
                );
            }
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

#[cfg(test)]
mod tests;
