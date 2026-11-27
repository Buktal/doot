/**
 * Public entry point for shared local Git state, domain projection helpers,
 * watcher synchronization, branch switcher, switch-assist flow, local commit dialog,
 * and composer-dock changes summary pill.
 */
export {
  ComposerGitChangesPill,
  type ComposerGitChangesPillProps,
} from "./ComposerGitChangesPill";
export {
  GitBranchListPanel,
  type GitBranchListPanelProps,
} from "./GitBranchListPanel";
export {
  GitBranchSwitchAssistDialog,
  type GitBranchSwitchAssistDialogProps,
} from "./GitBranchSwitchAssistDialog";
export {
  GitBranchSwitcher,
  type GitBranchSwitcherProps,
} from "./GitBranchSwitcher";
export {
  GitCommitDialog,
  type GitCommitDialogProps,
} from "./GitCommitDialog";
export {
  GitCreateBranchDialog,
  type GitCreateBranchDialogProps,
} from "./GitCreateBranchDialog";
export {
  GitWorkflowHost,
  type GitWorkflowHostProps,
} from "./GitWorkflowHost";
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
  resolveEffectiveWriteLeaseBusy,
  splitChangePath,
  WRITE_LEASE_BUSY_ERROR_CODE,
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
  type UseWorkspaceGitSyncResult,
  useWorkspaceGitSync,
} from "./useWorkspaceGitSync";
export {
  createWorkspaceGitStore,
  type GitDiffViewStyle,
  type PendingFileTreeReveal,
  useWorkspaceGitStore,
  type WorkspaceGitStoreState,
  type WorkspaceGitTransport,
  workspaceGitStore,
} from "./workspaceGitStore";
