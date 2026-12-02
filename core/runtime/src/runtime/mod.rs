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
    path::Path,
    sync::{Arc, Mutex as StdMutex},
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
        let inner = Arc::new_cyclic(|weak_inner| RuntimeInner {
            providers,
            instance_resolver,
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

    /// Marks `thread.instance_deleted` by checking `instance_resolver`.
    pub(in crate::runtime) fn annotate_thread_instance_status(&self, thread: &mut Thread) {
        thread.instance_deleted = !self
            .inner
            .instance_resolver
            .instance_exists(&thread.instance_id);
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
