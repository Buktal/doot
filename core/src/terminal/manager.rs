//! Host-decoupled `TerminalManager` owning interactive PTY session lifecycles, concurrency upper
//! bounds (4 tabs per workspace, 8 active PTYs globally), unified workspace path boundary `cwd`
//! validation, 64 KiB write validation, and parallel shutdown reclamation.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

use uuid::Uuid;

use crate::{RuntimeError, workspace_files::resolve_workspace_directory_path};

use super::{
    backpressure::TerminalSubscription,
    model::{
        CreateTerminalInput, TERMINAL_DEFAULT_COLS, TERMINAL_DEFAULT_ROWS, TERMINAL_MAX_COLS,
        TERMINAL_MAX_ROWS, TERMINAL_MIN_COLS, TERMINAL_MIN_ROWS, TerminalPolicy,
        TerminalSessionInfo,
    },
    pty_session::SessionHandle,
    shell::{normalize_terminal_shell_input, resolve_terminal_shell},
};

/// Host-independent manager coordinating all active and exited terminal sessions in memory.
#[derive(Clone)]
pub struct TerminalManager {
    inner: Arc<TerminalManagerInner>,
}

struct TerminalManagerInner {
    policy: TerminalPolicy,
    sessions: Mutex<HashMap<Uuid, Arc<SessionHandle>>>,
    shutting_down: AtomicBool,
}

impl Default for TerminalManager {
    /// Creates a `TerminalManager` configured with the production ADR 0008 bounds.
    fn default() -> Self {
        Self::new(TerminalPolicy::default())
    }
}

impl TerminalManager {
    /// Creates a `TerminalManager` enforcing the supplied `TerminalPolicy`.
    pub fn new(policy: TerminalPolicy) -> Self {
        Self {
            inner: Arc::new(TerminalManagerInner {
                policy,
                sessions: Mutex::new(HashMap::new()),
                shutting_down: AtomicBool::new(false),
            }),
        }
    }

    /// Validates `cwd` within `workspace_root`, enforces concurrency caps (4/workspace, 8/global),
    /// resolves the target shell, and spawns a new PTY session.
    pub async fn create(
        &self,
        workspace_root: PathBuf,
        input: CreateTerminalInput,
        configured_shell: Option<String>,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.ensure_not_shutting_down()?;

        let cols = validate_cols(input.cols.unwrap_or(TERMINAL_DEFAULT_COLS))?;
        let rows = validate_rows(input.rows.unwrap_or(TERMINAL_DEFAULT_ROWS))?;
        let explicit_shell = normalize_terminal_shell_input(input.shell.as_deref())
            .map_err(|reason| RuntimeError::TerminalInvalidShell(reason.into()))?;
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
        .map_err(|_| RuntimeError::Io(std::io::Error::other("terminal cwd validation failed")))??;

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
            let session = SessionHandle::new(
                terminal_id,
                workspace_id,
                canonical_cwd.to_string_lossy().into_owned(),
                relative_cwd,
                effective_shell.clone(),
                explicit_shell,
                label,
                cols,
                rows,
                self.inner.policy,
            );
            sessions.insert(terminal_id, Arc::clone(&session));
            session
        };

        let session_for_spawn = Arc::clone(&session);
        let cwd_for_spawn = canonical_cwd.clone();
        let shell_for_spawn = effective_shell.clone();
        let spawn_result = tokio::task::spawn_blocking(move || {
            session_for_spawn.spawn_pty(&cwd_for_spawn, &shell_for_spawn, false)
        })
        .await
        .map_err(|_| RuntimeError::TerminalSpawnFailed("终端启动任务异常中止".into()))?;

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

