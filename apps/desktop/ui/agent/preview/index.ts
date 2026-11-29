/**
 * Browser-preview adapter module satisfying both `AgentTransport` and `ShellTransport`,
 * plus explicit test-seeding controls kept separate from production `client.ts` exports.
 */

import {
  type AntigravityAuthEvent,
  type AntigravityLoginStartResult,
  type DesktopSettings,
  type DesktopSettingsPatch,
  type HostPlatform,
  type InstallerSnapshot,
  type InstallPlan,
  type InstallTaskHandle,
  MAX_UNSAVED_EXIT_BUFFERS,
  type ProviderAuthChangedEvent,
  type ProviderAuthStatus,
  type ProviderCatalogSnapshot,
  type ProviderDriverConfig,
  type ProviderEnvVarEntry,
  type ProviderEnvVarPatch,
  type ProviderInstallProgressEvent,
  type ProviderInstanceConfig,
  type ProviderStatus,
  type RuntimeExitSummary,
  type SecretFieldPatch,
  type StageAttachmentInput,
  type StagedAttachment,
  type UnsavedFileBufferSummary,
  type WorkspaceFileWriteResult,
  type WriteWorkspaceFileRequest,
} from "@doot/contracts";
import { isTauri } from "@tauri-apps/api/core";
import { BROWSER_PREVIEW_UNAVAILABLE_REASON } from "../runtimeConstants";
import {
  applySettingsPatch,
  createDefaultBuiltinInstances,
  DEFAULT_DESKTOP_SETTINGS,
  getInstanceExecutablePath,
  type WindowDragDropEvent,
} from "../shell";
import type { AgentTransport, ShellTransport } from "../transport";
import {
  resetPreviewDiagnosticBundleHandlers,
  runPreviewDiagnosticBundleExport,
  runPreviewDiagnosticBundlePreview,
  setPreviewDiagnosticBundleHandlers,
} from "./diagnostics";
import {
  formatPreviewExportContent,
  sanitizePreviewExportFileName,
} from "./export";
import {
  emitPreviewGitChangedEvent,
  getPreviewWatchedGitWorkspaceId,
  type PreviewGitWorkspaceSeed,
  previewCommitGitChanges,
  previewCreateGitBranch,
  previewGetGitDiff,
  previewGetGitStatus,
  previewListGitBranches,
  previewOnGitChanged,
  previewStageGitFiles,
  previewSwitchGitBranch,
  previewUnstageGitFiles,
  previewWatchWorkspaceGit,
  resetPreviewGitState,
  seedPreviewGitState,
} from "./git";
import {
  previewArchiveThread,
  previewBatchDeleteImpact,
  previewCancelStagedAttachment,
  previewCreateThread,
  previewDeleteArchivedThreads,
  previewDeleteThread,
  previewExportThread,
  previewGetAttachmentPreview,
  previewGetThreadHistoryAroundTurn,
  previewGetThreadHistoryPage,
  previewGetTurnItemDetail,
  previewInterruptTurn,
  previewListArchivedThreads,
  previewListProviderCatalog,
  previewListProviders,
  previewListThreads,
  previewListWorkspaceDirectory,
  previewListWorkspaces,
  previewReadWorkspaceFilePreview,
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
  previewStageAttachment,
  previewSubscribeStorageQuota,
  previewSubscribeThread,
  previewValidateWorkspaceReferences,
  previewWriteWorkspaceFile,
} from "./runtime";
import { searchPreviewThreads } from "./search";
import {
  buildPreviewSnapshot,
  currentPreviewQuotaStatus,
  emitPreviewWorkspaceDirectoriesChanged,
  getPreviewWatchedWorkspaceDirs,
  type PreviewSeedThreadData,
  previewStore,
  pushPreviewStreamMessage,
  resetPreviewRuntimeData,
  seedPreviewProviderCatalog,
  seedPreviewRuntimeData,
  seedPreviewStorageQuota,
  seedPreviewWorkspaceFilePreviews,
  seedPreviewWorkspaceFiles,
  setPreviewProviderCatalogFetcher,
} from "./store";
import {
  emitPreviewTerminalExit,
  emitPreviewTerminalOutput,
  emitPreviewTerminalResync,
  previewAttachTerminal,
  previewClearTerminal,
  previewCloseTerminal,
  previewCreateTerminal,
  previewGetTerminalShellInfo,
  previewListTerminals,
  previewResizeTerminal,
  previewRestartTerminal,
  previewStopTerminal,
  previewWriteTerminal,
  resetPreviewTerminalState,
  seedPreviewTerminalShellInfo,
} from "./terminal";
import {
  previewOnWorkspaceDirectoriesChanged,
  previewWatchWorkspaceDirectories,
} from "./workspaceFiles";

