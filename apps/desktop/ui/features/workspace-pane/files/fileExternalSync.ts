/**
 * Multi-signal external synchronization controller and shell-level React hook for workspace file tabs.
 * Keeps directory watching, window-focus recheck, and Agent turn-terminal recheck active at the
 * app shell level whenever a workspace has open/dirty file tabs—even while the Files pane is
 * collapsed or switched to Changes—and unions with expanded tree folders whenever `WorkspaceFilesPane`
 * is mounted. Releases OS watches cleanly when no workspace is active or neither the mounted file
 * tree nor open/dirty tabs require watching.
 */

import type { WorkspaceDirectoriesChangedEvent } from "@pamu/contracts";
import { useEffect } from "react";
import type { StoreApi } from "zustand";
import {
  onWorkspaceDirectoriesChanged,
  watchWorkspaceDirectories,
} from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import type { WorkspaceFileEditorStoreState } from "./fileEditorModel";
import { useWorkspaceFileEditorStore } from "./fileEditorStore";
import {
  computeTabsToRefreshOnWatchEvent,
  getParentRelativeDir,
  getWatchedWorkspaceDirs,
  MAX_WATCHED_EXPANDED_DIRS,
} from "./fileTreeModel";

export interface WorkspaceFileExternalSyncControllerParams {
  workspaceId: string;
  editorStore: StoreApi<WorkspaceFileEditorStoreState>;
  getExpandedDirs: () => ReadonlySet<string>;
  /** Returns whether the file tree UI is currently mounted (defaults to true for standalone controllers). */
  isTreeMounted?: () => boolean;
  onWatchDirsChanged?: (relativeDirs: readonly string[]) => void;
  onFullExternalSignal?: () => void;
  watchDirectories?: (params: {
    workspaceId: string | null;
    relativeDirs: string[];
  }) => Promise<void>;
  subscribeDirectoriesChanged?: (
    listener: (event: WorkspaceDirectoriesChangedEvent) => void,
  ) => Promise<() => void>;
  subscribeWindowFocus?: (listener: () => void) => () => void;
  subscribeTurnTerminal?: (listener: () => void) => () => void;
}

export interface WorkspaceFileExternalSyncController {
  start: () => Promise<void>;
  syncWatchedDirs: () => Promise<void>;
  flushPendingRechecks: () => Promise<void>;
  dispose: () => void;
}

export interface FileTreeSyncBridgeCallbacks {
  getExpandedDirs: () => ReadonlySet<string>;
  onWatchDirsChanged: (relativeDirs: readonly string[]) => void;
  onFullExternalSignal: () => void;
}

const EMPTY_DIR_SET: ReadonlySet<string> = new Set();
const activeTreeBridgeByWorkspace = new Map<
  string,
  FileTreeSyncBridgeCallbacks
>();
const activeShellControllerByWorkspace = new Map<
  string,
  WorkspaceFileExternalSyncController
>();

// Computes the bounded watch registration payload based on mounted tree folders and open/dirty file tabs.
export function computeWorkspaceWatchTarget(params: {
  workspaceId: string;
  treeMounted: boolean;
  expandedDirs: ReadonlySet<string>;
  openFilePaths: readonly string[];
  dirtyFilePaths: readonly string[];
  maxWatched?: number;
}): { workspaceId: string | null; relativeDirs: string[] } {
  const {
    workspaceId,
    treeMounted,
    expandedDirs,
    openFilePaths,
    dirtyFilePaths,
  } = params;
  if (treeMounted) {
    return {
      workspaceId,
      relativeDirs: getWatchedWorkspaceDirs({
        expandedDirs,
        openFilePaths,
        dirtyFilePaths,
        maxWatched: params.maxWatched,
      }),
    };
  }

  if (openFilePaths.length === 0 && dirtyFilePaths.length === 0) {
    return { workspaceId: null, relativeDirs: [] };
  }

  const limit = Math.max(1, params.maxWatched ?? MAX_WATCHED_EXPANDED_DIRS);
  const ordered: string[] = [];
  const seen = new Set<string>();
  const appendSortedParents = (paths: readonly string[]) => {
    const parents = paths
      .map(getParentRelativeDir)
      .sort((left, right) => left.localeCompare(right));
    for (const parent of parents) {
      if (ordered.length >= limit) return;
      if (seen.has(parent)) continue;
      seen.add(parent);
      ordered.push(parent);
    }
  };
  appendSortedParents(dirtyFilePaths);
  appendSortedParents(openFilePaths);

  return { workspaceId, relativeDirs: ordered };
}

