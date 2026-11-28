/**
 * Dedicated Zustand store tracking desktop exit confirmation, settling state, and startup recovery reconciliation.
 * Keeps lifecycle state bounded and isolated from general shell navigation state.
 */
import { create } from "zustand";
import {
  cancelAppExit,
  confirmAppExit,
  getStartupRecovery,
} from "@/agent/shell";
import type { ReconciledTurn, RuntimeExitSummary } from "@/agent/types";

/** Maximum number of dismissed recovery turn IDs retained in memory during one run. */
export const MAX_DISMISSED_RECOVERY_IDS = 200;

interface LifecycleState {
  exitPrompt: RuntimeExitSummary | null;
  exitSettling: boolean;
  reconciledTurns: ReconciledTurn[];
  dismissedRecoveryOrder: string[];
  dismissedRecoveryTurnIds: Record<string, true>;
  loadStartupRecovery: () => Promise<void>;
  openExitPrompt: (summary: RuntimeExitSummary) => void;
  markExitSettling: () => void;
  clearExitSettling: () => void;
  cancelExit: () => Promise<void>;
  confirmExit: () => Promise<void>;
  dismissRecoveryTurn: (turnId: string) => void;
}

// Zustand store managing exit confirmation prompts and post-restart turn recovery notices.
export const useLifecycleStore = create<LifecycleState>((set, get) => ({
  exitPrompt: null,
  exitSettling: false,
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

  // Opens the exit confirmation modal with the host-reported active turns and pending interactions.
  openExitPrompt: (summary) =>
    set((state) => ({
      exitPrompt: summary,
      exitSettling: state.exitSettling || summary.shuttingDown,
    })),

  // Locks controls during shutdown without opening an empty modal when exiting while idle.
  markExitSettling: () =>
    set((state) => ({
      exitSettling: true,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: true }
        : null,
    })),

  // Releases settling lock when a recoverable installer handoff fails before process termination.
  clearExitSettling: () =>
    set((state) => ({
      exitSettling: false,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: false }
        : null,
    })),

  // Dismisses the exit confirmation prompt and resets host exit state if shutdown has not started.
  cancelExit: async () => {
    if (get().exitSettling) return;
    set({ exitPrompt: null });
    await cancelAppExit().catch(() => {});
  },

  // Confirms desktop exit, locks UI controls, and triggers bounded 15-second host settlement.
  confirmExit: async () => {
    if (get().exitSettling) return;
    set((state) => ({
      exitSettling: true,
      exitPrompt: state.exitPrompt
        ? { ...state.exitPrompt, shuttingDown: true }
        : {
            shuttingDown: true,
            activeTurns: [],
            pendingInteractions: [],
            unsavedFiles: [],
          },
    }));
    await confirmAppExit().catch(() => {});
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
