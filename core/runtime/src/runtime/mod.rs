//! Top-level `AgentRuntime` assembly, configuration options, startup initialization,
//! shared internal helpers, and submodule re-exports.

mod catalog;
mod commands;
mod connection;
mod dispatch;
mod hooks;
mod lifecycle;
mod quota;
mod resolver;
mod services;
mod state;
mod thread_ops;
mod write_lease;

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock},
    time::Duration,
};

use pamu_provider_api::{ProviderAdapter, ProviderInstanceResolver};
use tokio::sync::{Mutex, broadcast};

use crate::{
    RuntimeError,
    attachments::{AttachmentManager, PERIODIC_SWEEP_INTERVAL, STAGED_FILE_TTL, STAGED_PART_TTL},
    model::{
        ProviderDescription, ProviderSettings, ReconciledTurn, Thread, ThreadEvent, ThreadSnapshot,
    },
    storage::{HistoryPagePolicy, SearchPolicy, Store},
    turn::live::StreamingConfig,
};

pub use self::catalog::{
    CatalogCachePolicy, DEFAULT_CATALOG_TTL, MAX_CATALOG_WORKSPACES_PER_PROVIDER,
};
pub use self::connection::INTERRUPT_DEADLINE;
pub use self::quota::{
    DEFAULT_HISTORY_QUOTA_BYTES, DEFAULT_WARNING_THRESHOLD_PERCENT, HISTORY_QUOTA_ENV_VAR,
    StorageQuotaConfig, StorageQuotaLevel, StorageQuotaStatus,
};
pub use self::resolver::DefaultProviderInstanceResolver;
pub use self::services::{RuntimeServices, RuntimeServicesOptions};
use self::{
    catalog::ProviderCatalogCache,
    hooks::LifecycleHooks,
    quota::QUOTA_EVENT_CAPACITY,
    resolver::{HostInstanceResolver, RuntimeInstanceResolver},
    state::{RuntimeInner, State},
    write_lease::WriteLeaseRegistry,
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

/// Thread-level activity summaries blocking removal of one worktree execution root.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ExecutionRootThreadBlockers {
    pub active_turns: Vec<String>,
    pub queued_turns: Vec<String>,
    pub pending_interactions: Vec<String>,
}