// Registers the mounted file tree's callbacks for `workspaceId` so the shell controller unions expanded dirs.
export function registerActiveFileTreeSyncBridge(
  workspaceId: string,
  callbacks: FileTreeSyncBridgeCallbacks,
): () => void {
  activeTreeBridgeByWorkspace.set(workspaceId, callbacks);
  void activeShellControllerByWorkspace.get(workspaceId)?.syncWatchedDirs();
  return () => {
    if (activeTreeBridgeByWorkspace.get(workspaceId) === callbacks) {
      activeTreeBridgeByWorkspace.delete(workspaceId);
      void activeShellControllerByWorkspace.get(workspaceId)?.syncWatchedDirs();
    }
  };
}

// Notifies the active shell sync controller that the mounted file tree's expanded directory set changed.
export function notifyFileTreeExpandedDirsChanged(workspaceId: string): void {
  void activeShellControllerByWorkspace.get(workspaceId)?.syncWatchedDirs();
}

// Subscribes to browser/WebView window focus events safely across desktop and headless runtimes.
function defaultSubscribeWindowFocus(listener: () => void): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  window.addEventListener("focus", listener);
  return () => window.removeEventListener("focus", listener);
}

// Subscribes to thread metadata/turn-terminal notifications from the shared projection store.
function defaultSubscribeTurnTerminal(listener: () => void): () => void {
  return threadProjectionStore.getState().subscribeMetadataChanges(() => {
    listener();
  });
}

