/**
 * Dedicated Zustand store and startup silent-check scheduler for the desktop auto-updater.
 * Hydrates from and subscribes to host updater state behind `ui/agent/shell.ts` while coordinating
 * safe-exit confirmation prompts before handing off verified updates to the OS installer.
 */
import { useEffect, useRef } from "react";
import { create, type StoreApi, type UseBoundStore } from "zustand";
import { AUTO_UPDATE_STARTUP_DELAY_MS } from "@/agent/runtimeConstants";
import {
  checkForUpdates as checkHostForUpdates,
  downloadUpdate as downloadHostUpdate,
  getUpdateState,
  installUpdateAndRestart as installHostUpdateAndRestart,
  isDesktopHost,
  subscribeUpdateState,
  syncUnsavedBuffers,
} from "@/agent/shell";
import type {
  DesktopUpdateInstallOutcome,
  DesktopUpdateState,
  DesktopUpdateStatus,
  RuntimeExitSummary,
  UnsavedFileBufferSummary,
} from "@/agent/types";
import { useLifecycleStore } from "@/features/shell/lifecycleStore";
import {
  useWorkspaceFileEditorStore,
  type WorkspaceFileEditorStoreState,
} from "@/features/workspace-pane/files/fileEditorStore";
import {
  type FailedSaveOutcome,
  type FailedSaveTabTarget,
  focusFailedSaveTab,
} from "@/features/workspace-pane/files/unsavedGuardStore";
import { extractErrorMessage } from "@/lib/utils";
import { isUpdateDialogLocked } from "./updaterFormat";

export interface PendingUpdateInstallConfirmation {
  activeTurns: number;
  pendingApprovals: number;
  unsavedFiles: number;
  summary: RuntimeExitSummary;
}

export interface UpdaterUnsavedActionOverrides {
  editorStore?: UseBoundStore<StoreApi<WorkspaceFileEditorStoreState>>;
  syncUnsavedFn?: (files: UnsavedFileBufferSummary[]) => Promise<void>;
}

export type SaveAndInstallUpdateOutcome =
  | DesktopUpdateInstallOutcome
  | {
      kind: "aborted";
      failedTab: FailedSaveTabTarget;
      outcome: FailedSaveOutcome;
    };

interface UpdaterStoreState {
  hydrated: boolean;
  state: DesktopUpdateState;
  dialogOpen: boolean;
  actionPending: boolean;
  savingUnsaved: boolean;
  pendingInstallConfirmation: PendingUpdateInstallConfirmation | null;
  hydrate: () => Promise<DesktopUpdateState>;
  subscribe: () => Promise<() => void>;
  applyUpdateState: (next: DesktopUpdateState) => void;
  checkForUpdates: () => Promise<DesktopUpdateState>;
  downloadUpdate: () => Promise<DesktopUpdateState>;
  installUpdateAndRestart: (
    confirmed: boolean,
    overrides?: UpdaterUnsavedActionOverrides,
  ) => Promise<DesktopUpdateInstallOutcome>;
  saveAllAndInstallUpdate: (
    overrides?: UpdaterUnsavedActionOverrides,
  ) => Promise<SaveAndInstallUpdateOutcome>;
  discardUnsavedAndInstallUpdate: (
    overrides?: UpdaterUnsavedActionOverrides,
  ) => Promise<DesktopUpdateInstallOutcome>;
  setDialogOpen: (open: boolean) => void;
  clearPendingInstallConfirmation: () => void;
  returnToEditing: () => void;
}

// Builds the clean initial updater snapshot before host hydration completes.
export function createInitialUpdateState(): DesktopUpdateState {
  return {
    status: "idle",
    currentVersion: "0.1.0",
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: null,
    releaseDate: null,
    downloadUrl: null,
    inAppUpdateSupported: false,
    packagingKind: "unknown",
    checkedAt: null,
    downloadProgress: null,
    message: null,
    errorContext: null,
    errorId: null,
    canRetry: false,
    endpointOverridden: false,
  };
}