export {
  emitPreviewUpdateState,
  resetPreviewUpdaterState,
  seedPreviewUpdateState,
  setPreviewUpdaterHandlers,
} from "./updater";
export {
  emitPreviewGitChangedEvent,
  emitPreviewTerminalExit,
  emitPreviewTerminalOutput,
  emitPreviewTerminalResync,
  emitPreviewWorkspaceDirectoriesChanged,
  formatPreviewExportContent,
  getPreviewWatchedGitWorkspaceId,
  getPreviewWatchedWorkspaceDirs,
  type PreviewGitWorkspaceSeed,
  type PreviewSeedThreadData,
  pushPreviewStreamMessage,
  resetPreviewGitState,
  resetPreviewRuntimeData,
  resetPreviewTerminalState,
  sanitizePreviewExportFileName,
  searchPreviewThreads,
  seedPreviewGitState,
  seedPreviewProviderCatalog,
  seedPreviewRuntimeData,
  seedPreviewStorageQuota,
  seedPreviewTerminalShellInfo,
  seedPreviewWorkspaceFilePreviews,
  seedPreviewWorkspaceFiles,
  setPreviewDiagnosticBundleHandlers,
  setPreviewProviderCatalogFetcher,
};

import {
  runPreviewCheckForUpdates,
  runPreviewDownloadUpdate,
  runPreviewGetUpdateState,
  runPreviewInstallUpdateAndRestart,
  subscribePreviewUpdateState,
} from "./updater";

let previewSettings: DesktopSettings | null = null;
const previewDragDropListeners = new Set<
  (event: WindowDragDropEvent) => void
>();
const previewInstallProgressListeners = new Set<
  (event: ProviderInstallProgressEvent) => void
>();
const previewAntigravityAuthListeners = new Set<
  (event: AntigravityAuthEvent) => void
>();
const previewProviderAuthChangedListeners = new Set<
  (event: ProviderAuthChangedEvent) => void
>();
let previewAntigravityAuthHandlers: {
  startLogin?: (instanceId: string) => Promise<AntigravityLoginStartResult>;
  cancelLogin?: (instanceId: string) => Promise<boolean>;
  logout?: (instanceId: string) => Promise<ProviderAuthStatus>;
  refreshModels?: (params: {
    instanceId: string;
    workspacePath: string;
  }) => Promise<ProviderCatalogSnapshot>;
} | null = null;
let previewInstallPlanOverride:
  | ((params: {
      driver: string;
      instanceId?: string | null;
    }) => Promise<InstallPlan>)
  | null = null;
let previewProbeInstanceOverride:
  | ((instanceId: string) => Promise<ProviderStatus>)
  | null = null;
let previewInstallerHandlers: {
  startInstall?: (params: {
    driver: string;
    instanceId?: string | null;
  }) => Promise<InstallTaskHandle>;
  startUpgrade?: (params: {
    driver: string;
    instanceId?: string | null;
  }) => Promise<InstallTaskHandle>;
  cancelInstall?: (taskId: string) => Promise<boolean>;
  getStatus?: () => Promise<InstallerSnapshot>;
} | null = null;
let previewInstallSnapshot: InstallerSnapshot = {
  active: null,
  queued: [],
  recent: null,
  logLines: [],
  logTruncated: false,
};
let previewStageAttachmentOverride:
  | ((params: {
      scopeKey: string;
      stagingId?: string | null;
      input: StageAttachmentInput;
    }) => Promise<StagedAttachment>)
  | null = null;
let previewPickAttachmentsOverride: (() => Promise<string[]>) | null = null;
let previewPickTerminalShellOverride: (() => Promise<string | null>) | null =
  null;
let previewUpdateSettingsOverride:
  | ((patch: DesktopSettingsPatch) => Promise<DesktopSettings>)
  | null = null;
let previewWorkspacePathHandlers: {
  openPath?: (params: {
    workspaceId: string;
    relativePath: string;
  }) => Promise<void>;
  revealPath?: (params: {
    workspaceId: string;
    relativePath: string;
  }) => Promise<void>;
} | null = null;
let previewWriteWorkspaceFileOverride:
  | ((request: WriteWorkspaceFileRequest) => Promise<WorkspaceFileWriteResult>)
  | null = null;
const previewExitPromptListeners = new Set<
  (summary: RuntimeExitSummary) => void
>();
const previewExitSettlingListeners = new Set<() => void>();

