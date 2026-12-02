//! Host-decoupled `TerminalManager` owning interactive PTY session lifecycles, concurrency upper
//! bounds (4 tabs per workspace, 8 active PTYs globally), unified workspace path boundary `cwd`
//! validation, 64 KiB write validation, and parallel shutdown reclamation.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use uuid::Uuid;

use crate::{
    RuntimeError, workspace_files::resolve_workspace_directory_path,
    workspace_roots::WorkspaceRoots,
};

use super::{
    backpressure::TerminalSubscription,
    model::{
        CreateTerminalInput, TERMINAL_DEFAULT_COLS, TERMINAL_DEFAULT_ROWS, TERMINAL_MAX_COLS,
        TERMINAL_MAX_ROWS, TERMINAL_MIN_COLS, TERMINAL_MIN_ROWS, TerminalPolicy,
        TerminalSessionInfo,
    },
    pty_session::{SessionHandle, SessionSpawnSpec},
    shell::{normalize_terminal_shell_input, resolve_terminal_shell},
};

/// Host-independent manager coordinating all active and exited terminal sessions in memory.
#[derive(Clone)]
pub struct TerminalManager {
    inner: Arc<TerminalManagerInner>,
}

/// Shared interior state of `TerminalManager` guarding the session registry, policy, and shutdown flag.
struct TerminalManagerInner {
    policy: TerminalPolicy,
    workspace_roots: WorkspaceRoots,
    sessions: Mutex<HashMap<Uuid, Arc<SessionHandle>>>,
    shutting_down: AtomicBool,
}

impl TerminalManager {
    /// Creates a `TerminalManager` enforcing `policy` and resolving registered workspaces through `workspace_roots`.
    pub fn new(policy: TerminalPolicy, workspace_roots: WorkspaceRoots) -> Self {
        Self {
            inner: Arc::new(TerminalManagerInner {
                policy,
                workspace_roots,
                sessions: Mutex::new(HashMap::new()),
                shutting_down: AtomicBool::new(false),
            }),
        }
    }

