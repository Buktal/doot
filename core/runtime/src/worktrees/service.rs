//! Core `ManagedWorktreeService` implementation coordinating capacity-bounded creation with
//! `git_common_dir` locking, synchronous removal gating, pruning, and shared synchronization helpers.

use std::{
    collections::{HashMap, HashSet},
    fs,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, RwLock as StdRwLock, Weak},
};

use tokio::sync::{Mutex, OwnedMutexGuard, broadcast};
use uuid::Uuid;

use crate::{
    AgentRuntime, RuntimeError, TerminalManager,
    error::WorktreeError,
    git::{GitBinaryPolicy, cli::GitCli},
    host_contracts::CommandFailureCode,
    workspace::{
        extract_managed_worktree_parts, normalize_identity_key, verify_linked_git_worktree,
    },
};

use super::{
    NoopUnsavedBuffersProvider, WorktreeExitSummaryProvider, WorktreePolicy,
    WorktreeUnsavedBuffersProvider,
    creation::{
        ActiveCreationRegistry, allocate_bucket_dir, ensure_active_managed_root,
        rollback_failed_creation, run_cancellable_worktree_add,
    },
    git_ops::{
        SourceRepo, choose_worktree_branch_name, list_porcelain_worktrees, probe_dirty_status,
        prune_worktrees, resolve_source_repo, resolve_start_commit_and_merge_base,
        set_merge_base_config, unlock_worktree_best_effort,
    },
    removal::{execute_safe_worktree_removal, inspect_linked_worktree_for_removal},
    removal_gate::WorktreeRemovalGate,
    types::{
        ActiveWorktreeCreationSummary, CreateManagedWorktreeRequest, CreateManagedWorktreeResult,
        ManagedWorktreeHealth, ManagedWorktreeInfo, PruneManagedWorktreesResult,
        RemoveManagedWorktreeRequest, RemoveManagedWorktreeResult, RemoveManagedWorktreeStatus,
        WorktreeCreationPhase, WorktreeCreationProgressEvent, WorktreeCreationRecord,
        WorktreeRemovalBlocker, WorktreeRemovalBlockerKind,
    },
};

/// Broadcast channel capacity for live worktree creation progress events.
const WORKTREE_PROGRESS_EVENT_CAPACITY: usize = 64;

/// Shared interior state backing cloned `ManagedWorktreeService` handles.
pub(super) struct ManagedWorktreeInner {
    pub(super) policy: WorktreePolicy,
    pub(super) cli: Arc<GitCli>,
    pub(super) runtime: AgentRuntime,
    pub(super) terminals: TerminalManager,
    pub(super) removal_gate: Arc<WorktreeRemovalGate>,
    pub(super) creations: Arc<ActiveCreationRegistry>,
    pub(super) progress_tx: broadcast::Sender<WorktreeCreationProgressEvent>,
    pub(super) common_dir_locks: Mutex<HashMap<String, Weak<Mutex<()>>>>,
    pub(super) admission_lock: Mutex<()>,
    pub(super) unsaved_provider: StdRwLock<Arc<dyn WorktreeUnsavedBuffersProvider>>,
}

/// Host-independent sibling service coordinating Pamu-managed Git worktrees.
#[derive(Clone)]
pub struct ManagedWorktreeService {
    pub(super) inner: Arc<ManagedWorktreeInner>,
}

/// Weak `WorktreeExitSummaryProvider` bridging `AgentRuntime::exit_summary` to `ManagedWorktreeService`
/// without creating a strong ownership cycle.
struct ServiceExitSummaryProvider {
    weak: Weak<ManagedWorktreeInner>,
}

impl WorktreeExitSummaryProvider for ServiceExitSummaryProvider {
    /// Returns exit-barrier summaries for all currently active worktree creations.
    fn active_worktree_creations(&self) -> Vec<ActiveWorktreeCreationSummary> {
        let Some(inner) = self.weak.upgrade() else {
            return Vec::new();
        };
        inner.creations.active_exit_summaries(&|workspace_id| {
            inner.runtime.cached_workspace_name_sync(workspace_id)
        })
    }
}

