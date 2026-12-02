//! Live worktree reconciliation, start-ref probing, capacity counting, porcelain lookup,
//! and removal blocker collection on `ManagedWorktreeService`.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::GitError,
    workspace::{
        extract_managed_worktree_parts, normalize_identity_key, verify_linked_git_worktree,
    },
};

use super::{
    git_ops::{
        PorcelainWorktree, SourceRepo, detect_initialized_submodules, list_merge_bases,
        list_porcelain_worktrees, list_start_refs, probe_dirty_status, resolve_source_repo,
    },
    service::ManagedWorktreeService,
    types::{
        ManagedWorktreeHealth, ManagedWorktreeInfo, ManagedWorktreeListResult,
        ManagedWorktreeThreadRef, PAMU_CREATE_LOCK_REASON_PREFIX, WorktreeCreationRecord,
        WorktreeRemovalBlocker, WorktreeRemovalBlockerKind, WorktreeStartRefsResult,
    },
};

impl ManagedWorktreeService {
    /// Lists available local branches, remote-tracking branches, and `HEAD` for `workspace_id` without fetching.
    pub async fn list_start_refs(
        &self,
        workspace_id: Uuid,
    ) -> Result<WorktreeStartRefsResult, RuntimeError> {
        let workspace_path = self.inner.runtime.workspace_path(workspace_id).await?;
        let cli = Arc::clone(&self.inner.cli);
        self.run_blocking(
            "worktree list start refs failed",
            move || match resolve_source_repo(&cli, &workspace_path) {
                Ok(source) => list_start_refs(&cli, workspace_id, &source),
                Err(RuntimeError::Git(GitError::NotRepository)) => Ok(WorktreeStartRefsResult {
                    workspace_id,
                    is_git_repo: false,
                    head: None,
                    local_branches: Vec::new(),
                    remote_branches: Vec::new(),
                }),
                Err(err) => Err(err),
            },
        )
        .await
    }

    /// Reconciles live `git worktree list --porcelain -z`, managed roots, associated threads,
    /// dirty status, and active creations for `workspace_id`.
    pub async fn list(
        &self,
        workspace_id: Uuid,
    ) -> Result<ManagedWorktreeListResult, RuntimeError> {
        let workspace_path = self.inner.runtime.workspace_path(workspace_id).await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let active_creations = self.inner.creations.active_records(Some(workspace_id));
        let cli = Arc::clone(&self.inner.cli);

        let source_opt = self
            .run_blocking("worktree resolve repo failed", {
                let cli = Arc::clone(&cli);
                let ws_path = workspace_path.clone();
                move || match resolve_source_repo(&cli, &ws_path) {
                    Ok(source) => Ok(Some(source)),
                    Err(RuntimeError::Git(GitError::NotRepository)) => Ok(None),
                    Err(err) => Err(err),
                }
            })
            .await?;

        let Some(source) = source_opt else {
            return Ok(ManagedWorktreeListResult {
                workspace_id,
                is_git_repo: false,
                workspace_count: 0,
                workspace_limit: self.inner.policy.max_per_workspace,
                global_count: 0,
                global_limit: self.inner.policy.max_global,
                worktrees: Vec::new(),
            });
        };

        let (entries, merge_bases) = self
            .run_blocking("worktree list porcelain failed", {
                let cli = Arc::clone(&cli);
                let source_root = source.source_root.clone();
                let common_dir = source.git_common_dir.clone();
                move || {
                    let entries = list_porcelain_worktrees(&cli, &source_root)?;
                    let bases = list_merge_bases(&cli, &common_dir);
                    Ok((entries, bases))
                }
            })
            .await?;

        let mut worktrees = Vec::new();
        let mut seen_keys = HashSet::new();

        for entry in entries {
            if entry.bare {
                continue;
            }
            if let Some(info) = self
                .reconcile_porcelain_entry(
                    workspace_id,
                    &workspace_path,
                    &source,
                    &entry,
                    &managed_roots,
                    &merge_bases,
                    &active_creations,
                )
                .await?
            {
                seen_keys.insert(normalize_identity_key(&info.path.replace('\\', "/")));
                worktrees.push(info);
            }
        }

        // Include in-flight creations whose paths have been allocated before `git worktree list` sees them.
        for creation in &active_creations {
            let Some(wt_path) = creation.worktree_path.as_deref() else {
                continue;
            };
            let key = normalize_identity_key(&wt_path.replace('\\', "/"));
            if !seen_keys.insert(key) {
                continue;
            }
            let Some((bucket, repo_name)) =
                extract_managed_worktree_parts(Path::new(wt_path), &managed_roots)
            else {
                continue;
            };
            let exec_path = creation
                .execution_path
                .clone()
                .unwrap_or_else(|| wt_path.to_string());
            let exec_key = normalize_identity_key(&exec_path);
            worktrees.push(ManagedWorktreeInfo {
                workspace_id,
                path: wt_path.to_string(),
                execution_path: exec_path,
                execution_root_key: exec_key,
                bucket,
                repo_name,
                branch: creation.branch_name.clone(),
                head_oid: None,
                merge_base: creation.start_ref.clone(),
                health: ManagedWorktreeHealth::Creating,
                locked: true,
                lock_reason: Some(format!(
                    "{PAMU_CREATE_LOCK_REASON_PREFIX}{}",
                    creation.operation_id
                )),
                prunable: false,
                prunable_reason: None,
                has_submodules: false,
                dirty: None,
                threads: Vec::new(),
                active_operation_id: Some(creation.operation_id),
            });
        }

        let (workspace_count, global_count) = self
            .count_capacity_usage(&source.git_common_dir_key, workspace_id, &managed_roots)
            .await?;

        Ok(ManagedWorktreeListResult {
            workspace_id,
            is_git_repo: true,
            workspace_count,
            workspace_limit: self.inner.policy.max_per_workspace,
            global_count,
            global_limit: self.inner.policy.max_global,
            worktrees,
        })
    }

