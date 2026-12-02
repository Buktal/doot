//! Measures SQLite history storage usage via page PRAGMAs and enforces the 1 GiB read-only quota gate.
//! Supports configurable limits (including `PAMU_HISTORY_QUOTA_BYTES`) and broadcasts status transitions.

use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
use ts_rs::TS;

use crate::{RuntimeError, model::CONTRACTS_FILE, storage::SqlitePageMetrics};

use super::{AgentRuntime, state::State};

/// Severity level of local SQLite history storage consumption relative to the configured quota.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub enum StorageQuotaLevel {
    Normal,
    Warning,
    Exceeded,
}

/// Real-time snapshot of local SQLite history storage usage and read-only quota gate state.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = CONTRACTS_FILE)]
pub struct StorageQuotaStatus {
    pub level: StorageQuotaLevel,
    #[ts(type = "number")]
    pub used_bytes: u64,
    #[ts(type = "number")]
    pub limit_bytes: u64,
    #[ts(type = "number")]
    pub warning_bytes: u64,
    #[ts(type = "number")]
    pub total_file_bytes: u64,
    #[ts(type = "number")]
    pub reclaimable_bytes: u64,
    pub usage_ratio: f64,
    pub read_only: bool,
}

/// Default hard cap for local SQLite history storage (1 GiB).
pub const DEFAULT_HISTORY_QUOTA_BYTES: u64 = 1_073_741_824;

/// Default warning threshold percentage (85% of hard quota).
pub const DEFAULT_WARNING_THRESHOLD_PERCENT: u8 = 85;

/// Optional environment variable overriding the history quota byte cap for testing and verification.
pub const HISTORY_QUOTA_ENV_VAR: &str = "PAMU_HISTORY_QUOTA_BYTES";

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

    /// Reads `PAMU_HISTORY_QUOTA_BYTES` when set to a positive integer, falling back to the 1 GiB default.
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

    /// Evaluates SQLite page metrics (without external attachment bytes) into a `StorageQuotaStatus` snapshot.
    #[cfg(test)]
    pub(crate) fn evaluate(&self, metrics: SqlitePageMetrics) -> StorageQuotaStatus {
        self.evaluate_with_attachments(metrics, 0)
    }

    /// Evaluates SQLite active page bytes plus claimed `attachments/<thread_id>/` bytes into a `StorageQuotaStatus` snapshot.
    pub(crate) fn evaluate_with_attachments(
        &self,
        metrics: SqlitePageMetrics,
        claimed_attachment_bytes: u64,
    ) -> StorageQuotaStatus {
        let used_pages = metrics.page_count.saturating_sub(metrics.freelist_count);
        let sqlite_used_bytes = used_pages.saturating_mul(metrics.page_size);
        let used_bytes = sqlite_used_bytes.saturating_add(claimed_attachment_bytes);
        let total_file_bytes = metrics
            .page_count
            .saturating_mul(metrics.page_size)
            .saturating_add(claimed_attachment_bytes);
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

impl State {
    /// Computes the current storage quota snapshot combining SQLite active pages and claimed attachment disk bytes.
    pub(super) fn current_quota_status(&self) -> Result<StorageQuotaStatus, RuntimeError> {
        let metrics = self.store.storage_page_metrics()?;
        let claimed_bytes = self.attachments.claimed_bytes();
        Ok(self.quota.evaluate_with_attachments(metrics, claimed_bytes))
    }

    /// Rejects write operations (`create_thread`, `send`) when storage consumption reaches the hard limit.
    pub(super) fn ensure_writable_quota(&mut self) -> Result<(), RuntimeError> {
        let status = self.current_quota_status()?;
        self.record_and_broadcast_quota(status.clone());
        if status.read_only {
            return Err(RuntimeError::Storage(
                crate::error::StorageError::QuotaExceeded,
            ));
        }
        Ok(())
    }

    /// Recomputes storage quota status and emits a broadcast update whenever observed metrics change.
    pub(super) fn publish_quota_if_changed(&mut self) {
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

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies exact 85% warning and 100% exceeded thresholds on the default 1 GiB quota budget.
    #[test]
    fn evaluates_exact_warning_and_exceeded_page_thresholds() {
        let cfg = StorageQuotaConfig::default();
        let page_size = 4096_u64;
        let limit_pages = cfg.limit_bytes / page_size;
        let warn_pages = cfg.warning_bytes() / page_size;

        let below_warn = cfg.evaluate(SqlitePageMetrics {
            page_size,
            page_count: warn_pages,
            freelist_count: 1,
        });
        assert_eq!(below_warn.level, StorageQuotaLevel::Normal);
        assert!(!below_warn.read_only);

        let at_warn = cfg.evaluate(SqlitePageMetrics {
            page_size,
            page_count: warn_pages + 1,
            freelist_count: 0,
        });
        assert_eq!(at_warn.level, StorageQuotaLevel::Warning);
        assert!(!at_warn.read_only);

        let just_below_cap = cfg.evaluate(SqlitePageMetrics {
            page_size,
            page_count: limit_pages,
            freelist_count: 1,
        });
        assert_eq!(just_below_cap.level, StorageQuotaLevel::Warning);
        assert!(!just_below_cap.read_only);

        let at_exact_cap = cfg.evaluate(SqlitePageMetrics {
            page_size,
            page_count: limit_pages,
            freelist_count: 0,
        });
        assert_eq!(at_exact_cap.level, StorageQuotaLevel::Exceeded);
        assert!(at_exact_cap.read_only);

        let over_cap = cfg.evaluate(SqlitePageMetrics {
            page_size,
            page_count: limit_pages + 64,
            freelist_count: 0,
        });
        assert_eq!(over_cap.level, StorageQuotaLevel::Exceeded);
        assert!(over_cap.read_only);
    }
}
