//! Workspace checkpoint subsystem facade exposing hidden Git ref capture,
//! scratch capture index caching, `HEAD` reflog attribution filtering,
//! bounded unified diff queries, batch ref deletion, and cross-layer checkpoint DTOs.

pub(crate) mod attribution;
pub(crate) mod capture_index;
pub(crate) mod diff_ops;
pub(crate) mod git_capture;
pub(crate) mod git_exec;
pub(crate) mod object_publish;
pub mod types;

#[cfg(test)]
mod tests;

// Facade re-exports consumed by CheckpointService runtime orchestration (Ticket #106).
pub use self::types::{
    ActiveCheckpointRestoreSummary, CAPTURE_INDEX_IDLE_TTL_MS, CHECKPOINT_AUTHOR_EMAIL,
    CHECKPOINT_AUTHOR_NAME, CHECKPOINT_BASELINE_TIMEOUT_MS, CHECKPOINT_DIFF_MAX_BYTES,
    CHECKPOINT_DIFF_TRUNCATED_MARKER, CHECKPOINT_GIT_OP_TIMEOUT_MS,
    CHECKPOINT_HEAD_REFLOG_SCAN_LIMIT, CHECKPOINT_NESTED_REPO_BUDGET_MS,
    CHECKPOINT_NESTED_REPO_MAX_CANDIDATES, CHECKPOINT_REFS_PREFIX, CheckpointDiffMode,
    CheckpointDiffRequest, CheckpointDiffResult, CheckpointFileChangeKind, CheckpointFileSummary,
    CheckpointRestoreBlockedReason, CheckpointRestoreFileClassification, CheckpointRestorePreview,
    CheckpointRestorePreviewFile, CheckpointRestoreScope, CheckpointRestoreTxStatus,
    CheckpointStatus, InterruptedCheckpointRestore, MAX_CAPTURE_INDEXES_PER_REPO,
    MAX_CHECKPOINT_FILES_SUMMARY, MAX_CHECKPOINTS_PER_THREAD, PreviewCheckpointRestoreRequest,
    RestoreCheckpointRequest, RestoreCheckpointResult, RollbackInterruptedRestoreResult,
    TurnCheckpointSummary, after_ref_name, before_ref_name, pre_restore_ref_name,
    thread_ref_prefix,
};
#[allow(dead_code, unused_imports)]
pub(crate) use self::{
    attribution::{ComputedTurnChanges, compute_turn_changes},
    capture_index::{CaptureIndexPolicy, remove_capture_indexes_for_scopes},
    diff_ops::{
        BoundedDiffOutput, compute_restore_preview_diff, compute_turn_diff, delete_checkpoint_refs,
        list_checkpoint_refs, resolve_checkpoint_ref,
    },
    git_capture::{
        CaptureOutcome, CaptureSnapshotRequest, CapturedSnapshot, capture_checkpoint_snapshot,
    },
};
