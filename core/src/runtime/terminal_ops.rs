//! Runtime-level integrated terminal operations mounted on `AgentRuntime`.
//! Resolves registered workspace directories from SQLite without holding `state` locks across PTY
//! I/O and intentionally bypasses Agent write leases so manual terminal sessions are never blocked.

use std::path::PathBuf;

use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{CreateTerminalInput, TerminalSessionInfo},
    terminal::TerminalSubscription,
};

use super::AgentRuntime;

impl AgentRuntime {
    /// Creates and starts a new interactive terminal session inside a registered local workspace.
    pub async fn terminal_create(
        &self,
        input: CreateTerminalInput,
        configured_shell: Option<String>,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        let workspace_root = self
            .resolve_terminal_workspace_root(input.workspace_id)
            .await?;
        self.inner
            .terminals
            .create(workspace_root, input, configured_shell)
            .await
    }

    /// Lists all open terminal sessions (optionally filtered to one workspace).
    pub fn terminal_list(&self, workspace_id: Option<Uuid>) -> Vec<TerminalSessionInfo> {
        self.inner.terminals.list(workspace_id)
    }

    /// Attaches a live bounded subscription to `terminal_id`, returning an atomic sequenced snapshot.
    pub fn terminal_attach(&self, terminal_id: Uuid) -> Result<TerminalSubscription, RuntimeError> {
        self.inner.terminals.attach(terminal_id)
    }

    /// Explicitly detaches one subscriber handle without affecting the running PTY session.
    pub fn terminal_detach(
        &self,
        terminal_id: Uuid,
        subscription_id: Uuid,
    ) -> Result<(), RuntimeError> {
        self.inner.terminals.detach(terminal_id, subscription_id)
    }

    /// Writes validated UTF-8 input (<= 64 KiB) to a running terminal session.
    pub async fn terminal_write(
        &self,
        terminal_id: Uuid,
        data: String,
    ) -> Result<(), RuntimeError> {
        self.inner.terminals.write(terminal_id, data).await
    }

    /// Resizes a terminal session's PTY grid dimensions.
    pub async fn terminal_resize(
        &self,
        terminal_id: Uuid,
        cols: u16,
        rows: u16,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.inner.terminals.resize(terminal_id, cols, rows).await
    }

    /// Gracefully stops a running terminal session and force-reclaims its OS process tree on timeout.
    pub async fn terminal_stop(
        &self,
        terminal_id: Uuid,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        self.inner.terminals.stop(terminal_id).await
    }

    /// Restarts an existing terminal session in place after re-validating its registered workspace path.
    pub async fn terminal_restart(
        &self,
        terminal_id: Uuid,
        configured_shell: Option<String>,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        let workspace_id = self.inner.terminals.session_workspace_id(terminal_id)?;
        let workspace_root = self.resolve_terminal_workspace_root(workspace_id).await?;
        self.inner
            .terminals
            .restart(terminal_id, workspace_root, configured_shell)
            .await
    }

    /// Clears the in-memory scrollback buffer for `terminal_id`.
    pub fn terminal_clear(&self, terminal_id: Uuid) -> Result<(), RuntimeError> {
        self.inner.terminals.clear(terminal_id)
    }

    /// Terminates and removes `terminal_id`, reclaiming its full OS process tree.
    pub async fn terminal_close(&self, terminal_id: Uuid) -> Result<(), RuntimeError> {
        self.inner.terminals.close(terminal_id).await
    }

    /// Stops and reclaims every active terminal session immediately.
    pub async fn terminal_shutdown_all(&self) {
        self.inner.terminals.shutdown_all().await;
    }

    /// Resolves a registered workspace path while verifying the runtime is not shutting down.
    async fn resolve_terminal_workspace_root(
        &self,
        workspace_id: Uuid,
    ) -> Result<PathBuf, RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_not_shutting_down()?;
        Ok(state.store.workspace(workspace_id)?.path)
    }
}