    /// Returns the workspace identifier owning `terminal_id` (used by `AgentRuntime` on restart).
    pub fn session_workspace_id(&self, terminal_id: Uuid) -> Result<Uuid, RuntimeError> {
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
            return Err(RuntimeError::TerminalWriteTooLarge);
        }
        let session = self.get_session(terminal_id)?;
        tokio::task::spawn_blocking(move || session.write_bytes(data.as_bytes()))
            .await
            .map_err(|_| RuntimeError::Io(std::io::Error::other("terminal write task failed")))?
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
            .map_err(|_| RuntimeError::Io(std::io::Error::other("terminal resize task failed")))?
    }

    /// Gracefully stops a running PTY and force-reclaims its OS process tree after the grace timeout.
    pub async fn stop(&self, terminal_id: Uuid) -> Result<TerminalSessionInfo, RuntimeError> {
        let session = self.get_session(terminal_id)?;
        session.stop().await
    }

    /// Stops any active process in `terminal_id`, re-validates `cwd`, checks the global active cap,
    /// and spawns a fresh PTY in place while retaining the tab identity and scrollback.
    pub async fn restart(
        &self,
        terminal_id: Uuid,
        workspace_root: PathBuf,
        configured_shell: Option<String>,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.ensure_not_shutting_down()?;
        let session = self.get_session(terminal_id)?;
        let _ = session.stop().await?;

        let relative_cwd = session.relative_cwd();
        let canonical_cwd = match tokio::task::spawn_blocking(move || {
            validate_terminal_cwd(&workspace_root, relative_cwd.as_deref())
        })
        .await
        .map_err(|_| RuntimeError::Io(std::io::Error::other("terminal cwd validation failed")))?
        {
            Ok(path) => path,
            Err(error) => {
                session.mark_error(error.to_string());
                return Err(error);
            }
        };

        {
            let sessions = self
                .inner
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            self.ensure_not_shutting_down()?;
            if !sessions.contains_key(&terminal_id) {
                return Err(RuntimeError::TerminalNotFound);
            }
            self.check_global_active_cap(&sessions)?;
        }

        let effective_shell = session
            .explicit_shell()
            .unwrap_or_else(|| resolve_terminal_shell(configured_shell.as_deref()).effective_shell);

        let session_for_spawn = Arc::clone(&session);
        let cwd_for_spawn = canonical_cwd.clone();
        let shell_for_spawn = effective_shell.clone();
        let spawn_result = tokio::task::spawn_blocking(move || {
            session_for_spawn.spawn_pty(&cwd_for_spawn, &shell_for_spawn, true)
        })
        .await
        .map_err(|_| RuntimeError::TerminalSpawnFailed("终端重启任务异常中止".into()))?;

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
            .ok_or(RuntimeError::TerminalNotFound)?;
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
            return Err(RuntimeError::ShuttingDown);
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
            .ok_or(RuntimeError::TerminalNotFound)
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
            return Err(RuntimeError::TerminalWorkspaceLimitReached);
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
            return Err(RuntimeError::TerminalGlobalLimitReached);
        }
        Ok(())
    }
}

/// Validates that `workspace_root` exists on disk as a directory and resolves an optional
/// workspace-relative `cwd` strictly through Doot's unified workspace path boundary.
pub(crate) fn validate_terminal_cwd(
    workspace_root: &Path,
    relative_cwd: Option<&str>,
) -> Result<PathBuf, RuntimeError> {
    if workspace_root.as_os_str().is_empty() {
        return Err(RuntimeError::WorkspaceNotFound);
    }
    let canonical_root =
        dunce::canonicalize(workspace_root).map_err(|_| RuntimeError::WorkspaceEntryNotFound)?;
    if !canonical_root.is_dir() {
        return Err(RuntimeError::WorkspacePathNotDirectory);
    }
    let resolved = resolve_workspace_directory_path(&canonical_root, relative_cwd)?;
    Ok(resolved.canonical_path)
}

/// Validates PTY column count bounds.
fn validate_cols(cols: u16) -> Result<u16, RuntimeError> {
    if !(TERMINAL_MIN_COLS..=TERMINAL_MAX_COLS).contains(&cols) {
        return Err(RuntimeError::TerminalInvalidSize);
    }
    Ok(cols)
}

/// Validates PTY row count bounds.
fn validate_rows(rows: u16) -> Result<u16, RuntimeError> {
    if !(TERMINAL_MIN_ROWS..=TERMINAL_MAX_ROWS).contains(&rows) {
        return Err(RuntimeError::TerminalInvalidSize);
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
