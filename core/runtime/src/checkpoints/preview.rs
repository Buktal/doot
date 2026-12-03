//! Pre-flight restore preview (`turn` and `cumulative`), concurrency guard evaluation,
//! and bounded 8 MiB unified diff queries (`turn` and `restore_preview` modes).

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::{CheckpointError, GitError},
    git::cli::GitCli,
    storage::StoredTurnCheckpoint,
    workspace::normalize_identity_key,
};

use super::{
    classify::{
        PlannedRestoreEntry, classify_scope_entries, collect_full_turn_paths,
        is_safe_repo_relative_path, normalize_rel_path,
    },
    diff_ops::{BoundedDiffOutput, compute_restore_preview_diff, compute_turn_diff},
    service::CheckpointService,
    types::{
        CHECKPOINT_DIFF_TRUNCATED_MARKER, CheckpointDiffMode, CheckpointDiffRequest,
        CheckpointDiffResult, CheckpointRestoreBlockedReason, CheckpointRestoreFileClassification,
        CheckpointRestorePreview, CheckpointRestorePreviewFile, CheckpointRestoreScope,
        CheckpointStatus, PreviewCheckpointRestoreRequest,
    },
};

/// Complete restore plan built for one `(thread_id, turn_id, scope)` request.
#[derive(Clone, Debug)]
pub(super) struct ComputedRestorePlan {
    pub repo_root: PathBuf,
    pub execution_root: String,
    pub target_status: CheckpointStatus,
    pub included_checkpoints: Vec<StoredTurnCheckpoint>,
    pub included_turn_ids: Vec<Uuid>,
    pub entries: Vec<PlannedRestoreEntry>,
    pub checkpoint_ref_missing: bool,
}

impl CheckpointService {
    /// Computes per-file safety and external-modification conflict classifications plus concurrency
    /// guards for restoring one turn (`turn`) or a contiguous range of turns (`cumulative`).
    pub async fn preview_checkpoint_restore(
        &self,
        request: PreviewCheckpointRestoreRequest,
    ) -> Result<CheckpointRestorePreview, RuntimeError> {
        let thread = self.inner.runtime.thread_record(request.thread_id).await?;
        let plan = self
            .build_restore_plan(
                request.thread_id,
                request.turn_id,
                request.scope,
                &request.unsaved_paths,
            )
            .await?;

        let blocked_reason = self
            .evaluate_blocked_reason(request.thread_id, &thread, &plan)
            .await?;

        let mut safe_count = 0u32;
        let mut external_modified_count = 0u32;
        let mut unsaved_in_editor_count = 0u32;
        let mut unavailable_count = 0u32;

        let files: Vec<CheckpointRestorePreviewFile> = plan
            .entries
            .into_iter()
            .map(|entry| {
                match entry.classification {
                    CheckpointRestoreFileClassification::Safe => safe_count += 1,
                    CheckpointRestoreFileClassification::ExternalModified => {
                        external_modified_count += 1
                    }
                    CheckpointRestoreFileClassification::UnsavedInEditor => {
                        unsaved_in_editor_count += 1
                    }
                    CheckpointRestoreFileClassification::Unavailable => unavailable_count += 1,
                }
                CheckpointRestorePreviewFile {
                    path: entry.path,
                    old_path: entry.old_path,
                    kind: entry.kind,
                    classification: entry.classification,
                    default_selected: entry.default_selected,
                    additions: entry.additions,
                    deletions: entry.deletions,
                    is_binary: entry.is_binary,
                    reason: entry.reason,
                    source_turn_id: entry.source_turn_id,
                }
            })
            .collect();

        Ok(CheckpointRestorePreview {
            thread_id: request.thread_id,
            turn_id: request.turn_id,
            scope: request.scope,
            execution_root: plan.execution_root,
            included_turn_ids: plan.included_turn_ids,
            files,
            safe_count,
            external_modified_count,
            unsaved_in_editor_count,
            unavailable_count,
            can_apply: blocked_reason.is_none(),
            blocked_reason,
        })
    }

