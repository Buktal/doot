/**
 * Independent per-workspace Zustand store managing multi-file tabs, collapsible file tree state,
 * CodeMirror 6 edit buffers, 16-tab clean LRU eviction, 16 MiB total dirty buffer budget,
 * single-file ordered saving, and external disk synchronization.
 */
import { create, type StoreApi, type UseBoundStore } from "zustand";
import { readWorkspaceFilePreview, writeWorkspaceFile } from "@/agent/client";
import {
  clearAllCodeMirrorBuffers,
  clearCodeMirrorBuffer,
  clearWorkspaceCodeMirrorBuffers,
} from "./codeMirrorBufferRegistry";
import {
  areEditorContentsEquivalent,
  type EnterEditModeOutcome,
  type ExitEditModeOutcome,
  type FileEditorNotice,
  getFileEditEligibility,
  MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_WORKSPACE,
  MAX_OPEN_FILE_TABS_PER_WORKSPACE,
  measureUtf8ByteLength,
  type OpenFileTabOutcome,
  type OpenFileTabParams,
  type SaveAllDirtyTabsOutcome,
  type SaveFileTabOutcome,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileEditorStoreState,
  type WorkspaceFileEditorTransport,
  type WorkspaceFileTabState,
} from "./fileEditorModel";
import { createFileEditorSaveActions } from "./fileEditorSaveActions";
import { createFileEditorSyncActions } from "./fileEditorSyncActions";
import {
  computeClosedFileTabSlice,
  createInitialTab,
  deriveUnsavedFileSummaries,
  EMPTY_WORKSPACE_FILE_EDITOR_SLICE,
  findLruCleanTabToEvict,
  getWorkspaceFileEditorSlice,
  sumDirtyBytes,
} from "./fileEditorTransitions";
import { WorkspaceFileSaveQueue } from "./fileSaveQueue";
import { normalizeRelativePath } from "./fileTreeModel";

export {
  EMPTY_WORKSPACE_FILE_EDITOR_SLICE,
  type EnterEditModeOutcome,
  type ExitEditModeOutcome,
  getWorkspaceFileEditorSlice,
  type OpenFileTabOutcome,
  type OpenFileTabParams,
  type SaveAllDirtyTabsOutcome,
  type SaveFileTabOutcome,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileEditorStoreState,
  type WorkspaceFileEditorTransport,
};

const FILE_TREE_COLLAPSED_STORAGE_KEY = "pamu.fileTreeCollapsed.v1";

const defaultTransport: WorkspaceFileEditorTransport = {
  readWorkspaceFilePreview,
  writeWorkspaceFile,
};

// Builds the shared 16 MiB dirty-buffer capacity notice payload.
function createDirtyBudgetExceededNotice(): FileEditorNotice {
  return {
    kind: "dirty_budget_exceeded",
    messageKey: "files.editorDirtyBudgetExceededNotice",
    params: { maxMiB: 16 },
  };
}

