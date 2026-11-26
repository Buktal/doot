/**
 * Browser-preview adapter module satisfying both `AgentTransport` and `ShellTransport`,
 * plus explicit test-seeding controls kept separate from production `client.ts` exports.
 */
import { isTauri } from "@tauri-apps/api/core";
import { BROWSER_PREVIEW_UNAVAILABLE_REASON } from "../runtimeConstants";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
  type DesktopSettings,
  type DesktopSettingsPatch,
  type HostPlatform,
} from "../shell";
import type { AgentTransport, ShellTransport } from "../transport";
import {
  formatPreviewExportContent,
  sanitizePreviewExportFileName,
} from "./export";
import {
  previewArchiveThread,
  previewBatchDeleteImpact,
  previewCreateThread,
  previewDeleteArchivedThreads,
  previewDeleteThread,
  previewExportThread,
  previewGetThreadHistoryAroundTurn,
  previewGetThreadHistoryPage,
  previewGetTurnItemDetail,
  previewInterruptTurn,
  previewListArchivedThreads,
  previewListProviderCatalog,
  previewListThreads,
  previewListWorkspaces,
  previewRegisterWorkspace,
  previewRelocateWorkspace,
  previewRemoveWorkspace,
  previewRenameThread,
  previewRespondInteraction,
  previewRestoreThread,
  previewSearchThreads,
  previewSearchWorkspaceFiles,
  previewSendTurn,
  previewSetThreadExecutionSettings,
  previewSetThreadPermissionMode,
  previewSetThreadPinned,
  previewSingleDeleteImpact,
  previewSubscribeStorageQuota,
  previewSubscribeThread,
  previewValidateWorkspaceReferences,
} from "./runtime";
import { searchPreviewThreads } from "./search";
import {
  buildPreviewSnapshot,
  currentPreviewQuotaStatus,
  type PreviewSeedThreadData,
  pushPreviewStreamMessage,
  resetPreviewRuntimeData,
  seedPreviewProviderCatalog,
  seedPreviewRuntimeData,
  seedPreviewStorageQuota,
  seedPreviewWorkspaceFiles,
  setPreviewProviderCatalogFetcher,
} from "./store";

export {
  formatPreviewExportContent,
  type PreviewSeedThreadData,
  pushPreviewStreamMessage,
  resetPreviewRuntimeData,
  sanitizePreviewExportFileName,
  searchPreviewThreads,
  seedPreviewProviderCatalog,
  seedPreviewRuntimeData,
  seedPreviewStorageQuota,
  seedPreviewWorkspaceFiles,
  setPreviewProviderCatalogFetcher,
};

let previewSettings: DesktopSettings | null = null;

// Lazily initializes preview settings to avoid ESM circular-import TDZ errors with `../shell`.
function currentPreviewSettings(): DesktopSettings {
  if (previewSettings === null) {
    previewSettings = DEFAULT_DESKTOP_SETTINGS;
  }
  return previewSettings;
}

// Detects the runtime platform when previewed outside Tauri.
function detectBrowserPlatform(): HostPlatform {
  const agent = navigator.userAgent.toLowerCase();
  if (agent.includes("mac")) return "macos";
  if (agent.includes("linux")) return "linux";
  return "windows";
}

// Seeds initial desktop settings for non-Tauri browser preview and unit tests.
export function seedPreviewSettings(patch: DesktopSettingsPatch): void {
  if (isTauri()) return;
  previewSettings = applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, patch);
}