// Lazily initializes preview settings to avoid ESM circular-import TDZ errors with `../shell`.
function currentPreviewSettings(): DesktopSettings {
  if (previewSettings === null) {
    previewSettings = {
      ...DEFAULT_DESKTOP_SETTINGS,
      providerInstances: createDefaultBuiltinInstances(),
    };
  }
  return previewSettings;
}

// Installs an optional test interceptor for preview attachment staging (non-Tauri tests only).
export function setPreviewStageAttachmentHandler(
  handler:
    | ((params: {
        scopeKey: string;
        stagingId?: string | null;
        input: StageAttachmentInput;
      }) => Promise<StagedAttachment>)
    | null,
): void {
  if (isTauri()) return;
  previewStageAttachmentOverride = handler;
}

// Installs an optional test interceptor for native attachment file picker in non-Tauri tests.
export function setPreviewPickAttachmentsHandler(
  handler: (() => Promise<string[]>) | null,
): void {
  if (isTauri()) return;
  previewPickAttachmentsOverride = handler;
}

// Installs an optional test interceptor for native terminal shell picker in non-Tauri tests.
export function setPreviewPickTerminalShellHandler(
  handler: (() => Promise<string | null>) | null,
): void {
  if (isTauri()) return;
  previewPickTerminalShellOverride = handler;
}

// Installs an optional test interceptor for settings persistence in non-Tauri unit tests.
export function setPreviewUpdateSettingsHandler(
  handler: ((patch: DesktopSettingsPatch) => Promise<DesktopSettings>) | null,
): void {
  if (isTauri()) return;
  previewUpdateSettingsOverride = handler;
}

// Installs optional test interceptors for controlled workspace open/reveal actions in non-Tauri unit tests.
export function setPreviewWorkspacePathHandlers(
  handlers: {
    openPath?: (params: {
      workspaceId: string;
      relativePath: string;
    }) => Promise<void>;
    revealPath?: (params: {
      workspaceId: string;
      relativePath: string;
    }) => Promise<void>;
  } | null,
): void {
  if (isTauri()) return;
  previewWorkspacePathHandlers = handlers;
}

// Installs an optional test interceptor for preview workspace file writes in non-Tauri unit tests.
export function setPreviewWriteWorkspaceFileHandler(
  handler:
    | ((
        request: WriteWorkspaceFileRequest,
      ) => Promise<WorkspaceFileWriteResult>)
    | null,
): void {
  if (isTauri()) return;
  previewWriteWorkspaceFileOverride = handler;
}

// Returns the currently synced bounded unsaved editor buffers registered with the preview shell barrier.
export function getPreviewUnsavedBuffers(): UnsavedFileBufferSummary[] {
  return previewStore.unsavedBuffers.map((item) => ({ ...item }));
}

// Emits a synthetic host exit prompt event to registered preview listeners in tests.
export function emitPreviewExitPrompt(summary: RuntimeExitSummary): void {
  if (isTauri()) return;
  for (const listener of previewExitPromptListeners) {
    listener(summary);
  }
}

// Emits a synthetic native window drag-drop event to registered preview listeners in tests.
export function emitPreviewDragDropEvent(event: WindowDragDropEvent): void {
  if (isTauri()) return;
  for (const listener of previewDragDropListeners) {
    listener(event);
  }
}

// Emits a synthetic provider install/upgrade progress event to preview listeners in tests.
export function emitPreviewInstallProgressEvent(
  event: ProviderInstallProgressEvent,
): void {
  if (isTauri()) return;
  for (const listener of previewInstallProgressListeners) {
    listener(event);
  }
}

// Installs an optional test interceptor for preview install plan inspection (non-Tauri tests only).
export function setPreviewInstallPlanHandler(
  handler:
    | ((params: {
        driver: string;
        instanceId?: string | null;
      }) => Promise<InstallPlan>)
    | null,
): void {
  if (isTauri()) return;
  previewInstallPlanOverride = handler;
}

// Installs an optional test interceptor for per-instance provider probing in non-Tauri unit tests.
export function setPreviewProbeInstanceHandler(
  handler: ((instanceId: string) => Promise<ProviderStatus>) | null,
): void {
  if (isTauri()) return;
  previewProbeInstanceOverride = handler;
}

// Installs optional test interceptors for preview installer start/upgrade/cancel/status commands.
export function setPreviewInstallerHandlers(
  handlers: {
    startInstall?: (params: {
      driver: string;
      instanceId?: string | null;
    }) => Promise<InstallTaskHandle>;
    startUpgrade?: (params: {
      driver: string;
      instanceId?: string | null;
    }) => Promise<InstallTaskHandle>;
    cancelInstall?: (taskId: string) => Promise<boolean>;
    getStatus?: () => Promise<InstallerSnapshot>;
  } | null,
): void {
  if (isTauri()) return;
  previewInstallerHandlers = handlers;
}

