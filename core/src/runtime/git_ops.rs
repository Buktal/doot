//! Runtime-level local Git operations wiring workspace resolution, per-repository write serialization,
//! `WriteLeaseRegistry` mutual exclusion, and debounced `.git` metadata change broadcasting.

use std::path::PathBuf;

use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{
    RuntimeError,
    model::{
        GitBranchListResult, GitBranchMutationResult, GitChangedEvent, GitCommitRequest,
        GitCommitResult, GitDiffResult, GitDiffScope, GitStatusSnapshot,
    },
    workspace::identity_key_for_stored_path,
};

use super::AgentRuntime;

impl AgentRuntime {
    /// Subscribes to debounced `GitChangedEvent` notifications emitted by the active metadata watcher.
    pub fn subscribe_git_changed(&self) -> broadcast::Receiver<GitChangedEvent> {
        self.inner.git_events.subscribe()
    }

    /// Switches the active Git metadata watcher to `workspace_id`, tearing down any prior watcher.
    pub async fn watch_workspace_git(&self, workspace_id: Option<Uuid>) -> Result<(), RuntimeError> {
        let target = match workspace_id {
            Some(id) => {
                let stored = self.inner.state.lock().await.store.workspace(id)?;
                Some((stored.id, stored.path))
            }
            None => None,
        };
        self.inner.git.watch_workspace(target).await
    }

    /// Returns whether an active Agent write turn currently holds the write lease for `workspace_id`.
    pub async fn is_workspace_write_lease_busy(
        &self,
        workspace_id: Uuid,
    ) -> Result<bool, RuntimeError> {
        let (_, _, busy) = self.resolve_workspace_and_lease(workspace_id).await?;
        Ok(busy)
    }

    /// Reads an aggregated Git status snapshot for `workspace_id` (always permitted during active write leases).
    pub async fn git_status(&self, workspace_id: Uuid) -> Result<GitStatusSnapshot, RuntimeError> {
        let (workspace_path, _, write_lease_busy) =
            self.resolve_workspace_and_lease(workspace_id).await?;
        self.inner
            .git
            .status(workspace_id, workspace_path, write_lease_busy)
            .await
    }

    /// Reads a bounded 8 MiB single-file unified diff for `path` (always permitted during active write leases).
    pub async fn git_diff(
        &self,
        workspace_id: Uuid,
        path: String,
        scope: GitDiffScope,
    ) -> Result<GitDiffResult, RuntimeError> {
        let (workspace_path, _, _) = self.resolve_workspace_and_lease(workspace_id).await?;
        self.inner.git.diff(workspace_path, path, scope).await
    }

    /// Lists local Git branches for `workspace_id` (always permitted during active write leases).
    pub async fn git_list_branches(
        &self,
        workspace_id: Uuid,
    ) -> Result<GitBranchListResult, RuntimeError> {
        let (workspace_path, _, _) = self.resolve_workspace_and_lease(workspace_id).await?;
        self.inner
            .git
            .list_branches(workspace_id, workspace_path)
            .await
    }

    /// Stages files in `workspace_id`, serialized per physical repository and blocked while an Agent holds the write lease.
    pub async fn git_stage_files(
        &self,
        workspace_id: Uuid,
        paths: Vec<String>,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        let (workspace_path, identity_key) = self.resolve_workspace_for_git_write(workspace_id).await?;
        let repo_lock = self.inner.git.repo_write_lock(&workspace_path).await;
        let _repo_guard = repo_lock.lock().await;
        self.ensure_git_write_lease_free(&identity_key).await?;
        self.inner
            .git
            .stage_files(workspace_id, workspace_path, paths)
            .await
    }

    /// Unstages files in `workspace_id`, serialized per physical repository and blocked while an Agent holds the write lease.
    pub async fn git_unstage_files(
        &self,
        workspace_id: Uuid,
        paths: Vec<String>,
    ) -> Result<GitStatusSnapshot, RuntimeError> {
        let (workspace_path, identity_key) = self.resolve_workspace_for_git_write(workspace_id).await?;
        let repo_lock = self.inner.git.repo_write_lock(&workspace_path).await;
        let _repo_guard = repo_lock.lock().await;
        self.ensure_git_write_lease_free(&identity_key).await?;
        self.inner
            .git
            .unstage_files(workspace_id, workspace_path, paths)
            .await
    }

