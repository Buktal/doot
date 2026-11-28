/**
 * Desktop shell facade: settings, host diagnostics info, native pickers, window controls, menu events, and exit/recovery lifecycle.
 * Mirrors Rust host contracts in `apps/desktop/src-tauri/src/{settings,shell_ipc,exit,codex_auth_watcher}.rs` and `core/provider-api/src/instances/`.
 * Delegates host calls across the `ShellTransport` seam to either the Tauri desktop adapter or browser-preview adapter.
 */
import { isTauri } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { classifyExternalUrl } from "@/lib/externalUrl";
import { previewShellAdapter } from "./preview";
import { UPDATER_STATE_EVENT } from "./runtimeConstants";
import { tauriShellAdapter } from "./tauri/shellAdapter";
import type { ShellTransport } from "./transport";
import type {
  ActiveTurnSummary,
  CreateProviderInstanceInput,
  DesktopUpdateDownloadProgress,
  DesktopUpdateErrorContext,
  DesktopUpdateInstallOutcome,
  DesktopUpdatePackagingKind,
  DesktopUpdateState,
  DesktopUpdateStatus,
  PendingInteractionKind,
  PendingInteractionSummary,
  PermissionMode,
  ProviderDriverConfig,
  ProviderInstanceConfig,
  ReconciledTurn,
  RuntimeExitSummary,
  TerminalShellInfo,
  TurnStatus,
  UnsavedFileBufferSummary,
  UpdateProviderInstanceInput,
} from "./types";

export type ThemePreference = "system" | "light" | "dark";
export type LanguagePreference = "system" | "zh-cn" | "en-us";
export type HostPlatform = "windows" | "macos" | "linux";
export type MenuAction = "open-settings" | "open-about" | "toggle-sidebar";

/** Event channel emitted when an external provider credential file (e.g. Codex `auth.json`) changes. */
export const PROVIDER_AUTH_CHANGED_EVENT = "doot://provider-auth-changed";

export { UPDATER_STATE_EVENT };

export interface ProviderAuthChangedEvent {
  instanceId: string;
  driver: string;
}

// Runtime type guard validating incoming `doot://provider-auth-changed` payloads.
export function isProviderAuthChangedEvent(
  value: unknown,
): value is ProviderAuthChangedEvent {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.instanceId === "string" && typeof record.driver === "string"
  );
}

export type WindowDragDropEvent =
  | {
      type: "enter" | "over" | "drop";
      paths: string[];
      position: { x: number; y: number };
    }
  | { type: "leave" };

export interface WindowState {
  width: number;
  height: number;
  x: number;
  y: number;
  maximized: boolean;
}

export interface ProviderPathPatch {
  provider: string;
  executablePath: string | null;
}

export interface ProviderDefaultsPatch {
  provider: string;
  lastPermissionMode?: PermissionMode | null;
  lastModelId?: string | null;
  lastReasoningEffort?: string | null;
  clearModelId?: boolean;
  clearReasoningEffort?: boolean;
}

export interface DesktopSettings {
  version: number;
  theme: ThemePreference;
  language: LanguagePreference;
  window: WindowState | null;
  providerInstances: Record<string, ProviderInstanceConfig>;
  defaultProviderInstanceId: string | null;
  onboardingDismissed: boolean;
  terminalShell: string | null;
  autoCheckUpdates: boolean;
}

export interface DesktopSettingsPatch {
  theme?: ThemePreference;
  language?: LanguagePreference;
  providerPath?: ProviderPathPatch;
  providerDefaults?: ProviderDefaultsPatch;
  defaultProvider?: string;
  defaultProviderInstanceId?: string;
  onboardingDismissed?: boolean;
  terminalShell?: string | null;
  autoCheckUpdates?: boolean;
}

export interface HostInfo {
  version: string;
  platform: HostPlatform;
  logDir: string | null;
}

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
  version: 4,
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

// Applies a DesktopSettingsPatch consistently with shell_ipc.rs for optimistic updates and preview mode.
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

// Validates a TurnStatus union string delivered across the host event seam.
function isTurnStatus(value: unknown): value is TurnStatus {
  return (
    value === "queued" ||
    value === "starting" ||
    value === "running" ||
    value === "stopping" ||
    value === "completed" ||
    value === "interrupted" ||
    value === "failed"
  );
}

// Validates a PendingInteractionKind union string delivered across the host event seam.
function isPendingInteractionKind(
  value: unknown,
): value is PendingInteractionKind {
  return value === "approval" || value === "question";
}

// Validates an ActiveTurnSummary item delivered across the host event seam.
function isActiveTurnSummary(value: unknown): value is ActiveTurnSummary {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.threadId === "string" &&
    (item.threadTitle === null || typeof item.threadTitle === "string") &&
    typeof item.provider === "string" &&
    typeof item.turnId === "string" &&
    isTurnStatus(item.status) &&
    typeof item.pendingRequests === "number"
  );
}