impl ManagedWorktreeService {
    /// Creates a `ManagedWorktreeService` sharing `removal_gate` with `runtime` and `terminals`.
    pub fn new(
        policy: WorktreePolicy,
        git_binary: GitBinaryPolicy,
        runtime: AgentRuntime,
        terminals: TerminalManager,
        removal_gate: Arc<WorktreeRemovalGate>,
    ) -> Self {
        let (progress_tx, _) = broadcast::channel(WORKTREE_PROGRESS_EVENT_CAPACITY);
        let creations = Arc::new(ActiveCreationRegistry::new(progress_tx.clone()));
        Self {
            inner: Arc::new(ManagedWorktreeInner {
                policy,
                cli: Arc::new(GitCli::new(git_binary)),
                runtime,
                terminals,
                removal_gate,
                creations,
                progress_tx,
                common_dir_locks: Mutex::new(HashMap::new()),
                admission_lock: Mutex::new(()),
                unsaved_provider: StdRwLock::new(Arc::new(NoopUnsavedBuffersProvider)),
            }),
        }
    }

    /// Installs the desktop host unsaved-editor-buffers provider used by the synchronous removal gate.
    pub fn set_unsaved_buffers_provider(&self, provider: Arc<dyn WorktreeUnsavedBuffersProvider>) {
        *self
            .inner
            .unsaved_provider
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = provider;
    }

    /// Returns a weak exit-summary provider reporting active creations to `AgentRuntime::exit_summary`.
    pub(crate) fn weak_exit_summary_provider(&self) -> Arc<dyn WorktreeExitSummaryProvider> {
        Arc::new(ServiceExitSummaryProvider {
            weak: Arc::downgrade(&self.inner),
        })
    }

