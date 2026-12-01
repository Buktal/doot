//! Exclusive SQLite persistence subsystem owning `agent.sqlite3`, process file locking,
//! ordered migrations, thread organization, bounded history pagination, FTS5 search,
//! pager metrics, and unpaginated export loading.
//!
//! `Store.connection` stays `pub(super)` so no module outside `storage/` can issue ad-hoc SQL.

mod history;
mod migrations;
mod search_index;
mod search_query;
mod search_types;
mod threads;

use std::{
    collections::HashMap,
    fs::{File, OpenOptions},
    path::{Path, PathBuf},
};

use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{
        ExecutionPlan, FailureDetail, PermissionMode, PlanStep, ProviderAccentColor,
        ProviderDriverConfig, ProviderSettings, ReconciledTurn, ResolvedRuntimeContext, Thread,
        Turn, TurnAttachmentMeta, TurnItem, TurnItemDetail, TurnStatus, WorkspaceReference,
    },
    turn::{extract_item_detail, hydrate_turn_items},
    workspace::CanonicalWorkspace,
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

use self::{
    migrations::{
        CURRENT_SCHEMA_VERSION, apply_migrations, ensure_incremental_auto_vacuum,
        read_schema_version, reconcile_interrupted_turns,
    },
    search_index::{
        DOC_KIND_ASSISTANT, DOC_KIND_PROMPT, extract_assistant_text_for_turn, upsert_title_index,
        upsert_turn_doc_index,
    },
    threads::derive_auto_title,
};

/// Maximum number of local workspaces persisted in `agent.sqlite3`.
/// Exceeding the cap evicts the oldest workspace with zero threads, or rejects when all workspaces hold threads.
pub(crate) const MAX_WORKSPACES: usize = 200;

/// Shared SQL expression computing a thread's display title with first-prompt fallback.
pub(super) const THREAD_TITLE_SQL: &str = "COALESCE(
    t.title,
    (SELECT substr(prompt, 1, 80) FROM turns WHERE thread_id = t.id ORDER BY rowid LIMIT 1)
)";

/// Shared SQL projection selecting all `Thread` columns from `threads t`.
pub(super) const THREAD_SELECT: &str = "SELECT t.id, t.workspace_id, t.workspace, t.provider, t.executable_path, t.native_session,
     t.server_url, t.instance_id, t.instance_display_name, t.instance_accent_color, t.instance_config_snapshot,
     t.permission_mode, t.model_id, t.reasoning_effort,
     t.title_locked, t.pinned_at, t.archived_at, t.created_at, t.updated_at,
     COALESCE(
         t.title,
         (SELECT substr(prompt, 1, 80) FROM turns WHERE thread_id = t.id ORDER BY rowid LIMIT 1)
     ) AS title
  FROM threads t";

/// Shared SQL column list selecting all persisted `Turn` columns from `turns`.
pub(super) const TURN_COLUMNS: &str = "id, prompt, response, status, permission_mode, attachments_json, references_json, error, started_at, completed_at, failure_json";

/// Persisted workspace row before live filesystem and Git status probing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StoredWorkspace {
    pub id: Uuid,
    pub path: PathBuf,
    pub name: String,
    pub last_opened_at: i64,
}

/// Batched turn state persisted atomically on item boundaries, periodic checkpoints, and turn settlement.
pub(crate) struct TurnCheckpoint<'a> {
    pub turn_id: Uuid,
    pub response: &'a str,
    pub status: TurnStatus,
    pub error: Option<&'a str>,
    pub failure: Option<&'a FailureDetail>,
    pub completed_at: Option<i64>,
    pub items: &'a [(i64, TurnItem)],
    pub plan: Option<&'a ExecutionPlan>,
}

/// Raw SQLite pager counters read from `PRAGMA page_size`, `page_count`, and `freelist_count`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SqlitePageMetrics {
    pub page_size: u64,
    pub page_count: u64,
    pub freelist_count: u64,
}

/// Full unpaginated thread payload assembled from SQLite and optional live memory state.
pub(crate) struct FullThreadExportRecord {
    pub thread: Thread,
    pub plan: Option<ExecutionPlan>,
    pub turns: Vec<Turn>,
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

    /// Lists all registered local workspaces ordered by most recently opened first.
    pub fn list_workspaces(&self) -> Result<Vec<StoredWorkspace>, RuntimeError> {
        let mut statement = self.connection.prepare(
            "SELECT id, path, name, last_opened_at FROM workspaces ORDER BY last_opened_at DESC, rowid DESC",
        )?;
        Ok(statement
            .query_map([], read_workspace)?
            .collect::<Result<_, _>>()?)
    }