// Installs optional test interceptors for Antigravity auth and model-refresh commands (non-Tauri tests only).
export function setPreviewAntigravityAuthHandlers(
  handlers: {
    startLogin?: (instanceId: string) => Promise<AntigravityLoginStartResult>;
    cancelLogin?: (instanceId: string) => Promise<boolean>;
    logout?: (instanceId: string) => Promise<ProviderAuthStatus>;
    refreshModels?: (params: {
      instanceId: string;
      workspacePath: string;
    }) => Promise<ProviderCatalogSnapshot>;
  } | null,
): void {
  if (isTauri()) return;
  previewAntigravityAuthHandlers = handlers;
}

// Emits a synthetic Antigravity auth lifecycle event to registered preview listeners in tests.
export function emitPreviewAntigravityAuthEvent(
  event: AntigravityAuthEvent,
): void {
  if (isTauri()) return;
  for (const listener of previewAntigravityAuthListeners) {
    listener(event);
  }
}

// Emits a synthetic external credential change event (e.g. Codex auth.json) to preview listeners in tests.
export function emitPreviewProviderAuthChangedEvent(
  event: ProviderAuthChangedEvent,
): void {
  if (isTauri()) return;
  for (const listener of previewProviderAuthChangedListeners) {
    listener(event);
  }
}

// Resets synthetic preview installer state between unit tests.
export function resetPreviewInstallerState(): void {
  if (isTauri()) return;
  previewInstallPlanOverride = null;
  previewInstallerHandlers = null;
  previewAntigravityAuthHandlers = null;
  previewInstallSnapshot = {
    active: null,
    queued: [],
    recent: null,
    logLines: [],
    logTruncated: false,
  };
}

// Resets preview desktop settings back to default built-in instances between unit tests.
export function resetPreviewSettings(): void {
  if (isTauri()) return;
  previewSettings = null;
  previewProbeInstanceOverride = null;
  previewPickTerminalShellOverride = null;
  previewUpdateSettingsOverride = null;
  previewWriteWorkspaceFileOverride = null;
  previewExitPromptListeners.clear();
  previewExitSettlingListeners.clear();
  resetPreviewDiagnosticBundleHandlers();
}

// Applies a three-state SecretFieldPatch to an opaque preview secret reference without storing plaintext.
function resolvePreviewSecretRef(
  existingRef: string | null,
  patch: SecretFieldPatch | null | undefined,
  scopeTag: string,
): string | null {
  if (!patch || patch.action === "keep") return existingRef;
  if (patch.action === "clear") return null;
  return patch.value.trim().length > 0
    ? `sec_preview_${scopeTag}_${crypto.randomUUID().slice(0, 6)}`
    : null;
}

// Applies driver-level secret patches onto Antigravity or OpenCode configs without echoing plaintext.
function applyPreviewDriverSecretPatches(
  config: ProviderDriverConfig,
  existingConfig: ProviderDriverConfig | null,
  apiKey: SecretFieldPatch | null | undefined,
  serverPassword: SecretFieldPatch | null | undefined,
  instanceId: string,
): ProviderDriverConfig {
  if (config.driver === "antigravity") {
    const prevRef =
      existingConfig?.driver === "antigravity"
        ? existingConfig.apiKeySecretRef
        : config.apiKeySecretRef;
    return {
      ...config,
      apiKeySecretRef: resolvePreviewSecretRef(
        prevRef,
        apiKey,
        `${instanceId}_apikey`,
      ),
    };
  }
  if (config.driver === "opencode") {
    const prevRef =
      existingConfig?.driver === "opencode"
        ? existingConfig.serverPasswordSecretRef
        : config.serverPasswordSecretRef;
    return {
      ...config,
      serverPasswordSecretRef: resolvePreviewSecretRef(
        prevRef,
        serverPassword,
        `${instanceId}_password`,
      ),
    };
  }
  return config;
}

