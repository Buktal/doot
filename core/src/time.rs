//! Shared UTC wall-clock timestamp helper used across runtime orchestration, storage, and export.

use std::time::{SystemTime, UNIX_EPOCH};

/// Returns the current UTC wall-clock timestamp in whole milliseconds.
pub(crate) fn now_epoch_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(i64::MAX as u128) as i64)
        .unwrap_or(0)
}
