/**
 * Independent per-workspace Zustand store managing multi-file tabs, collapsible file tree state,
 * CodeMirror 6 edit buffers, 16-tab clean LRU eviction, 16 MiB total dirty buffer budget,
 * single-file ordered saving, and clean extension seams for Tickets #74 and #75.
 */
import { create, type StoreApi, type UseBoundStore } from "zustand";
import { readWorkspaceFilePreview, writeWorkspaceFile } from "@/agent/client";
import type { WriteWorkspaceFileRequest } from "@/agent/types";
import {
  clearAllCodeMirrorBuffers,
  clearCodeMirrorBuffer,
  clearWorkspaceCodeMirrorBuffers,
} from "./codeMirrorBufferRegistry";
import {
  areEditorContentsEquivalent,
  classifyPreviewPathChangeError,
  type EnterEditModeOutcome,
  type ExitEditModeOutcome,
  getFileEditEligibility,
  MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_WORKSPACE,
  MAX_OPEN_FILE_TABS_PER_WORKSPACE,
  measureUtf8ByteLength,
  type OpenFileTabOutcome,
  type OpenFileTabParams,
  parseFileSaveError,
  type SaveAllDirtyTabsOutcome,
  type SaveFileTabOutcome,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileEditorStoreState,
  type WorkspaceFileEditorTransport,
  type WorkspaceFileTabState,
} from "./fileEditorModel";
import {
  applyConflictWriteToTab,
  applyPathChangedWriteToTab,
  applyPreviewPathChangeToTab,
  applyPreviewToCleanTab,
  applyPreviewToDirtyTab,
  applySavedWriteToTab,
  buildTextPreviewFromConflict,
  computeClosedFileTabSlice,
  createInitialTab,
  deriveUnsavedFileSummaries,
  EMPTY_WORKSPACE_FILE_EDITOR_SLICE,
  findLruCleanTabToEvict,
  getWorkspaceFileEditorSlice,
  sumDirtyBytes,
} from "./fileEditorTransitions";
import { sanitizePreviewErrorMessage } from "./filePreviewModel";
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

const FILE_TREE_COLLAPSED_STORAGE_KEY = "doot.fileTreeCollapsed.v1";

