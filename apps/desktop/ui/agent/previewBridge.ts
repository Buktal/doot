/**
 * Development-only browser preview harness enabling deterministic Playwright E2E and visual verification
 * without shipping any test hooks into Tauri production builds.
 */
import { isTauri } from "@tauri-apps/api/core";
import { useShellStore } from "@/features/shell/shellStore";
import {
  type PreviewSeedThreadData,
  pushPreviewStreamMessage,
  seedPreviewRuntimeData,
} from "./client";
import { type DesktopSettingsPatch, seedPreviewSettings } from "./shell";
import type { StreamMessage, Thread, Workspace } from "./types";

export interface DootPreviewSeed {
  settings?: DesktopSettingsPatch;
  workspaces: Workspace[];
  threads: Thread[];
  snapshots: Record<string, PreviewSeedThreadData>;
  activeThreadId?: string | null;
  activeWorkspaceId?: string | null;
}

export interface DootPreviewApi {
  pushStream: (threadId: string, message: StreamMessage) => void;
}

declare global {
  interface Window {
    __DOOT_PREVIEW_SEED__?: DootPreviewSeed;
    __DOOT_PREVIEW__?: DootPreviewApi;
  }
}

// Installs the dev-only browser preview seed and runtime control bridge outside Tauri.
export function installDevPreviewBridge(): void {
  if (!import.meta.env.DEV || isTauri() || typeof window === "undefined") {
    return;
  }

  const seed = window.__DOOT_PREVIEW_SEED__;
  if (seed) {
    if (seed.settings) {
      seedPreviewSettings(seed.settings);
    }
    seedPreviewRuntimeData({
      workspaces: seed.workspaces,
      threads: seed.threads,
      snapshots: seed.snapshots,
    });
    if (seed.activeThreadId !== undefined) {
      useShellStore
        .getState()
        .selectThread(seed.activeThreadId, seed.activeWorkspaceId);
    }
  }

  window.__DOOT_PREVIEW__ = {
    pushStream: (threadId, message) => {
      pushPreviewStreamMessage(threadId, message);
    },
  };
}