    /// Commits changes in `workspace_id`, serialized per physical repository and blocked while an Agent holds the write lease.
    pub async fn git_commit(
        &self,
        request: GitCommitRequest,
    ) -> Result<GitCommitResult, RuntimeError> {
        let (workspace_path, identity_key) = self
            .resolve_workspace_for_git_write(request.workspace_id)
            .await?;
        let repo_lock = self.inner.git.repo_write_lock(&workspace_path).await;
        let _repo_guard = repo_lock.lock().await;
        self.ensure_git_write_lease_free(&identity_key).await?;
        self.inner
            .git
            .commit(
                request.workspace_id,
                workspace_path,
                request.message,
                request.include_unstaged,
                request.paths,
            )
            .await
    }

    /// Switches branches in `workspace_id`, serialized per physical repository and blocked while an Agent holds the write lease.
    pub async fn git_switch_branch(
        &self,
        workspace_id: Uuid,
        branch_name: String,
    ) -> Result<GitBranchMutationResult, RuntimeError> {
        let (workspace_path, identity_key) = self.resolve_workspace_for_git_write(workspace_id).await?;
        let repo_lock = self.inner.git.repo_write_lock(&workspace_path).await;
        let _repo_guard = repo_lock.lock().await;
        self.ensure_git_write_lease_free(&identity_key).await?;
        self.inner
            .git
            .switch_branch(workspace_id, workspace_path, branch_name)
            .await
    }

    /// Creates and switches to a local branch in `workspace_id`, serialized per repo and blocked by active write leases.
    pub async fn git_create_branch(
        &self,
        workspace_id: Uuid,
        branch_name: String,
        start_point: Option<String>,
    ) -> Result<GitBranchMutationResult, RuntimeError> {
        let (workspace_path, identity_key) = self.resolve_workspace_for_git_write(workspace_id).await?;
        let repo_lock = self.inner.git.repo_write_lock(&workspace_path).await;
        let _repo_guard = repo_lock.lock().await;
        self.ensure_git_write_lease_free(&identity_key).await?;
        self.inner
            .git
            .create_branch(workspace_id, workspace_path, branch_name, start_point)
            .await
    }

    /// Resolves a registered workspace path, its canonical lease `identity_key`, and current write-lease state.
    async fn resolve_workspace_and_lease(
        &self,
        workspace_id: Uuid,
    ) -> Result<(PathBuf, String, bool), RuntimeError> {
        let state = self.inner.state.lock().await;
        let stored = state.store.workspace(workspace_id)?;
        let (_, identity_key, _) = identity_key_for_stored_path(&stored.path.to_string_lossy());
        let busy = state.write_leases.has_active_holder(&identity_key);
        Ok((stored.path, identity_key, busy))
    }

    /// Resolves a workspace for a mutating Git call, rejecting immediately if shutting down or lease-busy.
    async fn resolve_workspace_for_git_write(
        &self,
        workspace_id: Uuid,
    ) -> Result<(PathBuf, String), RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_not_shutting_down()?;
        let stored = state.store.workspace(workspace_id)?;
        let (_, identity_key, _) = identity_key_for_stored_path(&stored.path.to_string_lossy());
        if state.write_leases.has_active_holder(&identity_key) {
            return Err(RuntimeError::GitWriteLeaseBusy);
        }
        Ok((stored.path, identity_key))
    }

    /// Re-verifies under the per-repo write lock that no Agent write lease was acquired before starting `git`.
    async fn ensure_git_write_lease_free(&self, identity_key: &str) -> Result<(), RuntimeError> {
        let state = self.inner.state.lock().await;
        state.ensure_not_shutting_down()?;
        if state.write_leases.has_active_holder(identity_key) {
            return Err(RuntimeError::GitWriteLeaseBusy);
        }
        Ok(())
    }
}