    /// Returns a bounded unified diff (<= `policy.diff_max_bytes`, default 8 MiB) for one turn's
    /// attributed changes (`turn`) or restore impact (`restore_preview`: current disk vs `before`).
    pub async fn get_checkpoint_diff(
        &self,
        request: CheckpointDiffRequest,
    ) -> Result<CheckpointDiffResult, RuntimeError> {
        let _ = self.inner.runtime.thread_record(request.thread_id).await?;
        let target = self
            .inner
            .runtime
            .turn_checkpoint(request.thread_id, request.turn_id)
            .await?
            .ok_or(RuntimeError::Checkpoint(CheckpointError::NotFound))?;

        let requested_path = request
            .path
            .as_deref()
            .map(normalize_rel_path)
            .filter(|p| !p.is_empty());
        if let Some(ref p) = requested_path
            && !is_safe_repo_relative_path(p)
        {
            return Err(RuntimeError::Git(GitError::InvalidPath(p.clone())));
        }

        let max_bytes = self.inner.policy.diff_max_bytes;
        let output = match request.mode {
            CheckpointDiffMode::Turn => {
                self.compute_turn_diff_for_checkpoint(&target, requested_path.as_deref(), max_bytes)
                    .await?
            }
            CheckpointDiffMode::RestorePreview => {
                let scope = request.scope.unwrap_or(CheckpointRestoreScope::Turn);
                self.compute_restore_preview_diff_for_scope(
                    request.thread_id,
                    request.turn_id,
                    scope,
                    requested_path.as_deref(),
                    max_bytes,
                )
                .await?
            }
        };

        Ok(CheckpointDiffResult {
            thread_id: request.thread_id,
            turn_id: request.turn_id,
            mode: request.mode,
            path: requested_path,
            diff: output.diff,
            truncated: output.truncated,
            total_bytes: output.total_bytes,
        })
    }

    /// Computes a bounded `before..after` turn diff scoped to attributed paths or one selected path.
    async fn compute_turn_diff_for_checkpoint(
        &self,
        target: &StoredTurnCheckpoint,
        requested_path: Option<&str>,
        max_bytes: usize,
    ) -> Result<BoundedDiffOutput, RuntimeError> {
        let Some(repo_root_str) = target.repo_root.as_deref() else {
            return Err(RuntimeError::Checkpoint(CheckpointError::Unavailable));
        };
        let (Some(before_commit), Some(after_commit)) =
            (target.before_commit.clone(), target.after_commit.clone())
        else {
            return Err(RuntimeError::Checkpoint(CheckpointError::Unavailable));
        };
        let repo_root = PathBuf::from(repo_root_str);
        if !repo_root.is_dir() {
            return Err(RuntimeError::Checkpoint(CheckpointError::Unavailable));
        }

        let cli = Arc::clone(&self.inner.cli);
        let target_clone = target.clone();
        let req_path = requested_path.map(str::to_string);
        self.run_blocking("checkpoint turn diff failed", move || {
            let paths: Vec<String> = if let Some(single) = req_path {
                let mut list = vec![single.clone()];
                if let Some(renamed) = target_clone
                    .files
                    .iter()
                    .find(|f| f.path == single)
                    .and_then(|f| f.old_path.clone())
                {
                    list.push(renamed);
                }
                list
            } else {
                collect_full_turn_paths(&cli, &repo_root, &target_clone)?
            };
            compute_turn_diff(
                &cli,
                &repo_root,
                &before_commit,
                &after_commit,
                Some(&paths),
                max_bytes,
            )
        })
        .await
    }

    /// Computes a bounded `current disk -> before` unified diff for `turn` or `cumulative` restore preview.
    async fn compute_restore_preview_diff_for_scope(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        scope: CheckpointRestoreScope,
        requested_path: Option<&str>,
        max_bytes: usize,
    ) -> Result<BoundedDiffOutput, RuntimeError> {
        let plan = self
            .build_restore_plan(thread_id, turn_id, scope, &[])
            .await?;
        if plan.checkpoint_ref_missing || !plan.repo_root.is_dir() {
            return Err(RuntimeError::Checkpoint(CheckpointError::Unavailable));
        }

        let mut commit_order: Vec<String> = Vec::new();
        let mut paths_by_commit: HashMap<String, Vec<String>> = HashMap::new();
        for entry in &plan.entries {
            if let Some(wanted) = requested_path
                && entry.path != wanted
            {
                continue;
            }
            if entry.classification == CheckpointRestoreFileClassification::Unavailable {
                continue;
            }
            let group = paths_by_commit
                .entry(entry.target_before_commit.clone())
                .or_insert_with(|| {
                    commit_order.push(entry.target_before_commit.clone());
                    Vec::new()
                });
            group.push(entry.path.clone());
            if let Some(ref old_p) = entry.old_path {
                group.push(old_p.clone());
            }
        }

        let cli = Arc::clone(&self.inner.cli);
        let repo_root = plan.repo_root;
        self.run_blocking("checkpoint restore preview diff failed", move || {
            combine_restore_preview_diffs(
                &cli,
                &repo_root,
                &commit_order,
                &paths_by_commit,
                max_bytes,
            )
        })
        .await
    }

