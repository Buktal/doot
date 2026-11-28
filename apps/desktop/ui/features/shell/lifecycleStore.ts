/**
 * Dedicated Zustand store tracking desktop exit confirmation, unsaved-buffer settlement,
 * settling lock state, and startup recovery reconciliation.
 * Keeps lifecycle state bounded and isolated from general shell navigation state.
 */
import { create, type StoreApi, type UseBoundStore } from "zustand";
import {
  cancelAppExit,
  confirmAppExit,
  getStartupRecovery,
  syncUnsavedBuffers,
} from "@/agent/shell";
import type {
  ReconciledTurn,
  RuntimeExitSummary,
  UnsavedFileBufferSummary,
} from "@/agent/types";
import {
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorStoreState,
} from "@/features/workspace-pane/files/fileEditorStore";
import {
  type FailedSaveOutcome,
  type FailedSaveTabTarget,
  focusFailedSaveTab,
} from "@/features/workspace-pane/files/unsavedGuardStore";

/** Maximum number of dismissed recovery turn IDs retained in memory during one run. */
export const MAX_DISMISSED_RECOVERY_IDS = 200;

export interface ExitActionOverrides {
  editorStore?: UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>>;
  syncUnsavedFn?: (files: UnsavedFileBufferSummary[]) => Promise<void>;
  confirmHostExitFn?: () => Promise<void>;
  cancelHostExitFn?: () => Promise<void>;
}

export type SaveAllAndExitOutcome =
  | { ok: true }
  | { ok: false; aborted: false }
  | {
      ok: false;
      aborted: true;
      failedTab: FailedSaveTabTarget;
      outcome: FailedSaveOutcome;
    };

interface LifecycleState {
  exitPrompt: RuntimeExitSummary | null;
  exitSettling: boolean;
  exitSaving: boolean;
  reconciledTurns: ReconciledTurn[];
  dismissedRecoveryOrder: string[];
  dismissedRecoveryTurnIds: Record<string, true>;
  loadStartupRecovery: () => Promise<void>;
  openExitPrompt: (summary: RuntimeExitSummary) => void;
  markExitSettling: () => void;
  clearExitSettling: () => void;
  cancelExit: (
    overrides?: Pick<ExitActionOverrides, "cancelHostExitFn">,
  ) => Promise<void>;
  confirmExit: (
    overrides?: Pick<ExitActionOverrides, "confirmHostExitFn">,
  ) => Promise<void>;
  saveAllAndExit: (
    overrides?: ExitActionOverrides,
  ) => Promise<SaveAllAndExitOutcome>;
  discardUnsavedAndExit: (
    overrides?: Pick<
      ExitActionOverrides,
      "editorStore" | "syncUnsavedFn" | "confirmHostExitFn"
    >,
  ) => Promise<void>;
  dismissRecoveryTurn: (turnId: string) => void;
}

