/**
 * Cohesive tab-lifecycle orchestration actions for disk preview loading, silent background recheck,
 * conflict/path-change resolution, serialized CAS saving, and unsaved draft discard.
 * Composed into `fileEditorStore.ts` without exposing internal store contexts or circular `get()` calls.
 */
import type {
  WorkspaceFilePreview,
  WriteWorkspaceFileRequest,
} from "@pamu/contracts";
import { sanitizePreviewErrorMessage } from "../file-preview/filePreviewModel";
import { normalizeRelativePath } from "../file-tree/fileTreeModel";
import {
  classifyPreviewPathChangeError,
  type FileTabConflictState,
  parseFileSaveError,
  type SaveFileTabOutcome,
  type WorkspaceFileEditorSlice,
  type WorkspaceFileEditorStoreState,
  type WorkspaceFileEditorTransport,
  type WorkspaceFileTabState,
} from "./fileEditorModel";
import {
  applyAdoptDiskToTab,
  applyConflictWriteToTab,
  applyDiscardChangesToTab,
  applyExternalConflictToTab,
  applyExternalPathChangeToTab,
  applyPathChangedWriteToTab,
  applyPreviewPathChangeToTab,
  applyPreviewToCleanTab,
  applyPreviewToDirtyTab,
  applyResetTabToCleanPreview,
  applySavedWriteToTab,
  applySaveErrorToTab,
  applySaveStartedToTab,
  applyToggleConflictDiffToTab,
  buildTextPreviewFromConflict,
  deriveUnsavedFileSummaries,
  getWorkspaceFileEditorSlice,
} from "./fileEditorTransitions";
import type { SaveQueueOptions, WorkspaceFileSaveQueue } from "./fileSaveQueue";