    /// Loads one registered local workspace by identifier, returning `WorkspaceNotFound` when absent.
    pub fn workspace(&self, workspace_id: Uuid) -> Result<StoredWorkspace, RuntimeError> {
        self.connection
            .query_row(
                "SELECT id, path, name, last_opened_at FROM workspaces WHERE id = ?",
                [workspace_id],
                read_workspace,
            )
            .optional()?
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorkspaceNotFound,
            ))
    }

    /// Registers a canonical local workspace or refreshes its recency timestamp if already registered.
    pub fn upsert_workspace(
        &mut self,
        canonical: &CanonicalWorkspace,
        now_ms: i64,
    ) -> Result<StoredWorkspace, RuntimeError> {
        let tx = self.connection.transaction()?;
        let stored = upsert_workspace_in_tx(&tx, canonical, now_ms)?;
        tx.commit()?;
        self.write_tx_count += 1;
        Ok(stored)
    }

    /// Relocates a workspace (and its bound threads) to a new canonical directory, merging if the target already exists.
    pub fn relocate_workspace(
        &mut self,
        workspace_id: Uuid,
        target: &CanonicalWorkspace,
        now_ms: i64,
    ) -> Result<StoredWorkspace, RuntimeError> {
        let tx = self.connection.transaction()?;
        let exists: Option<Uuid> = tx
            .query_row(
                "SELECT id FROM workspaces WHERE id = ?",
                [workspace_id],
                |row| row.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorkspaceNotFound,
            ));
        }

        let conflicting: Option<Uuid> = tx
            .query_row(
                "SELECT id FROM workspaces WHERE identity_key = ?",
                [&target.identity_key],
                |row| row.get(0),
            )
            .optional()?;

        let surviving_id = if let Some(existing_id) = conflicting.filter(|id| *id != workspace_id) {
            // Merge threads into the already-registered physical directory to preserve uniqueness and history.
            tx.execute(
                "UPDATE threads SET workspace_id = ?, workspace = ? WHERE workspace_id = ?",
                params![existing_id, &target.path_str, workspace_id],
            )?;
            tx.execute("DELETE FROM workspaces WHERE id = ?", [workspace_id])?;
            tx.execute(
                "UPDATE workspaces SET path = ?, name = ?, last_opened_at = ? WHERE id = ?",
                params![&target.path_str, &target.name, now_ms, existing_id],
            )?;
            existing_id
        } else {
            tx.execute(
                "UPDATE workspaces SET path = ?, identity_key = ?, name = ?, last_opened_at = ? WHERE id = ?",
                params![
                    &target.path_str,
                    &target.identity_key,
                    &target.name,
                    now_ms,
                    workspace_id,
                ],
            )?;
            tx.execute(
                "UPDATE threads SET workspace = ? WHERE workspace_id = ?",
                params![&target.path_str, workspace_id],
            )?;
            workspace_id
        };

        tx.commit()?;
        self.write_tx_count += 1;
        Ok(StoredWorkspace {
            id: surviving_id,
            path: target.path.clone(),
            name: target.name.clone(),
            last_opened_at: now_ms,
        })
    }

    /// Removes a registered workspace when it has no associated threads.
    pub fn remove_workspace(&mut self, workspace_id: Uuid) -> Result<(), RuntimeError> {
        let tx = self.connection.transaction()?;
        let thread_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM threads WHERE workspace_id = ?",
            [workspace_id],
            |row| row.get(0),
        )?;
        if thread_count > 0 {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorkspaceHasThreads,
            ));
        }
        let removed = tx.execute("DELETE FROM workspaces WHERE id = ?", [workspace_id])?;
        if removed == 0 {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorkspaceNotFound,
            ));
        }
        tx.commit()?;
        self.write_tx_count += 1;
        Ok(())
    }

    /// Persists a newly created thread, optionally registering its local workspace in the same transaction.
    pub fn insert_thread_with_workspace(
        &mut self,
        canonical_workspace: Option<&CanonicalWorkspace>,
        thread: &mut Thread,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let tx = self.connection.transaction()?;
        if let Some(canonical) = canonical_workspace {
            let stored = upsert_workspace_in_tx(&tx, canonical, now_ms)?;
            thread.workspace_id = Some(stored.id);
        }
        let sanitized_snapshot = thread
            .provider
            .driver_config
            .as_ref()
            .map(|cfg| serde_json::to_string(&cfg.without_secret_refs()))
            .transpose()
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        tx.execute(
            "INSERT INTO threads (id, workspace_id, workspace, provider, executable_path, server_url, instance_id, instance_display_name, instance_accent_color, instance_config_snapshot, permission_mode, model_id, reasoning_effort, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                thread.id,
                thread.workspace_id,
                thread.workspace.to_str().ok_or(RuntimeError::Core(crate::error::RuntimeCoreError::InvalidPath))?,
                thread.provider.provider,
                thread
                    .provider
                    .executable_path
                    .as_deref()
                    .map(|path| path.to_str().ok_or(RuntimeError::Core(crate::error::RuntimeCoreError::InvalidPath)))
                    .transpose()?,
                thread.provider.server_url,
                thread.instance_id,
                thread.instance_display_name,
                thread.instance_accent_color.map(ProviderAccentColor::as_str),
                sanitized_snapshot,
                thread.permission_mode.as_str(),
                thread.model_id,
                thread.reasoning_effort,
                now_ms,
                thread.updated_at,
            ],
        )?;
        tx.commit()?;
        self.write_tx_count += 1;
        Ok(())
    }

    /// Lists all active (non-archived) threads ordered pinned-first (most recently pinned first), then by recency.
    pub fn list_threads(&self) -> Result<Vec<Thread>, RuntimeError> {
        let mut statement = self.connection.prepare(&format!(
            "{THREAD_SELECT}
             WHERE t.archived_at IS NULL
             ORDER BY (t.pinned_at IS NOT NULL) DESC, t.pinned_at DESC, t.updated_at DESC, t.rowid DESC"
        ))?;
        Ok(statement
            .query_map([], read_thread)?
            .collect::<Result<_, _>>()?)
    }

    /// Loads a single persisted thread by identifier.
    pub fn thread(&self, id: Uuid) -> Result<Thread, RuntimeError> {
        let sql = format!("{THREAD_SELECT} WHERE t.id = ?");
        self.connection
            .query_row(&sql, [id], read_thread)
            .optional()?
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ))
    }

    /// Reads the persisted monotonic sequence number for a thread.
    pub fn thread_seq(&self, id: Uuid) -> Result<i64, RuntimeError> {
        self.connection
            .query_row("SELECT seq FROM threads WHERE id = ?", [id], |row| {
                row.get(0)
            })
            .optional()?
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::ThreadNotFound,
            ))
    }

    /// Loads the latest persisted thread-level execution plan, if any.
    pub fn thread_plan(&self, thread_id: Uuid) -> Result<Option<ExecutionPlan>, RuntimeError> {
        self.connection
            .query_row(
                "SELECT explanation, steps_json, updated_at FROM thread_plans WHERE thread_id = ?",
                [thread_id],
                |row| {
                    let explanation: Option<String> = row.get(0)?;
                    let steps_json: String = row.get(1)?;
                    let updated_at: i64 = row.get(2)?;
                    let steps: Vec<PlanStep> = serde_json::from_str(&steps_json)
                        .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
                    Ok(ExecutionPlan {
                        explanation,
                        steps,
                        updated_at,
                    })
                },
            )
            .optional()
            .map_err(Into::into)
    }

    /// Loads a thread, its execution plan, and every persisted turn/item in chronological order
    /// without applying UI snapshot pagination or 4 KiB preview truncation.
    pub fn load_full_thread_for_export(
        &self,
        thread_id: Uuid,
    ) -> Result<FullThreadExportRecord, RuntimeError> {
        let thread = self.thread(thread_id)?;
        let plan = self.thread_plan(thread_id)?;

        let mut item_stmt = self.connection.prepare(
            "SELECT turn_id, payload_json
             FROM turn_items
             WHERE thread_id = ?
             ORDER BY turn_id, ordinal ASC",
        )?;
        let mut items_by_turn: HashMap<Uuid, Vec<TurnItem>> = HashMap::new();
        let item_rows = item_stmt.query_map([thread_id], |row| {
            let turn_id: Uuid = row.get(0)?;
            let payload_json: String = row.get(1)?;
            let item: TurnItem = serde_json::from_str(&payload_json)
                .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
            Ok((turn_id, item))
        })?;
        for row in item_rows {
            let (turn_id, item) = row?;
            items_by_turn.entry(turn_id).or_default().push(item);
        }

        let mut turn_stmt = self.connection.prepare(&format!(
            "SELECT {TURN_COLUMNS}
             FROM turns
             WHERE thread_id = ?
             ORDER BY rowid ASC"
        ))?;
        let raw_turns = turn_stmt
            .query_map([thread_id], read_turn)?
            .collect::<Result<Vec<_>, _>>()?;
        let turns = raw_turns
            .into_iter()
            .map(|mut turn| {
                let items = items_by_turn.remove(&turn.id).unwrap_or_default();
                hydrate_turn_items(&mut turn, items);
                turn
            })
            .collect();

        Ok(FullThreadExportRecord {
            thread,
            plan,
            turns,
        })
    }

    /// Reads an individual persisted turn by thread and turn identifiers.
    pub fn turn(&self, thread_id: Uuid, turn_id: Uuid) -> Result<Option<Turn>, RuntimeError> {
        let sql = format!("SELECT {TURN_COLUMNS} FROM turns WHERE thread_id = ? AND id = ?");
        Ok(self
            .connection
            .query_row(&sql, params![thread_id, turn_id], read_turn)
            .optional()?)
    }

    /// Loads the full retained payload of one persisted reasoning or tool item for on-demand expansion.
    pub fn get_turn_item_detail(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        item_id: &str,
    ) -> Result<Option<TurnItemDetail>, RuntimeError> {
        let payload_json: Option<String> = self
            .connection
            .query_row(
                "SELECT payload_json FROM turn_items WHERE thread_id = ? AND turn_id = ? AND item_id = ?",
                params![thread_id, turn_id, item_id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(json) = payload_json else {
            return Ok(None);
        };
        let item: TurnItem = serde_json::from_str(&json).map_err(|_| {
            rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                "invalid turn_item json".into(),
            )
        })?;
        Ok(extract_item_detail(&item))
    }

    /// Binds a provider's native session identifier to a thread, rejecting conflicting rebinds.
    pub fn bind_session(&self, thread_id: Uuid, native_session: &str) -> Result<(), RuntimeError> {
        let count = self.connection.execute(
            "UPDATE threads SET native_session = ? WHERE id = ? AND (native_session IS NULL OR native_session = ?)",
            params![native_session, thread_id, native_session],
        )?;
        if count == 0 {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::UnexpectedSession,
            ));
        }
        Ok(())
    }

    /// Inserts a newly started or queued turn row, updates unlocked auto-title and FTS5 index, and advances `seq`.
    pub fn insert_turn(
        &mut self,
        thread_id: Uuid,
        turn: &Turn,
        seq: i64,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let tx = self.connection.transaction()?;
        let attachments_json = (!turn.attachments.is_empty())
            .then(|| serde_json::to_string(&turn.attachments))
            .transpose()
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        let references_json = (!turn.references.is_empty())
            .then(|| serde_json::to_string(&turn.references))
            .transpose()
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        tx.execute(
            "INSERT INTO turns (thread_id, id, prompt, status, permission_mode, attachments_json, references_json, started_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                thread_id,
                turn.id,
                turn.prompt,
                turn.status.as_str(),
                turn.permission_mode.as_str(),
                attachments_json,
                references_json,
                turn.started_at,
            ],
        )?;
        let auto_title = if turn.prompt.trim().is_empty() {
            turn.attachments
                .first()
                .map(|attachment| derive_auto_title(&attachment.file_name))
                .unwrap_or_default()
        } else {
            derive_auto_title(&turn.prompt)
        };
        if !auto_title.is_empty() {
            let auto_titled = tx.execute(
                "UPDATE threads SET title = ? WHERE id = ? AND title_locked = 0 AND title IS NULL",
                params![&auto_title, thread_id],
            )?;
            if auto_titled > 0 {
                upsert_title_index(&tx, thread_id, Some(&auto_title))?;
            }
        }
        upsert_turn_doc_index(&tx, thread_id, turn.id, DOC_KIND_PROMPT, &turn.prompt)?;
        advance_thread_seq(&tx, thread_id, seq, now_ms)?;
        tx.commit()?;
        self.write_tx_count += 1;
        Ok(())
    }

    /// Atomically persists a turn checkpoint (response, status, failure, dirty items, optional plan, and seq).
    pub fn persist_turn_checkpoint(
        &mut self,
        thread_id: Uuid,
        checkpoint: &TurnCheckpoint<'_>,
        seq: i64,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let tx = self.connection.transaction()?;
        let failure_json = checkpoint
            .failure
            .map(serde_json::to_string)
            .transpose()
            .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
        tx.execute(
            "UPDATE turns
             SET response = ?, status = ?, error = ?, failure_json = ?, completed_at = ?
             WHERE thread_id = ? AND id = ?",
            params![
                checkpoint.response,
                checkpoint.status.as_str(),
                checkpoint.error,
                failure_json,
                checkpoint.completed_at,
                thread_id,
                checkpoint.turn_id,
            ],
        )?;

        if !checkpoint.items.is_empty() {
            let mut stmt = tx.prepare(
                "INSERT INTO turn_items (thread_id, turn_id, item_id, ordinal, kind, status, payload_json, created_at, completed_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(thread_id, turn_id, item_id) DO UPDATE SET
                     ordinal = excluded.ordinal,
                     kind = excluded.kind,
                     status = excluded.status,
                     payload_json = excluded.payload_json,
                     created_at = excluded.created_at,
                     completed_at = excluded.completed_at",
            )?;
            for (ordinal, item) in checkpoint.items {
                let payload_json = serde_json::to_string(item)
                    .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
                stmt.execute(params![
                    thread_id,
                    checkpoint.turn_id,
                    item.id(),
                    ordinal,
                    item.kind_str(),
                    item.status_str(),
                    payload_json,
                    item.created_at(),
                    item.completed_at(),
                ])?;
            }
        }

        if let Some(plan) = checkpoint.plan {
            let steps_json = serde_json::to_string(&plan.steps)
                .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
            tx.execute(
                "INSERT INTO thread_plans (thread_id, explanation, steps_json, updated_at)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(thread_id) DO UPDATE SET
                     explanation = excluded.explanation,
                     steps_json = excluded.steps_json,
                     updated_at = excluded.updated_at",
                params![thread_id, plan.explanation, steps_json, plan.updated_at],
            )?;
        }

        let assistant_text = extract_assistant_text_for_turn(
            &tx,
            thread_id,
            checkpoint.turn_id,
            checkpoint.response,
        )?;
        upsert_turn_doc_index(
            &tx,
            thread_id,
            checkpoint.turn_id,
            DOC_KIND_ASSISTANT,
            &assistant_text,
        )?;
        advance_thread_seq(&tx, thread_id, seq, now_ms)?;
        tx.commit()?;
        self.write_tx_count += 1;
        Ok(())
    }

    /// Advances a thread's persisted `seq` and recency timestamps without modifying turn rows.
    pub fn persist_seq_only(
        &mut self,
        thread_id: Uuid,
        seq: i64,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let tx = self.connection.transaction()?;
        advance_thread_seq(&tx, thread_id, seq, now_ms)?;
        tx.commit()?;
        self.write_tx_count += 1;
        Ok(())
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
fn advance_thread_seq(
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

/// Upserts a canonical workspace inside an open transaction while enforcing `MAX_WORKSPACES`.
fn upsert_workspace_in_tx(
    tx: &Transaction<'_>,
    canonical: &CanonicalWorkspace,
    now_ms: i64,
) -> Result<StoredWorkspace, RuntimeError> {
    let existing: Option<Uuid> = tx
        .query_row(
            "SELECT id FROM workspaces WHERE identity_key = ?",
            [&canonical.identity_key],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        tx.execute(
            "UPDATE workspaces SET path = ?, name = ?, last_opened_at = ? WHERE id = ?",
            params![&canonical.path_str, &canonical.name, now_ms, id],
        )?;
        return Ok(StoredWorkspace {
            id,
            path: canonical.path.clone(),
            name: canonical.name.clone(),
            last_opened_at: now_ms,
        });
    }

    let count: i64 = tx.query_row("SELECT COUNT(*) FROM workspaces", [], |row| row.get(0))?;
    if count as usize >= MAX_WORKSPACES {
        // Evict the oldest empty workspace to keep storage bounded without discarding user thread history.
        let evict_id: Option<Uuid> = tx
            .query_row(
                "SELECT w.id FROM workspaces w
                 WHERE NOT EXISTS (SELECT 1 FROM threads t WHERE t.workspace_id = w.id)
                 ORDER BY w.last_opened_at ASC, w.rowid ASC
                 LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let Some(id_to_evict) = evict_id else {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::WorkspaceLimitReached,
            ));
        };
        tx.execute("DELETE FROM workspaces WHERE id = ?", [id_to_evict])?;
    }

    let id = Uuid::new_v4();
    tx.execute(
        "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at) VALUES (?, ?, ?, ?, ?)",
        params![
            id,
            &canonical.path_str,
            &canonical.identity_key,
            &canonical.name,
            now_ms,
        ],
    )?;
    Ok(StoredWorkspace {
        id,
        path: canonical.path.clone(),
        name: canonical.name.clone(),
        last_opened_at: now_ms,
    })
}

/// Maps a `workspaces` table row into an internal `StoredWorkspace`.
fn read_workspace(row: &Row<'_>) -> rusqlite::Result<StoredWorkspace> {
    Ok(StoredWorkspace {
        id: row.get("id")?,
        path: row.get::<_, String>("path")?.into(),
        name: row.get("name")?,
        last_opened_at: row.get("last_opened_at")?,
    })
}

/// Maps a `threads` query row into the public `Thread` model.
pub(super) fn read_thread(row: &Row<'_>) -> rusqlite::Result<Thread> {
    let permission_raw: String = row.get("permission_mode")?;
    let permission_mode =
        PermissionMode::parse(&permission_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let provider_id: String = row.get("provider")?;
    let instance_id = row
        .get::<_, Option<String>>("instance_id")?
        .filter(|id| !id.trim().is_empty())
        .unwrap_or_else(|| provider_id.clone());
    let instance_accent_color = row
        .get::<_, Option<String>>("instance_accent_color")?
        .as_deref()
        .and_then(ProviderAccentColor::parse);
    let driver_config = row
        .get::<_, Option<String>>("instance_config_snapshot")?
        .and_then(|json| serde_json::from_str::<ProviderDriverConfig>(&json).ok());
    Ok(Thread {
        id: row.get("id")?,
        workspace_id: row.get("workspace_id")?,
        workspace: row.get::<_, String>("workspace")?.into(),
        provider: ProviderSettings {
            provider: provider_id,
            instance_id: Some(instance_id.clone()),
            executable_path: row
                .get::<_, Option<String>>("executable_path")?
                .map(Into::into),
            server_url: row.get("server_url")?,
            driver_config,
            runtime: ResolvedRuntimeContext::default(),
        },
        instance_id,
        instance_display_name: row.get("instance_display_name")?,
        instance_accent_color,
        instance_deleted: false,
        title: row.get("title")?,
        title_locked: row.get::<_, i64>("title_locked")? != 0,
        native_session: row.get("native_session")?,
        permission_mode,
        model_id: row.get("model_id")?,
        reasoning_effort: row.get("reasoning_effort")?,
        pinned_at: row.get("pinned_at")?,
        archived_at: row.get("archived_at")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

/// Maps a `turns` query row into the public `Turn` model (without hydrating `items`).
pub(super) fn read_turn(row: &Row<'_>) -> rusqlite::Result<Turn> {
    // Status and permission values persist as strings; parse failures surface as column type errors so the contract crate never depends on rusqlite.
    let status = row.get::<_, String>("status")?;
    let permission_raw = row.get::<_, String>("permission_mode")?;
    let permission_mode =
        PermissionMode::parse(&permission_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
    let attachments_json: Option<String> = row.get("attachments_json")?;
    let attachments = attachments_json
        .map(|json| {
            serde_json::from_str::<Vec<TurnAttachmentMeta>>(&json)
                .map_err(|_| rusqlite::types::FromSqlError::InvalidType)
        })
        .transpose()?
        .unwrap_or_default();
    let references_json: Option<String> = row.get("references_json")?;
    let references = references_json
        .map(|json| {
            serde_json::from_str::<Vec<WorkspaceReference>>(&json)
                .map_err(|_| rusqlite::types::FromSqlError::InvalidType)
        })
        .transpose()?
        .unwrap_or_default();
    let failure_json: Option<String> = row.get("failure_json")?;
    let failure = failure_json
        .map(|json| {
            serde_json::from_str::<FailureDetail>(&json)
                .map_err(|_| rusqlite::types::FromSqlError::InvalidType)
        })
        .transpose()?;
    Ok(Turn {
        id: row.get("id")?,
        prompt: row.get("prompt")?,
        response: row.get("response")?,
        status: TurnStatus::parse(&status).ok_or(rusqlite::types::FromSqlError::InvalidType)?,
        permission_mode,
        attachments,
        references,
        queue: None,
        error: row.get("error")?,
        items: Vec::new(),
        failure,
        started_at: row.get("started_at")?,
        completed_at: row.get("completed_at")?,
    })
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