    /// Reconciles one `PorcelainWorktree` entry against managed roots, bidirectional Git checks,
    /// associated threads, dirty state, and active creation records.
    #[allow(clippy::too_many_arguments)]
    async fn reconcile_porcelain_entry(
        &self,
        workspace_id: Uuid,
        workspace_path: &Path,
        source: &SourceRepo,
        entry: &PorcelainWorktree,
        managed_roots: &[PathBuf],
        merge_bases: &HashMap<String, String>,
        active_creations: &[WorktreeCreationRecord],
    ) -> Result<Option<ManagedWorktreeInfo>, RuntimeError> {
        let exists_on_disk = !entry.prunable && entry.path.is_dir();
        let canonical_candidate = if exists_on_disk {
            dunce::canonicalize(&entry.path).unwrap_or_else(|_| entry.path.clone())
        } else {
            entry.path.clone()
        };

        let Some((bucket, repo_name)) =
            extract_managed_worktree_parts(&canonical_candidate, managed_roots)
        else {
            return Ok(None);
        };

        let (verified_path, execution_path, dirty, has_submodules) = if exists_on_disk {
            let cli = Arc::clone(&self.inner.cli);
            let ws_path = workspace_path.to_path_buf();
            let cand = canonical_candidate.clone();
            let inspected = self
                .run_blocking("worktree inspect entry failed", move || {
                    let Some(verified) = verify_linked_git_worktree(&ws_path, &cand) else {
                        return Ok(None);
                    };
                    let dirty = probe_dirty_status(&cli, &verified.worktree_toplevel).ok();
                    let submodules = detect_initialized_submodules(
                        &cli,
                        &verified.worktree_toplevel,
                        &verified.git_dir,
                    );
                    Ok(Some((verified, dirty, submodules)))
                })
                .await?;
            let Some((verified, dirty, submodules)) = inspected else {
                return Ok(None);
            };
            (
                verified.worktree_toplevel,
                verified.execution_path,
                dirty,
                submodules,
            )
        } else {
            let exec_path = match source.relative_subdir.as_deref() {
                Some(subdir) => canonical_candidate.join(subdir),
                None => canonical_candidate.clone(),
            };
            (canonical_candidate, exec_path, None, false)
        };

        let associated = self
            .inner
            .runtime
            .find_threads_by_worktree_path(&verified_path)
            .await?;
        let thread_refs: Vec<ManagedWorktreeThreadRef> = associated
            .into_iter()
            .filter(|thread| thread.workspace_id == Some(workspace_id))
            .map(|thread| ManagedWorktreeThreadRef {
                thread_id: thread.id,
                title: thread.title,
                archived: thread.archived_at.is_some(),
                updated_at: thread.updated_at,
            })
            .collect();

        let path_str = verified_path.to_string_lossy().into_owned();
        let path_key = normalize_identity_key(&path_str.replace('\\', "/"));
        let active_op_id = active_creations
            .iter()
            .find(|rec| {
                rec.worktree_path
                    .as_deref()
                    .is_some_and(|raw| normalize_identity_key(&raw.replace('\\', "/")) == path_key)
            })
            .map(|rec| rec.operation_id);

        let is_crash_leftover = entry.locked
            && entry
                .lock_reason
                .as_deref()
                .is_some_and(|reason| reason.starts_with(PAMU_CREATE_LOCK_REASON_PREFIX))
            && active_op_id.is_none();

        let health = if active_op_id.is_some() {
            ManagedWorktreeHealth::Creating
        } else if !exists_on_disk {
            ManagedWorktreeHealth::Missing
        } else if is_crash_leftover {
            ManagedWorktreeHealth::CrashLeftover
        } else if thread_refs.is_empty() {
            ManagedWorktreeHealth::Orphan
        } else {
            ManagedWorktreeHealth::Ready
        };

        let merge_base = entry
            .branch
            .as_deref()
            .and_then(|branch| merge_bases.get(branch))
            .cloned();
        let exec_str = execution_path.to_string_lossy().into_owned();
        let exec_key = normalize_identity_key(&exec_str);

        Ok(Some(ManagedWorktreeInfo {
            workspace_id,
            path: path_str,
            execution_path: exec_str,
            execution_root_key: exec_key,
            bucket,
            repo_name,
            branch: entry.branch.clone(),
            head_oid: entry.head_oid.clone(),
            merge_base,
            health,
            locked: entry.locked,
            lock_reason: entry.lock_reason.clone(),
            prunable: entry.prunable || !exists_on_disk,
            prunable_reason: entry.prunable_reason.clone(),
            has_submodules,
            dirty,
            threads: thread_refs,
            active_operation_id: active_op_id,
        }))
    }