/// Configurable conversation-core policies injected when opening `AgentRuntime`.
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
    /// Builds production runtime options, reading `PAMU_HISTORY_QUOTA_BYTES` when configured.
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
    pub(in crate::runtime) inner: Arc<RuntimeInner>,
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
            instance_resolver,
        )
    }

    /// Opens the runtime with explicit streaming, storage quota, pagination, and search policies
    /// using `DefaultProviderInstanceResolver`.
    pub fn open_with_options(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        options: RuntimeOptions,
    ) -> Result<Self, RuntimeError> {
        let providers = collect_provider_map(providers);
        let default_resolver: Arc<dyn RuntimeInstanceResolver> =
            Arc::new(DefaultProviderInstanceResolver::from_providers(&providers));
        Self::open_with_runtime_resolver(database_path, providers, options, default_resolver)
    }

    /// Opens the runtime with explicit policies and a host `ProviderInstanceResolver`.
    pub fn open_with_options_and_resolver(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        options: RuntimeOptions,
        instance_resolver: Arc<dyn ProviderInstanceResolver>,
    ) -> Result<Self, RuntimeError> {
        let providers = collect_provider_map(providers);
        let host_resolver: Arc<dyn RuntimeInstanceResolver> =
            Arc::new(HostInstanceResolver::new(instance_resolver));
        Self::open_with_runtime_resolver(database_path, providers, options, host_resolver)
    }

    /// Initializes the session store, attachment sweeper, and `RuntimeInner` with a non-optional resolver.
    fn open_with_runtime_resolver(
        database_path: &Path,
        providers: BTreeMap<&'static str, Arc<dyn ProviderAdapter>>,
        options: RuntimeOptions,
        instance_resolver: Arc<dyn RuntimeInstanceResolver>,
    ) -> Result<Self, RuntimeError> {
        let (store, reconciled_turns) = Store::open(database_path)?;
        let attachments = AttachmentManager::for_database(database_path);
        // Perform a non-fatal startup sweep of expired `.part` (>1h) and unclaimed staged (>24h) files.
        let _ = attachments.sweep_expired(STAGED_PART_TTL, STAGED_FILE_TTL);
        let (quota_events, _) = broadcast::channel(QUOTA_EVENT_CAPACITY);
        let default_worktree_roots: Arc<dyn crate::workspace::ManagedWorktreeRootsProvider> =
            Arc::new(crate::workspace::StaticManagedWorktreeRoots::new(
                database_path
                    .parent()
                    .filter(|parent| !parent.as_os_str().is_empty())
                    .map(crate::workspace::default_worktrees_directory),
            ));
        let inner = Arc::new_cyclic(|weak_inner| RuntimeInner {
            providers,
            instance_resolver,
            worktree_roots_provider: StdRwLock::new(default_worktree_roots),
            worktree_removal_gate: StdRwLock::new(Arc::new(
                crate::worktrees::WorktreeRemovalGate::default(),
            )),
            worktree_exit_provider: StdRwLock::new(None),
            reconciled_turns,
            streaming: options.streaming,
            attachments: attachments.clone(),
            quota_events: quota_events.clone(),
            lifecycle_hooks: StdMutex::new(LifecycleHooks::default()),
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

    /// Hydrates runtime secrets and `data_dir` via `instance_resolver` whenever an instance ID is present.
    pub(in crate::runtime) fn hydrate_settings_if_resolved(
        &self,
        settings: ProviderSettings,
    ) -> Result<ProviderSettings, RuntimeError> {
        self.inner.instance_resolver.hydrate_settings(settings)
    }

    /// Installs a dynamic provider supplying the current deduplicated managed worktree root directories.
    pub fn set_worktree_roots_provider(
        &self,
        provider: Arc<dyn crate::workspace::ManagedWorktreeRootsProvider>,
    ) {
        *self
            .inner
            .worktree_roots_provider
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = provider;
    }

    /// Returns the currently recognized managed worktree root directories from the active provider.
    pub fn managed_worktree_roots(&self) -> Vec<PathBuf> {
        self.inner
            .worktree_roots_provider
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .managed_worktree_roots()
    }

    /// Returns the active root directory where newly created managed worktrees should be placed.
    pub fn active_worktree_root(&self) -> Option<PathBuf> {
        self.inner
            .worktree_roots_provider
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .active_worktree_root()
    }

    /// Installs the shared synchronous worktree removal gate coordinating turn/thread startups with removal.
    pub(crate) fn set_worktree_removal_gate(
        &self,
        gate: Arc<crate::worktrees::WorktreeRemovalGate>,
    ) {
        *self
            .inner
            .worktree_removal_gate
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = gate;
    }

    /// Returns a cloned handle to the active synchronous worktree removal gate.
    pub(in crate::runtime) fn worktree_removal_gate(
        &self,
    ) -> Arc<crate::worktrees::WorktreeRemovalGate> {
        self.inner
            .worktree_removal_gate
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Installs the weak provider supplying active worktree creation summaries to `exit_summary()`.
    pub(crate) fn set_worktree_exit_provider(
        &self,
        provider: Arc<dyn crate::worktrees::WorktreeExitSummaryProvider>,
    ) {
        *self
            .inner
            .worktree_exit_provider
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(provider);
    }

    /// Rejects mutating operations if runtime shutdown has begun.
    pub(crate) async fn ensure_not_shutting_down(&self) -> Result<(), RuntimeError> {
        self.inner.state.lock().await.ensure_not_shutting_down()
    }

    /// Resolves the registered filesystem root path of `workspace_id`.
    pub(crate) async fn workspace_path(
        &self,
        workspace_id: uuid::Uuid,
    ) -> Result<PathBuf, RuntimeError> {
        Ok(self
            .inner
            .state
            .lock()
            .await
            .store
            .workspace(workspace_id)?
            .path)
    }

    /// Best-effort non-blocking workspace name lookup used when building exit-barrier summaries.
    pub(crate) fn cached_workspace_name_sync(&self, workspace_id: uuid::Uuid) -> Option<String> {
        let state = self.inner.state.try_lock().ok()?;
        state.store.workspace(workspace_id).ok().map(|ws| ws.name)
    }

    /// Loads one persisted thread record annotated with live instance and execution-root availability.
    pub(crate) async fn thread_record(
        &self,
        thread_id: uuid::Uuid,
    ) -> Result<Thread, RuntimeError> {
        let mut thread = {
            let state = self.inner.state.lock().await;
            state.ensure_thread_visible(thread_id)?;
            state.store.thread(thread_id)?
        };
        self.annotate_thread_instance_status(&mut thread);
        Ok(thread)
    }

    /// Synchronizes cached `worktree_branch` across all threads bound to `worktree_path`.
    pub(crate) async fn sync_worktree_branch_for_path(
        &self,
        worktree_path: &Path,
        branch: Option<&str>,
    ) -> Result<usize, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if state.shutting_down {
            return Ok(0);
        }
        state
            .store
            .update_worktree_branch_for_path(worktree_path, branch)
    }

    /// Rebinds `thread_id` (and any sibling threads still pointing to the same removed `old_worktree_path`)
    /// to a freshly rebuilt managed worktree and tears down any stale idle provider connections.
    pub(crate) async fn update_thread_worktree_after_rebuild(
        &self,
        thread_id: uuid::Uuid,
        workspace_id: uuid::Uuid,
        old_worktree_path: &Path,
        new_execution_path: &Path,
        new_worktree_path: &Path,
        branch: &str,
    ) -> Result<Thread, RuntimeError> {
        let (mut primary, stale_connections) = {
            let mut state = self.inner.state.lock().await;
            state.ensure_thread_mutable(thread_id)?;
            let mut target_ids: Vec<uuid::Uuid> = state
                .store
                .find_threads_by_worktree_path(old_worktree_path)?
                .into_iter()
                .filter(|t| t.workspace_id == Some(workspace_id))
                .map(|t| t.id)
                .collect();
            if !target_ids.contains(&thread_id) {
                target_ids.push(thread_id);
            }
            let mut primary_thread = None;
            let mut stale = Vec::new();
            for id in target_ids {
                let next_seq = state.current_seq(id)? + 1;
                let updated = state.store.update_thread_worktree(
                    id,
                    new_execution_path,
                    Some(new_worktree_path),
                    Some(branch),
                    next_seq,
                )?;
                if let Some(conn) = state.connections.remove(&id) {
                    stale.push((conn.turn, conn.commands, conn.closed));
                }
                if id == thread_id {
                    primary_thread = Some(updated);
                }
            }
            let primary = primary_thread.ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ))?;
            (primary, stale)
        };

        for (turn, commands, closed) in stale_connections {
            connection::teardown_provider_connection(turn, commands, closed).await;
        }
        self.annotate_thread_instance_status(&mut primary);
        Ok(primary)
    }

    /// Tears down all idle provider connections (zero active turns and zero pending interactions)
    /// bound to `execution_root_key` so OS subprocesses release Windows directory handles before removal.
    pub(crate) async fn teardown_idle_connections_for_execution_root(
        &self,
        execution_root_key: &str,
    ) {
        let wanted_key =
            crate::workspace::normalize_identity_key(&execution_root_key.replace('\\', "/"));
        let idle_connections = {
            let mut state = self.inner.state.lock().await;
            let matching_ids: Vec<uuid::Uuid> = state
                .connections
                .iter()
                .filter(|(_, conn)| conn.turn.is_none() && conn.requests.is_empty())
                .filter(|&(&thread_id, _)| {
                    state.store.thread(thread_id).ok().is_some_and(|thread| {
                        crate::workspace::normalize_identity_key(
                            &thread.execution_root().to_string_lossy().replace('\\', "/"),
                        ) == wanted_key
                    })
                })
                .map(|(&thread_id, _)| thread_id)
                .collect();
            let mut detached = Vec::with_capacity(matching_ids.len());
            for id in matching_ids {
                if let Some(conn) = state.connections.remove(&id) {
                    detached.push((conn.turn, conn.commands, conn.closed));
                }
            }
            detached
        };
        for (turn, commands, closed) in idle_connections {
            connection::teardown_provider_connection(turn, commands, closed).await;
        }
    }

    /// Summarizes active turns, queued turns, and pending interactions blocking removal of `execution_root_key`,
    /// optionally excluding `exclude_thread_id` (used when previewing single-thread deletion).
    pub(crate) async fn blocking_thread_activity_for_execution_root(
        &self,
        execution_root_key: &str,
        exclude_thread_id: Option<uuid::Uuid>,
    ) -> ExecutionRootThreadBlockers {
        let state = self.inner.state.lock().await;
        let wanted_key =
            crate::workspace::normalize_identity_key(&execution_root_key.replace('\\', "/"));
        let mut out = ExecutionRootThreadBlockers::default();
        let mut active_ids = HashSet::new();

        for (&thread_id, conn) in &state.connections {
            if exclude_thread_id == Some(thread_id) {
                continue;
            }
            let Ok(thread) = state.store.thread(thread_id) else {
                continue;
            };
            if crate::workspace::normalize_identity_key(
                &thread.execution_root().to_string_lossy().replace('\\', "/"),
            ) != wanted_key
            {
                continue;
            }
            let label = thread.title.unwrap_or_else(|| thread.id.to_string());
            if conn.turn.is_some() {
                active_ids.insert(thread_id);
                out.active_turns.push(label.clone());
            }
            if !conn.requests.is_empty() {
                for _ in &conn.requests {
                    out.pending_interactions.push(label.clone());
                }
            }
        }

        for (thread_id, _) in state.write_leases.all_queued() {
            if exclude_thread_id == Some(thread_id) {
                continue;
            }
            let Ok(thread) = state.store.thread(thread_id) else {
                continue;
            };
            if crate::workspace::normalize_identity_key(
                &thread.execution_root().to_string_lossy().replace('\\', "/"),
            ) != wanted_key
            {
                continue;
            }
            let label = thread.title.unwrap_or_else(|| thread.id.to_string());
            out.queued_turns.push(label);
        }

        // Catch live turns that hold a write lease before connection dispatch completes.
        if active_ids.is_empty()
            && exclude_thread_id.is_none()
            && state
                .write_leases
                .has_overlapping_agent_holder(execution_root_key)
        {
            out.active_turns.push("active write turn".to_string());
        }

        out
    }

    /// Finds all persisted threads (active and archived) bound to `worktree_path`.
    pub async fn find_threads_by_worktree_path(
        &self,
        worktree_path: &Path,
    ) -> Result<Vec<Thread>, RuntimeError> {
        let mut threads = self
            .inner
            .state
            .lock()
            .await
            .store
            .find_threads_by_worktree_path(worktree_path)?;
        for thread in &mut threads {
            self.annotate_thread_instance_status(thread);
        }
        Ok(threads)
    }

    /// Returns whether any active or queued turn targets an execution root matching `execution_root_key`.
    pub async fn has_active_or_queued_turn_for_execution_root(
        &self,
        execution_root_key: &str,
    ) -> bool {
        let state = self.inner.state.lock().await;
        if state
            .write_leases
            .has_overlapping_agent_holder(execution_root_key)
        {
            return true;
        }
        for (&thread_id, conn) in &state.connections {
            if conn.turn.is_some()
                && let Ok(thread) = state.store.thread(thread_id)
                && crate::workspace::normalize_identity_key(
                    &thread.execution_root().to_string_lossy(),
                ) == execution_root_key
            {
                return true;
            }
        }
        for (thread_id, _) in state.write_leases.all_queued() {
            if let Ok(thread) = state.store.thread(thread_id)
                && crate::workspace::normalize_identity_key(
                    &thread.execution_root().to_string_lossy(),
                ) == execution_root_key
            {
                return true;
            }
        }
        false
    }

    /// Marks `thread.instance_deleted` and live `thread.execution_root_available` status.
    pub(in crate::runtime) fn annotate_thread_instance_status(&self, thread: &mut Thread) {
        thread.instance_deleted = !self
            .inner
            .instance_resolver
            .instance_exists(&thread.instance_id);
        thread.execution_root_available = if thread.provider.server_url.is_some() {
            true
        } else {
            thread.execution_root().is_dir()
        };
    }

    /// Resolves a registered provider adapter by identifier.
    pub(in crate::runtime) fn provider(
        &self,
        id: &str,
    ) -> Result<Arc<dyn ProviderAdapter>, RuntimeError> {
        self.inner.providers.get(id).cloned().ok_or_else(|| {
            RuntimeError::Core(crate::error::RuntimeCoreError::UnknownProvider(id.into()))
        })
    }
}

/// Indexes registered provider adapters by their static provider identifier.
fn collect_provider_map(
    providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
) -> BTreeMap<&'static str, Arc<dyn ProviderAdapter>> {
    providers
        .into_iter()
        .map(|provider| (provider.description().id, provider))
        .collect()
}

#[cfg(test)]
mod tests;
