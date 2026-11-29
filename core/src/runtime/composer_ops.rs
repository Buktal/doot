//! Composer-facing runtime operations: workspace `@` file search and reference validation,
//! plus two-phase attachment staging, cancellation, preview reads, and expiration sweeps.

use std::{path::PathBuf, time::Duration};

use uuid::Uuid;

use crate::{
    RuntimeError,
    attachments::{STAGED_FILE_TTL, STAGED_PART_TTL},
    model::{
        AttachmentSweepReport, StageAttachmentInput, StagedAttachment, WorkspaceFileSearchResponse,
        WorkspaceReference, WorkspaceReferenceValidation,
    },
    workspace_files::validate_workspace_references as validate_workspace_references_sync,
};

use super::AgentRuntime;

impl AgentRuntime {
    /// Searches files and directories inside a local workspace for `@` reference completion.
    /// Enforces `realpath` boundary checks, excludes `.git` and ignored dirs, and rescans once on zero hits.
    pub async fn search_workspace_files(
        &self,
        workspace_path: PathBuf,
        query: String,
        force_rescan: bool,
        limit: Option<usize>,
    ) -> Result<WorkspaceFileSearchResponse, RuntimeError> {
        let index = self.inner.workspace_file_index.clone();
        tokio::task::spawn_blocking(move || {
            let mut guard = index
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.search(&workspace_path, &query, force_rescan, limit)
        })
        .await
        .map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                "workspace file search task failed",
            )))
        })?
    }

    /// Batch-validates structured workspace references for `realpath` boundary, existence, and readability.
    pub async fn validate_workspace_references(
        &self,
        workspace_path: PathBuf,
        references: Vec<WorkspaceReference>,
    ) -> Result<Vec<WorkspaceReferenceValidation>, RuntimeError> {
        tokio::task::spawn_blocking(move || {
            validate_workspace_references_sync(&workspace_path, &references)
        })
        .await
        .map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
                "workspace reference validation task failed",
            )))
        })?
    }

    /// Phase 1: stages one attachment (local file, inline bytes, or oversized text) into `attachments/staged/`.
    /// Enforces the 1 GiB storage quota read-only gate, 50 MiB limit, and per-scope concurrency of 2.
    pub async fn stage_attachment(
        &self,
        scope_key: String,
        staging_id: Option<String>,
        input: StageAttachmentInput,
    ) -> Result<StagedAttachment, RuntimeError> {
        {
            let mut state = self.inner.state.lock().await;
            state.ensure_not_shutting_down()?;
            state.ensure_writable_quota()?;
        }
        self.inner
            .attachments
            .stage(scope_key, staging_id, input)
            .await
    }

    /// Cancels an in-flight staging job or deletes an already-staged pending attachment and its sidecar.
    pub async fn cancel_staged_attachment(&self, attachment_id: &str) -> Result<(), RuntimeError> {
        let attachments = self.inner.attachments.clone();
        let id = attachment_id.to_string();
        tokio::task::spawn_blocking(move || attachments.cancel_staged(&id))
            .await
            .map_err(|_| {
                RuntimeError::Attachment(crate::error::AttachmentError::Invalid(
                    "取消附件暂存任务失败".into(),
                ))
            })?
    }

    /// Reads an image attachment preview as a `data:<mime>;base64,...` URL from claimed or staged storage.
    pub async fn get_attachment_preview(
        &self,
        thread_id: Option<Uuid>,
        attachment_id: &str,
    ) -> Result<Option<String>, RuntimeError> {
        let attachments = self.inner.attachments.clone();
        let id = attachment_id.to_string();
        tokio::task::spawn_blocking(move || attachments.read_preview(thread_id, &id))
            .await
            .map_err(|_| {
                RuntimeError::Attachment(crate::error::AttachmentError::Invalid(
                    "读取附件预览失败".into(),
                ))
            })?
    }

    /// Sweeps expired staging fragments (>1h `.part`) and unclaimed staged files (>24h).
    pub async fn sweep_expired_attachments(&self) -> Result<AttachmentSweepReport, RuntimeError> {
        self.sweep_expired_attachments_with_ttl(STAGED_PART_TTL, STAGED_FILE_TTL)
            .await
    }

    /// Sweeps expired staging fragments and unclaimed staged files using explicit TTL thresholds.
    pub async fn sweep_expired_attachments_with_ttl(
        &self,
        part_ttl: Duration,
        staged_ttl: Duration,
    ) -> Result<AttachmentSweepReport, RuntimeError> {
        let attachments = self.inner.attachments.clone();
        tokio::task::spawn_blocking(move || attachments.sweep_expired(part_ttl, staged_ttl))
            .await
            .map_err(|_| {
                RuntimeError::Attachment(crate::error::AttachmentError::Invalid(
                    "清理过期暂存附件失败".into(),
                ))
            })?
    }
}
