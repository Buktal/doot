/**
 * Unified unsaved-changes guard store and shared batch-save abort/focus helpers.
 * Intercepts closing dirty file tabs, switching workspaces, and removing workspaces with
 * unsaved buffers while leaving same-workspace thread switches uninterrupted. On any
 * batch-save conflict, path change, or write error, aborts the pending action and focuses
 * the offending tab inside the right Files pane.
 */

import type { UnsavedFileBufferSummary } from "@pamu/contracts";
import { create, type StoreApi, type UseBoundStore } from "zustand";
import { syncUnsavedBuffers } from "@/agent/shell";
import i18n, { type TranslationKey, type TranslationParams } from "@/lib/i18n";
import { useLayoutStore, useNavigationStore, useNoticeStore } from "@/state";
import type { SaveFileTabOutcome } from "./fileEditorModel";
import {
  getWorkspaceFileEditorSlice,
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorStoreState,
} from "./fileEditorStore";
import { normalizeRelativePath } from "./fileTreeModel";

export type FailedSaveOutcome = Exclude<
  SaveFileTabOutcome,
  { kind: "saved" | "noop" }
>;

export interface FailedSaveTabTarget {
  workspaceId: string;
  relativePath: string;
}

export type UnsavedGuardPrompt =
  | {
      kind: "close_tab";
      workspaceId: string;
      file: UnsavedFileBufferSummary;
      onProceed: () => void | Promise<void>;
    }
  | {
      kind: "switch_workspace";
      workspaceId: string;
      files: UnsavedFileBufferSummary[];
      onProceed: () => void | Promise<void>;
    }
  | {
      kind: "remove_workspace";
      workspaceId: string;
      files: UnsavedFileBufferSummary[];
      onProceed: () => void | Promise<void>;
    };

export type UnsavedGuardActionOutcome =
  | { status: "completed" }
  | { status: "cancelled" }
  | {
      status: "aborted";
      failedTab: FailedSaveTabTarget;
      outcome: FailedSaveOutcome;
    };

export type UnsavedGuardTranslateFn = (
  key: TranslationKey,
  params?: TranslationParams,
) => string;

export interface UnsavedGuardDeps {
  editorStore?: UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>>;
  navigationStore?: typeof useNavigationStore;
  layoutStore?: typeof useLayoutStore;
  noticeStore?: typeof useNoticeStore;
  syncUnsavedFn?: (files: UnsavedFileBufferSummary[]) => Promise<void>;
  translate?: UnsavedGuardTranslateFn;
}

export interface UnsavedGuardStoreState {
  prompt: UnsavedGuardPrompt | null;
  saving: boolean;
  requestCloseTab: (workspaceId: string, relativePath: string) => boolean;
  requestWorkspaceSwitch: (params: {
    fromWorkspaceId: string | null;
    toWorkspaceId: string | null;
    onProceed: () => void | Promise<void>;
  }) => boolean;
  requestRemoveWorkspace: (params: {
    workspaceId: string;
    onProceed: () => void | Promise<void>;
  }) => boolean;
  saveAndContinue: () => Promise<UnsavedGuardActionOutcome>;
  discardAndContinue: () => Promise<UnsavedGuardActionOutcome>;
  cancel: () => void;
  resetForTests: () => void;
}

// Opens the right Files pane, aligns the active workspace, focuses the offending tab, and surfaces a localized abort notice.
export function focusFailedSaveTab(
  failedTab: FailedSaveTabTarget,
  outcome: FailedSaveOutcome,
  deps: Pick<
    UnsavedGuardDeps,
    | "editorStore"
    | "navigationStore"
    | "layoutStore"
    | "noticeStore"
    | "translate"
  > = {},
): void {
  const editorStore = deps.editorStore ?? useWorkspaceFileEditorStore;
  const navigationStore = deps.navigationStore ?? useNavigationStore;
  const layoutStore = deps.layoutStore ?? useLayoutStore;
  const noticeStore = deps.noticeStore ?? useNoticeStore;
  const translate: UnsavedGuardTranslateFn =
    deps.translate ??
    ((key, params) => (params ? i18n.t(key, params) : i18n.t(key)));

  const nav = navigationStore.getState();
  if (nav.activeWorkspaceId !== failedTab.workspaceId) {
    nav.startNewTask(failedTab.workspaceId);
  } else if (nav.activeView !== "home") {
    nav.setActiveView("home");
  }

  layoutStore.getState().openSidePaneTab("files");
  editorStore
    .getState()
    .selectTab(failedTab.workspaceId, failedTab.relativePath);

  const messageKey =
    outcome.kind === "conflict"
      ? "files.unsavedGuardSaveAbortedConflict"
      : outcome.kind === "path_changed"
        ? "files.unsavedGuardSaveAbortedPathChanged"
        : "files.unsavedGuardSaveAbortedError";
  noticeStore
    .getState()
    .setErrorMessage(translate(messageKey, { path: failedTab.relativePath }));
}