// Compiles preview ProviderEnvVarPatch rows into secret-free persisted ProviderEnvVarEntry items.
function applyPreviewEnvPatches(
  patches: readonly ProviderEnvVarPatch[],
  existing: readonly ProviderEnvVarEntry[],
  instanceId: string,
): ProviderEnvVarEntry[] {
  const prevByName = new Map(existing.map((entry) => [entry.name, entry]));
  return patches
    .filter((entry) => entry.name.trim().length > 0)
    .map((entry) => {
      const name = entry.name.trim();
      if (!entry.sensitive) {
        return {
          name,
          sensitive: false,
          value: entry.value ?? "",
          secretRef: null,
        };
      }
      const prev = prevByName.get(name);
      const nextRef = resolvePreviewSecretRef(
        prev?.secretRef ?? null,
        entry.secret,
        `${instanceId}_env_${name}`,
      );
      return {
        name,
        sensitive: true,
        value: null,
        secretRef: nextRef,
      };
    });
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
  listProviders: async () => previewListProviders(),
  probeProvider: async () => ({
    status: "unavailable",
    reason: BROWSER_PREVIEW_UNAVAILABLE_REASON,
  }),
  probeProviderInstance: async (instanceId) =>
    previewProbeInstanceOverride
      ? previewProbeInstanceOverride(instanceId)
      : {
          status: "unavailable",
          reason: BROWSER_PREVIEW_UNAVAILABLE_REASON,
        },
  listProviderCatalog: async (params) => previewListProviderCatalog(params),
  listInstanceCatalog: async (params) => {
    const instance =
      currentPreviewSettings().providerInstances[params.instanceId];
    return previewListProviderCatalog({
      settings: {
        provider: instance?.driver ?? params.instanceId,
        instanceId: params.instanceId,
        executablePath: getInstanceExecutablePath(instance),
        serverUrl:
          instance?.config.driver === "opencode"
            ? instance.config.serverUrl
            : null,
        driverConfig: instance?.config ?? null,
      },
      workspacePath: params.workspacePath,
      forceRefresh: params.forceRefresh,
    });
  },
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
  listWorkspaceDirectory: async (params) =>
    previewListWorkspaceDirectory(params),
  readWorkspaceFilePreview: async (params) =>
    previewReadWorkspaceFilePreview(params),
  writeWorkspaceFile: async (request) =>
    previewWriteWorkspaceFileOverride
      ? previewWriteWorkspaceFileOverride(request)
      : previewWriteWorkspaceFile(request),
  watchWorkspaceDirectories: async (params) => {
    previewWatchWorkspaceDirectories(params);
  },
  onWorkspaceDirectoriesChanged: async (onEvent) =>
    previewOnWorkspaceDirectoriesChanged(onEvent),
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
  stageAttachment: async (params) =>
    previewStageAttachmentOverride
      ? previewStageAttachmentOverride(params)
      : previewStageAttachment(params),
  cancelStagedAttachment: async (attachmentId) => {
    previewCancelStagedAttachment(attachmentId);
  },
  getAttachmentPreview: async (params) => previewGetAttachmentPreview(params),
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
  getGitStatus: async (workspaceId) => previewGetGitStatus(workspaceId),
  getGitDiff: async (params) => previewGetGitDiff(params),
  stageGitFiles: async (params) => previewStageGitFiles(params),
  unstageGitFiles: async (params) => previewUnstageGitFiles(params),
  commitGitChanges: async (request) => previewCommitGitChanges(request),
  listGitBranches: async (workspaceId) => previewListGitBranches(workspaceId),
  switchGitBranch: async (params) => previewSwitchGitBranch(params),
  createGitBranch: async (params) => previewCreateGitBranch(params),
  watchWorkspaceGit: async (workspaceId) => {
    previewWatchWorkspaceGit(workspaceId);
  },
  onGitChanged: async (onEvent) => previewOnGitChanged(onEvent),
  createTerminal: async (input) =>
    previewCreateTerminal(input, currentPreviewSettings().terminalShell),
  listTerminals: async (workspaceId) => previewListTerminals(workspaceId),
  attachTerminal: async (terminalId, onEvent) =>
    previewAttachTerminal(terminalId, onEvent),
  writeTerminal: async (params) => {
    previewWriteTerminal(params);
  },
  resizeTerminal: async (params) => previewResizeTerminal(params),
  stopTerminal: async (terminalId) => previewStopTerminal(terminalId),
  restartTerminal: async (terminalId) =>
    previewRestartTerminal(terminalId, currentPreviewSettings().terminalShell),
  clearTerminal: async (terminalId) => {
    previewClearTerminal(terminalId);
  },
  closeTerminal: async (terminalId) => {
    previewCloseTerminal(terminalId);
  },
};

