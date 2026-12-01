/**
 * Ordered file save, conflict overwrite, missing-file recreation, batch save, and discard
 * actions composed into the per-workspace multi-file editor store.
 */
import type { WriteWorkspaceFileRequest } from "@pamu/contracts";
import { clearCodeMirrorBuffer } from "./codeMirrorBufferRegistry";
import {
  parseFileSaveError,
  type SaveFileTabOutcome,
  type WorkspaceFileEditorStoreState,
} from "./fileEditorModel";
import type { FileEditorActionContext } from "./fileEditorSyncActions";
import {
  applyConflictWriteToTab,
  applyPathChangedWriteToTab,
  applySavedWriteToTab,
  deriveUnsavedFileSummaries,
  getWorkspaceFileEditorSlice,
} from "./fileEditorTransitions";
import type { WorkspaceFileSaveQueue } from "./fileSaveQueue";
import { normalizeRelativePath } from "./fileTreeModel";

export type FileEditorSaveActions = Pick<
  WorkspaceFileEditorStoreState,
  | "saveTab"
  | "discardTabChanges"
  | "overwriteConflictWithDraft"
  | "recreateMissingFileFromDraft"
  | "saveAllDirtyTabs"
  | "discardAllDirtyTabs"
>;

// Creates ordered save, conflict overwrite, recreate, and discard actions for an editor store instance.
export function createFileEditorSaveActions(
  ctx: FileEditorActionContext & {
    saveQueue: WorkspaceFileSaveQueue<SaveFileTabOutcome>;
  },
): FileEditorSaveActions {
  const { transport, saveQueue, fileKey, get, updateSlice, updateTab } = ctx;

  return {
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
          allowCreateIfMissing: Boolean(effectiveOptions.allowCreateIfMissing),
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

    // Discards unsaved edits: adopts latest disk version on active conflict, preserves missing-on-disk state, or restores baseline text.
    discardTabChanges: async (workspaceId, rawPath) => {
      const relativePath = normalizeRelativePath(rawPath);
      const currentTab = getWorkspaceFileEditorSlice(
        get().byWorkspace,
        workspaceId,
      ).tabs.find((tab) => tab.relativePath === relativePath);
      if (!currentTab) return;

      // On an active disk conflict, discarding local edits must adopt the latest disk version rather than stale pre-conflict text.
      if (currentTab.conflict !== null) {
        updateSlice(workspaceId, (slice) => ({ ...slice, notice: null }));
        await get().resolveConflictWithDisk(workspaceId, relativePath);
        return;
      }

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

    // Sequentially saves all dirty tabs (scoped or global), aborting immediately on the first conflict/error.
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

    // Discards unsaved changes across all dirty tabs in one workspace or across every workspace.
    discardAllDirtyTabs: (targetWorkspaceId) => {
      const targets = deriveUnsavedFileSummaries(
        get().byWorkspace,
        targetWorkspaceId,
      );
      for (const target of targets) {
        void get().discardTabChanges(target.workspaceId, target.relativePath);
      }
    },
  };
}
