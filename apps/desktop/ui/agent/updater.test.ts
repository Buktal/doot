/**
 * Verifies desktop auto-updater transport seam, runtime event guard, preview interceptors,
 * and `autoCheckUpdates` persistence/rollback in `shellStore`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  AUTO_UPDATE_STARTUP_DELAY_MS,
  type DesktopUpdateInstallOutcome,
  type DesktopUpdateState,
  UPDATER_STATE_EVENT,
} from "@doot/contracts";
import {
  emitPreviewUpdateState,
  resetPreviewUpdaterState,
  seedPreviewSettings,
  seedPreviewUpdateState,
  setPreviewUpdaterHandlers,
  setPreviewUpdateSettingsHandler,
} from "@/agent/preview";
import { BROWSER_PREVIEW_UNAVAILABLE_REASON } from "@/agent/runtimeConstants";
import {
  applySettingsPatch,
  checkForUpdates,
  DEFAULT_DESKTOP_SETTINGS,
  downloadUpdate,
  getDesktopSettings,
  getUpdateState,
  installUpdateAndRestart,
  isDesktopUpdateState,
  subscribeUpdateState,
} from "@/agent/shell";
import { useShellStore } from "@/features/shell/shellStore";

afterEach(() => {
  resetPreviewUpdaterState();
  setPreviewUpdateSettingsHandler(null);
  seedPreviewSettings({ autoCheckUpdates: true });
  useShellStore.setState({
    settings: DEFAULT_DESKTOP_SETTINGS,
    errorKey: null,
    errorMessage: null,
  });
});

describe("updater transport seam and type guards", () => {
  test("mirrors Rust updater constants and validates DesktopUpdateState payloads strictly", () => {
    expect(UPDATER_STATE_EVENT).toBe("doot://updater-state");
    expect(AUTO_UPDATE_STARTUP_DELAY_MS).toBe(15_000);

    const valid: DesktopUpdateState = {
      status: "available",
      currentVersion: "0.1.0",
      availableVersion: "0.2.0",
      downloadedVersion: null,
      releaseNotes: "## Notes",
      releaseDate: "2026-11-28T00:00:00Z",
      downloadUrl: "https://github.com/Buktal/Doot/releases/latest",
      inAppUpdateSupported: true,
      packagingKind: "nsis",
      checkedAt: "2026-11-28T00:00:00Z",
      downloadProgress: {
        downloadedBytes: 512,
        totalBytes: 1024,
        percent: 50,
      },
      message: null,
      errorContext: null,
      errorId: null,
      canRetry: false,
      endpointOverridden: false,
    };

    expect(isDesktopUpdateState(valid)).toBe(true);
    expect(isDesktopUpdateState(null)).toBe(false);
    expect(isDesktopUpdateState({ ...valid, status: "bogus" })).toBe(false);
    expect(isDesktopUpdateState({ ...valid, packagingKind: "msi" })).toBe(
      false,
    );
    expect(
      isDesktopUpdateState({
        ...valid,
        downloadProgress: {
          downloadedBytes: "bad",
          totalBytes: null,
          percent: null,
        },
      }),
    ).toBe(false);
  });

  test("routes preview updater commands, live subscriptions, and safe-exit outcomes cleanly", async () => {
    const initial = await getUpdateState();
    expect(initial.status).toBe("disabled");
    expect(initial.message).toBe(BROWSER_PREVIEW_UNAVAILABLE_REASON);

    const seeded = seedPreviewUpdateState({
      status: "available",
      availableVersion: "0.2.0",
      inAppUpdateSupported: true,
      packagingKind: "appimage",
      message: null,
    });
    expect(await getUpdateState()).toEqual(seeded);

    const observed: DesktopUpdateState[] = [];
    const unlisten = await subscribeUpdateState((state) => {
      observed.push(state);
    });

    const downloading: DesktopUpdateState = {
      ...seeded,
      status: "downloading",
      downloadProgress: {
        downloadedBytes: 1024,
        totalBytes: 2048,
        percent: 50,
      },
    };
    emitPreviewUpdateState(downloading);
    expect(observed).toEqual([downloading]);

    const confirmedCalls: boolean[] = [];
    setPreviewUpdaterHandlers({
      checkForUpdates: async () => seeded,
      downloadUpdate: async () => ({
        ...seeded,
        status: "downloaded",
        downloadedVersion: "0.2.0",
        downloadProgress: {
          downloadedBytes: 2048,
          totalBytes: 2048,
          percent: 100,
        },
        canRetry: true,
      }),
      installUpdateAndRestart: async (
        options,
      ): Promise<DesktopUpdateInstallOutcome> => {
        const confirmed = options?.confirmed ?? false;
        confirmedCalls.push(confirmed);
        if (!confirmed) {
          return {
            kind: "needs_confirmation",
            activeTurns: 1,
            pendingApprovals: 0,
            unsavedFiles: 0,
            summary: {
              shuttingDown: false,
              activeTurns: [],
              pendingInteractions: [],
              unsavedFiles: [],
            },
          };
        }
        return {
          kind: "started",
          state: {
            ...seeded,
            status: "installing",
            downloadedVersion: "0.2.0",
          },
        };
      },
    });

    expect((await checkForUpdates()).status).toBe("available");
    expect((await downloadUpdate()).status).toBe("downloaded");
    expect((await installUpdateAndRestart()).kind).toBe("needs_confirmation");
    expect((await installUpdateAndRestart({ confirmed: true })).kind).toBe(
      "started",
    );
    expect(confirmedCalls).toEqual([false, true]);

    unlisten();
    emitPreviewUpdateState({ ...downloading, status: "downloaded" });
    expect(observed).toHaveLength(1);
  });
});

describe("autoCheckUpdates setting persistence and rollback", () => {
  test("defaults autoCheckUpdates to true, persists toggles, and rolls back on host error", async () => {
    expect(DEFAULT_DESKTOP_SETTINGS.autoCheckUpdates).toBe(true);
    expect(
      applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, { autoCheckUpdates: false })
        .autoCheckUpdates,
    ).toBe(false);

    const saved = await useShellStore.getState().setAutoCheckUpdates(false);
    expect(saved).toBe(true);
    expect(useShellStore.getState().settings.autoCheckUpdates).toBe(false);
    expect((await getDesktopSettings()).autoCheckUpdates).toBe(false);

    setPreviewUpdateSettingsHandler(async () => {
      throw new Error("disk full");
    });
    const failed = await useShellStore.getState().setAutoCheckUpdates(true);
    expect(failed).toBe(false);
    expect(useShellStore.getState().settings.autoCheckUpdates).toBe(false);
    expect(useShellStore.getState().errorKey).toBe("errors.saveSettingsFailed");
  });
});