    /// Collects all live occupancy blockers for one worktree (`Creating`, `ActiveTurn`, `QueuedTurn`,
    /// `PendingInteraction`, `ActiveTerminal`, `UnsavedFile`), optionally ignoring `exclude_thread_id`.
    pub(super) async fn collect_blockers(
        &self,
        workspace_id: Uuid,
        worktree_toplevel: &Path,
        execution_root_key: &str,
        exclude_thread_id: Option<Uuid>,
    ) -> Vec<WorktreeRemovalBlocker> {
        let mut blockers = Vec::new();

        let creating = self.inner.creations.active_for_path(worktree_toplevel);
        if !creating.is_empty() {
            blockers.push(WorktreeRemovalBlocker {
                kind: WorktreeRemovalBlockerKind::Creating,
                count: creating.len(),
                labels: creating
                    .into_iter()
                    .filter_map(|rec| rec.branch_name)
                    .collect(),
            });
        }

        let thread_activity = self
            .inner
            .runtime
            .blocking_thread_activity_for_execution_root(execution_root_key, exclude_thread_id)
            .await;
        if !thread_activity.active_turns.is_empty() {
            blockers.push(WorktreeRemovalBlocker {
                kind: WorktreeRemovalBlockerKind::ActiveTurn,
                count: thread_activity.active_turns.len(),
                labels: thread_activity.active_turns,
            });
        }
        if !thread_activity.queued_turns.is_empty() {
            blockers.push(WorktreeRemovalBlocker {
                kind: WorktreeRemovalBlockerKind::QueuedTurn,
                count: thread_activity.queued_turns.len(),
                labels: thread_activity.queued_turns,
            });
        }
        if !thread_activity.pending_interactions.is_empty() {
            blockers.push(WorktreeRemovalBlocker {
                kind: WorktreeRemovalBlockerKind::PendingInteraction,
                count: thread_activity.pending_interactions.len(),
                labels: thread_activity.pending_interactions,
            });
        }

        let terminal_labels = self
            .inner
            .terminals
            .active_terminal_labels_for_execution_root(workspace_id, execution_root_key);
        if !terminal_labels.is_empty() {
            blockers.push(WorktreeRemovalBlocker {
                kind: WorktreeRemovalBlockerKind::ActiveTerminal,
                count: terminal_labels.len(),
                labels: terminal_labels,
            });
        }

        let unsaved_provider = self
            .inner
            .unsaved_provider
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let mut unsaved =
            unsaved_provider.unsaved_files_for_execution_root(workspace_id, execution_root_key);
        let toplevel_key = normalize_identity_key(&worktree_toplevel.to_string_lossy());
        if toplevel_key != execution_root_key {
            let mut seen_paths: HashSet<String> = unsaved
                .iter()
                .map(|item| item.relative_path.clone())
                .collect();
            for item in
                unsaved_provider.unsaved_files_for_execution_root(workspace_id, &toplevel_key)
            {
                if seen_paths.insert(item.relative_path.clone()) {
                    unsaved.push(item);
                }
            }
        }
        if !unsaved.is_empty() {
            blockers.push(WorktreeRemovalBlocker {
                kind: WorktreeRemovalBlockerKind::UnsavedFile,
                count: unsaved.len(),
                labels: unsaved.into_iter().map(|item| item.relative_path).collect(),
            });
        }

        blockers
    }