// Validates a PendingInteractionSummary item delivered across the host event seam.
function isPendingInteractionSummary(
  value: unknown,
): value is PendingInteractionSummary {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.threadId === "string" &&
    (item.threadTitle === null || typeof item.threadTitle === "string") &&
    typeof item.turnId === "string" &&
    typeof item.requestId === "string" &&
    isPendingInteractionKind(item.kind) &&
    typeof item.summary === "string"
  );
}

// Validates a DesktopUpdateStatus literal delivered across the updater event seam.
function isDesktopUpdateStatus(value: unknown): value is DesktopUpdateStatus {
  return (
    value === "disabled" ||
    value === "idle" ||
    value === "checking" ||
    value === "up-to-date" ||
    value === "available" ||
    value === "downloading" ||
    value === "downloaded" ||
    value === "preparing" ||
    value === "installing" ||
    value === "error"
  );
}

// Validates a DesktopUpdateErrorContext literal delivered across the updater event seam.
function isDesktopUpdateErrorContext(
  value: unknown,
): value is DesktopUpdateErrorContext {
  return (
    value === "check" ||
    value === "download" ||
    value === "verify" ||
    value === "install"
  );
}

// Validates a DesktopUpdatePackagingKind literal delivered across the updater event seam.
function isDesktopUpdatePackagingKind(
  value: unknown,
): value is DesktopUpdatePackagingKind {
  return (
    value === "nsis" ||
    value === "dmg" ||
    value === "appimage" ||
    value === "deb" ||
    value === "dev" ||
    value === "unknown"
  );
}

// Validates a DesktopUpdateDownloadProgress object delivered across the updater event seam.
function isDesktopUpdateDownloadProgress(
  value: unknown,
): value is DesktopUpdateDownloadProgress {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.downloadedBytes === "number" &&
    (record.totalBytes === null || typeof record.totalBytes === "number") &&
    (record.percent === null || typeof record.percent === "number")
  );
}

// Validates a DesktopUpdateState snapshot emitted over `doot://updater-state`.
export function isDesktopUpdateState(
  value: unknown,
): value is DesktopUpdateState {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const isNullableString = (field: unknown) =>
    field === null || typeof field === "string";
  return (
    isDesktopUpdateStatus(record.status) &&
    typeof record.currentVersion === "string" &&
    isNullableString(record.availableVersion) &&
    isNullableString(record.downloadedVersion) &&
    isNullableString(record.releaseNotes) &&
    isNullableString(record.releaseDate) &&
    isNullableString(record.downloadUrl) &&
    typeof record.inAppUpdateSupported === "boolean" &&
    isDesktopUpdatePackagingKind(record.packagingKind) &&
    isNullableString(record.checkedAt) &&
    (record.downloadProgress === null ||
      isDesktopUpdateDownloadProgress(record.downloadProgress)) &&
    isNullableString(record.message) &&
    (record.errorContext === null ||
      isDesktopUpdateErrorContext(record.errorContext)) &&
    isNullableString(record.errorId) &&
    typeof record.canRetry === "boolean" &&
    typeof record.endpointOverridden === "boolean"
  );
}

// Validates an UnsavedFileBufferSummary item delivered across the host exit barrier seam.
function isUnsavedFileBufferSummary(
  value: unknown,
): value is UnsavedFileBufferSummary {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.workspaceId === "string" &&
    (item.workspaceName === null || typeof item.workspaceName === "string") &&
    typeof item.relativePath === "string" &&
    typeof item.hasConflict === "boolean" &&
    typeof item.missingOnDisk === "boolean"
  );
}

// Validates a RuntimeExitSummary payload emitted by the desktop host exit coordinator.
export function isRuntimeExitSummary(
  value: unknown,
): value is RuntimeExitSummary {
  if (!value || typeof value !== "object") return false;
  const payload = value as Record<string, unknown>;
  return (
    typeof payload.shuttingDown === "boolean" &&
    Array.isArray(payload.activeTurns) &&
    payload.activeTurns.every(isActiveTurnSummary) &&
    Array.isArray(payload.pendingInteractions) &&
    payload.pendingInteractions.every(isPendingInteractionSummary) &&
    Array.isArray(payload.unsavedFiles) &&
    payload.unsavedFiles.every(isUnsavedFileBufferSummary)
  );
}

// Returns whether the UI is running inside the Tauri desktop WebView.
export function isDesktopHost(): boolean {
  return isTauri();
}

// Resolves the concrete ShellTransport adapter for the current host environment.
function resolveShellTransport(): ShellTransport {
  return isTauri() ? tauriShellAdapter : previewShellAdapter;
}