/** Browser-preview adapter implementing `ShellTransport` outside Tauri. */
export const previewShellAdapter: ShellTransport = {
  getDesktopSettings: async () => currentPreviewSettings(),
  updateDesktopSettings: async (patch) => {
    if (previewUpdateSettingsOverride) {
      return previewUpdateSettingsOverride(patch);
    }
    previewSettings = applySettingsPatch(currentPreviewSettings(), patch);
    return previewSettings;
  },
  getTerminalShellInfo: async () =>
    previewGetTerminalShellInfo(currentPreviewSettings().terminalShell),
  pickTerminalShell: async () =>
    previewPickTerminalShellOverride
      ? previewPickTerminalShellOverride()
      : null,
  listProviderInstances: async () =>
    Object.values(currentPreviewSettings().providerInstances),
  createProviderInstance: async (input) => {
    const current = currentPreviewSettings();
    if (Object.keys(current.providerInstances).length >= 64) {
      throw new Error("Provider 实例数量已达上限（最多 64 个）");
    }
    const id =
      input.id?.trim() || `${input.driver}-${crypto.randomUUID().slice(0, 8)}`;
    const created: ProviderInstanceConfig = {
      id,
      driver: input.driver,
      displayName: input.displayName.trim(),
      accentColor: input.accentColor ?? null,
      enabled: input.enabled,
      builtinDefault: false,
      environment: applyPreviewEnvPatches(input.environment, [], id),
      config: applyPreviewDriverSecretPatches(
        input.config,
        null,
        input.apiKey,
        input.serverPassword,
        id,
      ),
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
    };
    previewSettings = {
      ...current,
      providerInstances: {
        ...current.providerInstances,
        [id]: created,
      },
    };
    return created;
  },
  updateProviderInstance: async (input) => {
    const current = currentPreviewSettings();
    const existing = current.providerInstances[input.id];
    if (!existing) {
      throw new Error(`找不到 Provider 实例：${input.id}`);
    }
    const nextConfig = applyPreviewDriverSecretPatches(
      input.config !== undefined && input.config !== null
        ? input.config
        : existing.config,
      existing.config,
      input.apiKey,
      input.serverPassword,
      existing.id,
    );
    const updated: ProviderInstanceConfig = {
      ...existing,
      displayName:
        input.displayName !== undefined && input.displayName !== null
          ? input.displayName.trim()
          : existing.displayName,
      accentColor:
        input.accentColor !== undefined
          ? input.accentColor
          : existing.accentColor,
      enabled:
        input.enabled !== undefined && input.enabled !== null
          ? input.enabled
          : existing.enabled,
      environment:
        input.environment !== undefined && input.environment !== null
          ? applyPreviewEnvPatches(
              input.environment,
              existing.environment,
              existing.id,
            )
          : existing.environment,
      config: nextConfig,
    };
    previewSettings = {
      ...current,
      providerInstances: {
        ...current.providerInstances,
        [updated.id]: updated,
      },
    };
    return updated;
  },
  deleteProviderInstance: async (instanceId) => {
    const current = currentPreviewSettings();
    const existing = current.providerInstances[instanceId];
    if (!existing) return;
    if (existing.builtinDefault) {
      throw new Error("内置默认 Provider 实例不可删除，可将其禁用");
    }
    const next = { ...current.providerInstances };
    delete next[instanceId];
    previewSettings = {
      ...current,
      providerInstances: next,
      defaultProviderInstanceId:
        current.defaultProviderInstanceId === instanceId
          ? null
          : current.defaultProviderInstanceId,
    };
  },
  setDefaultProviderInstance: async (instanceId) => {
    const current = currentPreviewSettings();
    const normalized = instanceId?.trim() || null;
    if (normalized && !current.providerInstances[normalized]) {
      throw new Error(`找不到 Provider 实例：${normalized}`);
    }
    previewSettings = {
      ...current,
      defaultProviderInstanceId: normalized,
    };
    return previewSettings;
  },
  startAntigravityLogin: async (instanceId) =>
    previewAntigravityAuthHandlers?.startLogin
      ? previewAntigravityAuthHandlers.startLogin(instanceId)
      : { instanceId, started: false },
  cancelAntigravityLogin: async (instanceId) =>
    previewAntigravityAuthHandlers?.cancelLogin
      ? previewAntigravityAuthHandlers.cancelLogin(instanceId)
      : false,
  logoutAntigravity: async (instanceId) =>
    previewAntigravityAuthHandlers?.logout
      ? previewAntigravityAuthHandlers.logout(instanceId)
      : { status: "unauthenticated", detail: null },
  refreshAntigravityModels: async (params) =>
    previewAntigravityAuthHandlers?.refreshModels
      ? previewAntigravityAuthHandlers.refreshModels(params)
      : {
          models: [],
          slashCommands: [],
          fetchedAt: null,
          stale: false,
          error: null,
        },
  subscribeAntigravityAuthEvents: async (onEvent) => {
    previewAntigravityAuthListeners.add(onEvent);
    return () => {
      previewAntigravityAuthListeners.delete(onEvent);
    };
  },
  subscribeProviderAuthChanged: async (onEvent) => {
    previewProviderAuthChangedListeners.add(onEvent);
    return () => {
      previewProviderAuthChangedListeners.delete(onEvent);
    };
  },
  inspectProviderInstallPlan: async (params) => {
    if (previewInstallPlanOverride) {
      return previewInstallPlanOverride(params);
    }
    return {
      driver: params.driver,
      instanceId: params.instanceId ?? null,
      installed: false,
      binaryPath: null,
      resolvedPath: null,
      source: "not_installed",
      recommendedAction: "install",
      installChannelLabel:
        params.driver === "pi" ? "npm global" : "Official Installer",
      manualGuidance: null,
    };
  },
  startProviderInstall: async (params): Promise<InstallTaskHandle> => {
    if (previewInstallerHandlers?.startInstall) {
      return previewInstallerHandlers.startInstall(params);
    }
    const taskId = crypto.randomUUID();
    const now = Date.now();
    const summary = {
      taskId,
      driver: params.driver,
      instanceId: params.instanceId ?? null,
      action: "install" as const,
      stage: "failed" as const,
      lastMessage: BROWSER_PREVIEW_UNAVAILABLE_REASON,
      error: BROWSER_PREVIEW_UNAVAILABLE_REASON,
      manualFallback: null,
      startedAtMs: now,
      updatedAtMs: now,
    };
    previewInstallSnapshot = {
      ...previewInstallSnapshot,
      recent: summary,
      logLines: [BROWSER_PREVIEW_UNAVAILABLE_REASON],
      logTruncated: false,
    };
    emitPreviewInstallProgressEvent({
      taskId,
      driver: params.driver,
      instanceId: params.instanceId ?? null,
      action: "install",
      stage: "failed",
      message: BROWSER_PREVIEW_UNAVAILABLE_REASON,
      error: BROWSER_PREVIEW_UNAVAILABLE_REASON,
      manualFallback: null,
      refreshedStatus: null,
      timestampMs: now,
    });
    return {
      taskId,
      driver: params.driver,
      instanceId: params.instanceId ?? null,
      action: "install",
      stage: "running",
      queuePosition: 0,
    };
  },
  startProviderUpgrade: async (params): Promise<InstallTaskHandle> => {
    if (previewInstallerHandlers?.startUpgrade) {
      return previewInstallerHandlers.startUpgrade(params);
    }
    const taskId = crypto.randomUUID();
    const now = Date.now();
    const summary = {
      taskId,
      driver: params.driver,
      instanceId: params.instanceId ?? null,
      action: "upgrade" as const,
      stage: "failed" as const,
      lastMessage: BROWSER_PREVIEW_UNAVAILABLE_REASON,
      error: BROWSER_PREVIEW_UNAVAILABLE_REASON,
      manualFallback: null,
      startedAtMs: now,
      updatedAtMs: now,
    };
    previewInstallSnapshot = {
      ...previewInstallSnapshot,
      recent: summary,
      logLines: [BROWSER_PREVIEW_UNAVAILABLE_REASON],
      logTruncated: false,
    };
    emitPreviewInstallProgressEvent({
      taskId,
      driver: params.driver,
      instanceId: params.instanceId ?? null,
      action: "upgrade",
      stage: "failed",
      message: BROWSER_PREVIEW_UNAVAILABLE_REASON,
      error: BROWSER_PREVIEW_UNAVAILABLE_REASON,
      manualFallback: null,
      refreshedStatus: null,
      timestampMs: now,
    });
    return {
      taskId,
      driver: params.driver,
      instanceId: params.instanceId ?? null,
      action: "upgrade",
      stage: "running",
      queuePosition: 0,
    };
  },
  cancelProviderInstall: async (taskId) =>
    previewInstallerHandlers?.cancelInstall
      ? previewInstallerHandlers.cancelInstall(taskId)
      : false,
  getProviderInstallStatus: async () =>
    previewInstallerHandlers?.getStatus
      ? previewInstallerHandlers.getStatus()
      : previewInstallSnapshot,
  subscribeProviderInstallProgress: async (onEvent) => {
    previewInstallProgressListeners.add(onEvent);
    return () => {
      previewInstallProgressListeners.delete(onEvent);
    };
  },
  pickProviderExecutable: async () => null,
  pickWorkspaceDirectory: async () => null,
  pickAttachments: async () =>
    previewPickAttachmentsOverride ? previewPickAttachmentsOverride() : [],
  subscribeDragDrop: async (onEvent) => {
    previewDragDropListeners.add(onEvent);
    return () => {
      previewDragDropListeners.delete(onEvent);
    };
  },
  openProviderDocs: async () => {},
  openExternalUrl: async (validatedUrl) => {
    window.open(validatedUrl, "_blank", "noopener,noreferrer");
  },
  openWorkspacePath: async (params) => {
    if (previewWorkspacePathHandlers?.openPath) {
      await previewWorkspacePathHandlers.openPath(params);
    }
  },
  revealWorkspacePath: async (params) => {
    if (previewWorkspacePathHandlers?.revealPath) {
      await previewWorkspacePathHandlers.revealPath(params);
    }
  },
  getHostInfo: async () => ({
    version: "0.1.0",
    platform: detectBrowserPlatform(),
    logDir: null,
  }),
  openLocalLogDir: async () => {},
  previewDiagnosticBundle: async () =>
    runPreviewDiagnosticBundlePreview(detectBrowserPlatform()),
  exportDiagnosticBundle: async () => runPreviewDiagnosticBundleExport(),
  getUpdateState: async () => runPreviewGetUpdateState(),
  checkForUpdates: async () => runPreviewCheckForUpdates(),
  downloadUpdate: async () => runPreviewDownloadUpdate(),
  installUpdateAndRestart: async (options) => {
    const outcome = await runPreviewInstallUpdateAndRestart(options);
    if (!options?.confirmed && previewStore.unsavedBuffers.length > 0) {
      const synced = previewStore.unsavedBuffers.map((item) => ({ ...item }));
      if (outcome.kind === "needs_confirmation") {
        const mergedUnsaved =
          outcome.summary.unsavedFiles.length > 0
            ? outcome.summary.unsavedFiles
            : synced;
        return {
          ...outcome,
          unsavedFiles: mergedUnsaved.length,
          summary: {
            ...outcome.summary,
            unsavedFiles: mergedUnsaved,
          },
        };
      }
      if (outcome.kind === "failed") {
        return {
          kind: "needs_confirmation",
          activeTurns: 0,
          pendingApprovals: 0,
          unsavedFiles: synced.length,
          summary: {
            shuttingDown: false,
            activeTurns: [],
            pendingInteractions: [],
            unsavedFiles: synced,
          },
        };
      }
    }
    return outcome;
  },
  subscribeUpdateState: async (onState) => subscribePreviewUpdateState(onState),
  minimizeWindow: async () => {},
  toggleMaximizeWindow: async () => false,
  closeWindow: async () => {},
  subscribeWindowMaximized: async () => () => {},
  subscribeMenuActions: async () => () => {},
  getStartupRecovery: async () => [],
  requestAppExit: async () => {
    if (previewStore.unsavedBuffers.length > 0) {
      const summary: RuntimeExitSummary = {
        shuttingDown: false,
        activeTurns: [],
        pendingInteractions: [],
        unsavedFiles: previewStore.unsavedBuffers.map((item) => ({ ...item })),
      };
      for (const listener of previewExitPromptListeners) {
        listener(summary);
      }
    }
  },
  cancelAppExit: async () => {},
  confirmAppExit: async () => {
    for (const listener of previewExitSettlingListeners) {
      listener();
    }
  },
  syncUnsavedBuffers: async (files) => {
    const seen = new Set<string>();
    const bounded: UnsavedFileBufferSummary[] = [];
    for (const item of files) {
      const cleanPath = item.relativePath.trim().replace(/\\/g, "/");
      if (!cleanPath) continue;
      const dedupeKey = `${item.workspaceId}:${cleanPath}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      bounded.push({
        workspaceId: item.workspaceId,
        workspaceName: item.workspaceName?.trim() || null,
        relativePath: cleanPath,
        hasConflict: Boolean(item.hasConflict),
        missingOnDisk: Boolean(item.missingOnDisk),
      });
      if (bounded.length >= MAX_UNSAVED_EXIT_BUFFERS) break;
    }
    previewStore.unsavedBuffers = bounded;
  },
  subscribeExitPrompt: async (onPrompt) => {
    previewExitPromptListeners.add(onPrompt);
    return () => {
      previewExitPromptListeners.delete(onPrompt);
    };
  },
  subscribeExitSettling: async (onSettling) => {
    previewExitSettlingListeners.add(onSettling);
    return () => {
      previewExitSettlingListeners.delete(onSettling);
    };
  },
};