    /// Counts current managed worktrees (including in-flight creations) for `(workspace_id, global)`.
    pub(super) async fn count_capacity_usage(
        &self,
        target_common_dir_key: &str,
        target_workspace_id: Uuid,
        managed_roots: &[PathBuf],
    ) -> Result<(usize, usize), RuntimeError> {
        let workspaces = self.inner.runtime.workspaces().await?;
        let active_creations = self.inner.creations.active_records(None);
        let cli = Arc::clone(&self.inner.cli);
        let target_key = target_common_dir_key.to_string();
        let roots = managed_roots.to_vec();

        let (mut ws_paths, mut global_paths) = self
            .run_blocking("worktree count capacity failed", move || {
                let mut seen_repos = HashSet::new();
                let mut ws_paths = HashSet::new();
                let mut global_paths = HashSet::new();

                for workspace in workspaces {
                    if !workspace.available {
                        continue;
                    }
                    let Ok(source) = resolve_source_repo(&cli, &workspace.path) else {
                        continue;
                    };
                    if !seen_repos.insert(source.git_common_dir_key.clone()) {
                        continue;
                    }
                    let Ok(entries) = list_porcelain_worktrees(&cli, &source.source_root) else {
                        continue;
                    };
                    let is_target_repo = source.git_common_dir_key == target_key;
                    for entry in entries {
                        if entry.bare {
                            continue;
                        }
                        if extract_managed_worktree_parts(&entry.path, &roots).is_none() {
                            continue;
                        }
                        let real = dunce::canonicalize(&entry.path).unwrap_or(entry.path);
                        let key =
                            normalize_identity_key(&real.to_string_lossy().replace('\\', "/"));
                        global_paths.insert(key.clone());
                        if is_target_repo {
                            ws_paths.insert(key);
                        }
                    }
                }
                Ok((ws_paths, global_paths))
            })
            .await?;

        let mut ws_extra = 0usize;
        let mut global_extra = 0usize;
        for creation in active_creations {
            match creation.worktree_path.as_deref() {
                Some(path) => {
                    let key = normalize_identity_key(&path.replace('\\', "/"));
                    if global_paths.insert(key.clone()) {
                        if creation.workspace_id == target_workspace_id {
                            ws_paths.insert(key);
                        }
                    } else if creation.workspace_id == target_workspace_id {
                        ws_paths.insert(key);
                    }
                }
                None => {
                    global_extra += 1;
                    if creation.workspace_id == target_workspace_id {
                        ws_extra += 1;
                    }
                }
            }
        }

        Ok((ws_paths.len() + ws_extra, global_paths.len() + global_extra))
    }

    /// Finds the registered `PorcelainWorktree` matching `candidate_path` in `source_root`.
    pub(super) async fn find_registered_porcelain(
        &self,
        source_root: &Path,
        candidate_path: &Path,
    ) -> Result<Option<PorcelainWorktree>, RuntimeError> {
        let cli = Arc::clone(&self.inner.cli);
        let source_root = source_root.to_path_buf();
        let wanted_key =
            normalize_identity_key(&candidate_path.to_string_lossy().replace('\\', "/"));
        self.run_blocking("worktree lookup porcelain failed", move || {
            let entries = list_porcelain_worktrees(&cli, &source_root)?;
            Ok(entries.into_iter().find(|entry| {
                let real = dunce::canonicalize(&entry.path).unwrap_or_else(|_| entry.path.clone());
                let key = normalize_identity_key(&real.to_string_lossy().replace('\\', "/"));
                key == wanted_key
            }))
        })
        .await
    }
}