export type SaveAllDirtyAndFocusOutcome =
  | { ok: true; savedCount: number }
  | {
      ok: false;
      savedCount: number;
      failedTab: FailedSaveTabTarget;
      outcome: FailedSaveOutcome;
    };

// Sequentially saves dirty tabs (scoped or global), syncs host unsaved state, and aborts/focuses on first failure.
export async function saveAllDirtyAndFocusFailure(params: {
  workspaceId?: string;
  editorStore?: UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>>;
  navigationStore?: typeof useNavigationStore;
  layoutStore?: typeof useLayoutStore;
  noticeStore?: typeof useNoticeStore;
  syncUnsavedFn?: (files: UnsavedFileBufferSummary[]) => Promise<void>;
  translate?: UnsavedGuardTranslateFn;
  onBeforeFocusFailure?: () => void | Promise<void>;
}): Promise<SaveAllDirtyAndFocusOutcome> {
  const editorStore = params.editorStore ?? useWorkspaceFileEditorStore;
  const navigationStore = params.navigationStore ?? useNavigationStore;
  const layoutStore = params.layoutStore ?? useLayoutStore;
  const noticeStore = params.noticeStore ?? useNoticeStore;
  const syncUnsavedFn = params.syncUnsavedFn ?? syncUnsavedBuffers;

  const batchOutcome = await editorStore
    .getState()
    .saveAllDirtyTabs(params.workspaceId);
  await syncUnsavedFn(editorStore.getState().getUnsavedFileSummaries()).catch(
    () => {},
  );

  if (!batchOutcome.ok) {
    await params.onBeforeFocusFailure?.();
    focusFailedSaveTab(batchOutcome.failedTab, batchOutcome.outcome, {
      editorStore,
      navigationStore,
      layoutStore,
      noticeStore,
      translate: params.translate,
    });
  }

  return batchOutcome;
}