    /// Returns a weak async shutdown hook cancelling all active worktree creations during runtime shutdown.
    pub(crate) fn weak_shutdown_callback(
        &self,
    ) -> impl Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync + 'static {
        let weak = Arc::downgrade(&self.inner);
        move || {
            let upgraded = weak.upgrade();
            Box::pin(async move {
                if let Some(inner) = upgraded {
                    inner.creations.cancel_all();
                }
            })
        }
    }

    /// Subscribes to live `WorktreeCreationProgressEvent` frames emitted during worktree creation.
    pub fn subscribe_creation_progress(
        &self,
    ) -> broadcast::Receiver<WorktreeCreationProgressEvent> {
        self.inner.progress_tx.subscribe()
    }

    /// Returns active and recently settled in-memory worktree creation records (optionally filtered by workspace).
    pub fn list_creations(&self, workspace_id: Option<Uuid>) -> Vec<WorktreeCreationRecord> {
        self.inner.creations.list(workspace_id)
    }

    /// Requests cancellation of one active worktree creation operation, returning `true` if active.
    pub fn cancel_creation(&self, operation_id: Uuid) -> bool {
        self.inner.creations.cancel(operation_id)
    }

    /// Creates one new managed worktree for `request.workspace_id` enforcing per-workspace (16) and
    /// global (64) limits, ref-collision-safe branch naming, `pamu-merge-base`, `--lock` crash tagging,
    /// 120s timeout, cancellation, and full rollback on failure.
    pub async fn create(
        &self,
        request: CreateManagedWorktreeRequest,
    ) -> Result<CreateManagedWorktreeResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let workspace_path = self
            .inner
            .runtime
            .workspace_path(request.workspace_id)
            .await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let active_root = self
            .inner
            .runtime
            .active_worktree_root()
            .ok_or(RuntimeError::Core(
                crate::error::RuntimeCoreError::InvalidPath,
            ))?;

        let source = self
            .run_blocking("worktree resolve repo failed", {
                let cli = Arc::clone(&self.inner.cli);
                let ws_path = workspace_path.clone();
                move || resolve_source_repo(&cli, &ws_path)
            })
            .await?;

        // Validate start ref, monorepo subdir, and branch name before admitting a creation slot.
        let (start_commit, merge_base, branch_name) = self
            .run_blocking("worktree preflight failed", {
                let cli = Arc::clone(&self.inner.cli);
                let source = source.clone();
                let start_ref = request.start_ref.clone();
                let custom_branch = request.branch_name.clone();
                move || {
                    let (commit, base) =
                        resolve_start_commit_and_merge_base(&cli, &source, start_ref.as_deref())?;
                    let branch = choose_worktree_branch_name(
                        &cli,
                        &source.source_root,
                        custom_branch.as_deref(),
                    )?;
                    Ok((commit, base, branch))
                }
            })
            .await?;

        let operation_id = request.operation_id.unwrap_or_else(Uuid::new_v4);
        let cancel_handle = {
            let _admission = self.inner.admission_lock.lock().await;
            let (ws_count, global_count) = self
                .count_capacity_usage(
                    &source.git_common_dir_key,
                    request.workspace_id,
                    &managed_roots,
                )
                .await?;
            if ws_count >= self.inner.policy.max_per_workspace {
                return Err(RuntimeError::Worktree(WorktreeError::WorkspaceLimitReached));
            }
            if global_count >= self.inner.policy.max_global {
                return Err(RuntimeError::Worktree(WorktreeError::GlobalLimitReached));
            }
            self.inner.creations.start(
                operation_id,
                request.workspace_id,
                Some(merge_base.clone()),
                Some(branch_name.clone()),
            )
        };

        let creation_outcome = self
            .execute_admitted_creation(
                request.workspace_id,
                &workspace_path,
                &active_root,
                &source,
                operation_id,
                &start_commit,
                &merge_base,
                &branch_name,
                &cancel_handle,
            )
            .await;

        match creation_outcome {
            Ok(worktree) => {
                self.inner.creations.finish(
                    operation_id,
                    WorktreeCreationPhase::Completed,
                    None,
                    None,
                );
                Ok(CreateManagedWorktreeResult {
                    operation_id,
                    worktree,
                })
            }
            Err(err) => {
                let phase = if matches!(err, RuntimeError::Worktree(WorktreeError::CreateCancelled))
                {
                    WorktreeCreationPhase::Cancelled
                } else {
                    WorktreeCreationPhase::Failed
                };
                self.inner.creations.finish(
                    operation_id,
                    phase,
                    Some(err.code()),
                    Some(err.summary().to_string()),
                );
                Err(err)
            }
        }
    }

    /// Removes a managed worktree through the synchronous removal gate, enforcing blockers
    /// (creating, turns, interactions, terminals, unsaved buffers), dirty/locked/submodule confirmation,
    /// and Windows NTFS junction-safe `.git`-last removal while always preserving the Git local branch.
    pub async fn remove(
        &self,
        request: RemoveManagedWorktreeRequest,
    ) -> Result<RemoveManagedWorktreeResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let workspace_path = self
            .inner
            .runtime
            .workspace_path(request.workspace_id)
            .await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();

        let source = self
            .run_blocking("worktree resolve repo failed", {
                let cli = Arc::clone(&self.inner.cli);
                let ws_path = workspace_path.clone();
                move || resolve_source_repo(&cli, &ws_path)
            })
            .await?;

        let raw_path = PathBuf::from(request.worktree_path.trim());
        let candidate_path = dunce::canonicalize(&raw_path).unwrap_or(raw_path);
        if extract_managed_worktree_parts(&candidate_path, &managed_roots).is_none() {
            return Err(RuntimeError::Worktree(WorktreeError::NotManaged));
        }

        let matched_porcelain = self
            .find_registered_porcelain(&source.source_root, &candidate_path)
            .await?
            .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;

        let canonical_wt = dunce::canonicalize(&matched_porcelain.path)
            .unwrap_or_else(|_| matched_porcelain.path.clone());
        let wt_str = canonical_wt.to_string_lossy().into_owned();
        let execution_path = match source.relative_subdir.as_deref() {
            Some(subdir) => canonical_wt.join(subdir),
            None => canonical_wt.clone(),
        };
        let execution_root_key = normalize_identity_key(&execution_path.to_string_lossy());

        // Synchronously acquire the removal lease BEFORE awaiting anything else.
        let Some(_lease_guard) = self.inner.removal_gate.try_acquire(&canonical_wt) else {
            return Ok(RemoveManagedWorktreeResult {
                status: RemoveManagedWorktreeStatus::Blocked,
                worktree_path: wt_str,
                branch_preserved: matched_porcelain.branch,
                failure_code: Some(CommandFailureCode::WorktreeRemoving),
                blockers: vec![WorktreeRemovalBlocker {
                    kind: WorktreeRemovalBlockerKind::Removing,
                    count: 1,
                    labels: Vec::new(),
                }],
                dirty: None,
                locked: matched_porcelain.locked,
                lock_reason: matched_porcelain.lock_reason,
                has_submodules: false,
            });
        };

        // Wait for any turn/thread/terminal startup that entered prior to `try_acquire` to finish registering.
        self.inner.removal_gate.settle().await;

        let blockers = self
            .collect_blockers(
                request.workspace_id,
                &canonical_wt,
                &execution_root_key,
                None,
            )
            .await;
        if !blockers.is_empty() {
            return Ok(RemoveManagedWorktreeResult {
                status: RemoveManagedWorktreeStatus::Blocked,
                worktree_path: wt_str,
                branch_preserved: matched_porcelain.branch,
                failure_code: Some(CommandFailureCode::WorktreeBusy),
                blockers,
                dirty: None,
                locked: matched_porcelain.locked,
                lock_reason: matched_porcelain.lock_reason,
                has_submodules: false,
            });
        }

        // Serialize shared repository metadata writes by `git_common_dir`.
        let _common_guard = self.lock_common_dir(&source.git_common_dir_key).await;

        if !canonical_wt.exists() || matched_porcelain.prunable {
            self.run_blocking("worktree prune missing failed", {
                let cli = Arc::clone(&self.inner.cli);
                let common_dir = source.git_common_dir.clone();
                let wt_clone = canonical_wt.clone();
                move || {
                    if matched_porcelain.locked && request.force {
                        unlock_worktree_best_effort(&cli, &common_dir, &wt_clone);
                    }
                    prune_worktrees(&cli, &common_dir)?;
                    if let Some(bucket_dir) = wt_clone.parent() {
                        let _ = fs::remove_dir(bucket_dir);
                    }
                    Ok(())
                }
            })
            .await?;
            return Ok(RemoveManagedWorktreeResult {
                status: RemoveManagedWorktreeStatus::Removed,
                worktree_path: wt_str,
                branch_preserved: matched_porcelain.branch,
                failure_code: None,
                blockers: Vec::new(),
                dirty: None,
                locked: false,
                lock_reason: None,
                has_submodules: false,
            });
        }

        let safety = self
            .run_blocking("worktree removal safety inspect failed", {
                let cli = Arc::clone(&self.inner.cli);
                let ws_path = workspace_path.clone();
                let wt_clone = canonical_wt.clone();
                move || inspect_linked_worktree_for_removal(&cli, &ws_path, &wt_clone)
            })
            .await?;

        if !request.force && (safety.dirty.is_dirty || safety.locked || safety.has_submodules) {
            let code = if safety.locked {
                CommandFailureCode::WorktreeLocked
            } else if safety.has_submodules {
                CommandFailureCode::WorktreeHasSubmodules
            } else {
                CommandFailureCode::WorktreeDirty
            };
            return Ok(RemoveManagedWorktreeResult {
                status: RemoveManagedWorktreeStatus::RequiresForce,
                worktree_path: wt_str,
                branch_preserved: matched_porcelain.branch,
                failure_code: Some(code),
                blockers: Vec::new(),
                dirty: Some(safety.dirty),
                locked: safety.locked,
                lock_reason: safety.lock_reason,
                has_submodules: safety.has_submodules,
            });
        }

        // Tear down any idle provider subprocesses whose CWD is inside this execution root so Windows
        // releases open directory handles before `.git`-last removal runs.
        self.inner
            .runtime
            .teardown_idle_connections_for_execution_root(&execution_root_key)
            .await;

        self.run_blocking("worktree safe removal failed", {
            let cli = Arc::clone(&self.inner.cli);
            let wt_toplevel = safety.worktree_toplevel.clone();
            let common_dir = safety.git_common_dir.clone();
            let locked = safety.locked;
            let force = request.force;
            move || execute_safe_worktree_removal(&cli, &wt_toplevel, &common_dir, locked, force)
        })
        .await?;

        Ok(RemoveManagedWorktreeResult {
            status: RemoveManagedWorktreeStatus::Removed,
            worktree_path: wt_str,
            branch_preserved: matched_porcelain.branch,
            failure_code: None,
            blockers: Vec::new(),
            dirty: Some(safety.dirty),
            locked: false,
            lock_reason: None,
            has_submodules: safety.has_submodules,
        })
    }

    /// Prunes stale `prunable` worktree metadata entries for `workspace_id` under the `git_common_dir` lock.
    pub async fn prune(
        &self,
        workspace_id: Uuid,
    ) -> Result<PruneManagedWorktreesResult, RuntimeError> {
        self.inner.runtime.ensure_not_shutting_down().await?;
        let workspace_path = self.inner.runtime.workspace_path(workspace_id).await?;
        let managed_roots = self.inner.runtime.managed_worktree_roots();
        let source = self
            .run_blocking("worktree resolve repo failed", {
                let cli = Arc::clone(&self.inner.cli);
                let ws_path = workspace_path.clone();
                move || resolve_source_repo(&cli, &ws_path)
            })
            .await?;

        let _common_guard = self.lock_common_dir(&source.git_common_dir_key).await;
        let pruned_count = self
            .run_blocking("worktree prune failed", {
                let cli = Arc::clone(&self.inner.cli);
                let source_root = source.source_root.clone();
                let common_dir = source.git_common_dir.clone();
                move || {
                    let before: Vec<PathBuf> = list_porcelain_worktrees(&cli, &source_root)?
                        .into_iter()
                        .filter(|entry| {
                            !entry.bare
                                && (entry.prunable || !entry.path.is_dir())
                                && extract_managed_worktree_parts(&entry.path, &managed_roots)
                                    .is_some()
                        })
                        .map(|entry| entry.path)
                        .collect();
                    prune_worktrees(&cli, &common_dir)?;
                    let after: HashSet<String> = list_porcelain_worktrees(&cli, &source_root)?
                        .into_iter()
                        .map(|entry| {
                            normalize_identity_key(&entry.path.to_string_lossy().replace('\\', "/"))
                        })
                        .collect();
                    let mut pruned = 0usize;
                    for old_path in before {
                        let key =
                            normalize_identity_key(&old_path.to_string_lossy().replace('\\', "/"));
                        if !after.contains(&key) {
                            pruned += 1;
                            if let Some(bucket_dir) = old_path.parent() {
                                let _ = fs::remove_dir(bucket_dir);
                            }
                        }
                    }
                    Ok(pruned)
                }
            })
            .await?;

        Ok(PruneManagedWorktreesResult {
            workspace_id,
            pruned_count,
        })
    }

    /// Executes an admitted creation operation: allocates bucket, runs cancellable `git worktree add`
    /// with `--lock --reason pamu-create-<opId>`, persists `pamu-merge-base`, unlocks, and rolls back cleanly on error.
    #[allow(clippy::too_many_arguments)]
    async fn execute_admitted_creation(
        &self,
        workspace_id: Uuid,
        workspace_path: &Path,
        active_root: &Path,
        source: &SourceRepo,
        operation_id: Uuid,
        start_commit: &str,
        merge_base: &str,
        branch_name: &str,
        cancel: &super::creation::CreationCancelHandle,
    ) -> Result<ManagedWorktreeInfo, RuntimeError> {
        let (bucket_dir, bucket, worktree_path, execution_path) = self
            .run_blocking("worktree allocate bucket failed", {
                let active_root = active_root.to_path_buf();
                let repo_name = source.repo_name.clone();
                let relative_subdir = source.relative_subdir.clone();
                move || {
                    let real_root = ensure_active_managed_root(&active_root)?;
                    let (bucket_dir, bucket) = allocate_bucket_dir(&real_root)?;
                    let wt_path = bucket_dir.join(&repo_name);
                    let exec_path = match relative_subdir {
                        Some(subdir) => wt_path.join(subdir),
                        None => wt_path.clone(),
                    };
                    Ok((bucket_dir, bucket, wt_path, exec_path))
                }
            })
            .await?;

        self.inner.creations.set_allocated(
            operation_id,
            branch_name.to_string(),
            worktree_path.to_string_lossy().into_owned(),
            execution_path.to_string_lossy().into_owned(),
        );

        let _common_guard = self.lock_common_dir(&source.git_common_dir_key).await;

        let add_result = run_cancellable_worktree_add(
            &self.inner.cli,
            source,
            operation_id,
            branch_name,
            &worktree_path,
            start_commit,
            self.inner.policy.create_timeout,
            cancel,
            &self.inner.creations,
        )
        .await;

        if let Err(err) = add_result {
            self.rollback_creation_blocking(source, &bucket_dir, &worktree_path, Some(branch_name))
                .await;
            return Err(err);
        }

        // Write `branch.<name>.pamu-merge-base` and unlock the creation crash-lock.
        let finalize_result = self
            .run_blocking("worktree finalize creation failed", {
                let cli = Arc::clone(&self.inner.cli);
                let common_dir = source.git_common_dir.clone();
                let wt_path = worktree_path.clone();
                let ws_path = workspace_path.to_path_buf();
                let branch = branch_name.to_string();
                let base = merge_base.to_string();
                move || {
                    set_merge_base_config(&cli, &common_dir, &branch, &base)?;
                    unlock_worktree_best_effort(&cli, &common_dir, &wt_path);
                    let verified = verify_linked_git_worktree(&ws_path, &wt_path)
                        .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;
                    let dirty = probe_dirty_status(&cli, &verified.worktree_toplevel)?;
                    Ok((verified, dirty))
                }
            })
            .await;

        let (verified, dirty) = match finalize_result {
            Ok(data) => data,
            Err(err) => {
                self.rollback_creation_blocking(
                    source,
                    &bucket_dir,
                    &worktree_path,
                    Some(branch_name),
                )
                .await;
                return Err(err);
            }
        };

        let path_str = verified.worktree_toplevel.to_string_lossy().into_owned();
        let exec_str = verified.execution_path.to_string_lossy().into_owned();
        let exec_key = normalize_identity_key(&exec_str);

        Ok(ManagedWorktreeInfo {
            workspace_id,
            path: path_str,
            execution_path: exec_str,
            execution_root_key: exec_key,
            bucket,
            repo_name: source.repo_name.clone(),
            branch: Some(branch_name.to_string()),
            head_oid: Some(start_commit.to_string()),
            merge_base: Some(merge_base.to_string()),
            health: ManagedWorktreeHealth::Orphan,
            locked: false,
            lock_reason: None,
            prunable: false,
            prunable_reason: None,
            has_submodules: false,
            dirty: Some(dirty),
            threads: Vec::new(),
            active_operation_id: None,
        })
    }

    /// Runs `rollback_failed_creation` on Tokio's blocking pool (swallowing join errors during cleanup).
    pub(super) async fn rollback_creation_blocking(
        &self,
        source: &SourceRepo,
        bucket_dir: &Path,
        worktree_path: &Path,
        created_branch: Option<&str>,
    ) {
        let cli = Arc::clone(&self.inner.cli);
        let source = source.clone();
        let bucket = bucket_dir.to_path_buf();
        let wt = worktree_path.to_path_buf();
        let branch = created_branch.map(str::to_string);
        let _ = tokio::task::spawn_blocking(move || {
            rollback_failed_creation(&cli, &source, &bucket, &wt, branch.as_deref());
        })
        .await;
    }

    /// Acquires the per-`git_common_dir` async mutex serializing shared Git metadata operations
    /// (`worktree add/remove/prune`, shared branch config) without blocking other worktrees' file/turn ops.
    pub(super) async fn lock_common_dir(&self, git_common_dir_key: &str) -> OwnedMutexGuard<()> {
        let mutex = {
            let mut map = self.inner.common_dir_locks.lock().await;
            map.retain(|_, weak| weak.strong_count() > 0);
            if let Some(existing) = map.get(git_common_dir_key).and_then(Weak::upgrade) {
                existing
            } else {
                let created = Arc::new(Mutex::new(()));
                map.insert(git_common_dir_key.to_string(), Arc::downgrade(&created));
                created
            }
        };
        mutex.lock_owned().await
    }

    /// Runs a blocking Git/filesystem task on Tokio's blocking pool with unified error mapping.
    pub(super) async fn run_blocking<T, F>(
        &self,
        label: &'static str,
        operation: F,
    ) -> Result<T, RuntimeError>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T, RuntimeError> + Send + 'static,
    {
        tokio::task::spawn_blocking(operation).await.map_err(|_| {
            RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(label)))
        })?
    }
}