    /// Resolves scope checkpoints, aggregates paths, and classifies every file against live disk & unsaved buffers.
    pub(super) async fn build_restore_plan(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        scope: CheckpointRestoreScope,
        unsaved_paths: &[String],
    ) -> Result<ComputedRestorePlan, RuntimeError> {
        let target = self
            .inner
            .runtime
            .turn_checkpoint(thread_id, turn_id)
            .await?
            .ok_or(RuntimeError::Checkpoint(CheckpointError::NotFound))?;

        let included_checkpoints = self
            .resolve_scope_checkpoints(thread_id, &target, scope)
            .await?;
        let included_turn_ids: Vec<Uuid> = included_checkpoints.iter().map(|c| c.turn_id).collect();
        let execution_root = target.execution_root.clone();
        let target_status = target.status;

        let Some(repo_root_str) = target.repo_root.clone() else {
            return Ok(ComputedRestorePlan {
                repo_root: PathBuf::from(&execution_root),
                execution_root,
                target_status,
                included_checkpoints,
                included_turn_ids,
                entries: Vec::new(),
                checkpoint_ref_missing: true,
            });
        };
        let repo_root = PathBuf::from(repo_root_str);
        if !repo_root.is_dir() {
            return Ok(ComputedRestorePlan {
                repo_root,
                execution_root,
                target_status,
                included_checkpoints,
                included_turn_ids,
                entries: Vec::new(),
                checkpoint_ref_missing: true,
            });
        }

        let cli = Arc::clone(&self.inner.cli);
        let timeout = self.inner.policy.git_op_timeout;
        let exec_path = PathBuf::from(&execution_root);
        let unsaved_owned: Vec<String> = unsaved_paths.to_vec();
        let checkpoints_clone = included_checkpoints.clone();
        let repo_clone = repo_root.clone();

        let (entries, checkpoint_ref_missing) = self
            .run_blocking("checkpoint preview classification failed", move || {
                classify_scope_entries(
                    &cli,
                    &repo_clone,
                    &exec_path,
                    &checkpoints_clone,
                    &unsaved_owned,
                    timeout,
                )
            })
            .await?;

        Ok(ComputedRestorePlan {
            repo_root,
            execution_root,
            target_status,
            included_checkpoints,
            included_turn_ids,
            entries,
            checkpoint_ref_missing,
        })
    }

    /// Selects the ordered chronological checkpoints covered by `scope` (`turn` or `cumulative`).
    async fn resolve_scope_checkpoints(
        &self,
        thread_id: Uuid,
        target: &StoredTurnCheckpoint,
        scope: CheckpointRestoreScope,
    ) -> Result<Vec<StoredTurnCheckpoint>, RuntimeError> {
        if scope == CheckpointRestoreScope::Turn {
            return Ok(vec![target.clone()]);
        }
        let mut chronological = self
            .inner
            .runtime
            .list_thread_checkpoints(thread_id)
            .await?;
        chronological.reverse();
        let target_exec_key = normalize_identity_key(&target.execution_root);
        let Some(start_idx) = chronological
            .iter()
            .position(|c| c.turn_id == target.turn_id)
        else {
            return Ok(vec![target.clone()]);
        };
        let mut selected = Vec::new();
        for (offset, cp) in chronological.into_iter().skip(start_idx).enumerate() {
            if offset == 0 {
                selected.push(cp);
                continue;
            }
            if normalize_identity_key(&cp.execution_root) != target_exec_key {
                continue;
            }
            if matches!(
                cp.status,
                CheckpointStatus::Ready | CheckpointStatus::PartiallyRestored
            ) && cp.before_commit.is_some()
                && cp.after_commit.is_some()
            {
                selected.push(cp);
            }
        }
        Ok(selected)
    }

