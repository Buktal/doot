/**
 * Lightweight Zustand store coordinating the checkpoint restore dialog trigger and in-flight
 * restore lock across timeline turn cards (`TurnCheckpointCard`) and the host-mounted
 * `CheckpointRestoreDialog`.
 */
import type {
  CheckpointRestoreScope,
  TurnCheckpointSummary,
} from "@pamu/contracts";
import { useSyncExternalStore } from "react";
import { createStore } from "zustand/vanilla";

export interface CheckpointRestoreDialogRequest {
  threadId: string;
  turnId: string;
  checkpoint: TurnCheckpointSummary;
  executionRoot: string;
  scope: CheckpointRestoreScope;
}

export interface OpenCheckpointRestoreDialogInput {
  threadId: string;
  turnId: string;
  checkpoint: TurnCheckpointSummary;
  executionRoot: string;
  scope?: CheckpointRestoreScope;
}

export interface CheckpointRestoreDialogDataState {
  open: boolean;
  request: CheckpointRestoreDialogRequest | null;
  restoreInProgress: boolean;
  activeRestoreThreadId: string | null;
  activeRestoreTurnId: string | null;
}

export interface CheckpointRestoreDialogState
  extends CheckpointRestoreDialogDataState {
  openDialog: (input: OpenCheckpointRestoreDialogInput) => void;
  closeDialog: () => void;
  setRestoreInProgress: (
    inProgress: boolean,
    target?: { threadId: string; turnId: string } | null,
  ) => void;
  reset: () => void;
}

const INITIAL_STATE: CheckpointRestoreDialogDataState = {
  open: false,
  request: null,
  restoreInProgress: false,
  activeRestoreThreadId: null,
  activeRestoreTurnId: null,
};

// Creates an isolated checkpoint restore dialog trigger store for production or unit tests.
export function createCheckpointRestoreDialogStore() {
  return createStore<CheckpointRestoreDialogState>((set) => ({
    ...INITIAL_STATE,

    // Opens the restore preview dialog for a specific turn checkpoint with default `turn` scope.
    openDialog: (input) =>
      set({
        open: true,
        request: {
          threadId: input.threadId,
          turnId: input.turnId,
          checkpoint: input.checkpoint,
          executionRoot: input.executionRoot,
          scope: input.scope ?? "turn",
        },
      }),

    // Closes the restore dialog without clearing an in-flight backend restore lock.
    closeDialog: () =>
      set({
        open: false,
        request: null,
      }),

    // Updates the global in-flight restore lock used to disable concurrent restore buttons.
    setRestoreInProgress: (inProgress, target = null) =>
      set({
        restoreInProgress: inProgress,
        activeRestoreThreadId: inProgress ? (target?.threadId ?? null) : null,
        activeRestoreTurnId: inProgress ? (target?.turnId ?? null) : null,
      }),

    // Resets dialog visibility, active request, and in-flight restore lock to initial defaults.
    reset: () => set({ ...INITIAL_STATE }),
  }));
}

/** Singleton checkpoint restore dialog store shared between timeline cards and the modal host. */
export const checkpointRestoreDialogStore =
  createCheckpointRestoreDialogStore();

// React selector hook bound to the shared singleton `checkpointRestoreDialogStore`.
export function useCheckpointRestoreDialogStore<T>(
  selector: (state: CheckpointRestoreDialogState) => T,
): T {
  const getSnapshot = () => selector(checkpointRestoreDialogStore.getState());
  return useSyncExternalStore(
    checkpointRestoreDialogStore.subscribe,
    getSnapshot,
    getSnapshot,
  );
}

// Opens the host-mounted checkpoint restore dialog for one turn checkpoint.
export function openCheckpointRestoreDialog(
  input: OpenCheckpointRestoreDialogInput,
): void {
  checkpointRestoreDialogStore.getState().openDialog(input);
}

// Closes the host-mounted checkpoint restore dialog.
export function closeCheckpointRestoreDialog(): void {
  checkpointRestoreDialogStore.getState().closeDialog();
}
