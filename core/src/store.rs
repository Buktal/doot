//! Owns the SQLite session store, process file lock, and ordered schema migrations.
//! Databases created by newer Doot versions are rejected before any schema write occurs.

use std::{
    fs::{File, OpenOptions},
    path::Path,
};

use rusqlite::{Connection, OptionalExtension, Row, Transaction, params};
use uuid::Uuid;

use super::{
    RuntimeError,
    model::{
        InteractionRequest, ProviderSettings, Thread, ThreadChange, ThreadSnapshot, Turn,
        TurnStatus,
    },
};

/// Current SQLite schema version supported by this runtime build.
pub(crate) const CURRENT_SCHEMA_VERSION: i64 = 1;

/// Describes one forward schema migration step targeting `target_version`.
/// Migrations run sequentially inside the opening transaction and advance `user_version`.
struct Migration {
    target_version: i64,
    apply: fn(&Transaction<'_>) -> Result<(), rusqlite::Error>,
}

const MIGRATIONS: &[Migration] = &[Migration {
    target_version: 1,
    apply: migrate_to_v1,
}];

/// Persists threads, turns, and native session bindings behind an exclusive file lock.
/// Owned exclusively by the runtime so no other process or module writes `agent.sqlite3`.
pub(super) struct Store {
    connection: Connection,
    _lock: File,
}

impl Store {
    /// Opens the session store, verifies schema compatibility, migrates forward, and settles unfinished turns.
    pub fn open(path: &Path) -> Result<Self, RuntimeError> {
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
        reconcile_interrupted_turns(&tx)?;
        tx.commit()?;
        Ok(Self {
            connection,
            _lock: lock,
        })
    }

    pub fn insert_thread(&self, thread: &Thread) -> Result<(), RuntimeError> {
        self.connection.execute(
            "INSERT INTO threads (id, workspace, provider, executable_path, server_url) VALUES (?, ?, ?, ?, ?)",
            params![
                thread.id,
                thread.workspace.to_str().ok_or(RuntimeError::InvalidPath)?,
                thread.provider.provider,
                thread
                    .provider
                    .executable_path
                    .as_deref()
                    .map(|path| path.to_str().ok_or(RuntimeError::InvalidPath))
                    .transpose()?,
                thread.provider.server_url,
            ],
        )?;
        Ok(())
    }

    pub fn list_threads(&self) -> Result<Vec<Thread>, RuntimeError> {
        let mut statement = self
            .connection
            .prepare(&format!("{THREAD_SELECT} ORDER BY t.rowid DESC"))?;
        Ok(statement
            .query_map([], read_thread)?
            .collect::<Result<_, _>>()?)
    }

    pub fn thread(&self, id: Uuid) -> Result<Thread, RuntimeError> {
        let sql = format!("{THREAD_SELECT} WHERE t.id = ?");
        self.connection
            .query_row(&sql, [id], read_thread)
            .optional()?
            .ok_or(RuntimeError::ThreadNotFound)
    }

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

    pub fn turn(&self, thread_id: Uuid, turn_id: Uuid) -> Result<Option<Turn>, RuntimeError> {
        Ok(self.connection.query_row(
            "SELECT id, prompt, response, status, error FROM turns WHERE thread_id = ? AND id = ?",
            params![thread_id, turn_id],
            read_turn,
        ).optional()?)
    }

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

    pub fn commit(&mut self, thread_id: Uuid, change: &ThreadChange) -> Result<i64, RuntimeError> {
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
            "UPDATE threads SET seq = seq + 1 WHERE id = ? RETURNING seq",
            [thread_id],
            |row| row.get(0),
        )?;
        tx.commit()?;
        Ok(seq)
    }
}

const THREAD_SELECT: &str =
    "SELECT t.id, t.workspace, t.provider, t.executable_path, t.native_session, t.server_url,
        (SELECT substr(prompt, 1, 80) FROM turns WHERE thread_id = t.id ORDER BY rowid LIMIT 1) AS title
     FROM threads t";

fn read_thread(row: &Row<'_>) -> rusqlite::Result<Thread> {
    Ok(Thread {
        id: row.get("id")?,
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
    })
}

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

/// Marks unfinished turns from a prior process as interrupted and advances affected thread sequences.
fn reconcile_interrupted_turns(tx: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    tx.execute_batch(
        "UPDATE threads SET seq = seq + 1 WHERE id IN (
             SELECT thread_id FROM turns WHERE status IN ('starting', 'running', 'stopping')
         );
         UPDATE turns SET status = 'interrupted', error = 'Doot 重启前的轮次未结束'
         WHERE status IN ('starting', 'running', 'stopping');",
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies legacy v0 databases upgrade in order while preserving existing threads and turns.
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

        let store = Store::open(&path).unwrap();
        assert_eq!(
            read_schema_version(&store.connection).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
        let snapshot = store.snapshot(thread_id, Vec::new()).unwrap();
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
        let _first = Store::open(&path).unwrap();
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
}