    /// Returns a weak async shutdown callback reclaiming all PTY sessions without retaining a strong cycle.
    pub(crate) fn weak_shutdown_callback(
        &self,
    ) -> impl Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync + 'static {
        let weak = Arc::downgrade(&self.inner);
        move || {
            let upgraded = weak.upgrade().map(|inner| TerminalManager { inner });
            Box::pin(async move {
                if let Some(manager) = upgraded {
                    manager.shutdown_all().await;
                }
            })
        }
    }

    /// Validates `cwd` within the registered workspace root, enforces concurrency caps (4/workspace, 8/global),
    /// resolves the target shell, and spawns a new PTY session.
    pub async fn create(
        &self,
        input: CreateTerminalInput,
        configured_shell: Option<String>,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.ensure_not_shutting_down()?;
        let workspace_root = self
            .inner
            .workspace_roots
            .resolve_for_write(input.workspace_id)
            .await?;

        let cols = validate_cols(input.cols.unwrap_or(TERMINAL_DEFAULT_COLS))?;
        let rows = validate_rows(input.rows.unwrap_or(TERMINAL_DEFAULT_ROWS))?;
        let explicit_shell =
            normalize_terminal_shell_input(input.shell.as_deref()).map_err(|reason| {
                RuntimeError::Terminal(crate::error::TerminalError::InvalidShell(reason.into()))
            })?;
        let effective_shell = explicit_shell
            .clone()
            .unwrap_or_else(|| resolve_terminal_shell(configured_shell.as_deref()).effective_shell);

        let relative_cwd = input
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let relative_for_validate = relative_cwd.clone();
        let canonical_cwd = tokio::task::spawn_blocking(move || {
            validate_terminal_cwd(&workspace_root, relative_for_validate.as_deref())
        })
        .await
        .map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                "terminal cwd validation failed",
            )))
        })??;

        let terminal_id = Uuid::new_v4();
        let workspace_id = input.workspace_id;
        let requested_label = input
            .label
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);

        // Reserve the workspace tab and global active PTY slots atomically before spawning OS processes.
        let session = {
            let mut sessions = self
                .inner
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            self.ensure_not_shutting_down()?;
            self.check_workspace_cap(&sessions, workspace_id)?;
            self.check_global_active_cap(&sessions)?;

            let label = requested_label
                .unwrap_or_else(|| allocate_stable_label(&sessions, workspace_id, &canonical_cwd));
            let session = SessionHandle::new(SessionSpawnSpec {
                terminal_id,
                workspace_id,
                cwd: canonical_cwd.to_string_lossy().into_owned(),
                relative_cwd,
                shell: effective_shell.clone(),
                explicit_shell,
                label,
                cols,
                rows,
                policy: self.inner.policy,
            });
            sessions.insert(terminal_id, Arc::clone(&session));
            session
        };

        let session_for_spawn = Arc::clone(&session);
        let cwd_for_spawn = canonical_cwd.clone();
        let shell_for_spawn = effective_shell.clone();
        let spawn_result = match tokio::task::spawn_blocking(move || {
            session_for_spawn.spawn_pty(&cwd_for_spawn, &shell_for_spawn, false)
        })
        .await
        {
            Ok(result) => result,
            Err(_) => Err(RuntimeError::Terminal(
                crate::error::TerminalError::SpawnFailed("终端启动任务异常中止".into()),
            )),
        };

        match spawn_result {
            Ok(info) => Ok(info),
            Err(error) => {
                self.inner
                    .sessions
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .remove(&terminal_id);
                Err(error)
            }
        }
    }

    /// Lists all open terminal sessions (optionally filtered by `workspace_id`) in creation order.
    pub fn list(&self, workspace_id: Option<Uuid>) -> Vec<TerminalSessionInfo> {
        let mut items: Vec<TerminalSessionInfo> = self
            .inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .values()
            .filter(|session| workspace_id.is_none_or(|id| session.workspace_id() == id))
            .map(|session| session.info())
            .collect();
        items.sort_by_key(|info| (info.created_at, info.terminal_id));
        items
    }

    /// Returns the workspace identifier owning `terminal_id` (used internally on restart).
    fn session_workspace_id(&self, terminal_id: Uuid) -> Result<Uuid, RuntimeError> {
        Ok(self.get_session(terminal_id)?.workspace_id())
    }

    /// Attaches a subscriber to `terminal_id`, returning an atomic snapshot + live bounded event stream.
    pub fn attach(&self, terminal_id: Uuid) -> Result<TerminalSubscription, RuntimeError> {
        self.get_session(terminal_id)?.attach()
    }

    /// Explicitly detaches one subscriber handle without stopping the underlying PTY session.
    pub fn detach(&self, terminal_id: Uuid, subscription_id: Uuid) -> Result<(), RuntimeError> {
        if let Ok(session) = self.get_session(terminal_id) {
            session.detach(subscription_id);
        }
        Ok(())
    }

    /// Validates UTF-8 payload size (<= 64 KiB) and writes it into the running PTY stdin.
    pub async fn write(&self, terminal_id: Uuid, data: String) -> Result<(), RuntimeError> {
        if data.len() > self.inner.policy.max_write_bytes {
            return Err(RuntimeError::Terminal(
                crate::error::TerminalError::WriteTooLarge,
            ));
        }
        let session = self.get_session(terminal_id)?;
        tokio::task::spawn_blocking(move || session.write_bytes(data.as_bytes()))
            .await
            .map_err(|_| {
                RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                    "terminal write task failed",
                )))
            })?
    }

    /// Validates `{cols, rows}` and resizes the terminal session's PTY grid.
    pub async fn resize(
        &self,
        terminal_id: Uuid,
        cols: u16,
        rows: u16,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        let cols = validate_cols(cols)?;
        let rows = validate_rows(rows)?;
        let session = self.get_session(terminal_id)?;
        tokio::task::spawn_blocking(move || session.resize(cols, rows))
            .await
            .map_err(|_| {
                RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                    "terminal resize task failed",
                )))
            })?
    }

    /// Gracefully stops a running PTY and force-reclaims its OS process tree after the grace timeout.
    pub async fn stop(&self, terminal_id: Uuid) -> Result<TerminalSessionInfo, RuntimeError> {
        let session = self.get_session(terminal_id)?;
        session.stop().await
    }

    /// Stops any active process in `terminal_id`, re-validates `cwd` against the registered workspace root,
    /// atomically reserves a `Starting` global active slot under the session-registry lock, and spawns a fresh PTY.
    pub async fn restart(
        &self,
        terminal_id: Uuid,
        configured_shell: Option<String>,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.ensure_not_shutting_down()?;
        let workspace_id = self.session_workspace_id(terminal_id)?;
        let workspace_root = self
            .inner
            .workspace_roots
            .resolve_for_write(workspace_id)
            .await?;
        let session = self.get_session(terminal_id)?;
        // Serialize concurrent restarts on the same terminal so two spawns can never race on `*live_slot`.
        let _restart_guard = session.lock_restart().await;
        self.ensure_not_shutting_down()?;
        let _ = session.stop().await?;

        let relative_cwd = session.relative_cwd();
        let canonical_cwd = match tokio::task::spawn_blocking(move || {
            validate_terminal_cwd(&workspace_root, relative_cwd.as_deref())
        })
        .await
        .map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                "terminal cwd validation failed",
            )))
        })? {
            Ok(path) => path,
            Err(error) => {
                session.mark_error(error.to_string());
                return Err(error);
            }
        };

        // Atomically enforce the global active PTY cap and reserve `Starting` before releasing `sessions`.
        {
            let sessions = self
                .inner
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            self.ensure_not_shutting_down()?;
            if !sessions.contains_key(&terminal_id) {
                return Err(RuntimeError::Terminal(
                    crate::error::TerminalError::NotFound,
                ));
            }
            self.check_global_active_cap(&sessions)?;
            session.reserve_restart_slot()?;
        }

        let effective_shell = session
            .explicit_shell()
            .unwrap_or_else(|| resolve_terminal_shell(configured_shell.as_deref()).effective_shell);

        let session_for_spawn = Arc::clone(&session);
        let cwd_for_spawn = canonical_cwd.clone();
        let shell_for_spawn = effective_shell.clone();
        let spawn_result = match tokio::task::spawn_blocking(move || {
            session_for_spawn.spawn_pty(&cwd_for_spawn, &shell_for_spawn, true)
        })
        .await
        {
            Ok(result) => result,
            Err(_) => Err(RuntimeError::Terminal(
                crate::error::TerminalError::SpawnFailed("终端重启任务异常中止".into()),
            )),
        };

        match spawn_result {
            Ok(info) => Ok(info),
            Err(error) => {
                session.mark_error(error.to_string());
                Err(error)
            }
        }
    }

    /// Clears the in-memory scrollback buffer for `terminal_id` and broadcasts `Cleared`.
    pub fn clear(&self, terminal_id: Uuid) -> Result<(), RuntimeError> {
        self.get_session(terminal_id)?.clear()
    }

    /// Terminates the PTY process tree, emits `Closed`, and removes `terminal_id` from the manager.
    pub async fn close(&self, terminal_id: Uuid) -> Result<(), RuntimeError> {
        let session = self
            .inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&terminal_id)
            .ok_or(RuntimeError::Terminal(
                crate::error::TerminalError::NotFound,
            ))?;
        session.close().await;
        Ok(())
    }

    /// Stops accepting new sessions and terminates/reclaims every managed PTY process tree in parallel.
    pub async fn shutdown_all(&self) {
        self.inner.shutting_down.store(true, Ordering::Release);
        let sessions: Vec<Arc<SessionHandle>> = {
            let mut guard = self
                .inner
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.drain().map(|(_, session)| session).collect()
        };

        let mut handles = Vec::with_capacity(sessions.len());
        for session in sessions {
            handles.push(tokio::spawn(async move {
                session.close().await;
            }));
        }
        for handle in handles {
            let _ = handle.await;
        }
    }

    /// Rejects creating or restarting terminals once manager shutdown has started.
    fn ensure_not_shutting_down(&self) -> Result<(), RuntimeError> {
        if self.inner.shutting_down.load(Ordering::Acquire) {
            return Err(RuntimeError::Core(
                crate::error::RuntimeCoreError::ShuttingDown,
            ));
        }
        Ok(())
    }

    /// Looks up one open terminal session by ID.
    fn get_session(&self, terminal_id: Uuid) -> Result<Arc<SessionHandle>, RuntimeError> {
        self.inner
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&terminal_id)
            .cloned()
            .ok_or(RuntimeError::Terminal(
                crate::error::TerminalError::NotFound,
            ))
    }

    /// Enforces the per-workspace open tab ceiling without evicting existing sessions.
    fn check_workspace_cap(
        &self,
        sessions: &HashMap<Uuid, Arc<SessionHandle>>,
        workspace_id: Uuid,
    ) -> Result<(), RuntimeError> {
        let count = sessions
            .values()
            .filter(|session| session.workspace_id() == workspace_id)
            .count();
        if count >= self.inner.policy.max_per_workspace {
            return Err(RuntimeError::Terminal(
                crate::error::TerminalError::WorkspaceLimitReached,
            ));
        }
        Ok(())
    }

    /// Enforces the global active PTY ceiling (`starting | running`) without evicting existing sessions.
    fn check_global_active_cap(
        &self,
        sessions: &HashMap<Uuid, Arc<SessionHandle>>,
    ) -> Result<(), RuntimeError> {
        let active = sessions
            .values()
            .filter(|session| session.is_active_pty())
            .count();
        if active >= self.inner.policy.max_global_active {
            return Err(RuntimeError::Terminal(
                crate::error::TerminalError::GlobalLimitReached,
            ));
        }
        Ok(())
    }
}

