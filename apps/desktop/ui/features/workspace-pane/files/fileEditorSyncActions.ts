/**
 * Disk-preview loading, silent background recheck, and external conflict/path-change resolution
 * actions composed into the per-workspace multi-file editor store.
 */
import { clearCodeMirrorBuffer } from "./codeMirrorBufferRegistry";
import {
  classifyPreviewPathChangeError,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileEditorStoreState,
  type WorkspaceFileEditorTransport,
  type WorkspaceFileTabState,
} from "./fileEditorModel";
import {
  applyPreviewPathChangeToTab,
  applyPreviewToCleanTab,
  applyPreviewToDirtyTab,
  buildTextPreviewFromConflict,
  getWorkspaceFileEditorSlice,
} from "./fileEditorTransitions";
import { sanitizePreviewErrorMessage } from "./filePreviewModel";
import { normalizeRelativePath } from "./fileTreeModel";

export interface FileEditorActionContext {
  transport: WorkspaceFileEditorTransport;
  previewLoadGen: Map<string, number>;
  fileKey: (workspaceId: string, relativePath: string) => string;
  get: () => WorkspaceFileEditorStoreState;
  updateSlice: (
    workspaceId: string,
    updater: (slice: WorkspaceFileEditorSlice) => WorkspaceFileEditorSlice,
  ) => void;
  updateTab: (
    workspaceId: string,
    relativePath: string,
    updater: (tab: WorkspaceFileTabState) => WorkspaceFileTabState,
  ) => void;
}

export type FileEditorSyncActions = Pick<
  WorkspaceFileEditorStoreState,
  | "refreshTabFromDisk"
  | "recheckWorkspaceTabsFromDisk"
  | "applyExternalConflict"
  | "applyExternalPathChange"
  | "setTabShowingConflictDiff"
  | "adoptDiskVersion"
  | "resolveConflictWithDisk"
> & {
  loadTabPreview: (
    workspaceId: string,
    relativePath: string,
    options: { silent: boolean; preserveViewMode: boolean },
  ) => Promise<void>;
};

// Creates preview-loading, silent disk-recheck, and conflict-adoption actions for an editor store instance.
export function createFileEditorSyncActions(
  ctx: FileEditorActionContext,
): FileEditorSyncActions {
  const { transport, previewLoadGen, fileKey, get, updateTab } = ctx;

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
          return { ...tab, loading: false };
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
    loadTabPreview,

    // Silently refreshes an open tab from disk (clean reload without flicker; dirty conflict/missing detection).
    refreshTabFromDisk: async (workspaceId, rawPath, options) => {
      const relativePath = normalizeRelativePath(rawPath);
      const slice = getWorkspaceFileEditorSlice(get().byWorkspace, workspaceId);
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
      const slice = getWorkspaceFileEditorSlice(get().byWorkspace, workspaceId);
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

    // Records an externally detected disk revision conflict on a dirty tab.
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

    // Records an externally detected file deletion or replacement on an open tab.
    applyExternalPathChange: (workspaceId, rawPath, reason) => {
      updateTab(workspaceId, normalizeRelativePath(rawPath), (tab) => ({
        ...tab,
        conflict: null,
        missingOnDisk: { reason, detectedAt: Date.now() },
      }));
    },

    // Toggles inline conflict diff display state on one tab.
    setTabShowingConflictDiff: (workspaceId, rawPath, showingDiff) => {
      updateTab(workspaceId, normalizeRelativePath(rawPath), (tab) =>
        tab.conflict
          ? { ...tab, conflict: { ...tab.conflict, showingDiff } }
          : tab,
      );
    },

    // Resolves a conflict by adopting the authoritative disk preview and discarding local edits.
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

    // Resolves an active conflict by adopting reviewed text disk content or reloading non-text/oversized disk previews.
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
  };
}