// Zustand store owning host-synced desktop updater state, dialog visibility, and install confirmation handoff.
export const useUpdaterStore = create<UpdaterStoreState>((set, get) => ({
  hydrated: false,
  state: createInitialUpdateState(),
  dialogOpen: false,
  actionPending: false,
  savingUnsaved: false,
  pendingInstallConfirmation: null,

  // Hydrates the initial updater snapshot from the desktop host or preview adapter.
  hydrate: async () => {
    try {
      const next = await getUpdateState();
      set((prev) => ({
        hydrated: true,
        state: next,
        pendingInstallConfirmation:
          next.status === "downloaded" ? prev.pendingInstallConfirmation : null,
      }));
      return next;
    } catch {
      set({ hydrated: true });
      return get().state;
    }
  },

  // Subscribes to live `doot://updater-state` pushes including streaming download progress.
  subscribe: async () =>
    subscribeUpdateState((next) => {
      get().applyUpdateState(next);
    }),

  // Applies an authoritative host updater snapshot and clears stale confirmation/exit-settling state on recovery.
  applyUpdateState: (next) => {
    const prevStatus = get().state.status;
    if (
      (isUpdateDialogLocked(prevStatus) || next.errorContext === "install") &&
      !isUpdateDialogLocked(next.status)
    ) {
      useLifecycleStore.getState().clearExitSettling();
    }
    set((prev) => ({
      hydrated: true,
      state: next,
      pendingInstallConfirmation:
        next.status === "downloaded" ? prev.pendingInstallConfirmation : null,
    }));
  },

  // Requests an on-demand update check from the desktop host without auto-downloading.
  checkForUpdates: async () => {
    if (get().actionPending) return get().state;
    set({ actionPending: true });
    try {
      const next = await checkHostForUpdates();
      set((prev) => ({
        hydrated: true,
        state: next,
        actionPending: false,
        pendingInstallConfirmation:
          next.status === "downloaded" ? prev.pendingInstallConfirmation : null,
      }));
      return next;
    } catch (error) {
      const fallback: DesktopUpdateState = {
        ...get().state,
        status: "error",
        message: extractErrorMessage(error) || null,
        errorContext: "check",
        canRetry: true,
      };
      set({ state: fallback, actionPending: false });
      return fallback;
    }
  },

  // Requests the desktop host to download and cryptographically verify the discovered update.
  downloadUpdate: async () => {
    if (get().actionPending) return get().state;
    set({ actionPending: true });
    try {
      const next = await downloadHostUpdate();
      set({
        hydrated: true,
        state: next,
        actionPending: false,
        pendingInstallConfirmation: null,
      });
      return next;
    } catch (error) {
      const prev = get().state;
      const fallback: DesktopUpdateState = {
        ...prev,
        status: prev.availableVersion ? "available" : "error",
        downloadProgress: null,
        message: extractErrorMessage(error) || null,
        errorContext: "download",
        canRetry: true,
      };
      set({ state: fallback, actionPending: false });
      return fallback;
    }
  },

  // Requests safe-exit verification and installer handoff; flushes unsaved buffers first and stores pending confirmation when work or dirty files exist.
  installUpdateAndRestart: async (confirmed, overrides) => {
    if (get().actionPending) {
      return { kind: "failed", state: get().state };
    }
    const editorStore = overrides?.editorStore ?? useWorkspaceFileEditorStore;
    const syncUnsavedFn = overrides?.syncUnsavedFn ?? syncUnsavedBuffers;

    set({ actionPending: true });
    try {
      const localUnsaved = confirmed
        ? []
        : editorStore.getState().getUnsavedFileSummaries();

      if (!confirmed) {
        try {
          await syncUnsavedFn(localUnsaved);
        } catch {
          // Fail safe: if host sync fails while dirty buffers exist, intercept locally instead of risking restart.
          if (localUnsaved.length > 0) {
            const summary: RuntimeExitSummary = {
              shuttingDown: false,
              activeTurns: [],
              pendingInteractions: [],
              unsavedFiles: localUnsaved,
            };
            const localOutcome: DesktopUpdateInstallOutcome = {
              kind: "needs_confirmation",
              activeTurns: 0,
              pendingApprovals: 0,
              unsavedFiles: localUnsaved.length,
              summary,
            };
            set({
              actionPending: false,
              dialogOpen: true,
              pendingInstallConfirmation: {
                activeTurns: 0,
                pendingApprovals: 0,
                unsavedFiles: localUnsaved.length,
                summary,
              },
            });
            return localOutcome;
          }
        }
      }

      const outcome = await installHostUpdateAndRestart({ confirmed });
      if (outcome.kind === "needs_confirmation") {
        const mergedUnsaved =
          outcome.summary.unsavedFiles.length > 0
            ? outcome.summary.unsavedFiles
            : localUnsaved;
        const mergedSummary: RuntimeExitSummary = {
          ...outcome.summary,
          unsavedFiles: mergedUnsaved,
        };
        const mergedOutcome: DesktopUpdateInstallOutcome = {
          ...outcome,
          unsavedFiles: mergedUnsaved.length,
          summary: mergedSummary,
        };
        set({
          actionPending: false,
          dialogOpen: true,
          pendingInstallConfirmation: {
            activeTurns: mergedOutcome.activeTurns,
            pendingApprovals: mergedOutcome.pendingApprovals,
            unsavedFiles: mergedOutcome.unsavedFiles,
            summary: mergedSummary,
          },
        });
        return mergedOutcome;
      }

      if (!isUpdateDialogLocked(outcome.state.status)) {
        useLifecycleStore.getState().clearExitSettling();
      }
      set({
        hydrated: true,
        state: outcome.state,
        actionPending: false,
        savingUnsaved: false,
        pendingInstallConfirmation: null,
      });
      return outcome;
    } catch (error) {
      useLifecycleStore.getState().clearExitSettling();
      const fallback: DesktopUpdateState = {
        ...get().state,
        message: extractErrorMessage(error) || null,
        errorContext: "install",
        canRetry: true,
      };
      set({
        state: fallback,
        actionPending: false,
        savingUnsaved: false,
        pendingInstallConfirmation: null,
      });
      return { kind: "failed", state: fallback };
    }
  },

  // Saves all unsaved editor buffers across every workspace before restarting; aborts update and jumps to offending tab on first conflict/error.
  saveAllAndInstallUpdate: async (overrides) => {
    if (get().actionPending) {
      return { kind: "failed", state: get().state };
    }
    const editorStore = overrides?.editorStore ?? useWorkspaceFileEditorStore;
    const syncUnsavedFn = overrides?.syncUnsavedFn ?? syncUnsavedBuffers;

    set({ actionPending: true, savingUnsaved: true });
    const batchOutcome = await editorStore.getState().saveAllDirtyTabs();
    await syncUnsavedFn(editorStore.getState().getUnsavedFileSummaries()).catch(
      () => {},
    );

    if (!batchOutcome.ok) {
      set({
        actionPending: false,
        savingUnsaved: false,
        pendingInstallConfirmation: null,
        dialogOpen: false,
      });
      focusFailedSaveTab(batchOutcome.failedTab, batchOutcome.outcome, {
        editorStore,
      });
      return {
        kind: "aborted",
        failedTab: batchOutcome.failedTab,
        outcome: batchOutcome.outcome,
      };
    }

    set({ actionPending: false, savingUnsaved: false });
    return get().installUpdateAndRestart(true, overrides);
  },

  // Discards all unsaved editor buffers across every workspace, clears host barrier state, and restarts to install the verified update.
  discardUnsavedAndInstallUpdate: async (overrides) => {
    if (get().actionPending) {
      return { kind: "failed", state: get().state };
    }
    const editorStore = overrides?.editorStore ?? useWorkspaceFileEditorStore;
    const syncUnsavedFn = overrides?.syncUnsavedFn ?? syncUnsavedBuffers;

    editorStore.getState().discardAllDirtyTabs();
    await syncUnsavedFn([]).catch(() => {});
    return get().installUpdateAndRestart(true, overrides);
  },

  // Opens or closes the update status modal while keeping it locked during active host settlement/install or batch saving.
  setDialogOpen: (open) =>
    set((prev) => {
      if (
        !open &&
        (isUpdateDialogLocked(prev.state.status) || prev.savingUnsaved)
      ) {
        return prev;
      }
      return {
        dialogOpen: open,
        pendingInstallConfirmation: open
          ? prev.pendingInstallConfirmation
          : null,
      };
    }),

  // Dismisses the inline safe-exit confirmation step and returns to the normal ready-to-install dialog state.
  clearPendingInstallConfirmation: () =>
    set({ pendingInstallConfirmation: null }),

  // Closes the update confirmation modal completely so the user returns directly to editing unsaved files.
  returnToEditing: () =>
    set((prev) => {
      if (isUpdateDialogLocked(prev.state.status) || prev.savingUnsaved) {
        return prev;
      }
      return {
        dialogOpen: false,
        pendingInstallConfirmation: null,
      };
    }),
}));