// Creates a lifecycle-managed multi-signal external sync bridge for one active workspace.
export function createWorkspaceFileExternalSyncController(
  params: WorkspaceFileExternalSyncControllerParams,
): WorkspaceFileExternalSyncController {
  const {
    workspaceId,
    editorStore,
    getExpandedDirs,
    isTreeMounted = () => true,
    onWatchDirsChanged,
    onFullExternalSignal,
    watchDirectories = watchWorkspaceDirectories,
    subscribeDirectoriesChanged = onWorkspaceDirectoriesChanged,
    subscribeWindowFocus = defaultSubscribeWindowFocus,
    subscribeTurnTerminal = defaultSubscribeTurnTerminal,
  } = params;

  let disposed = false;
  let lastWatchedKey: string | null = null;
  let unlistenWatch: (() => void) | null = null;
  let unlistenFocus: (() => void) | null = null;
  let unlistenTurn: (() => void) | null = null;
  let unsubEditorStore: (() => void) | null = null;
  const pendingRechecks = new Set<Promise<void>>();

  // Tracks an in-flight silent tab recheck so callers and tests can await settlement deterministically.
  const trackRecheck = (promise: Promise<void>) => {
    pendingRechecks.add(promise);
    void promise.finally(() => {
      pendingRechecks.delete(promise);
    });
  };

  // Recomputes and publishes the bounded watched directory target whenever tree or open/dirty sets change.
  const syncWatchedDirs = async (): Promise<void> => {
    if (disposed) return;
    const state = editorStore.getState();
    const target = computeWorkspaceWatchTarget({
      workspaceId,
      treeMounted: isTreeMounted(),
      expandedDirs: getExpandedDirs(),
      openFilePaths: state.getOpenAndDirtyPaths(workspaceId),
      dirtyFilePaths: state.getDirtyPathsForWorkspace(workspaceId),
    });
    const nextKey = target.workspaceId
      ? `${target.workspaceId}\u0000${target.relativeDirs.join("\u0000")}`
      : "__cleared__";
    if (nextKey === lastWatchedKey) return;
    lastWatchedKey = nextKey;
    try {
      await watchDirectories(target);
    } catch {
      // Allow a subsequent sync pass to retry if the host watcher call failed transiently.
      if (lastWatchedKey === nextKey) {
        lastWatchedKey = null;
      }
    }
  };

  // Handles one debounced directory-change watcher event for both tree refreshes and open/dirty tabs.
  const handleWatchEvent = (event: WorkspaceDirectoriesChangedEvent) => {
    if (disposed || event.workspaceId !== workspaceId) return;
    onWatchDirsChanged?.(event.relativeDirs);

    const openPaths = editorStore.getState().getOpenAndDirtyPaths(workspaceId);
    const affectedTabs = computeTabsToRefreshOnWatchEvent(
      openPaths,
      event.relativeDirs,
    );
    if (affectedTabs.length > 0) {
      trackRecheck(
        editorStore
          .getState()
          .recheckWorkspaceTabsFromDisk(workspaceId, affectedTabs),
      );
    }
  };

  // Handles broad external signals (window focus, Agent turn terminal) by rechecking all open/dirty tabs silently.
  const handleFullSignal = () => {
    if (disposed) return;
    onFullExternalSignal?.();
    trackRecheck(
      editorStore.getState().recheckWorkspaceTabsFromDisk(workspaceId),
    );
  };

  return {
    // Starts directory watching and subscribes to watcher, window focus, turn-terminal, and store tab changes.
    start: async () => {
      if (disposed) return;
      await syncWatchedDirs();
      if (disposed) return;

      unsubEditorStore = editorStore.subscribe(() => {
        void syncWatchedDirs();
      });
      unlistenFocus = subscribeWindowFocus(handleFullSignal);
      unlistenTurn = subscribeTurnTerminal(handleFullSignal);

      const disposeWatch = await subscribeDirectoriesChanged(handleWatchEvent);
      if (disposed) {
        disposeWatch();
      } else {
        unlistenWatch = disposeWatch;
      }
    },

    syncWatchedDirs,

    // Waits until all triggered background tab recheck passes have settled.
    flushPendingRechecks: async () => {
      while (pendingRechecks.size > 0) {
        await Promise.all([...pendingRechecks]);
      }
    },

    // Releases every active subscription without clearing another workspace's watch registration.
    dispose: () => {
      if (disposed) return;
      disposed = true;
      unlistenWatch?.();
      unlistenWatch = null;
      unlistenFocus?.();
      unlistenFocus = null;
      unlistenTurn?.();
      unlistenTurn = null;
      unsubEditorStore?.();
      unsubEditorStore = null;
    },
  };
}

// Root shell hook keeping open/dirty tab watching and external recheck live even while the Files pane is hidden.
export function useWorkspaceFileExternalSync(
  workspaceId: string | null,
  editorStore: StoreApi<WorkspaceFileEditorStoreState> = useWorkspaceFileEditorStore,
): void {
  useEffect(() => {
    if (!workspaceId) {
      void watchWorkspaceDirectories({
        workspaceId: null,
        relativeDirs: [],
      }).catch(() => {});
      return;
    }

    const controller = createWorkspaceFileExternalSyncController({
      workspaceId,
      editorStore,
      isTreeMounted: () => activeTreeBridgeByWorkspace.has(workspaceId),
      getExpandedDirs: () =>
        activeTreeBridgeByWorkspace.get(workspaceId)?.getExpandedDirs() ??
        EMPTY_DIR_SET,
      onWatchDirsChanged: (dirs) => {
        activeTreeBridgeByWorkspace.get(workspaceId)?.onWatchDirsChanged(dirs);
      },
      onFullExternalSignal: () => {
        activeTreeBridgeByWorkspace.get(workspaceId)?.onFullExternalSignal();
      },
    });
    activeShellControllerByWorkspace.set(workspaceId, controller);
    void controller.start();

    return () => {
      if (activeShellControllerByWorkspace.get(workspaceId) === controller) {
        activeShellControllerByWorkspace.delete(workspaceId);
      }
      controller.dispose();
    };
  }, [editorStore, workspaceId]);

  // Releases OS directory watches cleanly if the entire app shell unmounts.
  useEffect(
    () => () => {
      void watchWorkspaceDirectories({
        workspaceId: null,
        relativeDirs: [],
      }).catch(() => {});
    },
    [],
  );
}
