/**
 * Public entry point for shared local Git state, single-source write-lease store,
 * domain projection helpers, watcher synchronization, branch switcher, switch-assist flow,
 * local commit dialog, and composer-dock changes summary pill.
 */
export { ComposerGitChangesPill } from "./ComposerGitChangesPill";
export {
  GitBranchListPanel,
  type GitBranchListPanelProps,
} from "./GitBranchListPanel";
export {
  GitBranchSwitchAssistDialog,
  GitBranchSwitchAssistDialogBody,
  type GitBranchSwitchAssistDialogBodyProps,
} from "./GitBranchSwitchAssistDialog";
export {
  GitBranchSwitcher,
  type GitBranchSwitcherProps,
} from "./GitBranchSwitcher";
export {
  GitCommitDialog,
  GitCommitDialogBody,
  type GitCommitDialogBodyProps,
} from "./GitCommitDialog";
export {
  GitCreateBranchDialog,
  GitCreateBranchDialogBody,
  type GitCreateBranchDialogBodyProps,
} from "./GitCreateBranchDialog";
export { GitWorkflowHost } from "./GitWorkflowHost";
export {
  buildGitDiffCacheKey,
  buildStagedChangeRows,
  buildUnstagedChangeRows,
  type ClassifiedGitDiff,
  classifyGitDiffView,
  type GitChangeBadgeMeta,
  type GitChangeSectionKind,
  type GitChangeVirtualRow,
  getGitChangeBadgeMeta,
  hasActiveMutatingTurnForWorkspace,
  isWriteLeaseBusyError,
  MAX_CACHED_GIT_DIFFS,
  projectGitStatusByPath,
  splitChangePath,
} from "./gitModel";
export {
  buildCombinedChangedFiles,
  buildSwitchAssistContext,
  type CombinedGitChangeEntry,
  type CommitScopeSummary,
  type CommitSubmitBlockReason,
  type CommitSubmitGuard,
  computeCommitScopeSummary,
  countUniqueChangedFiles,
  evaluateCommitSubmitGuard,
  filterAndSortLocalBranches,
  type GitSwitchAssistAffectedFile,
  type GitSwitchAssistContext,
  hasGitIdentity,
  isGitWorkflowAvailable,
  isSwitchAssistOverwriteKind,
  type ResolvedGitBranchLabel,
  resolveBranchMutationErrorKey,
  resolveDefaultIncludeUnstaged,
  resolveGitBranchLabel,
  type SwitchAssistOverwriteKind,
} from "./gitWorkflowModel";
export {
  commitBlockReasonToErrorKey,
  createGitWorkflowStore,
  type GitWorkflowCallbacks,
  type GitWorkflowStoreState,
  type GitWorkflowTransport,
  gitWorkflowStore,
  type SwitchAssistStep,
  useGitWorkflowStore,
} from "./gitWorkflowStore";
export {
  createWorkspaceGitSyncController,
  type UseWorkspaceGitSyncResult,
  useWorkspaceGitSync,
  type WorkspaceGitSyncController,
  type WorkspaceGitSyncControllerParams,
} from "./useWorkspaceGitSync";
export {
  createWorkspaceGitStore,
  type GitDiffViewStyle,
  useWorkspaceGitStore,
  type WorkspaceGitStoreState,
  type WorkspaceGitTransport,
  workspaceGitStore,
} from "./workspaceGitStore";
export {
  type CreateWorkspaceWriteLeaseStoreOptions,
  createWorkspaceWriteLeaseStore,
  useMutationWriteLeaseBlocked,
  useWorkspaceWriteLeaseStore,
  useWriteLeaseBusy,
  type WorkspaceWriteLeaseDataState,
  type WorkspaceWriteLeaseStoreState,
  workspaceWriteLeaseStore,
} from "./writeLeaseStore";
