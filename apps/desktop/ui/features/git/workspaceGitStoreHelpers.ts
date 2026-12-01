/**
 * Shared types, initial state snapshot, and selection helpers for `workspaceGitStore`.
 */
import type {
  GitChangedEvent,
  GitChangeEntry,
  GitDiffResult,
  GitDiffScope,
  GitStatusSnapshot,
} from "@pamu/contracts";

export type GitDiffViewStyle = "unified" | "split";

export interface PendingFileTreeReveal {
  workspaceId: string;
  path: string;
  nonce: number;
}

export interface WorkspaceGitTransport {
  getGitStatus: (workspaceId: string) => Promise<GitStatusSnapshot>;
  getGitDiff: (params: {
    workspaceId: string;
    path: string;
    scope: GitDiffScope;
  }) => Promise<GitDiffResult>;
  stageGitFiles: (params: {
    workspaceId: string;
    paths: string[];
  }) => Promise<GitStatusSnapshot>;
  unstageGitFiles: (params: {
    workspaceId: string;
    paths: string[];
  }) => Promise<GitStatusSnapshot>;
}

export interface WorkspaceGitDataState {
  workspaceId: string | null;
  status: GitStatusSnapshot | null;
  loading: boolean;
  refreshing: boolean;
  mutating: boolean;
  error: string | null;
  mutationError: string | null;
  mutationWriteLeaseBlocked: boolean;
  writeLeaseBusy: boolean;
  revision: number;
  activeSource: GitDiffScope;
  selectedPath: string | null;
  selectedScope: GitDiffScope;
  diffStyle: GitDiffViewStyle;
  wrapLines: boolean;
  diffLoading: boolean;
  diffError: string | null;
  activeDiff: GitDiffResult | null;
  diffCache: Record<string, GitDiffResult>;
  diffCacheOrder: string[];
  pendingFileReveal: PendingFileTreeReveal | null;
}

export interface WorkspaceGitStoreState extends WorkspaceGitDataState {
  bindWorkspace: (workspaceId: string | null) => Promise<void>;
  refreshStatus: (options?: {
    silent?: boolean;
    invalidateDiffs?: boolean;
  }) => Promise<GitStatusSnapshot | null>;
  handleGitChangedEvent: (event: GitChangedEvent) => Promise<void>;
  setActiveSource: (source: GitDiffScope) => Promise<void>;
  selectChange: (path: string | null, scope?: GitDiffScope) => Promise<void>;
  openChangeInPane: (path: string, scope?: GitDiffScope) => Promise<void>;
  revealFileInTree: (relativePath: string) => void;
  clearPendingFileReveal: (nonce?: number) => void;
  stageFiles: (
    paths: string[],
    options?: { writeLeaseBusy?: boolean },
  ) => Promise<boolean>;
  unstageFiles: (
    paths: string[],
    options?: { writeLeaseBusy?: boolean },
  ) => Promise<boolean>;
  stageAll: (options?: { writeLeaseBusy?: boolean }) => Promise<boolean>;
  unstageAll: (options?: { writeLeaseBusy?: boolean }) => Promise<boolean>;
  setDiffStyle: (style: GitDiffViewStyle) => void;
  toggleWrapLines: () => void;
  setWriteLeaseBusy: (busy: boolean) => void;
  dismissMutationError: () => void;
  applyExternalSnapshot: (snapshot: GitStatusSnapshot) => Promise<void>;
  reset: () => void;
}

export const DEFAULT_WRITE_LEASE_BLOCKED_MESSAGE =
  "An active Agent turn is currently writing to this workspace.";

export const INITIAL_WORKSPACE_GIT_STATE: WorkspaceGitDataState = {
  workspaceId: null,
  status: null,
  loading: false,
  refreshing: false,
  mutating: false,
  error: null,
  mutationError: null,
  mutationWriteLeaseBlocked: false,
  writeLeaseBusy: false,
  revision: 0,
  activeSource: "unstaged",
  selectedPath: null,
  selectedScope: "unstaged",
  diffStyle: "unified",
  wrapLines: false,
  diffLoading: false,
  diffError: null,
  activeDiff: null,
  diffCache: {},
  diffCacheOrder: [],
  pendingFileReveal: null,
};

// Resolves the list of change entries for a given source scope inside a snapshot.
export function entriesForScope(
  snapshot: GitStatusSnapshot | null,
  scope: GitDiffScope,
): GitChangeEntry[] {
  if (!snapshot?.summary.available) return [];
  return scope === "staged" ? snapshot.staged : snapshot.unstaged;
}

// Reconciles the selected file path against a fresh list of entries in the active scope.
export function reconcileSelection(
  entries: readonly GitChangeEntry[],
  currentPath: string | null,
): string | null {
  if (entries.length === 0) return null;
  if (currentPath && entries.some((entry) => entry.path === currentPath)) {
    return currentPath;
  }
  return entries[0]?.path ?? null;
}
