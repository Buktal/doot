/**
 * Shared Zustand store acting as the single source of truth for the active workspace's
 * local Git status, staged/unstaged selection, lazy single-file diffs, bounded LRU diff cache,
 * watcher revision invalidation, and file-level staging/unstaging mutations.
 * Consumed by Ticket #53 (Changes pane & Files tree coloring) and Ticket #54 (Branch Switcher,
 * Commit Dialog, and Composer Changes Pill).
 */
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  getGitDiff,
  getGitStatus,
  stageGitFiles,
  unstageGitFiles,
} from "@/agent/client";
import type {
  GitChangedEvent,
  GitChangeEntry,
  GitDiffResult,
  GitDiffScope,
  GitStatusSnapshot,
} from "@/agent/types";
import { useShellStore } from "@/features/shell/shellStore";
import { extractErrorMessage, upsertLruRecord } from "@/lib/utils";
import {
  buildGitDiffCacheKey,
  isWriteLeaseBusyError,
  MAX_CACHED_GIT_DIFFS,
} from "./gitModel";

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

export interface WorkspaceGitStoreState {
  workspaceId: string | null;
  status: GitStatusSnapshot | null;
  loading: boolean;
  refreshing: boolean;
  mutating: boolean;
  error: string | null;
  mutationError: string | null;
  mutationWriteLeaseBlocked: boolean;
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
  dismissMutationError: () => void;
  applyExternalSnapshot: (snapshot: GitStatusSnapshot) => Promise<void>;
  reset: () => void;
}

const DEFAULT_WRITE_LEASE_BLOCKED_MESSAGE =
  "An active Agent turn is currently writing to this workspace.";

// Resolves the list of change entries for a given source scope inside a snapshot.
function entriesForScope(
  snapshot: GitStatusSnapshot | null,
  scope: GitDiffScope,
): GitChangeEntry[] {
  if (!snapshot?.summary.available) return [];
  return scope === "staged" ? snapshot.staged : snapshot.unstaged;
}

// Reconciles the selected file path against a fresh list of entries in the active scope.
function reconcileSelection(
  entries: readonly GitChangeEntry[],
  currentPath: string | null,
): string | null {
  if (entries.length === 0) return null;
  if (currentPath && entries.some((entry) => entry.path === currentPath)) {
    return currentPath;
  }
  return entries[0]?.path ?? null;
}

const defaultTransport: WorkspaceGitTransport = {
  getGitStatus,
  getGitDiff,
  stageGitFiles,
  unstageGitFiles,
};