// Zustand store managing exit confirmation prompts, unsaved buffer exit settlement, and post-restart recovery notices.
export const useLifecycleStore = create<LifecycleState>((set, get) => ({
  exitPrompt: null,
  exitSettling: false,
  exitSaving: false,
  reconciledTurns: [],
  dismissedRecoveryOrder: [],
  dismissedRecoveryTurnIds: {},

  // Hydrates startup reconciled turns once after the desktop host opens SQLite.
  loadStartupRecovery: async () => {
    try {
      const reconciledTurns = await getStartupRecovery();
      set({ reconciledTurns });
    } catch {
      set({ reconciledTurns: [] });
    }
  },

  // Opens the exit confirmation modal with the host-reported active turns, pending interactions, and unsaved files.
  openExitPrompt: (summary) =>
    set((state) => ({
      exitPrompt: summary,
      exitSettling: state.exitSettling || summary.shuttingDown,
    })),

  // Locks controls during shutdown without opening an empty modal when exiting while idle.
  markExitSettling: () =>
    set((state) => ({
      exitSettling: true,
      exitSaving: false,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: true }
        : null,
    })),

  // Releases settling lock when a recoverable installer handoff fails before process termination.
  clearExitSettling: () =>
    set((state) => ({
      exitSettling: false,
      exitSaving: false,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: false }
        : null,
    })),

  // Dismisses the exit confirmation prompt and resets host exit state if shutdown or batch saving has not started.
  cancelExit: async (overrides) => {
    if (get().exitSettling || get().exitSaving) return;
    set({ exitPrompt: null });
    const cancelHost = overrides?.cancelHostExitFn ?? cancelAppExit;
    await cancelHost().catch(() => {});
  },

  // Confirms desktop exit, locks UI controls, and triggers bounded 15-second host settlement.
  confirmExit: async (overrides) => {
    if (get().exitSettling) return;
    set((state) => ({
      exitSettling: true,
      exitSaving: false,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: true }
        : {
            shuttingDown: true,
            activeTurns: [],
            pendingInteractions: [],
            unsavedFiles: [],
          },
    }));
    const confirmHost = overrides?.confirmHostExitFn ?? confirmAppExit;
    await confirmHost().catch(() => {});
  },

  // Saves all unsaved editor buffers sequentially across all workspaces; aborts exit and focuses offending tab on first error/conflict.
  saveAllAndExit: async (overrides) => {
    if (get().exitSettling || get().exitSaving) {
      return { ok: false, aborted: false };
    }
    const editorStore = overrides?.editorStore ?? useWorkspaceFileEditorStore;
    const syncUnsavedFn = overrides?.syncUnsavedFn ?? syncUnsavedBuffers;
    const cancelHost = overrides?.cancelHostExitFn ?? cancelAppExit;

    set({ exitSaving: true });
    const batchOutcome = await editorStore.getState().saveAllDirtyTabs();
    await syncUnsavedFn(editorStore.getState().getUnsavedFileSummaries()).catch(
      () => {},
    );

    if (!batchOutcome.ok) {
      set({ exitSaving: false, exitPrompt: null });
      await cancelHost().catch(() => {});
      focusFailedSaveTab(batchOutcome.failedTab, batchOutcome.outcome, {
        editorStore,
      });
      return {
        ok: false,
        aborted: true,
        failedTab: batchOutcome.failedTab,
        outcome: batchOutcome.outcome,
      };
    }

    set({ exitSaving: false });
    await get().confirmExit({
      confirmHostExitFn: overrides?.confirmHostExitFn,
    });
    return { ok: true };
  },

  // Discards all unsaved editor buffers across every workspace, clears host barrier state, and confirms desktop exit.
  discardUnsavedAndExit: async (overrides) => {
    if (get().exitSettling || get().exitSaving) return;
    const editorStore = overrides?.editorStore ?? useWorkspaceFileEditorStore;
    const syncUnsavedFn = overrides?.syncUnsavedFn ?? syncUnsavedBuffers;

    editorStore.getState().discardAllDirtyTabs();
    await syncUnsavedFn([]).catch(() => {});
    await get().confirmExit({
      confirmHostExitFn: overrides?.confirmHostExitFn,
    });
  },

  // Marks one interrupted recovery turn as acknowledged so its banner stays closed within this run.
  dismissRecoveryTurn: (turnId) =>
    set((state) => {
      if (state.dismissedRecoveryTurnIds[turnId]) return state;
      const nextOrder = [...state.dismissedRecoveryOrder, turnId];
      const nextMap: Record<string, true> = {
        ...state.dismissedRecoveryTurnIds,
        [turnId]: true,
      };
      while (nextOrder.length > MAX_DISMISSED_RECOVERY_IDS) {
        const evicted = nextOrder.shift();
        if (evicted) delete nextMap[evicted];
      }
      return {
        dismissedRecoveryOrder: nextOrder,
        dismissedRecoveryTurnIds: nextMap,
      };
    }),
}));