/// Validates that `workspace_root` exists on disk as a directory and resolves an optional
/// workspace-relative `cwd` strictly through Pamu's unified workspace path boundary.
pub(crate) fn validate_terminal_cwd(
    workspace_root: &Path,
    relative_cwd: Option<&str>,
) -> Result<PathBuf, RuntimeError> {
    if workspace_root.as_os_str().is_empty() {
        return Err(RuntimeError::Core(
            crate::error::RuntimeCoreError::WorkspaceNotFound,
        ));
    }
    let canonical_root = dunce::canonicalize(workspace_root).map_err(|_| {
        RuntimeError::WorkspaceFile(crate::error::WorkspaceFileError::EntryNotFound)
    })?;
    if !canonical_root.is_dir() {
        return Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::PathNotDirectory,
        ));
    }
    let resolved = resolve_workspace_directory_path(&canonical_root, relative_cwd)?;
    Ok(resolved.canonical_path)
}

/// Validates PTY column count bounds.
fn validate_cols(cols: u16) -> Result<u16, RuntimeError> {
    if !(TERMINAL_MIN_COLS..=TERMINAL_MAX_COLS).contains(&cols) {
        return Err(RuntimeError::Terminal(
            crate::error::TerminalError::InvalidSize,
        ));
    }
    Ok(cols)
}