// Reads current persisted desktop settings from the host or browser fallback.
export function getDesktopSettings(): Promise<DesktopSettings> {
  return resolveShellTransport().getDesktopSettings();
}

// Persists a validated settings patch atomically via the desktop host.
export function updateDesktopSettings(
  patch: DesktopSettingsPatch,
): Promise<DesktopSettings> {
  return resolveShellTransport().updateDesktopSettings(patch);
}

// Queries resolved default terminal shell precedence info (DOOT_TERMINAL_SHELL > terminalShell > auto-detect).
export function getTerminalShellInfo(): Promise<TerminalShellInfo> {
  return resolveShellTransport().getTerminalShellInfo();
}

// Opens a native single-file dialog so the user can choose a custom terminal shell executable.
export function pickTerminalShell(): Promise<string | null> {
  return resolveShellTransport().pickTerminalShell();
}

// Lists all configured secret-free provider instances persisted by the desktop host.
export function listProviderInstances(): Promise<ProviderInstanceConfig[]> {
  return resolveShellTransport().listProviderInstances();
}

// Creates a new named provider instance, persisting sensitive fields exclusively in the host secret store.
export function createProviderInstance(
  input: CreateProviderInstanceInput,
): Promise<ProviderInstanceConfig> {
  return resolveShellTransport().createProviderInstance(input);
}

// Updates an existing provider instance with 3-state secret patch handling (keep/set/clear).
export function updateProviderInstance(
  input: UpdateProviderInstanceInput,
): Promise<ProviderInstanceConfig> {
  return resolveShellTransport().updateProviderInstance(input);
}

// Deletes a custom provider instance and removes all owned host secret files.
export function deleteProviderInstance(instanceId: string): Promise<void> {
  return resolveShellTransport().deleteProviderInstance(instanceId);
}

// Sets or clears the default active provider instance identifier in desktop settings.
export function setDefaultProviderInstance(
  instanceId: string | null,
): Promise<DesktopSettings> {
  return resolveShellTransport().setDefaultProviderInstance(instanceId);
}

// Subscribes to external provider credential change notifications (e.g. Codex `auth.json` watcher).
export function subscribeProviderAuthChanged(
  onEvent: (event: ProviderAuthChangedEvent) => void,
): Promise<UnlistenFn> {
  return resolveShellTransport().subscribeProviderAuthChanged(onEvent);
}

// Opens a native single-file dialog so the user can choose a local CLI executable.
export function pickProviderExecutable(): Promise<string | null> {
  return resolveShellTransport().pickProviderExecutable();
}

// Opens a native folder dialog so the user can select or relocate a local workspace directory.
export function pickWorkspaceDirectory(): Promise<string | null> {
  return resolveShellTransport().pickWorkspaceDirectory();
}

// Opens a native multi-file dialog so the user can pick one or more files to attach to a turn.
export function pickAttachments(): Promise<string[]> {
  return resolveShellTransport().pickAttachments();
}

// Subscribes to native OS file drag-and-drop events delivered over the primary desktop window.
export function subscribeDragDrop(
  onEvent: (event: WindowDragDropEvent) => void,
): Promise<UnlistenFn> {
  return resolveShellTransport().subscribeDragDrop(onEvent);
}

// Opens an allowlisted official provider documentation page in the system browser.
export function openProviderDocs(providerId: string): Promise<void> {
  return resolveShellTransport().openProviderDocs(providerId);
}

// Opens a validated http:, https:, or mailto: external URL via the desktop host opener.
export function openExternalUrl(url: string): Promise<void> {
  const classified = classifyExternalUrl(url);
  if (classified.kind !== "allowed") {
    return Promise.reject(new Error("Unsupported external URL protocol"));
  }
  return resolveShellTransport().openExternalUrl(classified.url);
}

// Opens a workspace file or directory with the OS default application after enforcing the workspace path boundary.
export function openWorkspacePath(params: {
  workspaceId: string;
  relativePath: string;
}): Promise<void> {
  return resolveShellTransport().openWorkspacePath(params);
}

// Reveals a workspace file or directory in the OS file manager after enforcing the workspace path boundary.
export function revealWorkspacePath(params: {
  workspaceId: string;
  relativePath: string;
}): Promise<void> {
  return resolveShellTransport().revealWorkspacePath(params);
}

// Fetches application version, host OS platform, and writable log directory.
export function getHostInfo(): Promise<HostInfo> {
  return resolveShellTransport().getHostInfo();
}

// Opens the host-owned diagnostic log directory in the system file manager.
export function openLocalLogDir(): Promise<void> {
  return resolveShellTransport().openLocalLogDir();
}

// Generates a redacted offline diagnostic bundle preview without writing any user-facing export file.
export function previewDiagnosticBundle(): Promise<
  import("./types").DiagnosticBundlePreview