// Creates an isolated workspace Git store backed by the given transport and bounded LRU diff cache.
export function createWorkspaceGitStore(
  transport: WorkspaceGitTransport = defaultTransport,
  maxCachedDiffs: number = MAX_CACHED_GIT_DIFFS,
) {
  let workspaceGen = 0;
  let statusRequestGen = 0;
  let diffRequestGen = 0;

  return createStore<WorkspaceGitStoreState>((set, get) => {
    // Lazily loads or serves from LRU cache the single-file diff for `(path, scope)` with generation cancellation.
    async function loadDiffForSelection(
      targetWorkspaceId: string,
      path: string | null,
      scope: GitDiffScope,
      options?: { force?: boolean },
    ): Promise<void> {
      const expectedWsGen = workspaceGen;
      diffRequestGen += 1;
      const expectedDiffGen = diffRequestGen;

      if (!path) {
        set({
          activeDiff: null,
          diffLoading: false,
          diffError: null,
        });
        return;
      }

      const currentRevision = get().revision;
      const cacheKey = buildGitDiffCacheKey({
        workspaceId: targetWorkspaceId,
        revision: currentRevision,
        scope,
        path,
      });

      if (!options?.force) {
        const cached = get().diffCache[cacheKey];
        if (cached) {
          set({
            activeDiff: cached,
            diffLoading: false,
            diffError: null,
          });
          return;
        }
      }

      set({
        diffLoading: true,
        diffError: null,
      });

      try {
        const diff = await transport.getGitDiff({
          workspaceId: targetWorkspaceId,
          path,
          scope,
        });
        if (
          workspaceGen !== expectedWsGen ||
          diffRequestGen !== expectedDiffGen
        ) {
          return;
        }
        set((state) => {
          const { record, order } = upsertLruRecord(
            state.diffCache,
            state.diffCacheOrder,
            cacheKey,
            diff,
            cacheKey,
            maxCachedDiffs,
          );
          return {
            activeDiff: diff,
            diffLoading: false,
            diffError: null,
            diffCache: record,
            diffCacheOrder: order,
          };
        });
      } catch (error) {
        if (
          workspaceGen !== expectedWsGen ||
          diffRequestGen !== expectedDiffGen
        ) {
          return;
        }
        set({
          activeDiff: null,
          diffLoading: false,
          diffError: extractErrorMessage(error),
        });
      }
    }

    // Commits a newly fetched or mutation-returned snapshot, reconciling selection and optionally refreshing the diff.
    async function commitSnapshot(
      targetWorkspaceId: string,
      snapshot: GitStatusSnapshot,
      options: {
        bumpRevision: boolean;
        clearDiffCache: boolean;
        reloadDiff: boolean;
      },
    ): Promise<void> {
      const activeSource = get().activeSource;
      const nextEntries = entriesForScope(snapshot, activeSource);
      const nextSelectedPath = reconcileSelection(
        nextEntries,
        get().selectedPath,
      );
      const selectionChanged =
        nextSelectedPath !== get().selectedPath ||
        activeSource !== get().selectedScope;

      set((state) => ({
        status: snapshot,
        loading: false,
        refreshing: false,
        error: null,
        mutationWriteLeaseBlocked: snapshot.summary.writeLeaseBusy
          ? state.mutationWriteLeaseBlocked
          : false,
        revision: options.bumpRevision ? state.revision + 1 : state.revision,
        selectedPath: nextSelectedPath,
        selectedScope: activeSource,
        ...(options.clearDiffCache
          ? { diffCache: {}, diffCacheOrder: [] }
          : {}),
        ...(!nextSelectedPath
          ? { activeDiff: null, diffLoading: false, diffError: null }
          : {}),
      }));

      if (nextSelectedPath && (options.reloadDiff || selectionChanged)) {
        await loadDiffForSelection(
          targetWorkspaceId,
          nextSelectedPath,
          activeSource,
          { force: options.clearDiffCache },
        );
      }
    }

    // Runs a file-level stage or unstage mutation guarded by write-lease checks and snapshot reconciliation.
    async function runStagingMutation(
      action: "stage" | "unstage",
      paths: string[],
      options?: { writeLeaseBusy?: boolean },
    ): Promise<boolean> {
      const targetWorkspaceId = get().workspaceId;
      if (!targetWorkspaceId || paths.length === 0) return false;

      if (options?.writeLeaseBusy || get().status?.summary.writeLeaseBusy) {
        set({
          mutationWriteLeaseBlocked: true,
          mutationError: DEFAULT_WRITE_LEASE_BLOCKED_MESSAGE,
        });
        return false;
      }

      const expectedWsGen = workspaceGen;
      set({
        mutating: true,
        mutationError: null,
        mutationWriteLeaseBlocked: false,
      });

      try {
        const nextSnapshot =
          action === "stage"
            ? await transport.stageGitFiles({
                workspaceId: targetWorkspaceId,
                paths,
              })
            : await transport.unstageGitFiles({
                workspaceId: targetWorkspaceId,
                paths,
              });
        if (workspaceGen !== expectedWsGen) return false;
        set({ mutating: false });
        await commitSnapshot(targetWorkspaceId, nextSnapshot, {
          bumpRevision: true,
          clearDiffCache: true,
          reloadDiff: true,
        });
        return true;
      } catch (error) {
        if (workspaceGen !== expectedWsGen) return false;
        const writeLeaseBlocked = isWriteLeaseBusyError(error);
        set({
          mutating: false,
          mutationWriteLeaseBlocked: writeLeaseBlocked,
          mutationError: extractErrorMessage(error),
        });
        return false;
      }
    }

    return {
      workspaceId: null,
      status: null,
      loading: false,
      refreshing: false,
      mutating: false,
      error: null,
      mutationError: null,
      mutationWriteLeaseBlocked: false,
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

      // Switches the bound workspace, clears prior cache/selection, and loads fresh Git status.
      bindWorkspace: async (workspaceId) => {
        workspaceGen += 1;
        statusRequestGen += 1;
        diffRequestGen += 1;
        const expectedWsGen = workspaceGen;
        const expectedStatusGen = statusRequestGen;

        set((state) => ({
          workspaceId,
          status: null,
          loading: workspaceId !== null,
          refreshing: false,
          mutating: false,
          error: null,
          mutationError: null,
          mutationWriteLeaseBlocked: false,
          revision: state.revision + 1,
          activeSource: "unstaged",
          selectedPath: null,
          selectedScope: "unstaged",
          diffLoading: false,
          diffError: null,
          activeDiff: null,
          diffCache: {},
          diffCacheOrder: [],
        }));

        if (!workspaceId) return;

        try {
          const snapshot = await transport.getGitStatus(workspaceId);
          if (
            workspaceGen !== expectedWsGen ||
            statusRequestGen !== expectedStatusGen
          ) {
            return;
          }
          await commitSnapshot(workspaceId, snapshot, {
            bumpRevision: false,
            clearDiffCache: false,
            reloadDiff: true,
          });
        } catch (error) {
          if (
            workspaceGen !== expectedWsGen ||
            statusRequestGen !== expectedStatusGen
          ) {
            return;
          }
          set({
            loading: false,
            refreshing: false,
            error: extractErrorMessage(error),
          });
        }
      },

      // Refreshes Git status for the currently bound workspace, optionally invalidating cached diffs.
      refreshStatus: async (options) => {
        const targetWorkspaceId = get().workspaceId;
        if (!targetWorkspaceId) return null;

        const expectedWsGen = workspaceGen;
        statusRequestGen += 1;
        const expectedStatusGen = statusRequestGen;
        const invalidate = options?.invalidateDiffs ?? true;

        if (!options?.silent) {
          set({ refreshing: true, error: null });
        }

        try {
          const snapshot = await transport.getGitStatus(targetWorkspaceId);
          if (
            workspaceGen !== expectedWsGen ||
            statusRequestGen !== expectedStatusGen
          ) {
            return null;
          }
          await commitSnapshot(targetWorkspaceId, snapshot, {
            bumpRevision: invalidate,
            clearDiffCache: invalidate,
            reloadDiff: invalidate,
          });
          return snapshot;
        } catch (error) {
          if (
            workspaceGen !== expectedWsGen ||
            statusRequestGen !== expectedStatusGen
          ) {
            return null;
          }
          set({
            loading: false,
            refreshing: false,
            error: extractErrorMessage(error),
          });
          return null;
        }
      },

      // Reacts to backend `.git` watcher notifications by invalidating stale diffs and refreshing status.
      handleGitChangedEvent: async (event) => {
        if (event.workspaceId !== get().workspaceId) return;
        await get().refreshStatus({ silent: true, invalidateDiffs: true });
      },

      // Switches the Changes pane list between `unstaged` and `staged`, reconciling selection and diff.
      setActiveSource: async (source) => {
        const targetWorkspaceId = get().workspaceId;
        const currentPath = get().selectedPath;
        const nextEntries = entriesForScope(get().status, source);
        const nextSelectedPath = reconcileSelection(nextEntries, currentPath);

        set({
          activeSource: source,
          selectedPath: nextSelectedPath,
          selectedScope: source,
        });

        if (!targetWorkspaceId) return;
        await loadDiffForSelection(targetWorkspaceId, nextSelectedPath, source);
      },

      // Selects one changed file path in the specified scope and lazily loads its single-file diff.
      selectChange: async (path, scope) => {
        const targetWorkspaceId = get().workspaceId;
        const nextScope = scope ?? get().activeSource;
        set({
          activeSource: nextScope,
          selectedPath: path,
          selectedScope: nextScope,
        });
        if (!targetWorkspaceId) return;
        await loadDiffForSelection(targetWorkspaceId, path, nextScope);
      },

      // Opens the right side pane on the Changes tab, activates the target scope, and loads the file's diff.
      openChangeInPane: async (path, scope) => {
        useShellStore.getState().openSidePaneTab("changes");
        const targetScope = scope ?? get().activeSource;
        await get().selectChange(path, targetScope);
      },

      // Switches the right side pane to the Files tab and queues an ancestor-expanding tree reveal.
      revealFileInTree: (relativePath) => {
        const targetWorkspaceId = get().workspaceId;
        if (!targetWorkspaceId || !relativePath) return;
        useShellStore.getState().openSidePaneTab("files");
        set((state) => ({
          pendingFileReveal: {
            workspaceId: targetWorkspaceId,
            path: relativePath,
            nonce: (state.pendingFileReveal?.nonce ?? 0) + 1,
          },
        }));
      },

      // Clears a queued tree reveal request once `WorkspaceFilesPane` has consumed it.
      clearPendingFileReveal: (nonce) =>
        set((state) => {
          if (!state.pendingFileReveal) return state;
          if (nonce !== undefined && state.pendingFileReveal.nonce !== nonce) {
            return state;
          }
          return { pendingFileReveal: null };
        }),

      // Stages one or more workspace files while enforcing active write-lease protection.
      stageFiles: (paths, options) =>
        runStagingMutation("stage", paths, options),

      // Unstages one or more workspace files while enforcing active write-lease protection.
      unstageFiles: (paths, options) =>
        runStagingMutation("unstage", paths, options),

      // Stages every currently unstaged file in the bound workspace.
      stageAll: (options) => {
        const paths = (get().status?.unstaged ?? []).map((entry) => entry.path);
        return runStagingMutation("stage", paths, options);
      },

      // Unstages every currently staged file in the bound workspace.
      unstageAll: (options) => {
        const paths = (get().status?.staged ?? []).map((entry) => entry.path);
        return runStagingMutation("unstage", paths, options);
      },

      // Switches `<CodeView>` between unified and split diff presentation.
      setDiffStyle: (diffStyle) => set({ diffStyle }),

      // Toggles soft line wrapping inside the `<CodeView>` diff viewer.
      toggleWrapLines: () => set((state) => ({ wrapLines: !state.wrapLines })),

      // Dismisses any inline staging/unstaging error alert.
      dismissMutationError: () =>
        set({ mutationError: null, mutationWriteLeaseBlocked: false }),

      // Commits a refreshed snapshot produced by sibling Git flows (e.g. commit or branch switch).
      applyExternalSnapshot: async (snapshot) => {
        if (snapshot.workspaceId !== get().workspaceId) return;
        await commitSnapshot(snapshot.workspaceId, snapshot, {
          bumpRevision: true,
          clearDiffCache: true,
          reloadDiff: true,
        });
      },

      // Resets all workspace Git state cleanly (primarily for test isolation).
      reset: () => {
        workspaceGen += 1;
        statusRequestGen += 1;
        diffRequestGen += 1;
        set({
          workspaceId: null,
          status: null,
          loading: false,
          refreshing: false,
          mutating: false,
          error: null,
          mutationError: null,
          mutationWriteLeaseBlocked: false,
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
        });
      },
    };
  });
}

/** Singleton workspace Git store shared across Changes pane, Files tree, Branch Switcher, and Commit dialog. */
export const workspaceGitStore = createWorkspaceGitStore();

// React selector hook bound to the shared singleton `workspaceGitStore`.
export function useWorkspaceGitStore<T>(
  selector: (state: WorkspaceGitStoreState) => T,
): T {
  return useStore(workspaceGitStore, selector);
}
