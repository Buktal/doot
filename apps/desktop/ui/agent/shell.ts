/**
 * Desktop shell command entry destructured from the single desktop backend entry.
 * Pure pass-through host commands are bound directly from `desktopTransport` without repeating
 * signatures; this module retains only client-side URL protocol validation and pure settings helpers.
 */
import {
  CURRENT_SETTINGS_VERSION,
  type DesktopSettings,
  type DesktopSettingsPatch,
  type ProviderDriverConfig,
  type ProviderInstanceConfig,
} from "@pamu/contracts";
import { classifyExternalUrl } from "@/lib/externalUrl";
import { desktopTransport, isDesktopHost } from "./desktop";
import {
  isDesktopUpdateState,
  isProviderAuthChangedEvent,
  isRuntimeExitSummary,
} from "./eventGuards";
import type { WindowDragDropEvent } from "./transport";

export type { WindowDragDropEvent };
export {
  isDesktopHost,
  isDesktopUpdateState,
  isProviderAuthChangedEvent,
  isRuntimeExitSummary,
};

// Builds the 5 default built-in provider instances mirroring core/provider-api::default_builtin_instances (never seeds `acp`).
export function createDefaultBuiltinInstances(): Record<
  string,
  ProviderInstanceConfig
> {
  return {
    claude: {
      id: "claude",
      driver: "claude",
      displayName: "Claude Code",
      accentColor: "orange",
      enabled: true,
      builtinDefault: true,
      environment: [],
      config: {
        driver: "claude",
        binaryPath: null,
        homePath: null,
        customModels: [],
      },
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
    },
    codex: {
      id: "codex",
      driver: "codex",
      displayName: "Codex",
      accentColor: "emerald",
      enabled: true,
      builtinDefault: true,
      environment: [],
      config: {
        driver: "codex",
        binaryPath: null,
        homePath: null,
        shadowHomePath: null,
        customModels: [],
      },
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
    },
    antigravity: {
      id: "antigravity",
      driver: "antigravity",
      displayName: "Google Antigravity",
      accentColor: "blue",
      enabled: true,
      builtinDefault: true,
      environment: [],
      config: {
        driver: "antigravity",
        binaryPath: null,
        authMethod: "oauth-personal",
        apiKeySecretRef: null,
        gcpProject: null,
        gcpLocation: null,
        customModels: [],
      },
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
    },
    opencode: {
      id: "opencode",
      driver: "opencode",
      displayName: "OpenCode",
      accentColor: "violet",
      enabled: true,
      builtinDefault: true,
      environment: [],
      config: {
        driver: "opencode",
        binaryPath: null,
        serverUrl: null,
        serverPasswordSecretRef: null,
        customModels: [],
      },
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
    },
    pi: {
      id: "pi",
      driver: "pi",
      displayName: "Pi",
      accentColor: "cyan",
      enabled: true,
      builtinDefault: true,
      environment: [],
      config: {
        driver: "pi",
        binaryPath: null,
        launchArgs: null,
        customModels: [],
      },
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
    },
  };
}

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  version: CURRENT_SETTINGS_VERSION,
  theme: "system",
  language: "system",
  window: null,
  providerInstances: createDefaultBuiltinInstances(),
  defaultProviderInstanceId: null,
  onboardingDismissed: false,
  terminalShell: null,
  autoCheckUpdates: true,
};

// Extracts the configured executable or command path from a typed driver config block.
export function getInstanceExecutablePath(
  instance: ProviderInstanceConfig | undefined,
): string | null {
  if (!instance) return null;
  if (instance.config.driver === "acp") {
    return instance.config.commandPath;
  }
  return instance.config.binaryPath;
}

// Returns a shallow-cloned driver config with its executable or command path replaced.
function withDriverExecutablePath(
  config: ProviderDriverConfig,
  path: string | null,
): ProviderDriverConfig {
  if (config.driver === "acp") {
    return { ...config, commandPath: path };
  }
  return { ...config, binaryPath: path };
}

// Trims whitespace and one outer pair of matching quotes from a user-entered path.
export function normalizePathInput(raw: string): string | null {
  const trimmed = raw.trim();
  const unquoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  return unquoted.length > 0 ? unquoted : null;
}

