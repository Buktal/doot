/**
 * Browser-preview desktop auto-updater state, subscription registry, and test interceptors.
 */

import type {
  DesktopUpdateInstallOutcome,
  DesktopUpdateState,
} from "@doot/contracts";
import { isTauri } from "@tauri-apps/api/core";
import { BROWSER_PREVIEW_UNAVAILABLE_REASON } from "../runtimeConstants";

export interface PreviewUpdaterHandlers {
  getState?: () => Promise<DesktopUpdateState>;
  checkForUpdates?: () => Promise<DesktopUpdateState>;
  downloadUpdate?: () => Promise<DesktopUpdateState>;
  installUpdateAndRestart?: (options?: {
    confirmed?: boolean;
  }) => Promise<DesktopUpdateInstallOutcome>;
}

const previewUpdateStateListeners = new Set<
  (state: DesktopUpdateState) => void
>();

// Creates the default disabled browser-preview desktop updater snapshot.
function createDefaultPreviewUpdateState(): DesktopUpdateState {
  return {
    status: "disabled",
    currentVersion: "0.1.0",
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: null,
    releaseDate: null,
    downloadUrl: null,
    inAppUpdateSupported: false,
    packagingKind: "dev",
    checkedAt: null,
    downloadProgress: null,
    message: BROWSER_PREVIEW_UNAVAILABLE_REASON,
    errorContext: null,
    errorId: null,
    canRetry: false,
    endpointOverridden: false,
  };
}

let previewUpdateState: DesktopUpdateState = createDefaultPreviewUpdateState();
let previewUpdaterHandlers: PreviewUpdaterHandlers | null = null;

// Seeds the browser-preview desktop updater snapshot for deterministic unit tests.
export function seedPreviewUpdateState(
  patch: Partial<DesktopUpdateState>,
): DesktopUpdateState {
  if (isTauri()) return previewUpdateState;
  previewUpdateState = {
    ...previewUpdateState,
    ...patch,
  };
  return previewUpdateState;
}

// Emits a synthetic desktop updater state snapshot to subscribed preview listeners in tests.
export function emitPreviewUpdateState(state: DesktopUpdateState): void {
  if (isTauri()) return;
  previewUpdateState = state;
  for (const listener of previewUpdateStateListeners) {
    listener(state);
  }
}

// Installs optional test interceptors for preview desktop updater commands (non-Tauri tests only).
export function setPreviewUpdaterHandlers(
  handlers: PreviewUpdaterHandlers | null,
): void {
  if (isTauri()) return;
  previewUpdaterHandlers = handlers;
}

// Resets synthetic preview desktop updater state and handlers between unit tests.
export function resetPreviewUpdaterState(): void {
  if (isTauri()) return;
  previewUpdaterHandlers = null;
  previewUpdateState = createDefaultPreviewUpdateState();
  previewUpdateStateListeners.clear();
}

// Reads the active preview desktop updater state via interceptor or in-memory snapshot.
export async function runPreviewGetUpdateState(): Promise<DesktopUpdateState> {
  return previewUpdaterHandlers?.getState
    ? previewUpdaterHandlers.getState()
    : previewUpdateState;
}

// Executes the preview update check interceptor or returns the current in-memory snapshot.
export async function runPreviewCheckForUpdates(): Promise<DesktopUpdateState> {
  return previewUpdaterHandlers?.checkForUpdates
    ? previewUpdaterHandlers.checkForUpdates()
    : previewUpdateState;
}

// Executes the preview update download interceptor or returns the current in-memory snapshot.
export async function runPreviewDownloadUpdate(): Promise<DesktopUpdateState> {
  return previewUpdaterHandlers?.downloadUpdate
    ? previewUpdaterHandlers.downloadUpdate()
    : previewUpdateState;
}

// Executes the preview update install interceptor or returns a safe failed fallback outcome.
export async function runPreviewInstallUpdateAndRestart(options?: {
  confirmed?: boolean;
}): Promise<DesktopUpdateInstallOutcome> {
  return previewUpdaterHandlers?.installUpdateAndRestart
    ? previewUpdaterHandlers.installUpdateAndRestart(options)
    : { kind: "failed", state: previewUpdateState };
}

// Registers a preview desktop updater state listener and returns its disposer.
export async function subscribePreviewUpdateState(
  onState: (state: DesktopUpdateState) => void,
): Promise<() => void> {
  previewUpdateStateListeners.add(onState);
  return () => {
    previewUpdateStateListeners.delete(onState);
  };
}