interface TabLifecyclePort {
  transport: WorkspaceFileEditorTransport;
  previewLoadGen: Map<string, number>;
  saveQueue: WorkspaceFileSaveQueue<SaveFileTabOutcome>;
  fileKey: (workspaceId: string, relativePath: string) => string;
  getByWorkspace: () => Record<string, WorkspaceFileEditorSlice>;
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

export type FileEditorLifecycleActions = Pick<
  WorkspaceFileEditorStoreState,
  | "refreshTabFromDisk"
  | "recheckWorkspaceTabsFromDisk"
  | "applyExternalConflict"
  | "applyExternalPathChange"
  | "setTabShowingConflictDiff"
  | "adoptDiskVersion"
  | "resolveConflictWithDisk"
  | "saveTab"
  | "discardTabChanges"
  | "overwriteConflictWithDraft"
  | "recreateMissingFileFromDraft"
  | "saveAllDirtyTabs"
  | "discardAllDirtyTabs"
> & {
  loadTabPreview: (
    workspaceId: string,
    relativePath: string,
    options: { silent: boolean; preserveViewMode: boolean },
  ) => Promise<void>;
};

// Creates cohesive disk-sync, conflict-resolution, ordered-save, and discard actions for one editor store.
export function createFileEditorActions(
  port: TabLifecyclePort,
): FileEditorLifecycleActions {
  const {
    transport,
    previewLoadGen,
    saveQueue,
    fileKey,
    getByWorkspace,
    updateSlice,
    updateTab,
  } = port;

  // Looks up one open tab snapshot by workspace ID and normalized relative path.
  const findTab = (
    workspaceId: string,
    relativePath: string,
  ): WorkspaceFileTabState | undefined =>
    getWorkspaceFileEditorSlice(getByWorkspace(), workspaceId).tabs.find(
      (tab) => tab.relativePath === relativePath,
    );

  // Loads or silently refreshes one tab's preview with monotonic generation cancellation.
  const loadTabPreview = async (
    workspaceId: string,
    relativePath: string,
    options: { silent: boolean; preserveViewMode: boolean },
  ): Promise<void> => {
    const existingTab = findTab(workspaceId, relativePath);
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
      updateTab(workspaceId, relativePath, (tab) =>
        tab.dirty
          ? applyPreviewToDirtyTab(tab, preview)
          : applyPreviewToCleanTab(tab, preview, options.preserveViewMode),
      );
    } catch (error) {
      if (previewLoadGen.get(key) !== nextGen) return;
      const workspacePath =
        getByWorkspace()[workspaceId]?.workspacePath ?? null;
      const pathChangeReason = classifyPreviewPathChangeError(error);
      const sanitized = sanitizePreviewErrorMessage(error, workspacePath);
      updateTab(workspaceId, relativePath, (tab) => {
        if (pathChangeReason) {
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
    }
  };

  // Resolves a conflict by adopting the authoritative disk preview and resetting the CodeMirror buffer.
  const adoptDiskVersion = (
    workspaceId: string,
    rawPath: string,
    preview: WorkspaceFilePreview,
  ): void => {
    const relativePath = normalizeRelativePath(rawPath);
    updateTab(workspaceId, relativePath, (tab) =>
      applyAdoptDiskToTab(tab, preview),
    );
  };

  // Resolves an active conflict by adopting reviewed text disk content or reloading non-text/oversized disk previews.
  const resolveConflictWithDisk = async (
    workspaceId: string,
    rawPath: string,
  ): Promise<void> => {
    const relativePath = normalizeRelativePath(rawPath);
    const tab = findTab(workspaceId, relativePath);
    if (tab?.editState.kind !== "conflict") return;

    const textPreview = buildTextPreviewFromConflict(tab);
    if (textPreview) {
      adoptDiskVersion(workspaceId, relativePath, textPreview);
      return;
    }

    updateTab(workspaceId, relativePath, (entry) =>
      applyResetTabToCleanPreview(entry),
    );
    await loadTabPreview(workspaceId, relativePath, {
      silent: false,
      preserveViewMode: false,
    });
  };

  // Persists one edited tab atomically through the per-file ordered save queue with CAS validation.
  const saveTab = (
    workspaceId: string,
    rawPath: string,
    options: SaveQueueOptions = {},
  ): Promise<SaveFileTabOutcome> => {
    const relativePath = normalizeRelativePath(rawPath);
    const key = fileKey(workspaceId, relativePath);

    return saveQueue.enqueue(key, options, async (effectiveOptions) => {
      const slice = getWorkspaceFileEditorSlice(getByWorkspace(), workspaceId);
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
        allowCreateIfMissing: Boolean(effectiveOptions.allowCreateIfMissing),
      };

      updateTab(workspaceId, relativePath, (entry) =>
        applySaveStartedToTab(entry),
      );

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
        updateTab(workspaceId, relativePath, (entry) =>
          applySaveErrorToTab(entry, parsedError),
        );
        return { kind: "error", error: parsedError };
      }
    });
  };

  // Discards unsaved edits: adopts latest disk version on conflict, preserves missing-on-disk state, or restores baseline text.
  const discardTabChanges = async (
    workspaceId: string,
    rawPath: string,
  ): Promise<void> => {
    const relativePath = normalizeRelativePath(rawPath);
    const currentTab = findTab(workspaceId, relativePath);
    if (!currentTab) return;

    // On an active disk conflict, discarding local edits must adopt the latest disk version rather than stale pre-conflict text.
    if (currentTab.editState.kind === "conflict") {
      updateSlice(workspaceId, (slice) => ({ ...slice, notice: null }));
      await resolveConflictWithDisk(workspaceId, relativePath);
      return;
    }

    updateSlice(workspaceId, (slice) => ({ ...slice, notice: null }));
    updateTab(workspaceId, relativePath, (tab) =>
      applyDiscardChangesToTab(tab),
    );
  };

  return {
    loadTabPreview,

    // Silently refreshes an open tab from disk (clean reload without flicker; dirty conflict/missing detection).
    refreshTabFromDisk: async (workspaceId, rawPath, options) => {
      const relativePath = normalizeRelativePath(rawPath);
      if (!findTab(workspaceId, relativePath)) return;
      await loadTabPreview(workspaceId, relativePath, {
        silent: options?.silent ?? true,
        preserveViewMode: true,
      });
    },

    // Silently rechecks all open tabs (or a filtered subset) in one workspace against disk without loading flicker.
    recheckWorkspaceTabsFromDisk: async (workspaceId, filterPaths) => {
      const slice = getWorkspaceFileEditorSlice(getByWorkspace(), workspaceId);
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
    applyExternalConflict: (
      workspaceId,
      rawPath,
      conflict: Omit<FileTabConflictState, "detectedAt" | "showingDiff">,
    ) => {
      updateTab(workspaceId, normalizeRelativePath(rawPath), (tab) =>
        applyExternalConflictToTab(tab, conflict),
      );
    },

    // Records an externally detected file deletion or replacement on an open tab.
    applyExternalPathChange: (workspaceId, rawPath, reason) => {
      updateTab(workspaceId, normalizeRelativePath(rawPath), (tab) =>
        applyExternalPathChangeToTab(tab, reason),
      );
    },

    // Toggles inline conflict diff display state on one tab.
    setTabShowingConflictDiff: (workspaceId, rawPath, showingDiff) => {
      updateTab(workspaceId, normalizeRelativePath(rawPath), (tab) =>
        applyToggleConflictDiffToTab(tab, showingDiff),
      );
    },

    adoptDiskVersion,
    resolveConflictWithDisk,
    saveTab,
    discardTabChanges,

    // Resolves a disk conflict by explicitly force-writing the user's unsaved buffer (`force: true`).
    overwriteConflictWithDraft: (workspaceId, rawPath) =>
      saveTab(workspaceId, rawPath, { force: true }),

    // Recreates a missing file on disk from the preserved unsaved buffer (`allowCreateIfMissing: true`), refusing directory conflicts.
    recreateMissingFileFromDraft: async (workspaceId, rawPath) => {
      const relativePath = normalizeRelativePath(rawPath);
      const tab = findTab(workspaceId, relativePath);
      if (
        !tab ||
        (tab.editState.kind === "missing" &&
          tab.editState.pathChange.reason === "replaced_by_directory")
      ) {
        return { kind: "noop" };
      }
      return saveTab(workspaceId, relativePath, {
        allowCreateIfMissing: true,
      });
    },

    // Sequentially saves all dirty tabs (scoped or global), aborting immediately on the first conflict/error.
    saveAllDirtyTabs: async (targetWorkspaceId) => {
      const targets = deriveUnsavedFileSummaries(
        getByWorkspace(),
        targetWorkspaceId,
      );
      let savedCount = 0;
      for (const target of targets) {
        const outcome = await saveTab(target.workspaceId, target.relativePath);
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

    // Discards unsaved changes across all dirty tabs in one workspace or across every workspace.
    discardAllDirtyTabs: (targetWorkspaceId) => {
      const targets = deriveUnsavedFileSummaries(
        getByWorkspace(),
        targetWorkspaceId,
      );
      for (const target of targets) {
        void discardTabChanges(target.workspaceId, target.relativePath);
      }
    },
  };
}