const defaultTransport: WorkspaceFileEditorTransport = {
  readWorkspaceFilePreview,
  writeWorkspaceFile,
};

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

    // Loads or silently refreshes one tab's preview with monotonic generation cancellation.
    const loadTabPreview = async (
      workspaceId: string,
      relativePath: string,
      options: { silent: boolean; preserveViewMode: boolean },
    ): Promise<void> => {
      const existingTab = getWorkspaceFileEditorSlice(
        get().byWorkspace,
        workspaceId,
      ).tabs.find((tab) => tab.relativePath === relativePath);
      if (options.silent && existingTab?.saving) {
        return;
      }

      const key = fileKey(workspaceId, relativePath);
      const nextGen = (previewLoadGen.get(key) ?? 0) + 1;
      previewLoadGen.set(key, nextGen);

      if (!options.silent) {
        updateTab(workspaceId, relativePath, (tab) => ({
          ...tab,
          loading: true,
          previewError: null,
        }));
      }

      try {
        const preview = await transport.readWorkspaceFilePreview({
          workspaceId,
          relativePath,
        });
        if (previewLoadGen.get(key) !== nextGen) return;
        let shouldClearCodeMirror = false;
        updateTab(workspaceId, relativePath, (tab) => {
          if (tab.dirty) {
            return applyPreviewToDirtyTab(tab, preview);
          }
          const nextTab = applyPreviewToCleanTab(
            tab,
            preview,
            options.preserveViewMode,
          );
          if (nextTab.editorResetNonce !== tab.editorResetNonce) {
            shouldClearCodeMirror = true;
          }
          return nextTab;
        });
        if (shouldClearCodeMirror) {
          clearCodeMirrorBuffer(workspaceId, relativePath);
        }
      } catch (error) {
        if (previewLoadGen.get(key) !== nextGen) return;
        const workspacePath =
          get().byWorkspace[workspaceId]?.workspacePath ?? null;
        const pathChangeReason = classifyPreviewPathChangeError(error);
        const sanitized = sanitizePreviewErrorMessage(error, workspacePath);
        let shouldClearCodeMirror = false;
        updateTab(workspaceId, relativePath, (tab) => {
          if (pathChangeReason) {
            if (!tab.dirty) {
              shouldClearCodeMirror = true;
            }
            return applyPreviewPathChangeToTab(tab, pathChangeReason);
          }
          if (tab.dirty) {
            return {
              ...tab,
              loading: false,
            };
          }
          return {
            ...tab,
            loading: false,
            preview: options.silent ? tab.preview : null,
            previewError: sanitized,
          };
        });
        if (shouldClearCodeMirror) {
          clearCodeMirrorBuffer(workspaceId, relativePath);
        }
      }
    };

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

      // Focuses one open tab directly (Ticket #75 batch-save conflict/error jump seam).
      focusTab: (workspaceId, relativePath) => {
        get().selectTab(workspaceId, relativePath);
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
            notice: {
              kind: "dirty_budget_exceeded",
              messageKey: "files.editorDirtyBudgetExceededNotice",
              params: { maxMiB: 16 },
            },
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
            notice: {
              kind: "dirty_budget_exceeded",
              messageKey: "files.editorDirtyBudgetExceededNotice",
              params: { maxMiB: 16 },
            },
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

      // Persists one edited tab atomically through the per-file ordered save queue with CAS validation.
      saveTab: (workspaceId, rawPath, options = {}) => {
        const relativePath = normalizeRelativePath(rawPath);
        const key = fileKey(workspaceId, relativePath);

        return saveQueue.enqueue(key, options, async (effectiveOptions) => {
          const slice = getWorkspaceFileEditorSlice(
            get().byWorkspace,
            workspaceId,
          );
          const tab = slice.tabs.find((t) => t.relativePath === relativePath);
          if (!tab || tab.draftContent === null) return { kind: "noop" };
          if (
            !tab.dirty &&
            !effectiveOptions.force &&
            !effectiveOptions.allowCreateIfMissing
          ) {
            return { kind: "noop" };
          }

          const contentToSave = tab.draftContent;
          const request: WriteWorkspaceFileRequest = {
            workspaceId,
            relativePath,
            content: contentToSave,
            expectedRevision: tab.baseRevision,
            hasUtf8Bom: tab.hasUtf8Bom,
            lineEnding: tab.lineEnding,
            force: Boolean(effectiveOptions.force),
            allowCreateIfMissing: Boolean(
              effectiveOptions.allowCreateIfMissing,
            ),
          };

          updateTab(workspaceId, relativePath, (entry) => ({
            ...entry,
            saving: true,
            saveError: null,
          }));

          try {
            const result = await transport.writeWorkspaceFile(request);
            if (result.kind === "saved") {
              updateTab(workspaceId, relativePath, (entry) =>
                applySavedWriteToTab(entry, contentToSave, result),
              );
              return { kind: "saved", result };
            }
            if (result.kind === "conflict") {
              updateTab(workspaceId, relativePath, (entry) =>
                applyConflictWriteToTab(entry, result),
              );
              return { kind: "conflict", result };
            }
            updateTab(workspaceId, relativePath, (entry) =>
              applyPathChangedWriteToTab(entry, result),
            );
            return { kind: "path_changed", result };
          } catch (error) {
            const parsedError = parseFileSaveError(error, slice.workspacePath);
            updateTab(workspaceId, relativePath, (entry) => ({
              ...entry,
              saving: false,
              saveError: parsedError,
            }));
            return { kind: "error", error: parsedError };
          }
        });
      },

      // Discards unsaved edits for one tab, restoring its baseline text (or read-only path-changed notice) and clearing undo history.
      discardTabChanges: (workspaceId, rawPath) => {
        const relativePath = normalizeRelativePath(rawPath);
        clearCodeMirrorBuffer(workspaceId, relativePath);
        updateSlice(workspaceId, (slice) => ({
          ...slice,
          notice: null,
          tabs: slice.tabs.map((tab) => {
            if (tab.relativePath !== relativePath) return tab;
            if (tab.missingOnDisk !== null) {
              return {
                ...tab,
                mode: "preview",
                draftContent: null,
                draftByteLength: 0,
                dirty: false,
                saveError: null,
                conflict: null,
                editorResetNonce: tab.editorResetNonce + 1,
              };
            }
            return {
              ...tab,
              draftContent: tab.baseContent,
              draftByteLength: 0,
              dirty: false,
              saveError: null,
              conflict: null,
              missingOnDisk: null,
              editorResetNonce: tab.editorResetNonce + 1,
            };
          }),
        }));
      },

      // Returns a clean edit tab to read-only preview (or refuses silently discarding dirty changes unless requested).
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
          clearCodeMirrorBuffer(workspaceId, relativePath);
        }
        updateTab(workspaceId, relativePath, (entry) => ({
          ...entry,
          mode: "preview",
          draftContent: entry.baseContent,
          draftByteLength: 0,
          dirty: false,
          saveError: null,
          conflict: null,
          missingOnDisk: null,
          editorResetNonce:
            tab.dirty && options?.discardDirty
              ? entry.editorResetNonce + 1
              : entry.editorResetNonce,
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

      // Silently refreshes an open tab from disk (clean reload without flicker; dirty conflict/missing detection for #74).
      refreshTabFromDisk: async (workspaceId, rawPath, options) => {
        const relativePath = normalizeRelativePath(rawPath);
        const slice = getWorkspaceFileEditorSlice(
          get().byWorkspace,
          workspaceId,
        );
        if (!slice.tabs.some((tab) => tab.relativePath === relativePath)) {
          return;
        }
        await loadTabPreview(workspaceId, relativePath, {
          silent: options?.silent ?? true,
          preserveViewMode: true,
        });
      },

      // Silently rechecks all open tabs (or a filtered subset) in one workspace against disk without loading flicker.
      recheckWorkspaceTabsFromDisk: async (workspaceId, filterPaths) => {
        const slice = getWorkspaceFileEditorSlice(
          get().byWorkspace,
          workspaceId,
        );
        if (slice.tabs.length === 0) return;

        const filterSet = filterPaths
          ? new Set(filterPaths.map(normalizeRelativePath))
          : null;
        const targets = slice.tabs.filter(
          (tab) =>
            !tab.saving &&
            (filterSet === null || filterSet.has(tab.relativePath)),
        );
        if (targets.length === 0) return;

        await Promise.all(
          targets.map((tab) =>
            loadTabPreview(workspaceId, tab.relativePath, {
              silent: true,
              preserveViewMode: true,
            }),
          ),
        );
      },

      // Records an externally detected disk revision conflict on a dirty tab (Ticket #74 seam).
      applyExternalConflict: (workspaceId, rawPath, conflict) => {
        updateTab(workspaceId, normalizeRelativePath(rawPath), (tab) => ({
          ...tab,
          missingOnDisk: null,
          conflict: {
            ...conflict,
            detectedAt: Date.now(),
            showingDiff: tab.conflict?.showingDiff ?? false,
          },
        }));
      },

      // Records an externally detected file deletion or replacement on an open tab (Ticket #74 seam).
      applyExternalPathChange: (workspaceId, rawPath, reason) => {
        updateTab(workspaceId, normalizeRelativePath(rawPath), (tab) => ({
          ...tab,
          conflict: null,
          missingOnDisk: { reason, detectedAt: Date.now() },
        }));
      },

      // Toggles inline conflict diff display state on one tab (Ticket #74 seam).
      setTabShowingConflictDiff: (workspaceId, rawPath, showingDiff) => {
        updateTab(workspaceId, normalizeRelativePath(rawPath), (tab) =>
          tab.conflict
            ? { ...tab, conflict: { ...tab.conflict, showingDiff } }
            : tab,
        );
      },

      // Resolves a conflict by adopting the authoritative disk preview and discarding local edits (Ticket #74 seam).
      adoptDiskVersion: (workspaceId, rawPath, preview) => {
        const relativePath = normalizeRelativePath(rawPath);
        clearCodeMirrorBuffer(workspaceId, relativePath);
        updateTab(workspaceId, relativePath, (tab) => ({
          ...applyPreviewToCleanTab(tab, preview, true),
          saveError: null,
          conflict: null,
          missingOnDisk: null,
          editorResetNonce: tab.editorResetNonce + 1,
        }));
      },

      // Resolves an active conflict by adopting the reviewed text disk content or reloading non-text/oversized disk previews.
      resolveConflictWithDisk: async (workspaceId, rawPath) => {
        const relativePath = normalizeRelativePath(rawPath);
        const tab = getWorkspaceFileEditorSlice(
          get().byWorkspace,
          workspaceId,
        ).tabs.find((entry) => entry.relativePath === relativePath);
        if (!tab?.conflict) return;

        const textPreview = buildTextPreviewFromConflict(tab);
        if (textPreview) {
          get().adoptDiskVersion(workspaceId, relativePath, textPreview);
          return;
        }

        clearCodeMirrorBuffer(workspaceId, relativePath);
        updateTab(workspaceId, relativePath, (entry) => ({
          ...entry,
          mode: "preview",
          draftContent: null,
          draftByteLength: 0,
          dirty: false,
          saveError: null,
          conflict: null,
          missingOnDisk: null,
          editorResetNonce: entry.editorResetNonce + 1,
        }));
        await loadTabPreview(workspaceId, relativePath, {
          silent: false,
          preserveViewMode: false,
        });
      },

      // Resolves a disk conflict by explicitly force-writing the user's unsaved buffer (`force: true`).
      overwriteConflictWithDraft: (workspaceId, rawPath) =>
        get().saveTab(workspaceId, rawPath, { force: true }),

      // Recreates a missing file on disk from the preserved unsaved buffer (`allowCreateIfMissing: true`), refusing directory conflicts.
      recreateMissingFileFromDraft: async (workspaceId, rawPath) => {
        const relativePath = normalizeRelativePath(rawPath);
        const tab = getWorkspaceFileEditorSlice(
          get().byWorkspace,
          workspaceId,
        ).tabs.find((entry) => entry.relativePath === relativePath);
        if (!tab || tab.missingOnDisk?.reason === "replaced_by_directory") {
          return { kind: "noop" };
        }
        return get().saveTab(workspaceId, relativePath, {
          allowCreateIfMissing: true,
        });
      },

      // Sequentially saves all dirty tabs (scoped or global), aborting immediately on the first conflict/error (#75 seam).
      saveAllDirtyTabs: async (targetWorkspaceId) => {
        const targets = deriveUnsavedFileSummaries(
          get().byWorkspace,
          targetWorkspaceId,
        );
        let savedCount = 0;
        for (const target of targets) {
          const outcome = await get().saveTab(
            target.workspaceId,
            target.relativePath,
          );
          if (outcome.kind === "saved") {
            savedCount += 1;
            continue;
          }
          if (outcome.kind === "noop") continue;
          return {
            ok: false,
            savedCount,
            failedTab: {
              workspaceId: target.workspaceId,
              relativePath: target.relativePath,
            },
            outcome,
          };
        }
        return { ok: true, savedCount };
      },

      // Discards unsaved changes across all dirty tabs in one workspace or across every workspace (#75 seam).
      discardAllDirtyTabs: (targetWorkspaceId) => {
        const targets = deriveUnsavedFileSummaries(
          get().byWorkspace,
          targetWorkspaceId,
        );
        for (const target of targets) {
          get().discardTabChanges(target.workspaceId, target.relativePath);
        }
      },

      // Returns all workspace-relative file paths currently holding unsaved edits in `workspaceId`.
      getDirtyPathsForWorkspace: (workspaceId) =>
        getWorkspaceFileEditorSlice(get().byWorkspace, workspaceId)
          .tabs.filter((tab) => tab.dirty)
          .map((tab) => tab.relativePath),

      // Returns all open and/or dirty file paths in `workspaceId` so #74 watches their parent directories.
      getOpenAndDirtyPaths: (workspaceId) =>
        getWorkspaceFileEditorSlice(get().byWorkspace, workspaceId).tabs.map(
          (tab) => tab.relativePath,
        ),

      // Returns total UTF-8 byte usage across all dirty buffers in `workspaceId`.
      getTotalDirtyBytesForWorkspace: (workspaceId) =>
        sumDirtyBytes(
          getWorkspaceFileEditorSlice(get().byWorkspace, workspaceId).tabs,
        ),

      // Derives host-compatible `UnsavedFileBufferSummary[]` snapshots across one or all workspaces (#75 seam).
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
