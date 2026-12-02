/**
 * Pure desktop settings model and optimistic patch helpers.
 * Mirrors `core/provider-api` default built-in provider instances and
 * `apps/desktop/src-tauri/src/commands/shell.rs` settings patching rules without touching any desktop host transport.
 */
import {
  CURRENT_SETTINGS_VERSION,
  type DesktopSettings,
  type DesktopSettingsPatch,
  MAX_PREVIOUS_WORKTREE_DIRS,
  type ProviderDriverConfig,
  type ProviderInstanceConfig,
} from "@pamu/contracts";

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
  worktreesDirectory: null,
  previousWorktreesDirectories: [],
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

// Normalizes a managed worktree root path into a slash-normalized deduplication key.
function normalizeWorktreeRootKey(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

// Applies a DesktopSettingsPatch consistently with apps/desktop/src-tauri/src/commands/shell.rs for optimistic UI updates.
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
  let worktreesDirectory = current.worktreesDirectory;
  let previousWorktreesDirectories = [...current.previousWorktreesDirectories];
  if (patch.worktreesDirectory !== undefined) {
    const nextDir =
      patch.worktreesDirectory !== null
        ? normalizePathInput(patch.worktreesDirectory)
        : null;
    const prevDir = current.worktreesDirectory;
    const changed =
      prevDir !== null && nextDir !== null
        ? normalizeWorktreeRootKey(prevDir) !==
          normalizeWorktreeRootKey(nextDir)
        : prevDir !== nextDir;
    if (changed && prevDir !== null) {
      const prevKey = normalizeWorktreeRootKey(prevDir);
      previousWorktreesDirectories = previousWorktreesDirectories.filter(
        (entry) => normalizeWorktreeRootKey(entry) !== prevKey,
      );
      previousWorktreesDirectories.push(prevDir);
    }
    if (nextDir !== null) {
      const nextKey = normalizeWorktreeRootKey(nextDir);
      previousWorktreesDirectories = previousWorktreesDirectories.filter(
        (entry) => normalizeWorktreeRootKey(entry) !== nextKey,
      );
    }
    if (previousWorktreesDirectories.length > MAX_PREVIOUS_WORKTREE_DIRS) {
      previousWorktreesDirectories = previousWorktreesDirectories.slice(
        previousWorktreesDirectories.length - MAX_PREVIOUS_WORKTREE_DIRS,
      );
    }
    worktreesDirectory = nextDir;
  }
  return {
    ...current,
    theme: patch.theme ?? current.theme,
    language: patch.language ?? current.language,
    defaultProviderInstanceId:
      patch.defaultProviderInstanceId !== undefined
        ? patch.defaultProviderInstanceId.trim() || null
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
    worktreesDirectory,
    previousWorktreesDirectories,
    providerInstances,
  };
}