// Resets updater store singleton state between unit tests.
export function resetUpdaterStoreForTesting(): void {
  useUpdaterStore.setState({
    hydrated: false,
    state: createInitialUpdateState(),
    dialogOpen: false,
    actionPending: false,
    savingUnsaved: false,
    pendingInstallConfirmation: null,
  });
}

export interface StartupUpdateCheckInput {
  hydrated: boolean;
  autoCheckUpdates: boolean;
  desktopHost: boolean;
  updaterStatus: DesktopUpdateStatus;
}

export interface StartupUpdateCheckSchedulerOptions {
  delayMs?: number;
  checkForUpdates: () => Promise<DesktopUpdateState>;
  setTimeoutFn?: (
    callback: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface StartupUpdateCheckScheduler {
  sync: (input: StartupUpdateCheckInput) => void;
  dispose: () => void;
}

// Creates a single-shot 15-second startup silent update check scheduler that cancels cleanly on disable or unmount.
export function createStartupUpdateCheckScheduler({
  delayMs = AUTO_UPDATE_STARTUP_DELAY_MS,
  checkForUpdates,
  setTimeoutFn = globalThis.setTimeout,
  clearTimeoutFn = globalThis.clearTimeout,
}: StartupUpdateCheckSchedulerOptions): StartupUpdateCheckScheduler {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let triggered = false;

  // Cancels any armed startup check timer without marking the session check as executed.
  const cancelPending = () => {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  };

  return {
    sync(input) {
      const eligible =
        input.hydrated &&
        input.autoCheckUpdates &&
        input.desktopHost &&
        input.updaterStatus !== "disabled";

      if (!eligible) {
        cancelPending();
        return;
      }
      if (triggered || timer !== null) {
        return;
      }

      timer = setTimeoutFn(() => {
        timer = null;
        triggered = true;
        void checkForUpdates();
      }, delayMs);
    },
    dispose() {
      cancelPending();
    },
  };
}

// React hook running a single 15-second delayed silent update check after startup settings hydrate on desktop.
export function useStartupUpdateCheck(params: {
  hydrated: boolean;
  autoCheckUpdates: boolean;
  updaterStatus: DesktopUpdateStatus;
}): void {
  const schedulerRef = useRef<StartupUpdateCheckScheduler | null>(null);

  if (schedulerRef.current === null) {
    schedulerRef.current = createStartupUpdateCheckScheduler({
      delayMs: AUTO_UPDATE_STARTUP_DELAY_MS,
      checkForUpdates: () => useUpdaterStore.getState().checkForUpdates(),
    });
  }

  useEffect(() => {
    schedulerRef.current?.sync({
      hydrated: params.hydrated,
      autoCheckUpdates: params.autoCheckUpdates,
      desktopHost: isDesktopHost(),
      updaterStatus: params.updaterStatus,
    });
  }, [params.autoCheckUpdates, params.hydrated, params.updaterStatus]);

  useEffect(
    () => () => {
      schedulerRef.current?.dispose();
    },
    [],
  );
}
