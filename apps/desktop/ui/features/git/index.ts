/**
 * Public entry point for shared local Git state, domain projection helpers, and workspace watcher synchronization.
 */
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
} from "./gitModel";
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
