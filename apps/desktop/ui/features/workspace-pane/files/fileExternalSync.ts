/**
 * Multi-signal external synchronization controller for open and dirty workspace file tabs.
 * Unifies non-recursive directory watching (`expandedDirs ∪ parentDirs(open/dirty tabs)` bounded
 * to `MAX_WATCHED_EXPANDED_DIRS`), directory-change watcher events, window focus events, and
 * Agent turn-terminal events (`threadProjectionStore.subscribeMetadataChanges`) to drive silent
 * disk reloads, conflict detection, and external path-change detection.
 */
import type { StoreApi } from "zustand";
import {
  onWorkspaceDirectoriesChanged,
  watchWorkspaceDirectories,
} from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import type { WorkspaceDirectoriesChangedEvent } from "@/agent/types";
import type { WorkspaceFileEditorStoreState } from "./fileEditorModel";
import {
  computeTabsToRefreshOnWatchEvent,
  getWatchedWorkspaceDirs,
} from "./fileTreeModel";

export interface WorkspaceFileExternalSyncControllerParams {
  workspaceId: string;
  editorStore: StoreApi<WorkspaceFileEditorStoreState>;
  getExpandedDirs: () => ReadonlySet<string>;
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

  // Recomputes and publishes the bounded union of watched directories whenever expanded or open/dirty sets change.
  const syncWatchedDirs = async (): Promise<void> => {
    if (disposed) return;
    const state = editorStore.getState();
    const dirs = getWatchedWorkspaceDirs({
      expandedDirs: getExpandedDirs(),
      openFilePaths: state.getOpenAndDirtyPaths(workspaceId),
      dirtyFilePaths: state.getDirtyPathsForWorkspace(workspaceId),
    });
    const nextKey = dirs.join("\u0000");
    if (nextKey === lastWatchedKey) return;
    lastWatchedKey = nextKey;
    try {
      await watchDirectories({
        workspaceId,
        relativeDirs: dirs,
      });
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