> {
  return resolveShellTransport().previewDiagnosticBundle();
}

// Opens a native save dialog on the host and atomically writes the redacted diagnostic `.zip` offline.
export function exportDiagnosticBundle(): Promise<
  import("./types").DiagnosticBundleExportResult
> {
  return resolveShellTransport().exportDiagnosticBundle();
}

// Reads the current host-owned desktop auto-updater state snapshot.
export function getUpdateState(): Promise<DesktopUpdateState> {
  return resolveShellTransport().getUpdateState();
}

// Checks the configured update manifest endpoint for a newer signed Doot release.
export function checkForUpdates(): Promise<DesktopUpdateState> {
  return resolveShellTransport().checkForUpdates();
}

// Downloads the discovered update artifact and verifies its Ed25519 signature before marking it ready.
export function downloadUpdate(): Promise<DesktopUpdateState> {
  return resolveShellTransport().downloadUpdate();
}

// Runs safe-exit confirmation/settlement and launches installation of a verified desktop update.
export function installUpdateAndRestart(options?: {
  confirmed?: boolean;
}): Promise<DesktopUpdateInstallOutcome> {
  return resolveShellTransport().installUpdateAndRestart(options);
}

// Subscribes to live desktop auto-updater state transitions and streaming download progress snapshots.
export function subscribeUpdateState(
  onState: (state: DesktopUpdateState) => void,
): Promise<UnlistenFn> {
  return resolveShellTransport().subscribeUpdateState(onState);
}

// Minimizes the primary desktop window.
export function minimizeWindow(): Promise<void> {
  return resolveShellTransport().minimizeWindow();
}

// Toggles the primary desktop window between maximized and restored states.
export function toggleMaximizeWindow(): Promise<boolean> {
  return resolveShellTransport().toggleMaximizeWindow();
}

// Closes the primary desktop window.
export function closeWindow(): Promise<void> {
  return resolveShellTransport().closeWindow();
}

// Subscribes to native window resize events so custom window controls reflect maximize state.
export function subscribeWindowMaximized(
  onChange: (maximized: boolean) => void,
): Promise<UnlistenFn> {
  return resolveShellTransport().subscribeWindowMaximized(onChange);
}

// Subscribes to native menu commands dispatched by the desktop host (primarily macOS app menu).
export function subscribeMenuActions(
  onAction: (action: MenuAction) => void,
): Promise<UnlistenFn> {
  return resolveShellTransport().subscribeMenuActions(onAction);
}

// Fetches turns reconciled from unfinished states to interrupted when this run opened SQLite.
export function getStartupRecovery(): Promise<ReconciledTurn[]> {
  return resolveShellTransport().getStartupRecovery();
}

// Routes an explicit quit command (such as Mod+Q) through the host exit barrier.
export function requestAppExit(): Promise<void> {
  return resolveShellTransport().requestAppExit();
}

// Cancels an open exit confirmation prompt on the desktop host.
export function cancelAppExit(): Promise<void> {
  return resolveShellTransport().cancelAppExit();
}

// Confirms desktop exit and begins bounded 15-second settlement and child process reclamation.
export function confirmAppExit(): Promise<void> {
  return resolveShellTransport().confirmAppExit();
}

// Synchronizes the main window's bounded list of unsaved editor buffers into the host exit and update barriers.
export function syncUnsavedBuffers(
  files: UnsavedFileBufferSummary[],
): Promise<void> {
  return resolveShellTransport().syncUnsavedBuffers(files);
}

// Subscribes to host exit confirmation prompts carrying active turns and pending interactions.
export function subscribeExitPrompt(
  onPrompt: (summary: RuntimeExitSummary) => void,
): Promise<UnlistenFn> {
  return resolveShellTransport().subscribeExitPrompt(onPrompt);
}

export type {
  BuiltinInstallerDriver,
  InstallAction,
  InstallerSnapshot,
  InstallPlan,
  InstallSourceKind,
  InstallStage,
  InstallTaskHandle,
  InstallTaskSummary,
  ManualUpdateGuidance,
  ProviderInstallProgressEvent,
  RecommendedInstallAction,
} from "./installer";
export {
  cancelProviderInstall,
  getProviderInstallStatus,
  inspectProviderInstallPlan,
  isManualUpdateGuidance,
  isProviderInstallProgressEvent,
  isTerminalInstallStage,
  PROVIDER_INSTALL_PROGRESS_EVENT,
  startProviderInstall,
  startProviderUpgrade,
  subscribeProviderInstallProgress,
} from "./installer";

// Subscribes to host exit-settling notifications so the UI locks controls during bounded shutdown.
export function subscribeExitSettling(
  onSettling: () => void,
): Promise<UnlistenFn> {
  return resolveShellTransport().subscribeExitSettling(onSettling);
}
