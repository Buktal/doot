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
        InteractionRequest, ProviderSettings, ReconciledTurn, Thread, ThreadChange, ThreadSnapshot,
        Turn, TurnStatus,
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
pub(crate) const CURRENT_SCHEMA_VERSION: i64 = 2;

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
];

/// Persists workspaces, threads, turns, and native session bindings behind an exclusive file lock.
/// Owned exclusively by the runtime so no other process or module writes `agent.sqlite3`.
pub(super) struct Store {
    connection: Connection,
    _lock: File,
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
        let tx = connection.transaction()?;
        apply_migrations(&tx, version)?;
        let reconciled = reconcile_interrupted_turns(&tx)?;
        tx.commit()?;
        Ok((
            Self {
                connection,
                _lock: lock,
            },
            reconciled,
        ))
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
        Ok(())
    }

    /// Lists all persisted threads ordered by most recently updated first.
    pub fn list_threads(&self) -> Result<Vec<Thread>, RuntimeError> {
        let mut statement = self.connection.prepare(&format!(
            "{THREAD_SELECT} ORDER BY t.updated_at DESC, t.rowid DESC"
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

    /// Builds a consistent snapshot of a thread, its sequence number, turns, and pending interactions.
    pub fn snapshot(
        &self,
        id: Uuid,
        requests: Vec<InteractionRequest>,
    ) -> Result<ThreadSnapshot, RuntimeError> {
        let thread = self.thread(id)?;
        let seq =
            self.connection
                .query_row("SELECT seq FROM threads WHERE id = ?", [id], |row| {
                    row.get(0)
                })?;
        let mut statement = self.connection.prepare(
            "SELECT id, prompt, response, status, error FROM turns WHERE thread_id = ? ORDER BY rowid",
        )?;
        let turns = statement
            .query_map([id], read_turn)?
            .collect::<Result<_, _>>()?;
        Ok(ThreadSnapshot {
            thread,
            seq,
            turns,
            requests,
        })
    }

    /// Reads an individual persisted turn by thread and turn identifiers.
    pub fn turn(&self, thread_id: Uuid, turn_id: Uuid) -> Result<Option<Turn>, RuntimeError> {
        Ok(self.connection.query_row(
            "SELECT id, prompt, response, status, error FROM turns WHERE thread_id = ? AND id = ?",
            params![thread_id, turn_id],
            read_turn,
        ).optional()?)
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

    /// Applies one thread state change atomically, advances `seq`, and bumps recency timestamps.
    pub fn commit(&mut self, thread_id: Uuid, change: &ThreadChange) -> Result<i64, RuntimeError> {
        let now_ms = now_epoch_millis();
        let tx = self.connection.transaction()?;
        match change {
            ThreadChange::TurnAdded { turn } => {
                tx.execute(
                    "INSERT INTO turns (thread_id, id, prompt, status) VALUES (?, ?, ?, ?)",
                    params![thread_id, turn.id, turn.prompt, turn.status.as_str()],
                )?;
            }
            ThreadChange::TextDelta { turn_id, text } => {
                tx.execute(
                    "UPDATE turns SET response = response || ? WHERE thread_id = ? AND id = ?",
                    params![text, thread_id, turn_id],
                )?;
            }
            ThreadChange::TurnState {
                turn_id,
                status,
                error,
            } => {
                tx.execute(
                    "UPDATE turns SET status = ?, error = ? WHERE thread_id = ? AND id = ?",
                    params![status.as_str(), error, thread_id, turn_id],
                )?;
            }
            ThreadChange::InteractionOpened { .. } | ThreadChange::InteractionClosed { .. } => {}
        }
        let seq = tx.query_row(
            "UPDATE threads SET seq = seq + 1, updated_at = ? WHERE id = ? RETURNING seq",
            params![now_ms, thread_id],
            |row| row.get(0),
        )?;
        tx.execute(
            "UPDATE workspaces SET last_opened_at = ? WHERE id = (SELECT workspace_id FROM threads WHERE id = ?)",
            params![now_ms, thread_id],
        )?;
        tx.commit()?;
        Ok(seq)
    }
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

const THREAD_SELECT: &str =
    "SELECT t.id, t.workspace_id, t.workspace, t.provider, t.executable_path, t.native_session, t.server_url, t.updated_at,
        (SELECT substr(prompt, 1, 80) FROM turns WHERE thread_id = t.id ORDER BY rowid LIMIT 1) AS title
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
fn read_thread(row: &Row<'_>) -> rusqlite::Result<Thread> {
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
        native_session: row.get("native_session")?,
        updated_at: row.get("updated_at")?,
    })
}

/// Maps a `turns` query row into the public `Turn` model.
fn read_turn(row: &Row<'_>) -> rusqlite::Result<Turn> {
    // Status values persist as strings; parse failures surface as column type errors so the contract crate never depends on rusqlite.
    let status = row.get::<_, String>("status")?;
    Ok(Turn {
        id: row.get("id")?,
        prompt: row.get("prompt")?,
        response: row.get("response")?,
        status: TurnStatus::parse(&status).ok_or(rusqlite::types::FromSqlError::InvalidType)?,
        error: row.get("error")?,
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

/// Marks unfinished turns from a prior process as interrupted, advances affected thread sequences,
/// and returns details of every reconciled turn so the desktop UI can surface explicit confirmation.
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

    tx.execute(
        "UPDATE threads SET seq = seq + 1 WHERE id IN (
             SELECT DISTINCT thread_id FROM turns WHERE status IN ('starting', 'running', 'stopping')
         )",
        [],
    )?;
    tx.execute(
        "UPDATE turns SET status = 'interrupted', error = CASE WHEN status = 'starting' THEN ? ELSE ? END
         WHERE status IN ('starting', 'running', 'stopping')",
        params![
            INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
            INTERRUPTED_BY_RESTART_REASON,
        ],
    )?;
    Ok(reconciled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::canonicalize_local_workspace;

    /// Builds a dummy `Thread` bound to the given workspace path and provider identifier.
    fn sample_thread(workspace: PathBuf, provider: &str) -> Thread {
        Thread {
            id: Uuid::new_v4(),
            workspace_id: None,
            workspace,
            provider: ProviderSettings {
                provider: provider.into(),
                executable_path: None,
                server_url: None,
            },
            title: None,
            native_session: None,
            updated_at: 1000,
        }
    }

    /// Verifies legacy v0 databases upgrade in order, backfill workspaces, and preserve existing threads and turns.
    #[test]
    fn migrates_legacy_v0_database_to_current_version() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent.sqlite3");
        let thread_id = Uuid::new_v4();
        let turn_id = Uuid::new_v4();
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE threads (
                     id BLOB PRIMARY KEY NOT NULL,
                     workspace TEXT NOT NULL,
                     provider TEXT NOT NULL,
                     executable_path TEXT,
                     native_session TEXT,
                     seq INTEGER NOT NULL DEFAULT 0
                 );
                 CREATE TABLE turns (
                     thread_id BLOB NOT NULL REFERENCES threads(id),
                     id BLOB NOT NULL,
                     prompt TEXT NOT NULL,
                     response TEXT NOT NULL DEFAULT '',
                     status TEXT NOT NULL,
                     error TEXT,
                     PRIMARY KEY (thread_id, id)
                 );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO threads (id, workspace, provider, native_session, seq) VALUES (?, ?, ?, ?, ?)",
                params![thread_id, "/tmp/demo", "codex", "native-1", 3_i64],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO turns (thread_id, id, prompt, response, status) VALUES (?, ?, ?, ?, ?)",
                params![thread_id, turn_id, "hi", "hello", "completed"],
            )
            .unwrap();
        }

        let (store, reconciled) = Store::open(&path).unwrap();
        assert!(reconciled.is_empty());
        assert_eq!(
            read_schema_version(&store.connection).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
        let workspaces = store.list_workspaces().unwrap();
        assert_eq!(workspaces.len(), 1);
        assert_eq!(workspaces[0].name, "demo");
        let snapshot = store.snapshot(thread_id, Vec::new()).unwrap();
        assert_eq!(snapshot.thread.workspace_id, Some(workspaces[0].id));
        assert_eq!(snapshot.thread.native_session.as_deref(), Some("native-1"));
        assert_eq!(snapshot.thread.provider.server_url, None);
        assert_eq!(snapshot.turns.len(), 1);
        assert_eq!(snapshot.turns[0].response, "hello");
    }

    /// Verifies databases from newer Doot versions are rejected without modifying their contents.
    #[test]
    fn rejects_newer_database_version_without_modifying_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent.sqlite3");
        let future_version = CURRENT_SCHEMA_VERSION + 1;
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch("CREATE TABLE future_state (key TEXT PRIMARY KEY);")
                .unwrap();
            conn.pragma_update(None, "user_version", future_version)
                .unwrap();
        }

        let error = match Store::open(&path) {
            Ok(_) => panic!("expected newer database version to be rejected"),
            Err(error) => error,
        };
        assert!(matches!(error, RuntimeError::UnsupportedDatabaseVersion));

        let conn = Connection::open(&path).unwrap();
        assert_eq!(read_schema_version(&conn).unwrap(), future_version);
        let threads_table: Option<String> = conn
            .query_row(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'threads'",
                [],
                |row| row.get(0),
            )
            .optional()
            .unwrap();
        assert_eq!(threads_table, None);
    }

    /// Verifies a second store open against the same database path fails with DatabaseInUse.
    #[test]
    fn rejects_concurrent_database_open() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent.sqlite3");
        let (_first, _) = Store::open(&path).unwrap();
        let error = match Store::open(&path) {
            Ok(_) => panic!("expected second open to fail with lock conflict"),
            Err(error) => error,
        };
        assert!(matches!(error, RuntimeError::DatabaseInUse));
    }

    /// Verifies the registered migration table covers versions 1..=CURRENT_SCHEMA_VERSION without gaps.
    #[test]
    fn migration_table_is_strictly_contiguous() {
        let versions: Vec<i64> = MIGRATIONS
            .iter()
            .map(|migration| migration.target_version)
            .collect();
        let expected: Vec<i64> = (1..=CURRENT_SCHEMA_VERSION).collect();
        assert_eq!(versions, expected);
    }

    /// Verifies registering the same physical directory via different paths deduplicates and bumps recency.
    #[test]
    fn deduplicates_workspace_and_orders_by_recency() {
        let dir = tempfile::tempdir().unwrap();
        let repo_a = dir.path().join("Alpha");
        let repo_b = dir.path().join("Beta");
        std::fs::create_dir_all(repo_a.join("sub")).unwrap();
        std::fs::create_dir_all(&repo_b).unwrap();

        let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
        let first = store
            .upsert_workspace(&canonicalize_local_workspace(&repo_a).unwrap(), 100)
            .unwrap();
        let second = store
            .upsert_workspace(&canonicalize_local_workspace(&repo_b).unwrap(), 200)
            .unwrap();
        let reopened = store
            .upsert_workspace(
                &canonicalize_local_workspace(&repo_a.join("sub").join("..")).unwrap(),
                300,
            )
            .unwrap();

        assert_eq!(first.id, reopened.id);
        let listed = store.list_workspaces().unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, first.id);
        assert_eq!(listed[1].id, second.id);
    }

    /// Verifies relocating a workspace updates bound threads and merges cleanly when targeting an existing workspace.
    #[test]
    fn relocates_and_merges_workspaces_without_losing_threads() {
        let dir = tempfile::tempdir().unwrap();
        let old_dir = dir.path().join("OldRepo");
        let moved_dir = dir.path().join("MovedRepo");
        let existing_dir = dir.path().join("ExistingRepo");
        std::fs::create_dir_all(&old_dir).unwrap();
        std::fs::create_dir_all(&moved_dir).unwrap();
        std::fs::create_dir_all(&existing_dir).unwrap();

        let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
        let old_canonical = canonicalize_local_workspace(&old_dir).unwrap();
        let mut thread_a = sample_thread(old_canonical.path.clone(), "codex");
        store
            .insert_thread_with_workspace(Some(&old_canonical), &mut thread_a, 100)
            .unwrap();
        store.bind_session(thread_a.id, "native-session-a").unwrap();
        let ws_a_id = thread_a.workspace_id.unwrap();

        let moved_canonical = canonicalize_local_workspace(&moved_dir).unwrap();
        let relocated = store
            .relocate_workspace(ws_a_id, &moved_canonical, 200)
            .unwrap();
        assert_eq!(relocated.id, ws_a_id);
        assert_eq!(relocated.path, moved_canonical.path);
        let loaded = store.thread(thread_a.id).unwrap();
        assert_eq!(loaded.workspace, moved_canonical.path);
        assert_eq!(loaded.native_session.as_deref(), Some("native-session-a"));

        let existing_canonical = canonicalize_local_workspace(&existing_dir).unwrap();
        let ws_existing = store.upsert_workspace(&existing_canonical, 250).unwrap();
        let merged = store
            .relocate_workspace(ws_a_id, &existing_canonical, 300)
            .unwrap();
        assert_eq!(merged.id, ws_existing.id);
        assert_eq!(store.list_workspaces().unwrap().len(), 1);
        let reloaded = store.thread(thread_a.id).unwrap();
        assert_eq!(reloaded.workspace_id, Some(ws_existing.id));
        assert_eq!(reloaded.workspace, existing_canonical.path);
    }

    /// Verifies `MAX_WORKSPACES` allows the exact cap, evicts empty oldest on overflow, and rejects when all have threads.
    #[test]
    fn enforces_max_workspaces_at_exact_cap_and_overflow() {
        let dir = tempfile::tempdir().unwrap();
        let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();

        let mut first_empty_id = None;
        for index in 0..MAX_WORKSPACES {
            let ws_path = PathBuf::from(format!("/virtual/ws-{index}"));
            let canonical = CanonicalWorkspace {
                path: ws_path.clone(),
                path_str: ws_path.to_string_lossy().into_owned(),
                identity_key: format!("/virtual/ws-{index}"),
                name: format!("ws-{index}"),
            };
            if index == 0 {
                let stored = store.upsert_workspace(&canonical, index as i64).unwrap();
                first_empty_id = Some(stored.id);
            } else {
                let mut thread = sample_thread(ws_path, "codex");
                store
                    .insert_thread_with_workspace(Some(&canonical), &mut thread, index as i64)
                    .unwrap();
            }
        }
        assert_eq!(store.list_workspaces().unwrap().len(), MAX_WORKSPACES);

        // Overflow #1: evicts the oldest workspace with zero threads (ws-0).
        let extra_one = CanonicalWorkspace {
            path: PathBuf::from("/virtual/ws-overflow-1"),
            path_str: "/virtual/ws-overflow-1".into(),
            identity_key: "/virtual/ws-overflow-1".into(),
            name: "ws-overflow-1".into(),
        };
        let mut extra_thread = sample_thread(extra_one.path.clone(), "claude");
        store
            .insert_thread_with_workspace(Some(&extra_one), &mut extra_thread, 999)
            .unwrap();
        let after_eviction = store.list_workspaces().unwrap();
        assert_eq!(after_eviction.len(), MAX_WORKSPACES);
        assert!(
            after_eviction
                .iter()
                .all(|ws| Some(ws.id) != first_empty_id)
        );

        // Overflow #2: all MAX_WORKSPACES now have threads, so another new workspace is rejected cleanly.
        let extra_two = CanonicalWorkspace {
            path: PathBuf::from("/virtual/ws-overflow-2"),
            path_str: "/virtual/ws-overflow-2".into(),
            identity_key: "/virtual/ws-overflow-2".into(),
            name: "ws-overflow-2".into(),
        };
        let error = store.upsert_workspace(&extra_two, 1000).unwrap_err();
        assert!(matches!(error, RuntimeError::WorkspaceLimitReached));
    }

    /// Verifies removing a workspace succeeds when empty and fails while threads remain bound.
    #[test]
    fn removes_only_empty_workspaces() {
        let dir = tempfile::tempdir().unwrap();
        let ws_dir = dir.path().join("Removable");
        std::fs::create_dir_all(&ws_dir).unwrap();
        let canonical = canonicalize_local_workspace(&ws_dir).unwrap();

        let (mut store, _) = Store::open(&dir.path().join("agent.sqlite3")).unwrap();
        let empty_ws = store.upsert_workspace(&canonical, 100).unwrap();
        store.remove_workspace(empty_ws.id).unwrap();
        assert!(store.list_workspaces().unwrap().is_empty());

        let mut thread = sample_thread(canonical.path.clone(), "codex");
        store
            .insert_thread_with_workspace(Some(&canonical), &mut thread, 200)
            .unwrap();
        let error = store
            .remove_workspace(thread.workspace_id.unwrap())
            .unwrap_err();
        assert!(matches!(error, RuntimeError::WorkspaceHasThreads));
    }
}
