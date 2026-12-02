/**
 * React-free headless directory-loading state machine for the lazy-loaded workspace file tree.
 * Owns workspace-switch generation cancellation, per-directory monotonic request versioning,
 * lazy expand/collapse, manual & watcher-driven refresh with pruning, and sequential ancestor reveal.
 */
import type {
  WorkspaceDirectoryListing,
  WorkspaceFileEntry,
} from "@pamu/contracts";
import { createStore, type StoreApi } from "zustand/vanilla";
import { listWorkspaceDirectory } from "@/agent/client";
import { extractErrorMessage } from "@/lib/utils";
import {
  applyDirectoryError,
  applyDirectoryListing,
  computeDirsToRefreshOnWatchEvent,
  createEmptyFileTreeState,
  getAncestorDirs,
  getVisibleLoadedDirs,
  markDirectoryLoading,
  normalizeRelativePath,
  toggleExpandedDirectorySet,
  type WorkspaceFileTreeState,
} from "./fileTreeModel";

export interface RevealTarget {
  path: string;
  nonce: number;
}

export interface WorkspaceFileTreeTransport {
  listWorkspaceDirectory(params: {
    workspaceId: string;
    relativeDir: string | null;
  }): Promise<WorkspaceDirectoryListing>;
}

export interface WorkspaceFileTreeControllerCallbacks {
  onSelectFile?: (relativePath: string) => void;
  onFilesRefreshed?: () => void;
  onRecheckWorkspaceTabs?: (workspaceId: string) => Promise<void> | void;
  onExpandedDirsChanged?: (workspaceId: string) => void;
}

export interface WorkspaceFileTreeControllerOptions
  extends WorkspaceFileTreeControllerCallbacks {
  transport?: WorkspaceFileTreeTransport;
  initialWorkspaceId?: string | null;
  /** Optional dynamic callback accessor used by thin React bindings to avoid recreating the controller. */
  getCallbacks?: () => WorkspaceFileTreeControllerCallbacks;
}

export interface WorkspaceFileTreeControllerState {
  tree: WorkspaceFileTreeState;
  isRefreshing: boolean;
  revealTarget: RevealTarget | null;
  bindWorkspace: (workspaceId: string | null) => Promise<void>;
  loadDirectory: (
    targetWorkspaceId: string,
    relativeDir: string,
    options?: {
      force?: boolean;
      silent?: boolean;
      expectedGeneration?: number;
    },
  ) => Promise<boolean>;
  refreshDirectories: (
    dirs: readonly string[],
    silent: boolean,
  ) => Promise<void>;
  refreshAll: () => Promise<void>;
  handleWatchDirsChanged: (changedDirs: readonly string[]) => Promise<void>;
  handleFullExternalSignal: () => Promise<void>;
  setExpandedDirs: (next: Set<string>) => void;
  toggleDirectory: (relativeDir: string) => void;
  selectPath: (relativePath: string) => void;
  revealMatch: (entry: WorkspaceFileEntry) => Promise<void>;
  dispose: () => void;
}

export type WorkspaceFileTreeController =
  StoreApi<WorkspaceFileTreeControllerState>;

const defaultTransport: WorkspaceFileTreeTransport = {
  listWorkspaceDirectory,
};

