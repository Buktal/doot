//! Tauri IPC command handlers for workspace checkpoints: bounded turn/restore diff inspection,
//! pre-flight restore conflict classification preview, transactional selective file restore,
//! and interrupted-restore rollback or dismissal.

use pamu_agent_runtime::{
    CheckpointError, RuntimeError,
    checkpoints::{
        CheckpointDiffRequest, CheckpointDiffResult, CheckpointRestorePreview,
        PreviewCheckpointRestoreRequest, RestoreCheckpointRequest, RestoreCheckpointResult,
        RollbackInterruptedRestoreResult,
    },
};
use uuid::Uuid;

use super::{HostCommandError, HostResult, MainWindow};

/// Returns a bounded unified diff (<= 8 MiB) for one turn's checkpoint or restore impact preview.
#[tauri::command]
pub async fn agent_get_checkpoint_diff(
    _main: MainWindow,
    request: CheckpointDiffRequest,
) -> HostResult<CheckpointDiffResult> {
    let _ = request;
    Err(HostCommandError::from(RuntimeError::Checkpoint(
        CheckpointError::Unavailable,
    )))
}

/// Computes per-file safety and external-modification conflict classifications before checkpoint restore.
#[tauri::command]
pub async fn agent_preview_checkpoint_restore(
    _main: MainWindow,
    request: PreviewCheckpointRestoreRequest,
) -> HostResult<CheckpointRestorePreview> {
    let _ = request;
    Err(HostCommandError::from(RuntimeError::Checkpoint(
        CheckpointError::Unavailable,
    )))
}

/// Executes a transactional worktree-only checkpoint restore for the user-confirmed file selection.
#[tauri::command]
pub async fn agent_restore_checkpoint(
    _main: MainWindow,
    request: RestoreCheckpointRequest,
) -> HostResult<RestoreCheckpointResult> {
    let _ = request;
    Err(HostCommandError::from(RuntimeError::Checkpoint(
        CheckpointError::Unavailable,
    )))
}

/// Rolls back an interrupted checkpoint restore transaction to its captured `pre-restore` snapshot.
#[tauri::command]
pub async fn agent_rollback_interrupted_restore(
    _main: MainWindow,
    thread_id: Uuid,
    tx_id: Uuid,
) -> HostResult<RollbackInterruptedRestoreResult> {
    let _ = (thread_id, tx_id);
    Err(HostCommandError::from(RuntimeError::Checkpoint(
        CheckpointError::Unavailable,
    )))
}

/// Dismisses an interrupted checkpoint restore banner, keeping the current working tree as-is.
#[tauri::command]
pub async fn agent_dismiss_interrupted_restore(
    _main: MainWindow,
    thread_id: Uuid,
    tx_id: Uuid,
) -> HostResult<()> {
    let _ = (thread_id, tx_id);
    Err(HostCommandError::from(RuntimeError::Checkpoint(
        CheckpointError::Unavailable,
    )))
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        agent_get_checkpoint_diff,
        agent_preview_checkpoint_restore,
        agent_restore_checkpoint,
        agent_rollback_interrupted_restore,
        agent_dismiss_interrupted_restore,
    ]
);