// Applies a DesktopSettingsPatch consistently with shell_ipc.rs for optimistic UI updates.
export function applySettingsPatch(
  current: DesktopSettings,
  patch: DesktopSettingsPatch,
): DesktopSettings {
  const providerInstances: Record<string, ProviderInstanceConfig> = {
    ...current.providerInstances,
  };
  if (patch.providerPath) {
    const key = patch.providerPath.provider.trim();
    const existing = providerInstances[key];
    if (existing) {
      const cleaned = patch.providerPath.executablePath
        ? normalizePathInput(patch.providerPath.executablePath)
        : null;
      providerInstances[key] = {
        ...existing,
        config: withDriverExecutablePath(existing.config, cleaned),
      };
    }
  }
  if (patch.providerDefaults) {
    const key = patch.providerDefaults.provider.trim();
    const existing = key ? providerInstances[key] : undefined;
    if (existing) {
      providerInstances[key] = {
        ...existing,
        ...(patch.providerDefaults.lastPermissionMode !== undefined
          ? { lastPermissionMode: patch.providerDefaults.lastPermissionMode }
          : {}),
        ...(patch.providerDefaults.clearModelId
          ? { lastModelId: null }
          : patch.providerDefaults.lastModelId !== undefined
            ? {
                lastModelId: patch.providerDefaults.lastModelId?.trim() || null,
              }
            : {}),
        ...(patch.providerDefaults.clearReasoningEffort
          ? { lastReasoningEffort: null }
          : patch.providerDefaults.lastReasoningEffort !== undefined
            ? {
                lastReasoningEffort:
                  patch.providerDefaults.lastReasoningEffort?.trim() || null,
              }
            : {}),
      };
    }
  }
  const nextDefaultRaw =
    patch.defaultProviderInstanceId !== undefined
      ? patch.defaultProviderInstanceId
      : patch.defaultProvider;
  return {
    ...current,
    theme: patch.theme ?? current.theme,
    language: patch.language ?? current.language,
    defaultProviderInstanceId:
      nextDefaultRaw !== undefined
        ? nextDefaultRaw.trim() || null
        : current.defaultProviderInstanceId,
    onboardingDismissed:
      patch.onboardingDismissed ?? current.onboardingDismissed,
    terminalShell:
      patch.terminalShell !== undefined
        ? patch.terminalShell !== null
          ? normalizePathInput(patch.terminalShell)
          : null
        : current.terminalShell,
    autoCheckUpdates: patch.autoCheckUpdates ?? current.autoCheckUpdates,
    providerInstances,
  };
}

export const {
  getDesktopSettings,
  updateDesktopSettings,
  getTerminalShellInfo,
  pickTerminalShell,
  listProviderInstances,
  createProviderInstance,
  updateProviderInstance,
  deleteProviderInstance,
  setDefaultProviderInstance,
  subscribeProviderAuthChanged,
  pickProviderExecutable,
  pickWorkspaceDirectory,
  pickAttachments,
  subscribeDragDrop,
  openProviderDocs,
  openWorkspacePath,
  revealWorkspacePath,
  getHostInfo,
  openLocalLogDir,
  previewDiagnosticBundle,
  exportDiagnosticBundle,
  getUpdateState,
  checkForUpdates,
  downloadUpdate,
  installUpdateAndRestart,
  subscribeUpdateState,
  minimizeWindow,
  toggleMaximizeWindow,
  closeWindow,
  subscribeWindowMaximized,
  subscribeMenuActions,
  getStartupRecovery,
  requestAppExit,
  cancelAppExit,
  confirmAppExit,
  syncUnsavedBuffers,
  subscribeExitPrompt,
  subscribeExitSettling,
} = desktopTransport;

// Opens a validated http:, https:, or mailto: external URL via the desktop host opener.
export function openExternalUrl(url: string): Promise<void> {
  const classified = classifyExternalUrl(url);
  if (classified.kind !== "allowed") {
    return Promise.reject(new Error("Unsupported external URL protocol"));
  }
  return desktopTransport.openExternalUrl(classified.url);
}

export {
  cancelProviderInstall,
  getProviderInstallStatus,
  inspectProviderInstallPlan,
  isManualUpdateGuidance,
  isProviderInstallProgressEvent,
  isTerminalInstallStage,
  startProviderInstall,
  startProviderUpgrade,
  subscribeProviderInstallProgress,
} from "./installer";
