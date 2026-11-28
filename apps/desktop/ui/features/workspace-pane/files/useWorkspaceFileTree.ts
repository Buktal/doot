/**
 * Stateful hook driving the lazy-loaded workspace file tree, on-demand expanded + open-file parent
 * directory watcher synchronization, multi-signal refresh (watcher, focus, turn terminal, manual),
 * and sequential search reveal.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StoreApi, UseBoundStore } from "zustand";
import {
  listWorkspaceDirectory,
  watchWorkspaceDirectories,
} from "@/agent/client";
import type { Workspace, WorkspaceFileEntry } from "@/agent/types";
import { extractErrorMessage } from "@/lib/utils";
import {
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorStoreState,
} from "./fileEditorStore";
import {
  createWorkspaceFileExternalSyncController,
  type WorkspaceFileExternalSyncController,
} from "./fileExternalSync";
import {
  applyDirectoryError,
  applyDirectoryListing,
  buildTreeNodes,
  computeDirsToRefreshOnWatchEvent,
  createEmptyFileTreeState,
  getAncestorDirs,
  getVisibleLoadedDirs,
  markDirectoryLoading,
  normalizeRelativePath,
  type WorkspaceFileTreeNode,
  type WorkspaceFileTreeState,
} from "./fileTreeModel";

export interface RevealTarget {
  path: string;
  nonce: number;
}

export interface UseWorkspaceFileTreeResult {
  state: WorkspaceFileTreeState;
  nodes: WorkspaceFileTreeNode[];
  rootLoading: boolean;
  rootError: string | null;
  rootTruncated: boolean;
  isRefreshing: boolean;
  revealTarget: RevealTarget | null;
  setExpandedDirs: (next: Set<string>) => void;
  toggleDirectory: (relativeDir: string) => void;
  selectPath: (relativePath: string) => void;
  refreshAll: () => Promise<void>;
  revealMatch: (entry: WorkspaceFileEntry) => Promise<void>;
}

// Flattens currently visible tree nodes in visual order so search-reveal can scroll virtualized rows accurately.
export function flattenVisibleNodeIds(
  nodes: readonly WorkspaceFileTreeNode[],
  out: string[] = [],
): string[] {
  for (const node of nodes) {
    out.push(node.id);
    if (node.children.length > 0) {
      flattenVisibleNodeIds(node.children, out);
    }
  }
  return out;
}

// Manages lazy directory loading, expanded + open-tab parent watching, external change refreshes, and path reveal.
export function useWorkspaceFileTree(params: {
  workspace: Workspace | null;
  editorStore?: UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>>;
  onSelectFile?: (relativePath: string) => void;
  onFilesRefreshed?: () => void;
}): UseWorkspaceFileTreeResult {
  const {
    workspace,
    editorStore = useWorkspaceFileEditorStore,
    onSelectFile,
    onFilesRefreshed,
  } = params;
  const workspaceId = workspace?.id ?? null;

  const [state, setState] = useState<WorkspaceFileTreeState>(() =>
    createEmptyFileTreeState(workspaceId),
  );
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [revealTarget, setRevealTarget] = useState<RevealTarget | null>(null);

  const stateRef = useRef(state);
  stateRef.current = state;
  const generationRef = useRef(0);
  const dirRequestVersionRef = useRef<Map<string, number>>(new Map());
  const syncControllerRef = useRef<WorkspaceFileExternalSyncController | null>(
    null,
  );
  const onSelectFileRef = useRef(onSelectFile);
  onSelectFileRef.current = onSelectFile;
  const onFilesRefreshedRef = useRef(onFilesRefreshed);
  onFilesRefreshedRef.current = onFilesRefreshed;

  // Fetches one directory level lazily while discarding stale responses across switches or concurrent refreshes.
  const loadDirectory = useCallback(
    async (
      targetWorkspaceId: string,
      relativeDir: string,
      options?: {
        force?: boolean;
        silent?: boolean;
        expectedGeneration?: number;
      },
    ): Promise<boolean> => {
      const dir = normalizeRelativePath(relativeDir);
      const expectedGen = options?.expectedGeneration ?? generationRef.current;
      if (generationRef.current !== expectedGen) return false;

      const current = stateRef.current;
      if (
        !options?.force &&
        (current.loadedDirs.has(dir) || current.loadingDirs.has(dir))
      ) {
        return true;
      }

      const nextVersion = (dirRequestVersionRef.current.get(dir) ?? 0) + 1;
      dirRequestVersionRef.current.set(dir, nextVersion);

      if (!options?.silent) {
        setState((prev) => markDirectoryLoading(prev, dir));
      }

      try {
        const listing = await listWorkspaceDirectory({
          workspaceId: targetWorkspaceId,
          relativeDir: dir.length > 0 ? dir : null,
        });
        if (
          generationRef.current !== expectedGen ||
          dirRequestVersionRef.current.get(dir) !== nextVersion
        ) {
          return false;
        }
        setState((prev) => applyDirectoryListing(prev, listing));
        return true;
      } catch (error) {
        if (
          generationRef.current !== expectedGen ||
          dirRequestVersionRef.current.get(dir) !== nextVersion
        ) {
          return false;
        }
        setState((prev) =>
          applyDirectoryError(
            prev,
            dir,
            extractErrorMessage(error) ?? String(error),
          ),
        );
        return false;
      }
    },
    [],
  );

  // Resets tree state and loads the root directory whenever the active workspace changes.
  useEffect(() => {
    generationRef.current += 1;
    const gen = generationRef.current;
    dirRequestVersionRef.current.clear();
    setRevealTarget(null);
    setState(createEmptyFileTreeState(workspaceId));

    if (!workspaceId) {
      void watchWorkspaceDirectories({
        workspaceId: null,
        relativeDirs: [],
      }).catch(() => {});
      return;
    }

    void loadDirectory(workspaceId, "", {
      force: true,
      expectedGeneration: gen,
    });
    // Silently recheck already-open tabs when mounting or returning to this workspace so external changes surface immediately.
    void editorStore.getState().recheckWorkspaceTabsFromDisk(workspaceId);
  }, [editorStore, loadDirectory, workspaceId]);

  // Refreshes a deduplicated set of visible loaded directories concurrently without blocking UI state.
  const refreshDirectories = useCallback(
    async (dirs: readonly string[], silent: boolean) => {
      if (!workspaceId || dirs.length === 0) return;
      const gen = generationRef.current;
      if (!silent) setIsRefreshing(true);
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
        if (generationRef.current === gen) {
          onFilesRefreshedRef.current?.();
        }
      } finally {
        if (!silent && generationRef.current === gen) {
          setIsRefreshing(false);
        }
      }
    },
    [loadDirectory, workspaceId],
  );

  // Refreshes all currently visible loaded directories (root + expanded folders) and silently rechecks open tabs.
  const refreshAll = useCallback(async () => {
    const visibleDirs = getVisibleLoadedDirs(
      stateRef.current.loadedDirs,
      stateRef.current.expandedDirs,
    );
    const targets = visibleDirs.length > 0 ? visibleDirs : [""];
    await refreshDirectories(targets, false);
    if (workspaceId) {
      await editorStore.getState().recheckWorkspaceTabsFromDisk(workspaceId);
    }
  }, [editorStore, refreshDirectories, workspaceId]);

  // Coordinates non-recursive directory watching (`expandedDirs ∪ open/dirty tab parent dirs`),
  // watcher events, window focus events, and Agent turn-terminal events through one shared controller.
  useEffect(() => {
    if (!workspaceId) {
      syncControllerRef.current = null;
      void watchWorkspaceDirectories({
        workspaceId: null,
        relativeDirs: [],
      }).catch(() => {});
      return;
    }

    const controller = createWorkspaceFileExternalSyncController({
      workspaceId,
      editorStore,
      getExpandedDirs: () => stateRef.current.expandedDirs,
      onWatchDirsChanged: (changedDirs) => {
        const targets = computeDirsToRefreshOnWatchEvent(
          stateRef.current.loadedDirs,
          stateRef.current.expandedDirs,
          changedDirs,
        );
        if (targets.length > 0) {
          void refreshDirectories(targets, true);
        }
      },
      onFullExternalSignal: () => {
        const visibleDirs = getVisibleLoadedDirs(
          stateRef.current.loadedDirs,
          stateRef.current.expandedDirs,
        );
        if (visibleDirs.length > 0) {
          void refreshDirectories(visibleDirs, true);
        }
      },
    });
    syncControllerRef.current = controller;
    void controller.start();

    return () => {
      if (syncControllerRef.current === controller) {
        syncControllerRef.current = null;
      }
      controller.dispose();
    };
  }, [editorStore, refreshDirectories, workspaceId]);

  // Synchronizes watched directories whenever the user expands or collapses tree folders.
  // biome-ignore lint/correctness/useExhaustiveDependencies: expandedDirs triggers bounded watch-set sync.
  useEffect(() => {
    void syncControllerRef.current?.syncWatchedDirs();
  }, [state.expandedDirs]);

  // Releases OS directory watches immediately when the Files pane unmounts.
  useEffect(
    () => () => {
      void watchWorkspaceDirectories({
        workspaceId: null,
        relativeDirs: [],
      }).catch(() => {});
    },
    [],
  );

  // Updates expanded directory keys and lazily loads any newly expanded directory.
  const setExpandedDirs = useCallback(
    (next: Set<string>) => {
      const normalized = new Set<string>();
      for (const item of next) {
        const clean = normalizeRelativePath(item);
        if (clean) normalized.add(clean);
      }
      const newlyExpanded: string[] = [];
      for (const dir of normalized) {
        if (!stateRef.current.expandedDirs.has(dir)) {
          newlyExpanded.push(dir);
        }
      }
      setState((prev) => ({
        ...prev,
        expandedDirs: normalized,
      }));
      if (workspaceId) {
        const gen = generationRef.current;
        for (const dir of newlyExpanded) {
          void loadDirectory(workspaceId, dir, { expectedGeneration: gen });
        }
      }
    },
    [loadDirectory, workspaceId],
  );

  // Toggles a single directory between expanded and collapsed, lazily fetching children on first open.
  const toggleDirectory = useCallback(
    (relativeDir: string) => {
      const clean = normalizeRelativePath(relativeDir);
      if (!clean) return;
      const next = new Set(stateRef.current.expandedDirs);
      if (next.has(clean)) {
        next.delete(clean);
      } else {
        next.add(clean);
      }
      setExpandedDirs(next);
    },
    [setExpandedDirs],
  );

  // Selects a node path and clears any stale transient search highlight.
  const selectPath = useCallback((relativePath: string) => {
    const clean = normalizeRelativePath(relativePath);
    setState((prev) => ({
      ...prev,
      selectedPath: clean,
      highlightedPath: null,
    }));
  }, []);

  // Sequentially loads and expands every ancestor directory for a search match, highlights it, and opens files.
  const revealMatch = useCallback(
    async (entry: WorkspaceFileEntry) => {
      if (!workspaceId) return;
      const gen = generationRef.current;
      const target = normalizeRelativePath(entry.relativePath);
      const ancestors = getAncestorDirs(target);

      for (const dir of ancestors) {
        if (generationRef.current !== gen) return;
        if (!stateRef.current.loadedDirs.has(dir)) {
          await loadDirectory(workspaceId, dir, { expectedGeneration: gen });
        }
      }
      if (generationRef.current !== gen) return;

      setState((prev) => {
        const nextExpanded = new Set(prev.expandedDirs);
        for (const dir of ancestors) {
          if (dir.length > 0) {
            nextExpanded.add(dir);
          }
        }
        return {
          ...prev,
          expandedDirs: nextExpanded,
          selectedPath: target,
          highlightedPath: target,
        };
      });
      setRevealTarget((prev) => ({
        path: target,
        nonce: (prev?.nonce ?? 0) + 1,
      }));

      if (entry.kind === "file") {
        onSelectFileRef.current?.(target);
      }
    },
    [loadDirectory, workspaceId],
  );

  const nodes = useMemo(() => buildTreeNodes(state), [state]);

  return {
    state,
    nodes,
    rootLoading: state.loadingDirs.has("") && !state.loadedDirs.has(""),
    rootError: state.errorByDir[""] ?? null,
    rootTruncated: Boolean(state.truncatedByDir[""]),
    isRefreshing,
    revealTarget,
    setExpandedDirs,
    toggleDirectory,
    selectPath,
    refreshAll,
    revealMatch,
  };
}