// Reads the persisted file-tree collapsed preference from WebView localStorage safely.
export function loadPersistedFileTreeCollapsed(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.localStorage === "undefined"
  ) {
    return false;
  }
  try {
    return window.localStorage.getItem(FILE_TREE_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

// Persists the file-tree collapsed preference to WebView localStorage without throwing in sandboxed runtimes.
function savePersistedFileTreeCollapsed(collapsed: boolean): void {
  if (
    typeof window === "undefined" ||
    typeof window.localStorage === "undefined"
  ) {
    return;
  }
  try {
    window.localStorage.setItem(
      FILE_TREE_COLLAPSED_STORAGE_KEY,
      collapsed ? "1" : "0",
    );
  } catch {
    // Ignore storage quota or private-mode errors cleanly.
  }
}

// Builds a composite lookup key for per-file request generations and save queues.
function fileKey(workspaceId: string, relativePath: string): string {
  return `${workspaceId}\0${relativePath}`;
}

// Builds a testable per-workspace multi-file editor store backed by an injectable transport.
export function createWorkspaceFileEditorStore(
  transport: WorkspaceFileEditorTransport = defaultTransport,
  initialState?: Partial<
    Pick<WorkspaceFileEditorStoreState, "fileTreeCollapsed" | "byWorkspace">
  >,
): UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>> {
  let accessClock = 0;
  const previewLoadGen = new Map<string, number>();
  const saveQueue = new WorkspaceFileSaveQueue<SaveFileTabOutcome>();

  // Advances the monotonic access clock used for deterministic LRU clean-tab eviction.
  const tickAccess = () => {
    accessClock += 1;
    return accessClock;
  };

  return create<WorkspaceFileEditorStoreState>((set, get) => {
    // Updates one workspace slice immutably without affecting other workspaces.
    const updateSlice = (
      workspaceId: string,
      updater: (slice: WorkspaceFileEditorSlice) => WorkspaceFileEditorSlice,
    ) => {
      set((state) => {
        const current =
          state.byWorkspace[workspaceId] ?? EMPTY_WORKSPACE_FILE_EDITOR_SLICE;
        return {
          byWorkspace: {
            ...state.byWorkspace,
            [workspaceId]: updater(current),
          },
        };
      });
    };

    // Updates a single tab inside a workspace slice when present.
    const updateTab = (
      workspaceId: string,
      relativePath: string,
      updater: (tab: WorkspaceFileTabState) => WorkspaceFileTabState,
    ) => {
      updateSlice(workspaceId, (slice) => {
        const idx = slice.tabs.findIndex(
          (tab) => tab.relativePath === relativePath,
        );
        if (idx === -1) return slice;
        const nextTabs = slice.tabs.slice();
        const existing = nextTabs[idx];
        if (!existing) return slice;
        nextTabs[idx] = updater(existing);
        return { ...slice, tabs: nextTabs };
      });
    };

    const actionCtx = {
      transport,
      previewLoadGen,
      fileKey,
      get,
      updateSlice,
      updateTab,
    };
    const { loadTabPreview, ...syncActions } =
      createFileEditorSyncActions(actionCtx);
    const saveActions = createFileEditorSaveActions({
      ...actionCtx,
      saveQueue,
    });

    return {
      fileTreeCollapsed:
        initialState?.fileTreeCollapsed ?? loadPersistedFileTreeCollapsed(),
      byWorkspace: initialState?.byWorkspace ?? {},

      // Toggles whether the workspace file tree panel is collapsed so the editor can take full width.
      toggleFileTreeCollapsed: () => {
        const next = !get().fileTreeCollapsed;
        savePersistedFileTreeCollapsed(next);
        set({ fileTreeCollapsed: next });
      },

      // Explicitly sets whether the workspace file tree panel is collapsed and persists the preference.
      setFileTreeCollapsed: (collapsed) => {
        savePersistedFileTreeCollapsed(collapsed);
        set({ fileTreeCollapsed: collapsed });
      },

      // Records the latest workspace display name and root path for summaries and error sanitization.
      setWorkspaceMetadata: (workspaceId, meta) => {
        updateSlice(workspaceId, (slice) => ({
          ...slice,
          workspaceName:
            meta.name !== undefined ? meta.name : slice.workspaceName,
          workspacePath:
            meta.path !== undefined ? meta.path : slice.workspacePath,
        }));
      },

      // Opens or activates one file tab while enforcing the 16-tab cap via LRU clean-tab eviction.
      openFileTab: async ({
        workspaceId,
        workspaceName,
        workspacePath,
        relativePath: rawPath,
      }) => {
        const relativePath = normalizeRelativePath(rawPath);
        const now = tickAccess();
        const currentSlice = getWorkspaceFileEditorSlice(
          get().byWorkspace,
          workspaceId,
        );
        const existing = currentSlice.tabs.find(
          (tab) => tab.relativePath === relativePath,
        );

        if (existing) {
          updateSlice(workspaceId, (slice) => ({
            ...slice,
            workspaceName: workspaceName ?? slice.workspaceName,
            workspacePath: workspacePath ?? slice.workspacePath,
            activeTabPath: relativePath,
            notice: null,
            tabs: slice.tabs.map((tab) =>
              tab.relativePath === relativePath
                ? { ...tab, lastAccessedAt: now }
                : tab,
            ),
          }));
          if (!existing.preview && !existing.loading) {
            await loadTabPreview(workspaceId, relativePath, {
              silent: false,
              preserveViewMode: false,
            });
          }
          return { opened: true, relativePath };
        }

        let evictedPath: string | undefined;
        if (currentSlice.tabs.length >= MAX_OPEN_FILE_TABS_PER_WORKSPACE) {
          const lruCandidate = findLruCleanTabToEvict(currentSlice.tabs);
          if (!lruCandidate) {
            updateSlice(workspaceId, (slice) => ({
              ...slice,
              workspaceName: workspaceName ?? slice.workspaceName,
              workspacePath: workspacePath ?? slice.workspacePath,
              notice: {
                kind: "all_tabs_dirty",
                messageKey: "files.editorAllTabsDirtyNotice",
                params: { maxTabs: MAX_OPEN_FILE_TABS_PER_WORKSPACE },
              },
            }));
            return { opened: false, reason: "all_tabs_dirty" };
          }
          evictedPath = lruCandidate.relativePath;
          clearCodeMirrorBuffer(workspaceId, evictedPath);
          previewLoadGen.delete(fileKey(workspaceId, evictedPath));
        }

        const newTab = createInitialTab(relativePath, now);
        updateSlice(workspaceId, (slice) => ({
          ...slice,
          workspaceName: workspaceName ?? slice.workspaceName,
          workspacePath: workspacePath ?? slice.workspacePath,
          activeTabPath: relativePath,
          notice: null,
          tabs: [
            ...slice.tabs.filter((tab) => tab.relativePath !== evictedPath),
            newTab,
          ],
        }));

        await loadTabPreview(workspaceId, relativePath, {
          silent: false,
          preserveViewMode: false,
        });
        return { opened: true, relativePath, evictedPath };
      },

      // Activates an existing open tab and refreshes its LRU timestamp.
      selectTab: (workspaceId, rawPath) => {
        const relativePath = normalizeRelativePath(rawPath);
        const now = tickAccess();
        updateSlice(workspaceId, (slice) => {
          if (!slice.tabs.some((tab) => tab.relativePath === relativePath)) {
            return slice;
          }
          return {
            ...slice,
            activeTabPath: relativePath,
            notice: null,
            tabs: slice.tabs.map((tab) =>
              tab.relativePath === relativePath
                ? { ...tab, lastAccessedAt: now }
                : tab,
            ),
          };
        });
      },

      // Unconditionally closes one open tab, disposes its cached CodeMirror buffer, and focuses the nearest tab.
      closeTab: (workspaceId, rawPath) => {
        const relativePath = normalizeRelativePath(rawPath);
        clearCodeMirrorBuffer(workspaceId, relativePath);
        previewLoadGen.delete(fileKey(workspaceId, relativePath));
        updateSlice(workspaceId, (slice) =>
          computeClosedFileTabSlice(slice, relativePath),
        );
      },

      // Closes all open tabs and disposes cached CodeMirror buffers for one workspace.
      closeWorkspaceTabs: (workspaceId) => {
        clearWorkspaceCodeMirrorBuffers(workspaceId);
        const prefix = `${workspaceId}\0`;
        for (const key of [...previewLoadGen.keys()]) {
          if (key.startsWith(prefix)) previewLoadGen.delete(key);
        }
        set((state) => {
          if (!(workspaceId in state.byWorkspace)) return state;
          const next = { ...state.byWorkspace };
          delete next[workspaceId];
          return { byWorkspace: next };
        });
      },

      // Switches rendered vs source preview mode for Markdown or safe SVG tabs.
      setTabViewMode: (workspaceId, rawPath, viewMode) => {
        updateTab(workspaceId, normalizeRelativePath(rawPath), (tab) => ({
          ...tab,
          viewMode,
        }));
      },

      // Toggles soft line wrapping for one tab across both read-only CodeView and CodeMirror 6.
      toggleTabWrapLines: (workspaceId, rawPath) => {
        updateTab(workspaceId, normalizeRelativePath(rawPath), (tab) => ({
          ...tab,
          wrapLines: !tab.wrapLines,
        }));
      },

      // Transitions an eligible read-only text tab into CodeMirror 6 edit mode while enforcing the 16 MiB budget.
      enterEditMode: (workspaceId, rawPath) => {
        const relativePath = normalizeRelativePath(rawPath);
        const slice = getWorkspaceFileEditorSlice(
          get().byWorkspace,
          workspaceId,
        );
        const tab = slice.tabs.find((t) => t.relativePath === relativePath);
        if (!tab) return { ok: false, reason: "not_editable" };
        if (tab.mode === "edit") return { ok: true };

        const eligibility = getFileEditEligibility(tab.preview, tab.viewMode);
        if (!eligibility.editable || tab.preview?.kind !== "text") {
          return { ok: false, reason: "not_editable" };
        }

        const textPreview = tab.preview;
        const incomingBytes = measureUtf8ByteLength(textPreview.content);
        if (
          !tab.dirty &&
          sumDirtyBytes(slice.tabs, relativePath) + incomingBytes >
            MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_WORKSPACE
        ) {
          updateSlice(workspaceId, (current) => ({
            ...current,
            notice: createDirtyBudgetExceededNotice(),
          }));
          return { ok: false, reason: "dirty_budget_exceeded" };
        }

        updateSlice(workspaceId, (current) => ({
          ...current,
          notice: null,
          tabs: current.tabs.map((entry) =>
            entry.relativePath === relativePath
              ? {
                  ...entry,
                  mode: "edit",
                  baseContent: entry.baseContent ?? textPreview.content,
                  baseRevision: entry.baseRevision ?? textPreview.revision,
                  baseModifiedUnixMs:
                    entry.baseModifiedUnixMs ?? textPreview.modifiedUnixMs,
                  hasUtf8Bom: textPreview.hasUtf8Bom,
                  lineEnding: textPreview.lineEnding,
                  draftContent: entry.draftContent ?? textPreview.content,
                  saveError: null,
                }
              : entry,
          ),
        }));
        return { ok: true };
      },

      // Updates an open tab's in-memory edit draft while enforcing the 16 MiB per-workspace dirty budget.
      updateDraftContent: (workspaceId, rawPath, content) => {
        const relativePath = normalizeRelativePath(rawPath);
        const slice = getWorkspaceFileEditorSlice(
          get().byWorkspace,
          workspaceId,
        );
        const tab = slice.tabs.find((t) => t.relativePath === relativePath);
        if (!tab || tab.baseContent === null) return false;

        const isDirty = !areEditorContentsEquivalent(content, tab.baseContent);
        const nextBytes = isDirty ? measureUtf8ByteLength(content) : 0;
        if (
          sumDirtyBytes(slice.tabs, relativePath) + nextBytes >
          MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_WORKSPACE
        ) {
          updateSlice(workspaceId, (current) => ({
            ...current,
            notice: createDirtyBudgetExceededNotice(),
          }));
          return false;
        }

        updateSlice(workspaceId, (current) => ({
          ...current,
          notice:
            current.notice?.kind === "dirty_budget_exceeded"
              ? null
              : current.notice,
          tabs: current.tabs.map((entry) =>
            entry.relativePath === relativePath
              ? {
                  ...entry,
                  draftContent: content,
                  dirty: isDirty,
                  draftByteLength: nextBytes,
                  saveError: null,
                }
              : entry,
          ),
        }));
        return true;
      },

      // Returns a clean edit tab to read-only preview (or discards dirty edits via `discardTabChanges` when requested).
      exitEditMode: (workspaceId, rawPath, options) => {
        const relativePath = normalizeRelativePath(rawPath);
        const slice = getWorkspaceFileEditorSlice(
          get().byWorkspace,
          workspaceId,
        );
        const tab = slice.tabs.find((t) => t.relativePath === relativePath);
        if (!tab) return { exited: true };
        if (tab.dirty && !options?.discardDirty) {
          return { exited: false, reason: "dirty" };
        }
        if (tab.dirty && options?.discardDirty) {
          void get().discardTabChanges(workspaceId, relativePath);
        }
        updateTab(workspaceId, relativePath, (entry) => ({
          ...entry,
          mode: "preview",
        }));
        return { exited: true };
      },

      // Dismisses the inline save error banner for one tab without altering its unsaved draft.
      dismissSaveError: (workspaceId, rawPath) => {
        updateTab(workspaceId, normalizeRelativePath(rawPath), (tab) => ({
          ...tab,
          saveError: null,
        }));
      },

      // Dismisses any workspace-level capacity or dirty-budget notice banner.
      dismissNotice: (workspaceId) => {
        updateSlice(workspaceId, (slice) => ({ ...slice, notice: null }));
      },

      ...syncActions,
      ...saveActions,

      // Returns all workspace-relative file paths currently holding unsaved edits in `workspaceId`.
      getDirtyPathsForWorkspace: (workspaceId) =>
        getWorkspaceFileEditorSlice(get().byWorkspace, workspaceId)
          .tabs.filter((tab) => tab.dirty)
          .map((tab) => tab.relativePath),

      // Returns all open and/or dirty file paths in `workspaceId` so their parent directories stay watched.
      getOpenAndDirtyPaths: (workspaceId) =>
        getWorkspaceFileEditorSlice(get().byWorkspace, workspaceId).tabs.map(
          (tab) => tab.relativePath,
        ),

      // Returns total UTF-8 byte usage across all dirty buffers in `workspaceId`.
      getTotalDirtyBytesForWorkspace: (workspaceId) =>
        sumDirtyBytes(
          getWorkspaceFileEditorSlice(get().byWorkspace, workspaceId).tabs,
        ),

      // Derives host-compatible `UnsavedFileBufferSummary[]` snapshots across one or all workspaces.
      getUnsavedFileSummaries: (targetWorkspaceId) =>
        deriveUnsavedFileSummaries(get().byWorkspace, targetWorkspaceId),

      // Resets in-memory editor state, queues, and cached CodeMirror buffers cleanly between unit tests.
      resetForTests: () => {
        accessClock = 0;
        previewLoadGen.clear();
        saveQueue.reset();
        clearAllCodeMirrorBuffers();
        set({ fileTreeCollapsed: false, byWorkspace: {} });
      },
    };
  });
}

export const useWorkspaceFileEditorStore = createWorkspaceFileEditorStore();
