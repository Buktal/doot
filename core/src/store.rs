//! Owns the SQLite session store, process file lock, and ordered schema migrations.
//! Databases created by newer Doot versions are rejected before any schema write occurs.

use std::{
    collections::HashMap,
    fs::{File, OpenOptions},
    path::{Path, PathBuf},
};

use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use super::{
    RuntimeError,
    model::{
        ExecutionPlan, FailureDetail, InteractionRequest, PlanStep, ProviderSettings,
        ReconciledTurn, Thread, ThreadSnapshot, ToolCallStatus, Turn, TurnItem, TurnItemDetail,
        TurnStatus,
    },
    search_index::{
        DOC_KIND_ASSISTANT, DOC_KIND_PROMPT, extract_assistant_text_for_turn, upsert_title_index,
        upsert_turn_doc_index,
    },
    store_threads::{derive_auto_title, ensure_incremental_auto_vacuum, migrate_to_v4},
    turn_items::{
        extract_item_detail, legacy_text_item_id, project_item_for_snapshot,
        synthesize_legacy_failure_detail,
    },
    workspace::{CanonicalWorkspace, identity_key_for_stored_path, now_epoch_millis},
};

/// Controlled interruption reason recorded when an executing turn is reconciled on startup.
pub const INTERRUPTED_BY_RESTART_REASON: &str = "Doot 重启前的轮次未结束";

/// Controlled interruption reason recorded when a `starting` turn (never accepted by provider) is reconciled on startup.
pub const INTERRUPTED_UNSTARTED_BY_RESTART_REASON: &str = "Doot 重启前尚未送达 Provider";

/// Controlled interruption reason recorded when an executing turn is stopped during explicit exit.
pub const INTERRUPTED_BY_EXIT_REASON: &str = "Doot 退出时已停止本轮";

/// Controlled interruption reason recorded when a `starting` turn is stopped during explicit exit.
pub const INTERRUPTED_UNSTARTED_BY_EXIT_REASON: &str = "Doot 退出时该消息尚未送达 Provider";

/// Current SQLite schema version supported by this runtime build.
pub(crate) const CURRENT_SCHEMA_VERSION: i64 = 4;

/// Maximum number of local workspaces persisted in `agent.sqlite3`.
/// Exceeding the cap evicts the oldest workspace with zero threads, or rejects when all workspaces hold threads.
pub(crate) const MAX_WORKSPACES: usize = 200;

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

/// Describes one forward schema migration step targeting `target_version`.
/// Migrations run sequentially inside the opening transaction and advance `user_version`.
struct Migration {
    target_version: i64,
    apply: fn(&Transaction<'_>) -> Result<(), rusqlite::Error>,
}

const MIGRATIONS: &[Migration] = &[
    Migration {
        target_version: 1,
        apply: migrate_to_v1,
    },
    Migration {
        target_version: 2,
        apply: migrate_to_v2,
    },
    Migration {
        target_version: 3,
        apply: migrate_to_v3,
    },
    Migration {
        target_version: 4,
        apply: migrate_to_v4,
    },
];

/// Persists workspaces, threads, turns, turn items, and execution plans behind an exclusive file lock.
/// Owned exclusively by the runtime so no other process or module writes `agent.sqlite3`.
pub(super) struct Store {
    pub(crate) connection: Connection,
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
            return Err(RuntimeError::UnsupportedDatabaseVersion);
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

    /// Increments the committed write transaction counter from sibling store modules.
    pub(crate) fn record_write_tx(&mut self) {
        self.write_tx_count += 1;
    }

