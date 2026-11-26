//! Measures SQLite history storage usage via page PRAGMAs and enforces the 1 GiB read-only quota gate.
//! Supports configurable limits (including `DOOT_HISTORY_QUOTA_BYTES`) and broadcasts status transitions.

use tokio::sync::broadcast;

use crate::{
    AgentRuntime, RuntimeError, State,
    model::{StorageQuotaLevel, StorageQuotaStatus},
    store::Store,
};

/// Default hard cap for local SQLite history storage (1 GiB).
pub const DEFAULT_HISTORY_QUOTA_BYTES: u64 = 1_073_741_824;

/// Default warning threshold percentage (85% of hard quota).
pub const DEFAULT_WARNING_THRESHOLD_PERCENT: u8 = 85;

/// Optional environment variable overriding the history quota byte cap for testing and verification.
pub const HISTORY_QUOTA_ENV_VAR: &str = "DOOT_HISTORY_QUOTA_BYTES";

/// Broadcast channel capacity for storage quota status updates.
pub(crate) const QUOTA_EVENT_CAPACITY: usize = 64;

/// Configurable hard limit and warning threshold for local history storage accounting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StorageQuotaConfig {
    pub limit_bytes: u64,
    pub warning_percent: u8,
}

impl Default for StorageQuotaConfig {
    /// Returns the production 1 GiB storage quota cap with an 85% warning threshold.
    fn default() -> Self {
        Self {
            limit_bytes: DEFAULT_HISTORY_QUOTA_BYTES,
            warning_percent: DEFAULT_WARNING_THRESHOLD_PERCENT,
        }
    }
}

impl StorageQuotaConfig {
    /// Builds a quota configuration with an explicit byte limit and warning percentage (clamped to 1..=100).
    pub fn new(limit_bytes: u64, warning_percent: u8) -> Self {
        Self {
            limit_bytes: limit_bytes.max(1),
            warning_percent: warning_percent.clamp(1, 100),
        }
    }

    /// Reads `DOOT_HISTORY_QUOTA_BYTES` when set to a positive integer, falling back to the 1 GiB default.
    pub fn from_env() -> Self {
        let limit_bytes = std::env::var(HISTORY_QUOTA_ENV_VAR)
            .ok()
            .and_then(|raw| raw.trim().parse::<u64>().ok())
            .filter(|&bytes| bytes > 0)
            .unwrap_or(DEFAULT_HISTORY_QUOTA_BYTES);
        Self {
            limit_bytes,
            warning_percent: DEFAULT_WARNING_THRESHOLD_PERCENT,
        }
    }

    /// Returns the byte threshold at which storage usage enters the warning state.
    pub fn warning_bytes(&self) -> u64 {
        ((self.limit_bytes as u128 * self.warning_percent as u128) / 100) as u64
    }

    /// Evaluates SQLite page metrics into a `StorageQuotaStatus` snapshot.
    pub(crate) fn evaluate(&self, metrics: SqlitePageMetrics) -> StorageQuotaStatus {
        let used_pages = metrics.page_count.saturating_sub(metrics.freelist_count);
        let used_bytes = used_pages.saturating_mul(metrics.page_size);
        let total_file_bytes = metrics.page_count.saturating_mul(metrics.page_size);
        let reclaimable_bytes = metrics.freelist_count.saturating_mul(metrics.page_size);
        let warning_bytes = self.warning_bytes();
        let read_only = used_bytes >= self.limit_bytes;
        let level = if read_only {
            StorageQuotaLevel::Exceeded
        } else if used_bytes >= warning_bytes {
            StorageQuotaLevel::Warning
        } else {
            StorageQuotaLevel::Normal
        };
        let usage_ratio = if self.limit_bytes == 0 {
            1.0
        } else {
            used_bytes as f64 / self.limit_bytes as f64
        };
        StorageQuotaStatus {
            level,
            used_bytes,
            limit_bytes: self.limit_bytes,
            warning_bytes,
            total_file_bytes,
            reclaimable_bytes,
            usage_ratio,
            read_only,
        }
    }
}

/// Raw SQLite pager counters read from `PRAGMA page_size`, `page_count`, and `freelist_count`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SqlitePageMetrics {
    pub page_size: u64,
    pub page_count: u64,
    pub freelist_count: u64,
}

impl Store {
    /// Queries SQLite pager PRAGMAs to report current file size, active pages, and freelist pages.
    pub(crate) fn storage_page_metrics(&self) -> Result<SqlitePageMetrics, RuntimeError> {
        let page_size: i64 = self
            .connection
            .pragma_query_value(None, "page_size", |row| row.get(0))?;
        let page_count: i64 = self
            .connection
            .pragma_query_value(None, "page_count", |row| row.get(0))?;
        let freelist_count: i64 =
            self.connection
                .pragma_query_value(None, "freelist_count", |row| row.get(0))?;
        Ok(SqlitePageMetrics {
            page_size: page_size.max(0) as u64,
            page_count: page_count.max(0) as u64,
            freelist_count: freelist_count.max(0) as u64,
        })
    }
}

impl State {
    /// Computes the current storage quota snapshot directly from SQLite pager counters.
    pub(crate) fn current_quota_status(&self) -> Result<StorageQuotaStatus, RuntimeError> {
        let metrics = self.store.storage_page_metrics()?;
        Ok(self.quota.evaluate(metrics))
    }

    /// Rejects write operations (`create_thread`, `send`) when storage consumption reaches the hard limit.
    pub(crate) fn ensure_writable_quota(&mut self) -> Result<(), RuntimeError> {
        let status = self.current_quota_status()?;
        self.record_and_broadcast_quota(status.clone());
        if status.read_only {
            return Err(RuntimeError::StorageQuotaExceeded);
        }
        Ok(())
    }

    /// Recomputes storage quota status and emits a broadcast update whenever observed metrics change.
    pub(crate) fn publish_quota_if_changed(&mut self) {
        if let Ok(status) = self.current_quota_status() {
            self.record_and_broadcast_quota(status);
        }
    }

    /// Stores the latest quota snapshot and broadcasts it to live subscribers when any field changed.
    fn record_and_broadcast_quota(&mut self, status: StorageQuotaStatus) {
        if self.last_quota_status.as_ref() != Some(&status) {
            self.last_quota_status = Some(status.clone());
            let _ = self.quota_events.send(status);
        }
    }
}

impl AgentRuntime {
    /// Queries real-time SQLite history storage consumption and read-only quota gate status.
    pub async fn storage_quota_status(&self) -> Result<StorageQuotaStatus, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.current_quota_status()
    }

    /// Subscribes to live storage quota status updates published after writes and deletions.
    pub fn subscribe_storage_quota(&self) -> broadcast::Receiver<StorageQuotaStatus> {
        self.inner.quota_events.subscribe()
    }
}