// Creates a testable, React-free headless controller managing lazy directory loading and reveal orchestration.
export function createWorkspaceFileTreeController(
  options: WorkspaceFileTreeControllerOptions = {},
): WorkspaceFileTreeController {
  const transport = options.transport ?? defaultTransport;
  let generation = 0;
  const dirRequestVersion = new Map<string, number>();

  // Resolves the latest callback hooks from either a dynamic accessor or static constructor options.
  const resolveCallbacks = (): WorkspaceFileTreeControllerCallbacks =>
    options.getCallbacks ? options.getCallbacks() : options;

  return createStore<WorkspaceFileTreeControllerState>((set, get) => {
    // Fetches one directory level lazily while discarding stale responses across switches or concurrent refreshes.
    const loadDirectory: WorkspaceFileTreeControllerState["loadDirectory"] =
      async (targetWorkspaceId, relativeDir, loadOptions) => {
        const dir = normalizeRelativePath(relativeDir);
        const expectedGen = loadOptions?.expectedGeneration ?? generation;
        if (generation !== expectedGen) return false;

        const current = get().tree;
        if (
          !loadOptions?.force &&
          (current.loadedDirs.has(dir) || current.loadingDirs.has(dir))
        ) {
          return true;
        }

        const nextVersion = (dirRequestVersion.get(dir) ?? 0) + 1;
        dirRequestVersion.set(dir, nextVersion);

        if (!loadOptions?.silent) {
          set((prev) => ({
            tree: markDirectoryLoading(prev.tree, dir),
          }));
        }

        try {
          const listing = await transport.listWorkspaceDirectory({
            workspaceId: targetWorkspaceId,
            relativeDir: dir.length > 0 ? dir : null,
          });
          if (
            generation !== expectedGen ||
            dirRequestVersion.get(dir) !== nextVersion
          ) {
            return false;
          }
          const prevExpandedSize = get().tree.expandedDirs.size;
          set((prev) => ({
            tree: applyDirectoryListing(prev.tree, listing),
          }));
          if (get().tree.expandedDirs.size !== prevExpandedSize) {
            resolveCallbacks().onExpandedDirsChanged?.(targetWorkspaceId);
          }
          return true;
        } catch (error) {
          if (
            generation !== expectedGen ||
            dirRequestVersion.get(dir) !== nextVersion
          ) {
            return false;
          }
          set((prev) => ({
            tree: applyDirectoryError(
              prev.tree,
              dir,
              extractErrorMessage(error) ?? String(error),
            ),
          }));
          return false;
        }
      };

    // Refreshes a deduplicated list of directories concurrently under the current workspace generation.
    const refreshDirectories: WorkspaceFileTreeControllerState["refreshDirectories"] =
      async (dirs, silent) => {
        const workspaceId = get().tree.workspaceId;
        if (!workspaceId || dirs.length === 0) return;
        const gen = generation;
        if (!silent) {
          set({ isRefreshing: true });
        }
        try {
          await Promise.all(
            dirs.map((dir) =>
              loadDirectory(workspaceId, dir, {
                force: true,
                silent,
                expectedGeneration: gen,
              }),
            ),
          );
          if (generation === gen) {
            resolveCallbacks().onFilesRefreshed?.();
          }
        } finally {
          if (!silent && generation === gen) {
            set({ isRefreshing: false });
          }
        }
      };

    // Updates expanded directory keys and lazily loads any newly expanded directories.
    const setExpandedDirs: WorkspaceFileTreeControllerState["setExpandedDirs"] =
      (next) => {
        const normalized = new Set<string>();
        for (const item of next) {
          const clean = normalizeRelativePath(item);
          if (clean) normalized.add(clean);
        }
        const prevTree = get().tree;
        const newlyExpanded: string[] = [];
        for (const dir of normalized) {
          if (!prevTree.expandedDirs.has(dir)) {
            newlyExpanded.push(dir);
          }
        }

        set((prev) => ({
          tree: {
            ...prev.tree,
            expandedDirs: normalized,
          },
        }));

        const workspaceId = prevTree.workspaceId;
        if (!workspaceId) return;
        resolveCallbacks().onExpandedDirsChanged?.(workspaceId);
        const gen = generation;
        for (const dir of newlyExpanded) {
          void loadDirectory(workspaceId, dir, { expectedGeneration: gen });
        }
      };

    return {
      tree: createEmptyFileTreeState(options.initialWorkspaceId ?? null),
      isRefreshing: false,
      revealTarget: null,

      // Resets tree state, invalidates prior in-flight fetches, loads the new root directory, and rechecks open tabs.
      bindWorkspace: async (workspaceId) => {
        generation += 1;
        const gen = generation;
        dirRequestVersion.clear();
        set({
          tree: createEmptyFileTreeState(workspaceId),
          isRefreshing: false,
          revealTarget: null,
        });

        if (!workspaceId) return;

        const rootLoad = loadDirectory(workspaceId, "", {
          force: true,
          expectedGeneration: gen,
        });
        const tabRecheck = Promise.resolve(
          resolveCallbacks().onRecheckWorkspaceTabs?.(workspaceId),
        ).catch(() => {});
        await Promise.all([rootLoad, tabRecheck]);
      },

      loadDirectory,
      refreshDirectories,

      // Refreshes all currently visible loaded directories (root + expanded folders) and silently rechecks open tabs.
      refreshAll: async () => {
        const currentTree = get().tree;
        const workspaceId = currentTree.workspaceId;
        const visibleDirs = getVisibleLoadedDirs(
          currentTree.loadedDirs,
          currentTree.expandedDirs,
        );
        const targets = visibleDirs.length > 0 ? visibleDirs : [""];
        await refreshDirectories(targets, false);
        if (workspaceId) {
          await Promise.resolve(
            resolveCallbacks().onRecheckWorkspaceTabs?.(workspaceId),
          ).catch(() => {});
        }
      },

      // Silently refreshes only visible loaded directories matching an incoming filesystem watcher event.
      handleWatchDirsChanged: async (changedDirs) => {
        const currentTree = get().tree;
        const targets = computeDirsToRefreshOnWatchEvent(
          currentTree.loadedDirs,
          currentTree.expandedDirs,
          changedDirs,
        );
        if (targets.length > 0) {
          await refreshDirectories(targets, true);
        }
      },

      // Silently refreshes all visible loaded directories on broad external signals (window focus, turn terminal).
      handleFullExternalSignal: async () => {
        const currentTree = get().tree;
        const visibleDirs = getVisibleLoadedDirs(
          currentTree.loadedDirs,
          currentTree.expandedDirs,
        );
        if (visibleDirs.length > 0) {
          await refreshDirectories(visibleDirs, true);
        }
      },

      setExpandedDirs,

      // Toggles a single directory between expanded and collapsed, lazily fetching children on first open.
      toggleDirectory: (relativeDir) => {
        const clean = normalizeRelativePath(relativeDir);
        if (!clean) return;
        setExpandedDirs(
          toggleExpandedDirectorySet(get().tree.expandedDirs, clean),
        );
      },

      // Selects a node path and clears any stale transient search highlight.
      selectPath: (relativePath) => {
        const clean = normalizeRelativePath(relativePath);
        set((prev) => ({
          tree: {
            ...prev.tree,
            selectedPath: clean,
            highlightedPath: null,
          },
        }));
      },

      // Sequentially loads and expands every unloaded ancestor for a match, highlights it, and opens files.
      revealMatch: async (entry) => {
        const workspaceId = get().tree.workspaceId;
        if (!workspaceId) return;
        const gen = generation;
        const target = normalizeRelativePath(entry.relativePath);
        const ancestors = getAncestorDirs(target);

        for (const dir of ancestors) {
          if (generation !== gen) return;
          if (!get().tree.loadedDirs.has(dir)) {
            await loadDirectory(workspaceId, dir, { expectedGeneration: gen });
          }
        }
        if (generation !== gen) return;

        set((prev) => {
          const nextExpanded = new Set(prev.tree.expandedDirs);
          for (const dir of ancestors) {
            if (dir.length > 0) {
              nextExpanded.add(dir);
            }
          }
          return {
            tree: {
              ...prev.tree,
              expandedDirs: nextExpanded,
              selectedPath: target,
              highlightedPath: target,
            },
            revealTarget: {
              path: target,
              nonce: (prev.revealTarget?.nonce ?? 0) + 1,
            },
          };
        });
        resolveCallbacks().onExpandedDirsChanged?.(workspaceId);

        if (entry.kind === "file") {
          resolveCallbacks().onSelectFile?.(target);
        }
      },

      // Invalidates all in-flight directory loads and reveals when the owning view unmounts.
      dispose: () => {
        generation += 1;
        dirRequestVersion.clear();
      },
    };
  });
}