/** In-memory browser-preview adapter implementing `AgentTransport`. */
export const previewAgentAdapter: AgentTransport = {
  probeProvider: async () => ({
    status: "unavailable",
    reason: BROWSER_PREVIEW_UNAVAILABLE_REASON,
  }),
  listProviderCatalog: async (params) => previewListProviderCatalog(params),
  listWorkspaces: async () => previewListWorkspaces(),
  registerWorkspace: async (path) => previewRegisterWorkspace(path),
  relocateWorkspace: async (workspaceId, path) =>
    previewRelocateWorkspace(workspaceId, path),
  removeWorkspace: async (workspaceId) => {
    previewRemoveWorkspace(workspaceId);
  },
  searchWorkspaceFiles: async (params) => previewSearchWorkspaceFiles(params),
  validateWorkspaceReferences: async (params) =>
    previewValidateWorkspaceReferences(params),
  listThreads: async () => previewListThreads(),
  searchThreads: async (query) => previewSearchThreads(query),
  createThread: async (input) => previewCreateThread(input),
  renameThread: async (params) =>
    previewRenameThread(params.threadId, params.title),
  setThreadPinned: async (params) =>
    previewSetThreadPinned(params.threadId, params.pinned),
  setThreadPermissionMode: async (params) =>
    previewSetThreadPermissionMode(params.threadId, params.permissionMode),
  setThreadExecutionSettings: async (params) =>
    previewSetThreadExecutionSettings(params),
  archiveThread: async (threadId) => previewArchiveThread(threadId),
  restoreThread: async (threadId) => previewRestoreThread(threadId),
  listArchivedThreads: async (query) => previewListArchivedThreads(query),
  previewBatchThreadDelete: async (threadIds) =>
    previewBatchDeleteImpact(threadIds),
  deleteArchivedThreads: async (threadIds) =>
    previewDeleteArchivedThreads(threadIds),
  previewThreadDelete: async (threadId) => previewSingleDeleteImpact(threadId),
  deleteThread: async (threadId) => previewDeleteThread(threadId),
  sendTurn: async (params) => {
    previewSendTurn(params);
  },
  respondInteraction: async (params) => {
    previewRespondInteraction(params.threadId, params.requestId);
  },
  interruptTurn: async (params) => {
    previewInterruptTurn(params.threadId, params.turnId);
  },
  fetchThreadSnapshot: async (threadId) => buildPreviewSnapshot(threadId),
  getThreadHistoryPage: async (params) => previewGetThreadHistoryPage(params),
  getThreadHistoryAroundTurn: async (params) =>
    previewGetThreadHistoryAroundTurn(params),
  getTurnItemDetail: async (params) => previewGetTurnItemDetail(params),
  subscribeThread: async (threadId, onMessage) => {
    const subscriptionId = crypto.randomUUID();
    const unsubscribe = previewSubscribeThread(threadId, onMessage);
    return {
      subscriptionId,
      async unsubscribe() {
        unsubscribe();
      },
    };
  },
  getStorageQuota: async () => currentPreviewQuotaStatus(),
  subscribeStorageQuota: async (onStatus) =>
    previewSubscribeStorageQuota(onStatus),
  exportThread: async (params) => previewExportThread(params),
};

/** Browser-preview adapter implementing `ShellTransport` outside Tauri. */
export const previewShellAdapter: ShellTransport = {
  getDesktopSettings: async () => currentPreviewSettings(),
  updateDesktopSettings: async (patch) => {
    previewSettings = applySettingsPatch(currentPreviewSettings(), patch);
    return previewSettings;
  },
  pickProviderExecutable: async () => null,
  pickWorkspaceDirectory: async () => null,
  openProviderDocs: async () => {},
  openExternalUrl: async (validatedUrl) => {
    window.open(validatedUrl, "_blank", "noopener,noreferrer");
  },
  getHostInfo: async () => ({
    version: "0.1.0",
    platform: detectBrowserPlatform(),
    logDir: null,
  }),
  openLocalLogDir: async () => {},
  minimizeWindow: async () => {},
  toggleMaximizeWindow: async () => false,
  closeWindow: async () => {},
  subscribeWindowMaximized: async () => () => {},
  subscribeMenuActions: async () => () => {},
  getStartupRecovery: async () => [],
  requestAppExit: async () => {},
  cancelAppExit: async () => {},
  confirmAppExit: async () => {},
  subscribeExitPrompt: async () => () => {},
  subscribeExitSettling: async () => () => {},
};
