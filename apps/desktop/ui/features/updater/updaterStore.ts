/**
 * Dedicated Zustand store and startup silent-check scheduler for the desktop auto-updater.
 * Hydrates from and subscribes to host updater state behind `ui/agent/shell.ts` while coordinating
 * safe-exit confirmation prompts before handing off verified updates to the OS installer.
 */
import { useEffect, useRef } from "react";
import { create } from "zustand";
import { AUTO_UPDATE_STARTUP_DELAY_MS } from "@/agent/runtimeConstants";
import {
  checkForUpdates as checkHostForUpdates,
  downloadUpdate as downloadHostUpdate,
  getUpdateState,
  installUpdateAndRestart as installHostUpdateAndRestart,
  isDesktopHost,
  subscribeUpdateState,
} from "@/agent/shell";
import type {
  DesktopUpdateInstallOutcome,
  DesktopUpdateState,
  DesktopUpdateStatus,
  RuntimeExitSummary,
} from "@/agent/types";
import { useLifecycleStore } from "@/features/shell/lifecycleStore";
import { extractErrorMessage } from "@/lib/utils";
import { isUpdateDialogLocked } from "./updaterFormat";

export interface PendingUpdateInstallConfirmation {
  activeTurns: number;
  pendingApprovals: number;
  unsavedFiles: number;
  summary: RuntimeExitSummary;
}

interface UpdaterStoreState {
  hydrated: boolean;
  state: DesktopUpdateState;
  dialogOpen: boolean;
  actionPending: boolean;
  pendingInstallConfirmation: PendingUpdateInstallConfirmation | null;
  hydrate: () => Promise<DesktopUpdateState>;
  subscribe: () => Promise<() => void>;
  applyUpdateState: (next: DesktopUpdateState) => void;
  checkForUpdates: () => Promise<DesktopUpdateState>;
  downloadUpdate: () => Promise<DesktopUpdateState>;
  installUpdateAndRestart: (
    confirmed: boolean,
  ) => Promise<DesktopUpdateInstallOutcome>;
  setDialogOpen: (open: boolean) => void;
  clearPendingInstallConfirmation: () => void;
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

  // Requests safe-exit verification and installer handoff; stores pending confirmation when work is active.
  installUpdateAndRestart: async (confirmed) => {
    if (get().actionPending) {
      return { kind: "failed", state: get().state };
    }
    set({ actionPending: true });
    try {
      const outcome = await installHostUpdateAndRestart({ confirmed });
      if (outcome.kind === "needs_confirmation") {
        set({
          actionPending: false,
          dialogOpen: true,
          pendingInstallConfirmation: {
            activeTurns: outcome.activeTurns,
            pendingApprovals: outcome.pendingApprovals,
            unsavedFiles: outcome.unsavedFiles,
            summary: outcome.summary,
          },
        });
      } else {
        if (!isUpdateDialogLocked(outcome.state.status)) {
          useLifecycleStore.getState().clearExitSettling();
        }
        set({
          hydrated: true,
          state: outcome.state,
          actionPending: false,
          pendingInstallConfirmation: null,
        });
      }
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
        pendingInstallConfirmation: null,
      });
      return { kind: "failed", state: fallback };
    }
  },

  // Opens or closes the update status modal while keeping it locked during active host settlement/install.
  setDialogOpen: (open) =>
    set((prev) => {
      if (!open && isUpdateDialogLocked(prev.state.status)) {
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
}));

// Resets updater store singleton state between unit tests.
export function resetUpdaterStoreForTesting(): void {
  useUpdaterStore.setState({
    hydrated: false,
    state: createInitialUpdateState(),
    dialogOpen: false,
    actionPending: false,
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