    /// Returns the number of committed runtime write transactions since this store was opened.
    #[cfg(test)]
    pub fn write_tx_count(&self) -> usize {
        self.write_tx_count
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
            return Err(RuntimeError::WorkspaceNotFound);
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
            return Err(RuntimeError::WorkspaceHasThreads);
        }
        let removed = tx.execute("DELETE FROM workspaces WHERE id = ?", [workspace_id])?;
        if removed == 0 {
            return Err(RuntimeError::WorkspaceNotFound);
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
        tx.execute(
            "INSERT INTO threads (id, workspace_id, workspace, provider, executable_path, server_url, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                thread.id,
                thread.workspace_id,
                thread.workspace.to_str().ok_or(RuntimeError::InvalidPath)?,
                thread.provider.provider,
                thread
                    .provider
                    .executable_path
                    .as_deref()
                    .map(|path| path.to_str().ok_or(RuntimeError::InvalidPath))
                    .transpose()?,
                thread.provider.server_url,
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
            .ok_or(RuntimeError::ThreadNotFound)
    }

    /// Reads the persisted monotonic sequence number for a thread.
    pub fn thread_seq(&self, id: Uuid) -> Result<i64, RuntimeError> {
        self.connection
            .query_row("SELECT seq FROM threads WHERE id = ?", [id], |row| {
                row.get(0)
            })
            .optional()?
            .ok_or(RuntimeError::ThreadNotFound)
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

    /// Builds a lightweight snapshot of a thread, projecting completed tool/reasoning items to `<= 4 KiB` previews.
    pub fn snapshot(
        &self,
        id: Uuid,
        requests: Vec<InteractionRequest>,
    ) -> Result<ThreadSnapshot, RuntimeError> {
        let thread = self.thread(id)?;
        let seq = self.thread_seq(id)?;
        let plan = self.thread_plan(id)?;

        let mut item_stmt = self.connection.prepare(
            "SELECT turn_id, payload_json FROM turn_items WHERE thread_id = ? ORDER BY turn_id, ordinal ASC",
        )?;
        let mut items_by_turn: HashMap<Uuid, Vec<TurnItem>> = HashMap::new();
        let item_rows = item_stmt.query_map([id], |row| {
            let turn_id: Uuid = row.get(0)?;
            let payload_json: String = row.get(1)?;
            let item: TurnItem = serde_json::from_str(&payload_json)
                .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
            Ok((turn_id, item))
        })?;
        for row in item_rows {
            let (turn_id, item) = row?;
            items_by_turn
                .entry(turn_id)
                .or_default()
                .push(project_item_for_snapshot(&item, false));
        }

        let mut statement = self.connection.prepare(
            "SELECT id, prompt, response, status, error, started_at, completed_at, failure_json
             FROM turns WHERE thread_id = ? ORDER BY rowid",
        )?;
        let raw_turns = statement
            .query_map([id], read_turn)?
            .collect::<Result<Vec<_>, _>>()?;
        let turns = raw_turns
            .into_iter()
            .map(|mut turn| {
                let mut items = items_by_turn.remove(&turn.id).unwrap_or_default();
                if items.is_empty() && !turn.response.is_empty() {
                    items.push(TurnItem::AssistantText {
                        id: legacy_text_item_id(turn.id),
                        text: turn.response.clone(),
                        created_at: turn.started_at,
                    });
                }
                if turn.status == TurnStatus::Failed
                    && turn.failure.is_none()
                    && let Some(error_text) = turn.error.as_deref()
                {
                    turn.failure = Some(synthesize_legacy_failure_detail(turn.id, error_text));
                }
                turn.items = items;
                turn
            })
            .collect();

        Ok(ThreadSnapshot {
            thread,
            seq,
            turns,
            requests,
            plan,
        })
    }

    /// Reads an individual persisted turn by thread and turn identifiers.
    pub fn turn(&self, thread_id: Uuid, turn_id: Uuid) -> Result<Option<Turn>, RuntimeError> {
        Ok(self
            .connection
            .query_row(
                "SELECT id, prompt, response, status, error, started_at, completed_at, failure_json
                 FROM turns WHERE thread_id = ? AND id = ?",
                params![thread_id, turn_id],
                read_turn,
            )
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
            return Err(RuntimeError::UnexpectedSession);
        }
        Ok(())
    }

    /// Inserts a newly started turn row, updates unlocked auto-title and FTS5 index, and advances `seq`.
    pub fn insert_turn(
        &mut self,
        thread_id: Uuid,
        turn: &Turn,
        seq: i64,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let tx = self.connection.transaction()?;
        tx.execute(
            "INSERT INTO turns (thread_id, id, prompt, status, started_at) VALUES (?, ?, ?, ?, ?)",
            params![
                thread_id,
                turn.id,
                turn.prompt,
                turn.status.as_str(),
                turn.started_at,
            ],
        )?;
        let auto_title = derive_auto_title(&turn.prompt);
        let auto_titled = tx.execute(
            "UPDATE threads SET title = ? WHERE id = ? AND title_locked = 0 AND title IS NULL",
            params![&auto_title, thread_id],
        )?;
        if auto_titled > 0 {
            upsert_title_index(&tx, thread_id, Some(&auto_title))?;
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

        let assistant_text =
            extract_assistant_text_for_turn(&tx, thread_id, checkpoint.turn_id, checkpoint.response)?;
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
pub(crate) fn advance_thread_seq_preserving_recency(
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
            return Err(RuntimeError::WorkspaceLimitReached);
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

pub(crate) const THREAD_SELECT: &str =
    "SELECT t.id, t.workspace_id, t.workspace, t.provider, t.executable_path, t.native_session,
         t.server_url, t.title_locked, t.pinned_at, t.archived_at, t.created_at, t.updated_at,
         COALESCE(
             t.title,
             (SELECT substr(prompt, 1, 80) FROM turns WHERE thread_id = t.id ORDER BY rowid LIMIT 1)
         ) AS title
      FROM threads t";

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
pub(crate) fn read_thread(row: &Row<'_>) -> rusqlite::Result<Thread> {
    Ok(Thread {
        id: row.get("id")?,
        workspace_id: row.get("workspace_id")?,
        workspace: row.get::<_, String>("workspace")?.into(),
        provider: ProviderSettings {
            provider: row.get("provider")?,
            executable_path: row
                .get::<_, Option<String>>("executable_path")?
                .map(Into::into),
            server_url: row.get("server_url")?,
        },
        title: row.get("title")?,
        title_locked: row.get::<_, i64>("title_locked")? != 0,
        native_session: row.get("native_session")?,
        pinned_at: row.get("pinned_at")?,
        archived_at: row.get("archived_at")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

/// Maps a `turns` query row into the public `Turn` model (without hydrating `items`).
pub(crate) fn read_turn(row: &Row<'_>) -> rusqlite::Result<Turn> {
    // Status values persist as strings; parse failures surface as column type errors so the contract crate never depends on rusqlite.
    let status = row.get::<_, String>("status")?;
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
        std::fs::TryLockError::WouldBlock => RuntimeError::DatabaseInUse,
        std::fs::TryLockError::Error(error) => RuntimeError::Io(error),
    })?;
    Ok(lock)
}

/// Reads SQLite's `PRAGMA user_version` without starting a write transaction.
fn read_schema_version(connection: &Connection) -> Result<i64, rusqlite::Error> {
    connection.pragma_query_value(None, "user_version", |row| row.get(0))
}

/// Runs every pending migration in strict version order inside the caller's transaction.
fn apply_migrations(tx: &Transaction<'_>, initial_version: i64) -> Result<(), RuntimeError> {
    let mut version = initial_version;
    for migration in MIGRATIONS {
        if migration.target_version <= version {
            continue;
        }
        // Enforce strict continuity even in release builds so a broken migration table cannot leave a half-migrated DB.
        if migration.target_version != version + 1 {
            return Err(RuntimeError::UnsupportedDatabaseVersion);
        }
        (migration.apply)(tx)?;
        tx.pragma_update(None, "user_version", migration.target_version)?;
        version = migration.target_version;
    }
    if version != CURRENT_SCHEMA_VERSION {
        return Err(RuntimeError::UnsupportedDatabaseVersion);
    }
    Ok(())
}

/// Creates the baseline schema for new databases and upgrades legacy v0 databases to v1.
fn migrate_to_v1(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS threads (
             id BLOB PRIMARY KEY NOT NULL,
             workspace TEXT NOT NULL,
             provider TEXT NOT NULL,
             executable_path TEXT,
             native_session TEXT,
             seq INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS turns (
             thread_id BLOB NOT NULL REFERENCES threads(id),
             id BLOB NOT NULL,
             prompt TEXT NOT NULL,
             response TEXT NOT NULL DEFAULT '',
             status TEXT NOT NULL,
             error TEXT,
             PRIMARY KEY (thread_id, id)
         );
         ALTER TABLE threads ADD COLUMN server_url TEXT;",
    )
}

/// Adds the `workspaces` table, thread timestamps, and backfills existing local threads into deduplicated workspaces.
fn migrate_to_v2(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(
        "CREATE TABLE workspaces (
             id BLOB PRIMARY KEY NOT NULL,
             path TEXT NOT NULL,
             identity_key TEXT NOT NULL UNIQUE,
             name TEXT NOT NULL,
             last_opened_at INTEGER NOT NULL
         );
         ALTER TABLE threads ADD COLUMN workspace_id BLOB REFERENCES workspaces(id);
         ALTER TABLE threads ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
         ALTER TABLE threads ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
         CREATE INDEX idx_threads_workspace_id ON threads(workspace_id);",
    )?;

    let mut statement = tx
        .prepare("SELECT id, workspace FROM threads WHERE server_url IS NULL ORDER BY rowid ASC")?;
    let rows: Vec<(Uuid, String)> = statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    drop(statement);

    let now_ms = now_epoch_millis();
    let mut registered_by_key: HashMap<String, (Uuid, String)> = HashMap::new();
    for (index, (thread_id, raw_workspace)) in rows.into_iter().enumerate() {
        let (canonical_path, identity_key, name) = identity_key_for_stored_path(&raw_workspace);
        let timestamp = now_ms.saturating_add(index as i64);
        let (workspace_id, stored_path) = match registered_by_key.get(&identity_key) {
            Some(existing) => existing.clone(),
            None => {
                let workspace_id = Uuid::new_v4();
                tx.execute(
                    "INSERT INTO workspaces (id, path, identity_key, name, last_opened_at) VALUES (?, ?, ?, ?, ?)",
                    params![workspace_id, &canonical_path, &identity_key, &name, timestamp],
                )?;
                registered_by_key.insert(identity_key, (workspace_id, canonical_path.clone()));
                (workspace_id, canonical_path)
            }
        };
        tx.execute(
            "UPDATE workspaces SET last_opened_at = ? WHERE id = ?",
            params![timestamp, workspace_id],
        )?;
        tx.execute(
            "UPDATE threads SET workspace_id = ?, workspace = ?, created_at = ?, updated_at = ? WHERE id = ?",
            params![workspace_id, &stored_path, timestamp, timestamp, thread_id],
        )?;
    }
    Ok(())
}

/// Adds `turn_items`, `thread_plans`, turn timing/failure columns, and backfills M1 plain-text responses as items.
fn migrate_to_v3(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(
        "ALTER TABLE turns ADD COLUMN started_at INTEGER NOT NULL DEFAULT 0;
         ALTER TABLE turns ADD COLUMN completed_at INTEGER;
         ALTER TABLE turns ADD COLUMN failure_json TEXT;
         CREATE TABLE turn_items (
             thread_id BLOB NOT NULL,
             turn_id BLOB NOT NULL,
             item_id TEXT NOT NULL,
             ordinal INTEGER NOT NULL,
             kind TEXT NOT NULL,
             status TEXT,
             payload_json TEXT NOT NULL,
             created_at INTEGER NOT NULL DEFAULT 0,
             completed_at INTEGER,
             PRIMARY KEY (thread_id, turn_id, item_id),
             FOREIGN KEY (thread_id, turn_id) REFERENCES turns(thread_id, id) ON DELETE CASCADE
         );
         CREATE INDEX idx_turn_items_turn_ordinal ON turn_items(thread_id, turn_id, ordinal);
         CREATE TABLE thread_plans (
             thread_id BLOB PRIMARY KEY NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
             explanation TEXT,
             steps_json TEXT NOT NULL,
             updated_at INTEGER NOT NULL
         );",
    )?;

    // Backfill legacy M1 turns with non-empty text responses into `turn_items` without altering `turns.response`.
    let mut statement = tx.prepare(
        "SELECT thread_id, id, response FROM turns WHERE response != '' ORDER BY rowid ASC",
    )?;
    let rows: Vec<(Uuid, Uuid, String)> = statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect::<Result<_, _>>()?;
    drop(statement);

    if !rows.is_empty() {
        let mut insert_stmt = tx.prepare(
            "INSERT OR IGNORE INTO turn_items (thread_id, turn_id, item_id, ordinal, kind, status, payload_json, created_at, completed_at)
             VALUES (?, ?, ?, 0, 'assistant_text', NULL, ?, 0, NULL)",
        )?;
        for (thread_id, turn_id, response) in rows {
            let item_id = legacy_text_item_id(turn_id);
            let item = TurnItem::AssistantText {
                id: item_id.clone(),
                text: response,
                created_at: 0,
            };
            let payload_json = serde_json::to_string(&item)
                .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
            insert_stmt.execute(params![thread_id, turn_id, item_id, payload_json])?;
        }
    }
    Ok(())
}

/// Marks unfinished turns and any in-flight tool/reasoning items from a prior process as interrupted,
/// advances affected thread sequences, and returns every reconciled turn for desktop confirmation.
fn reconcile_interrupted_turns(
    tx: &Transaction<'_>,
) -> Result<Vec<ReconciledTurn>, rusqlite::Error> {
    let mut statement = tx.prepare(
        "SELECT turns.thread_id, turns.id, turns.status, threads.native_session
         FROM turns
         JOIN threads ON threads.id = turns.thread_id
         WHERE turns.status IN ('starting', 'running', 'stopping')
         ORDER BY turns.rowid ASC",
    )?;
    let reconciled = statement
        .query_map([], |row| {
            let status_raw: String = row.get(2)?;
            let previous_status =
                TurnStatus::parse(&status_raw).ok_or(rusqlite::types::FromSqlError::InvalidType)?;
            let native_session: Option<String> = row.get(3)?;
            Ok(ReconciledTurn {
                thread_id: row.get(0)?,
                turn_id: row.get(1)?,
                previous_status,
                has_native_session: native_session
                    .as_deref()
                    .is_some_and(|session| !session.trim().is_empty()),
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);

    if reconciled.is_empty() {
        return Ok(reconciled);
    }

    let now_ms = now_epoch_millis();

    // Settle any running tool calls or open reasoning items belonging to reconciled turns.
    let mut item_stmt = tx.prepare(
        "SELECT ti.thread_id, ti.turn_id, ti.item_id, ti.payload_json
         FROM turn_items ti
         JOIN turns t ON t.thread_id = ti.thread_id AND t.id = ti.turn_id
         WHERE t.status IN ('starting', 'running', 'stopping')
           AND ((ti.kind = 'tool_call' AND ti.status = 'running') OR (ti.kind = 'reasoning' AND ti.completed_at IS NULL))",
    )?;
    let open_items: Vec<(Uuid, Uuid, String, String)> = item_stmt
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<Result<_, _>>()?;
    drop(item_stmt);

    if !open_items.is_empty() {
        let mut update_item = tx.prepare(
            "UPDATE turn_items SET status = ?, payload_json = ?, completed_at = ?
             WHERE thread_id = ? AND turn_id = ? AND item_id = ?",
        )?;
        for (thread_id, turn_id, item_id, payload_json) in open_items {
            if let Ok(mut item) = serde_json::from_str::<TurnItem>(&payload_json) {
                match &mut item {
                    TurnItem::ToolCall {
                        status,
                        completed_at,
                        ..
                    } => {
                        *status = ToolCallStatus::Interrupted;
                        *completed_at = Some(now_ms);
                    }
                    TurnItem::Reasoning { completed_at, .. } => {
                        *completed_at = Some(now_ms);
                    }
                    _ => {}
                }
                let updated_json = serde_json::to_string(&item)
                    .map_err(|err| rusqlite::Error::ToSqlConversionFailure(Box::new(err)))?;
                update_item.execute(params![
                    item.status_str(),
                    updated_json,
                    item.completed_at(),
                    thread_id,
                    turn_id,
                    item_id,
                ])?;
            }
        }
    }

    tx.execute(
        "UPDATE threads SET seq = seq + 1 WHERE id IN (
             SELECT DISTINCT thread_id FROM turns WHERE status IN ('starting', 'running', 'stopping')
         )",
        [],
    )?;
    tx.execute(
        "UPDATE turns
         SET status = 'interrupted',
             error = CASE WHEN status = 'starting' THEN ? ELSE ? END,
             completed_at = COALESCE(completed_at, ?)
         WHERE status IN ('starting', 'running', 'stopping')",
        params![
            INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
            INTERRUPTED_BY_RESTART_REASON,
            now_ms,
        ],
    )?;
    Ok(reconciled)
}

#[cfg(test)]
#[path = "store_tests.rs"]
mod tests;
