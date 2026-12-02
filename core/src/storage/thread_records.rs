//! Core thread table CRUD, active listing, sequence lookup, native session binding,
//! and shared SQL thread row projection/decoding.

use rusqlite::{OptionalExtension, Row, params};
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{
        PermissionMode, ProviderAccentColor, ProviderDriverConfig, ProviderSettings,
        ResolvedRuntimeContext, Thread,
    },
    workspace::CanonicalWorkspace,
};

use super::{Store, workspaces::upsert_workspace_in_tx};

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

impl Store {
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
                thread
                    .workspace
                    .to_str()
                    .ok_or(RuntimeError::Core(crate::error::RuntimeCoreError::InvalidPath))?,
                thread.provider.provider,
                thread
                    .provider
                    .executable_path
                    .as_deref()
                    .map(|path| path
                        .to_str()
                        .ok_or(RuntimeError::Core(crate::error::RuntimeCoreError::InvalidPath)))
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
        self.record_write_tx();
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
