use std::{
    fs::{File, OpenOptions},
    path::Path,
};

use rusqlite::{Connection, OptionalExtension, Row, params};
use uuid::Uuid;

use super::{
    RuntimeError,
    model::{
        InteractionRequest, ProviderSettings, Thread, ThreadChange, ThreadSnapshot, Turn,
        TurnStatus,
    },
};

pub(super) struct Store {
    connection: Connection,
    _lock: File,
}

impl Store {
    pub fn open(path: &Path) -> Result<Self, RuntimeError> {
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

        let mut connection = Connection::open(path)?;
        connection.execute_batch(
            "PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS threads (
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
             );",
        )?;
        let tx = connection.transaction()?;
        let version: i64 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version == 0 {
            tx.execute_batch("ALTER TABLE threads ADD COLUMN server_url TEXT;")?;
            tx.pragma_update(None, "user_version", 1)?;
        }
        tx.execute_batch(
            "UPDATE threads SET seq = seq + 1 WHERE id IN (
                 SELECT thread_id FROM turns WHERE status IN ('starting', 'running', 'stopping')
             );
             UPDATE turns SET status = 'interrupted', error = 'Doot 重启前的轮次未结束'
             WHERE status IN ('starting', 'running', 'stopping');",
        )?;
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