    /// Evaluates concurrency, worktree, ref, and interrupted-restore guards in strict priority order.
    async fn evaluate_blocked_reason(
        &self,
        thread_id: Uuid,
        thread: &crate::model::Thread,
        plan: &ComputedRestorePlan,
    ) -> Result<Option<CheckpointRestoreBlockedReason>, RuntimeError> {
        let root_key = normalize_identity_key(&plan.execution_root);
        if self
            .inner
            .active_restores
            .has_active_for(thread_id, &root_key)
        {
            return Ok(Some(CheckpointRestoreBlockedReason::RestoreInProgress));
        }

        let guards = self
            .inner
            .runtime
            .inspect_thread_checkpoint_guards(thread_id)
            .await?;
        if guards.has_interrupted_restore {
            return Ok(Some(
                CheckpointRestoreBlockedReason::InterruptedRestorePending,
            ));
        }
        let exec_path = Path::new(&plan.execution_root);
        if !thread.execution_root_available
            || !exec_path.is_dir()
            || self.inner.removal_gate.is_removing(exec_path)
        {
            return Ok(Some(CheckpointRestoreBlockedReason::WorktreeUnavailable));
        }

        let restorable_status = matches!(
            plan.target_status,
            CheckpointStatus::Ready | CheckpointStatus::PartiallyRestored
        );
        let has_selectable = plan
            .entries
            .iter()
            .any(|e| e.classification != CheckpointRestoreFileClassification::Unavailable);
        if !restorable_status || plan.checkpoint_ref_missing || !has_selectable {
            return Ok(Some(CheckpointRestoreBlockedReason::CheckpointUnavailable));
        }
        if guards.has_pending_interaction {
            return Ok(Some(CheckpointRestoreBlockedReason::PendingInteraction));
        }
        if guards.has_active_turn {
            return Ok(Some(CheckpointRestoreBlockedReason::TurnActive));
        }
        if guards.has_queued_turn {
            return Ok(Some(CheckpointRestoreBlockedReason::TurnQueued));
        }
        if guards.write_lease_busy {
            return Ok(Some(CheckpointRestoreBlockedReason::WriteLeaseBusy));
        }
        Ok(None)
    }
}

/// Combines per-commit restore preview diffs while strictly enforcing `max_bytes` and `\n\n[truncated]`.
fn combine_restore_preview_diffs(
    cli: &GitCli,
    repo_root: &Path,
    commit_order: &[String],
    paths_by_commit: &HashMap<String, Vec<String>>,
    max_bytes: usize,
) -> Result<BoundedDiffOutput, RuntimeError> {
    let mut combined = String::new();
    let mut total_bytes: u64 = 0;
    let mut truncated = false;

    for before_commit in commit_order {
        let Some(paths) = paths_by_commit.get(before_commit) else {
            continue;
        };
        let remaining = max_bytes.saturating_sub(combined.len());
        let out = compute_restore_preview_diff(cli, repo_root, before_commit, paths, remaining)?;
        total_bytes = total_bytes.saturating_add(out.total_bytes);
        if out.truncated || combined.len().saturating_add(out.diff.len()) > max_bytes {
            let marker = CHECKPOINT_DIFF_TRUNCATED_MARKER;
            let clean_piece = out.diff.strip_suffix(marker).unwrap_or(&out.diff);
            let budget = max_bytes.saturating_sub(marker.len());
            let mut merged = combined;
            merged.push_str(clean_piece);
            let mut bytes = merged.into_bytes();
            bytes.truncate(budget);
            let mut final_diff = crate::git::cli::decode_utf8_prefix_tolerant(&bytes);
            final_diff.push_str(marker);
            combined = final_diff;
            truncated = true;
            break;
        }
        combined.push_str(&out.diff);
    }

    Ok(BoundedDiffOutput {
        diff: combined,
        truncated,
        total_bytes,
    })
}
