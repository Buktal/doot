//! Exclusive SQLite persistence subsystem owning `agent.sqlite3`, process file locking,
//! ordered migrations, connection ownership, pager metrics, and storage submodule re-exports.
//!
//! `Store.connection` stays `pub(super)` so no module outside `storage/` can issue ad-hoc SQL.

mod checkpoints;
mod history;
mod migrations;
mod pull_requests;
mod search_index;
mod search_query;
mod search_types;
mod thread_records;
mod threads;
mod turns;
mod workspaces;

use std::{
    fs::{File, OpenOptions},
    path::Path,
};

use rusqlite::{Connection, Transaction, params};
use uuid::Uuid;

use crate::{RuntimeError, model::ReconciledTurn};

// Checkpoint storage record types consumed by CheckpointService runtime orchestration (Ticket #106).
#[allow(dead_code, unused_imports)]
pub(crate) use self::checkpoints::{
    StoredCheckpointRef, StoredCheckpointRestoreTx, StoredTurnCheckpoint,
};
pub use self::history::{HISTORY_PAGE_MAX_BYTES, HISTORY_PAGE_MAX_TURNS, HistoryPagePolicy};
pub use self::migrations::{
    INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_BY_RESTART_REASON,
    INTERRUPTED_UNSTARTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
};
pub use self::search_query::{
    SEARCH_CANDIDATE_LIMIT, SEARCH_FTS_MIN_CHARS, SEARCH_MAX_QUERY_CHARS, SEARCH_MAX_RESULTS,
    SEARCH_SHORT_SCAN_LIMIT, SEARCH_SNIPPET_MAX_CHARS, SearchPolicy,
};
pub use self::search_types::{
    ThreadSearchHit, ThreadSearchMatchKind, ThreadSearchMode, ThreadSearchQuery,
    ThreadSearchResponse,
};
pub(crate) use self::threads::normalize_and_validate_title;
pub use self::threads::{AUTO_THREAD_TITLE_MAX_CHARS, MAX_THREAD_TITLE_CHARS};
pub(crate) use self::turns::{FullThreadExportRecord, TurnCheckpoint};
pub(crate) use self::workspaces::StoredWorkspace;

use self::{
    migrations::{
        CURRENT_SCHEMA_VERSION, apply_migrations, ensure_incremental_auto_vacuum,
        read_schema_version, reconcile_interrupted_turns, reconcile_unfinished_checkpoints,
    },
    thread_records::{THREAD_SELECT, THREAD_TITLE_SQL, read_thread},
    turns::{TURN_COLUMNS, read_turn},
};

/// Raw SQLite pager counters read from `PRAGMA page_size`, `page_count`, and `freelist_count`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SqlitePageMetrics {
    pub page_size: u64,
    pub page_count: u64,
    pub freelist_count: u64,
}

/// Persists workspaces, threads, turns, turn items, and execution plans behind an exclusive file lock.
/// Owned exclusively by the runtime so no other process or module writes `agent.sqlite3`.
pub(crate) struct Store {
    pub(super) connection: Connection,
    _lock: File,
    write_tx_count: usize,
}

impl Store {
    /// Opens the session store, verifies schema compatibility, migrates forward, and settles unfinished turns.
    pub fn open(path: &Path) -> Result<(Self, Vec<ReconciledTurn>), RuntimeError> {
        let lock = acquire_lock(path)?;
        let mut connection = Connection::open(path)?;
        // Check user_version before any DDL or transaction write so newer databases remain untouched.
        let version = read_schema_version(&connection)?;
        if !(0..=CURRENT_SCHEMA_VERSION).contains(&version) {
            return Err(RuntimeError::Storage(
                crate::error::StorageError::UnsupportedDatabaseVersion,
            ));
        }
        connection.execute_batch("PRAGMA foreign_keys = ON;")?;
        // Fresh databases set incremental auto-vacuum before creating tables so no post-migration VACUUM is needed.
        if version == 0 {
            connection.execute_batch("PRAGMA auto_vacuum = INCREMENTAL;")?;
        }
        let tx = connection.transaction()?;
        apply_migrations(&tx, version)?;
        let reconciled = reconcile_interrupted_turns(&tx)?;
        reconcile_unfinished_checkpoints(&tx)?;
        tx.commit()?;
        // Existing databases upgraded from pre-v4 schemas run one VACUUM outside a transaction to activate INCREMENTAL mode.
        if version < CURRENT_SCHEMA_VERSION {
            ensure_incremental_auto_vacuum(&connection)?;
        }
        Ok((
            Self {
                connection,
                _lock: lock,
                write_tx_count: 0,
            },
            reconciled,
        ))
    }

    /// Increments the committed write transaction counter from sibling storage submodules.
    pub(super) fn record_write_tx(&mut self) {
        self.write_tx_count += 1;
    }

    /// Returns the number of committed runtime write transactions since this store was opened.
    #[cfg(test)]
    pub fn write_tx_count(&self) -> usize {
        self.write_tx_count
    }

    /// Queries SQLite pager PRAGMAs to report current file size, active pages, and freelist pages.
    pub fn storage_page_metrics(&self) -> Result<SqlitePageMetrics, RuntimeError> {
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

/// Updates `threads.seq` monotonically without disturbing conversation recency timestamps.
pub(super) fn advance_thread_seq_preserving_recency(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    seq: i64,
) -> Result<(), rusqlite::Error> {
    tx.execute(
        "UPDATE threads SET seq = MAX(seq, ?) WHERE id = ?",
        params![seq, thread_id],
    )?;
    Ok(())
}

/// Updates `threads.seq` monotonically and refreshes thread/workspace recency inside a transaction.
pub(super) fn advance_thread_seq(
    tx: &Transaction<'_>,
    thread_id: Uuid,
    seq: i64,
    now_ms: i64,
) -> Result<(), rusqlite::Error> {
    tx.execute(
        "UPDATE threads SET seq = MAX(seq, ?), updated_at = ? WHERE id = ?",
        params![seq, now_ms, thread_id],
    )?;
    tx.execute(
        "UPDATE workspaces SET last_opened_at = ? WHERE id = (SELECT workspace_id FROM threads WHERE id = ?)",
        params![now_ms, thread_id],
    )?;
    Ok(())
}

/// Acquires an exclusive sidecar lock file so only one runtime writes the database at a time.
fn acquire_lock(path: &Path) -> Result<File, RuntimeError> {
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path.with_extension("lock"))?;
    lock.try_lock().map_err(|error| match error {
        std::fs::TryLockError::WouldBlock => {
            RuntimeError::Storage(crate::error::StorageError::DatabaseInUse)
        }
        std::fs::TryLockError::Error(error) => {
            RuntimeError::Storage(crate::error::StorageError::Io(error))
        }
    })?;
    Ok(lock)
}

#[cfg(test)]
mod tests;