// Creates a testable unsaved-changes guard store coordinating tab-close and workspace navigation prompts.
export function createUnsavedGuardStore(
  deps: UnsavedGuardDeps = {},
): UseBoundStore<StoreApi<UnsavedGuardStoreState>> {
  const editorStore = deps.editorStore ?? useWorkspaceFileEditorStore;
  const navigationStore = deps.navigationStore ?? useNavigationStore;
  const layoutStore = deps.layoutStore ?? useLayoutStore;
  const noticeStore = deps.noticeStore ?? useNoticeStore;
  const syncUnsavedFn = deps.syncUnsavedFn ?? syncUnsavedBuffers;

  // Flushes current unsaved buffer summaries to the host, ignoring transient transport errors.
  const flushHostUnsaved = async () => {
    const summaries = editorStore.getState().getUnsavedFileSummaries();
    await syncUnsavedFn(summaries).catch(() => {});
  };

  return create<UnsavedGuardStoreState>((set, get) => ({
    prompt: null,
    saving: false,

    // Closes a clean tab immediately or opens the 3-choice confirmation prompt for a dirty tab.
    requestCloseTab: (workspaceId, rawPath) => {
      const relativePath = normalizeRelativePath(rawPath);
      const slice = getWorkspaceFileEditorSlice(
        editorStore.getState().byWorkspace,
        workspaceId,
      );
      const tab = slice.tabs.find(
        (entry) => entry.relativePath === relativePath,
      );
      if (!tab?.dirty) {
        editorStore.getState().closeTab(workspaceId, relativePath);
        return true;
      }

      set({
        prompt: {
          kind: "close_tab",
          workspaceId,
          file: {
            workspaceId,
            workspaceName: slice.workspaceName,
            relativePath: tab.relativePath,
            hasConflict: tab.editState.kind === "conflict",
            missingOnDisk: tab.editState.kind === "missing",
          },
          onProceed: () => {
            editorStore.getState().closeTab(workspaceId, relativePath);
          },
        },
        saving: false,
      });
      return false;
    },

    // Guards switching to a different workspace when the current workspace has unsaved buffers; never interrupts same-workspace transitions.
    requestWorkspaceSwitch: ({ fromWorkspaceId, toWorkspaceId, onProceed }) => {
      if (!fromWorkspaceId || fromWorkspaceId === toWorkspaceId) {
        void onProceed();
        return true;
      }
      const dirtyFiles = editorStore
        .getState()
        .getUnsavedFileSummaries(fromWorkspaceId);
      if (dirtyFiles.length === 0) {
        void onProceed();
        return true;
      }

      set({
        prompt: {
          kind: "switch_workspace",
          workspaceId: fromWorkspaceId,
          files: dirtyFiles,
          onProceed,
        },
        saving: false,
      });
      return false;
    },

    // Guards removing a workspace that holds unsaved buffers so user edits cannot be silently discarded.
    requestRemoveWorkspace: ({ workspaceId, onProceed }) => {
      const dirtyFiles = editorStore
        .getState()
        .getUnsavedFileSummaries(workspaceId);
      if (dirtyFiles.length === 0) {
        void onProceed();
        return true;
      }

      set({
        prompt: {
          kind: "remove_workspace",
          workspaceId,
          files: dirtyFiles,
          onProceed,
        },
        saving: false,
      });
      return false;
    },

    // Saves affected dirty file(s) sequentially; completes pending navigation/close on success or aborts & jumps on first failure.
    saveAndContinue: async () => {
      const current = get().prompt;
      if (!current || get().saving) {
        return { status: "cancelled" };
      }

      set({ saving: true });

      if (current.kind === "close_tab") {
        const outcome = await editorStore
          .getState()
          .saveTab(current.workspaceId, current.file.relativePath);
        await flushHostUnsaved();

        if (outcome.kind !== "saved" && outcome.kind !== "noop") {
          const failedTab = {
            workspaceId: current.workspaceId,
            relativePath: current.file.relativePath,
          };
          set({ prompt: null, saving: false });
          focusFailedSaveTab(failedTab, outcome, {
            editorStore,
            navigationStore,
            layoutStore,
            noticeStore,
            translate: deps.translate,
          });
          return { status: "aborted", failedTab, outcome };
        }

        set({ prompt: null, saving: false });
        await current.onProceed();
        await flushHostUnsaved();
        return { status: "completed" };
      }

      const batchOutcome = await saveAllDirtyAndFocusFailure({
        workspaceId: current.workspaceId,
        editorStore,
        navigationStore,
        layoutStore,
        noticeStore,
        syncUnsavedFn,
        translate: deps.translate,
        onBeforeFocusFailure: () => {
          set({ prompt: null, saving: false });
        },
      });

      if (!batchOutcome.ok) {
        return {
          status: "aborted",
          failedTab: batchOutcome.failedTab,
          outcome: batchOutcome.outcome,
        };
      }

      set({ prompt: null, saving: false });
      if (current.kind === "remove_workspace") {
        editorStore.getState().closeWorkspaceTabs(current.workspaceId);
      }
      await current.onProceed();
      await flushHostUnsaved();
      return { status: "completed" };
    },

    // Discards affected unsaved edits and immediately completes the pending close, switch, or removal action.
    discardAndContinue: async () => {
      const current = get().prompt;
      if (!current || get().saving) {
        return { status: "cancelled" };
      }

      set({ prompt: null, saving: false });
      if (current.kind === "close_tab") {
        await current.onProceed();
      } else if (current.kind === "remove_workspace") {
        editorStore.getState().discardAllDirtyTabs(current.workspaceId);
        editorStore.getState().closeWorkspaceTabs(current.workspaceId);
        await current.onProceed();
      } else {
        editorStore.getState().discardAllDirtyTabs(current.workspaceId);
        await current.onProceed();
      }
      await flushHostUnsaved();
      return { status: "completed" };
    },

    // Dismisses the guard dialog without mutating buffers unless a batch save is actively running.
    cancel: () => {
      if (get().saving) return;
      set({ prompt: null });
    },

    // Resets guard state cleanly between unit tests.
    resetForTests: () => {
      set({ prompt: null, saving: false });
    },
  }));
}

export const useUnsavedGuardStore = createUnsavedGuardStore();
