//! Top-level `AgentRuntime` orchestration interface, configuration options, workspace/provider
//! commands, history pagination, turn submission, interruption, interaction replies, export, and shutdown.

mod catalog;
mod composer_ops;
mod connection;
mod dispatch;
mod git_ops;
mod lifecycle;
mod quota;
mod state;
mod terminal_ops;
mod thread_ops;
mod workspace_ops;
mod write_lease;

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use doot_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderInstanceResolver, TurnInput, WorkspaceBinding,
};
use tokio::sync::{Mutex, broadcast};
use uuid::Uuid;

use crate::{
    RuntimeError,
    attachments::{AttachmentManager, PERIODIC_SWEEP_INTERVAL, STAGED_FILE_TTL, STAGED_PART_TTL},
    diagnostics,
    export::{format_thread_json, format_thread_markdown, sanitize_export_file_name},
    git::{GIT_EVENT_CAPACITY, GitBinaryPolicy, GitService},
    model::*,
    storage::{HistoryPagePolicy, SearchPolicy, Store, StoredWorkspace},
    terminal::{TerminalManager, TerminalPolicy},
    time::now_epoch_millis,
    turn::live::{LiveTurnState, StreamingConfig},
    workspace::{canonicalize_local_workspace, inspect_workspace},
    workspace_files::{
        WORKSPACE_DIR_EVENT_CAPACITY, WorkspaceDirectoryWatcher, WorkspaceFileIndexCache,
        validate_remote_workspace_references,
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
    pub git_binary: GitBinaryPolicy,
    pub terminal: TerminalPolicy,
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
            git_binary: GitBinaryPolicy::Auto,
            terminal: TerminalPolicy::default(),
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

    /// Opens the runtime with an explicit host `ProviderInstanceResolver` and default options.
    pub fn open_with_resolver(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        instance_resolver: Arc<dyn ProviderInstanceResolver>,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options_and_resolver(
            database_path,
            providers,
            RuntimeOptions::default(),
            Some(instance_resolver),
        )
    }

    /// Opens the runtime with explicit streaming, storage quota, pagination, and search policies.
    pub fn open_with_options(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        options: RuntimeOptions,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options_and_resolver(database_path, providers, options, None)
    }

    /// Opens the runtime with explicit policies and an optional host `ProviderInstanceResolver`.
    pub fn open_with_options_and_resolver(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        options: RuntimeOptions,
        instance_resolver: Option<Arc<dyn ProviderInstanceResolver>>,
    ) -> Result<Self, RuntimeError> {
        let (store, reconciled_turns) = Store::open(database_path)?;
        let attachments = AttachmentManager::for_database(database_path);
        // Perform a non-fatal startup sweep of expired `.part` (>1h) and unclaimed staged (>24h) files.
        let _ = attachments.sweep_expired(STAGED_PART_TTL, STAGED_FILE_TTL);
        let (quota_events, _) = broadcast::channel(QUOTA_EVENT_CAPACITY);
        let (workspace_dir_events, _) = broadcast::channel(WORKSPACE_DIR_EVENT_CAPACITY);
        let workspace_dir_watcher = Arc::new(std::sync::Mutex::new(
            WorkspaceDirectoryWatcher::new(workspace_dir_events.clone()),
        ));
        let (git_events, _) = broadcast::channel(GIT_EVENT_CAPACITY);
        let git = GitService::new(options.git_binary, git_events.clone());
        let terminals = TerminalManager::new(options.terminal);
        let providers = providers
            .into_iter()
            .map(|provider| (provider.description().id, provider))
            .collect::<BTreeMap<_, _>>();
        let inner = Arc::new_cyclic(|weak_inner| RuntimeInner {
            providers,
            instance_resolver,
            reconciled_turns,
            streaming: options.streaming,
            attachments: attachments.clone(),
            quota_events: quota_events.clone(),
            workspace_dir_events,
            workspace_dir_watcher,
            git_events,
            git,
            terminals,
            workspace_file_index: Arc::new(std::sync::Mutex::new(
                WorkspaceFileIndexCache::default(),
            )),
            workspace_file_locks: Arc::new(std::sync::Mutex::new(HashMap::new())),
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
                live_turn_timers: HashMap::new(),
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
                    let attachments = {
                        let Some(inner) = weak.upgrade() else {
                            break;
                        };
                        inner.attachments.clone()
                    };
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

    /// Lists all registered provider descriptions.
    pub fn providers(&self) -> Vec<ProviderDescription> {
        self.inner
            .providers
            .values()
            .map(|provider| provider.description())
            .collect()
    }

    /// Resolves `instance_id` via the host resolver and probes its availability, auth, and capabilities.
    pub async fn probe_instance(&self, instance_id: &str) -> Result<ProviderStatus, RuntimeError> {
        let resolved = self
            .inner
            .instance_resolver
            .as_ref()
            .ok_or_else(|| {
                RuntimeError::Core(crate::error::RuntimeCoreError::ProviderInstanceNotFound(
                    instance_id.into(),
                ))
            })?
            .resolve(instance_id)
            .map_err(|_| {
                RuntimeError::Core(crate::error::RuntimeCoreError::ProviderInstanceNotFound(
                    instance_id.into(),
                ))
            })?;
        self.probe_resolved(resolved.runtime_settings).await
    }

    /// Preserves the probe result and attaches a diagnostic identifier to an unavailable provider.
    pub async fn probe(&self, settings: ProviderSettings) -> Result<ProviderStatus, RuntimeError> {
        let effective = self.hydrate_settings_if_resolved(settings)?;
        self.probe_resolved(effective).await
    }

    /// Probes an adapter using already-hydrated runtime settings and scrubs any active secret values from errors.
    async fn probe_resolved(
        &self,
        settings: ProviderSettings,
    ) -> Result<ProviderStatus, RuntimeError> {
        let secret_values = settings.runtime.secret_values.clone();
        let mut status = self.provider(&settings.provider)?.probe(settings).await;
        if let ProviderStatus::Unavailable { reason, .. } = &mut status {
            let scrubbed = crate::redaction::redact_secrets_with_values(reason, &secret_values);
            let id = diagnostics::failure(diagnostics::stage::PROVIDER, "Provider 探测不可用");
            *reason = diagnostics::numbered_message(scrubbed, id);
        }
        Ok(status)
    }

    /// Hydrates runtime secrets and `data_dir` via `instance_resolver` whenever an instance ID is present.
    pub(super) fn hydrate_settings_if_resolved(
        &self,
        settings: ProviderSettings,
    ) -> Result<ProviderSettings, RuntimeError> {
        let Some(resolver) = &self.inner.instance_resolver else {
            return Ok(settings);
        };
        let lookup_id = settings.effective_instance_id();
        match resolver.resolve(lookup_id) {
            Ok(resolved) => Ok(resolved.runtime_settings),
            Err(_) if settings.instance_id.is_some() => Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ProviderInstanceNotFound(lookup_id.into()),
            )),
            Err(_) => Ok(settings),
        }
    }

    /// Marks `thread.instance_deleted` by checking the host `instance_resolver`, if configured.
    pub(super) fn annotate_thread_instance_status(&self, thread: &mut Thread) {
        if let Some(resolver) = &self.inner.instance_resolver {
            thread.instance_deleted = !resolver.exists(&thread.instance_id);
        }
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
            .remove_workspace(workspace_id)?;
        self.inner.git.stop_watcher_if_watching(workspace_id).await;
        Ok(())
    }

    /// Creates and persists a new thread bound to a workspace and provider instance.
    pub async fn create_thread(&self, input: CreateThread) -> Result<Thread, RuntimeError> {
        let requested_instance_id = input
            .instance_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .or_else(|| {
                input
                    .provider
                    .instance_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .map(str::to_string)
            });

        let (raw_provider, instance_id, instance_display_name, instance_accent_color) =
            if let Some(resolver) = &self.inner.instance_resolver {
                let lookup_id = requested_instance_id
                    .as_deref()
                    .unwrap_or(&input.provider.provider);
                let resolved = resolver.resolve(lookup_id).map_err(|_| {
                    RuntimeError::Core(crate::error::RuntimeCoreError::ProviderInstanceNotFound(
                        lookup_id.into(),
                    ))
                })?;
                if !resolved.enabled {
                    return Err(RuntimeError::Core(
                        crate::error::RuntimeCoreError::ProviderInstanceDisabled(
                            resolved.display_name,
                        ),
                    ));
                }
                (
                    resolved.sanitized_settings,
                    resolved.instance_id,
                    Some(resolved.display_name),
                    resolved.accent_color,
                )
            } else {
                let fallback_id =
                    requested_instance_id.unwrap_or_else(|| input.provider.provider.clone());
                let mut sanitized = input.provider.sanitized();
                sanitized.instance_id = Some(fallback_id.clone());
                (sanitized, fallback_id, None, None)
            };

        // Connection rules belong to each adapter: settings normalization failures surface as an invalid server URL, and the workspace follows local or remote semantics.
        let adapter = self.provider(&raw_provider.provider)?;
        let mut provider = adapter
            .normalize_settings(raw_provider)
            .map_err(|_| RuntimeError::Core(crate::error::RuntimeCoreError::InvalidServerUrl))?;
        let (canonical_workspace, workspace) = match adapter.workspace_binding(&provider) {
            WorkspaceBinding::Remote => {
                if input.workspace.as_os_str().is_empty() {
                    return Err(RuntimeError::Core(
                        crate::error::RuntimeCoreError::WorkspaceNotFound,
                    ));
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
            instance_id,
            instance_display_name,
            instance_accent_color,
            instance_deleted: false,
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
        let mut threads = self.inner.state.lock().await.store.list_threads()?;
        for thread in &mut threads {
            self.annotate_thread_instance_status(thread);
        }
        Ok(threads)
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
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::TurnItemNotFound,
            ))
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
            (
                record.permission_mode,
                record.model_id,
                record.reasoning_effort,
            )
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
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::EmptyMessage,
            ));
        }
        let mut state = self.inner.state.lock().await;
        state.ensure_thread_mutable(thread_id)?;
        let record = state.store.thread(thread_id)?;
        if record.archived_at.is_some() {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ArchivedThreadReadOnly,
            ));
        }
        if let Some(previous) = state.store.turn(thread_id, turn_id)? {
            return (previous.prompt == input.prompt)
                .then_some(())
                .ok_or(RuntimeError::Core(
                    crate::error::RuntimeCoreError::CommandConflict,
                ));
        }
        state.ensure_writable_quota()?;
        let runtime_settings = if let Some(resolver) = &self.inner.instance_resolver {
            let resolved = resolver.resolve(&record.instance_id).map_err(|_| {
                let label = record
                    .instance_display_name
                    .clone()
                    .unwrap_or_else(|| record.instance_id.clone());
                RuntimeError::Core(crate::error::RuntimeCoreError::ProviderInstanceDeleted(
                    label,
                ))
            })?;
            if !resolved.enabled {
                return Err(RuntimeError::Core(
                    crate::error::RuntimeCoreError::ProviderInstanceDisabled(resolved.display_name),
                ));
            }
            resolved.runtime_settings
        } else {
            record.provider.clone()
        };
        let provider = self.provider(&runtime_settings.provider)?;
        if state.has_active_or_queued_turn(thread_id) {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::TurnInProgress,
            ));
        }
        if !input.references.is_empty() {
            match provider.workspace_binding(&runtime_settings) {
                WorkspaceBinding::Local => {
                    let results =
                        validate_workspace_references_sync(&record.workspace, &input.references)?;
                    if results.iter().any(|item| !item.valid) {
                        return Err(RuntimeError::WorkspaceFile(
                            crate::error::WorkspaceFileError::InvalidReference,
                        ));
                    }
                }
                WorkspaceBinding::Remote => {
                    validate_remote_workspace_references(&input.references)?;
                }
            }
        }

        let effective_caps = state
            .connections
            .get(&thread_id)
            .and_then(|conn| conn.negotiated_capabilities)
            .unwrap_or_else(|| provider.description().capabilities);
        let claimed_batch =
            state
                .attachments
                .claim_for_turn(thread_id, &input.attachments, effective_caps)?;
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
                if let Some((_, updates)) =
                    state.write_leases.remove_queued(thread_id, Some(turn_id))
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

        state.dispatch_turn_to_provider(
            thread_id,
            turn_id,
            record,
            runtime_settings,
            provider,
            input,
        )?;
        Ok(())
    }

    /// Requests cancellation of an active or queued turn.
    /// Queued turns dequeue and settle immediately as `Interrupted` without waiting on a provider.
    pub async fn interrupt(&self, thread_id: Uuid, turn_id: Uuid) -> Result<(), RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if let Some((_, queue_updates)) = state.write_leases.remove_queued(thread_id, Some(turn_id))
        {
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
        let connection = state.connections.get(&thread_id).ok_or(RuntimeError::Core(
            crate::error::RuntimeCoreError::TurnNotActive,
        ))?;
        let turn = connection
            .turn
            .filter(|turn| turn.id == turn_id)
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::TurnNotActive,
            ))?;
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
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ArchivedThreadReadOnly,
            ));
        }
        let connection = state.connections.get(&thread_id).ok_or(RuntimeError::Core(
            crate::error::RuntimeCoreError::RequestClosed,
        ))?;
        let request = connection
            .requests
            .iter()
            .find(|request| request.id == request_id)
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::RequestClosed,
            ))?;
        if !request.interaction.accepts(&reply) {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::InvalidReply,
            ));
        }
        connection
            .commands
            .try_send(ProviderCommand::Respond { request_id, reply })
            .map_err(|_| {
                RuntimeError::Core(crate::error::RuntimeCoreError::ConnectionUnavailable)
            })?;
        state.close_request(thread_id, request_id)
    }

    /// Resolves a registered provider adapter by identifier.
    fn provider(&self, id: &str) -> Result<Arc<dyn ProviderAdapter>, RuntimeError> {
        self.inner.providers.get(id).cloned().ok_or_else(|| {
            RuntimeError::Core(crate::error::RuntimeCoreError::UnknownProvider(id.into()))
        })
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