/// Validates PTY row count bounds.
fn validate_rows(rows: u16) -> Result<u16, RuntimeError> {
    if !(TERMINAL_MIN_ROWS..=TERMINAL_MAX_ROWS).contains(&rows) {
        return Err(RuntimeError::Terminal(
            crate::error::TerminalError::InvalidSize,
        ));
    }
    Ok(rows)
}

/// Computes the smallest available stable tab label (`<workspace>`, `<workspace> 2`, ...) in `workspace_id`.
fn allocate_stable_label(
    sessions: &HashMap<Uuid, Arc<SessionHandle>>,
    workspace_id: Uuid,
    canonical_cwd: &Path,
) -> String {
    let base = canonical_cwd
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("terminal");
    let used: HashSet<String> = sessions
        .values()
        .filter(|session| session.workspace_id() == workspace_id)
        .map(|session| session.info().label)
        .collect();
    if !used.contains(base) {
        return base.to_string();
    }
    let mut index = 2usize;
    loop {
        let candidate = format!("{base} {index}");
        if !used.contains(&candidate) {
            return candidate;
        }
        index += 1;
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::terminal::model::{MAX_ACTIVE_TERMINALS_GLOBAL, TerminalStatus};

    /// Returns a fast deterministic local shell for concurrency regression tests.
    fn test_shell() -> String {
        if cfg!(windows) {
            "cmd.exe".to_string()
        } else {
            "/bin/sh".to_string()
        }
    }

    /// Verifies concurrent `restart()` + `create()` at 7 active PTYs never exceeds the global 8-PTY cap,
    /// and concurrent `restart()` calls on the same session serialize cleanly without leaking PTYs.
    #[tokio::test]
    async fn concurrent_restart_and_create_enforce_global_cap_and_serialize_same_session() {
        let root = tempfile::tempdir().unwrap();
        let ws1_dir = root.path().join("ws1");
        let ws2_dir = root.path().join("ws2");
        let ws3_dir = root.path().join("ws3");
        fs::create_dir_all(&ws1_dir).unwrap();
        fs::create_dir_all(&ws2_dir).unwrap();
        fs::create_dir_all(&ws3_dir).unwrap();

        let ws1 = Uuid::new_v4();
        let ws2 = Uuid::new_v4();
        let ws3 = Uuid::new_v4();
        let roots = WorkspaceRoots::in_memory([
            (ws1, ws1_dir.clone()),
            (ws2, ws2_dir.clone()),
            (ws3, ws3_dir.clone()),
        ]);
        let manager = TerminalManager::new(TerminalPolicy::default(), roots);

        // Spawn 8 active PTYs across 2 workspaces, then stop 1 so exactly 7 are active and 1 is Exited.
        let mut ws1_ids = Vec::new();
        for _ in 0..4 {
            let info = manager
                .create(
                    CreateTerminalInput {
                        workspace_id: ws1,
                        cwd: None,
                        shell: Some(test_shell()),
                        label: None,
                        cols: None,
                        rows: None,
                    },
                    None,
                )
                .await
                .unwrap();
            ws1_ids.push(info.terminal_id);
        }
        for _ in 0..4 {
            let _ = manager
                .create(
                    CreateTerminalInput {
                        workspace_id: ws2,
                        cwd: None,
                        shell: Some(test_shell()),
                        label: None,
                        cols: None,
                        rows: None,
                    },
                    None,
                )
                .await
                .unwrap();
        }
        let stopped = manager.stop(ws1_ids[0]).await.unwrap();
        assert_eq!(stopped.status, TerminalStatus::Exited);

        // Race `restart(ws1_ids[0])` against `create(ws3)` at 7 active PTYs: strictly 1 succeeds, 1 hits global cap.
        let (restart_res, create_res) = tokio::join!(
            manager.restart(ws1_ids[0], None),
            manager.create(
                CreateTerminalInput {
                    workspace_id: ws3,
                    cwd: None,
                    shell: Some(test_shell()),
                    label: None,
                    cols: None,
                    rows: None,
                },
                None,
            )
        );
        let active_count = manager
            .list(None)
            .into_iter()
            .filter(|info| info.status.is_active_pty())
            .count();
        assert_eq!(
            active_count, MAX_ACTIVE_TERMINALS_GLOBAL,
            "active PTYs must never exceed global cap of 8"
        );
        assert_eq!(
            usize::from(restart_res.is_ok()) + usize::from(create_res.is_ok()),
            1,
            "exactly one of concurrent restart() and create() at 7 active PTYs may succeed"
        );
        if let Err(err) = restart_res {
            assert!(matches!(
                err,
                RuntimeError::Terminal(crate::error::TerminalError::GlobalLimitReached)
            ));
        }
        if let Err(err) = create_res {
            assert!(matches!(
                err,
                RuntimeError::Terminal(crate::error::TerminalError::GlobalLimitReached)
            ));
        }

        // Now free a slot and fire two concurrent `restart()` calls on the same session:
        // both must serialize cleanly, leaving a single running PID and no leaked generation.
        manager.close(ws1_ids[1]).await.unwrap();
        let target_id = ws1_ids[2];
        let (r1, r2) = tokio::join!(
            manager.restart(target_id, None),
            manager.restart(target_id, None),
        );
        let info1 = r1.expect("first serialized restart must succeed");
        let info2 = r2.expect("second serialized restart must succeed");
        assert_eq!(info1.status, TerminalStatus::Running);
        assert_eq!(info2.status, TerminalStatus::Running);
        assert!(info1.pid.is_some());
        assert!(info2.pid.is_some());

        manager.shutdown_all().await;
        assert!(manager.list(None).is_empty());
    }
}
