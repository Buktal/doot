/**
 * Desktop shell facade: settings, host diagnostics info, native pickers, window controls, menu events, and exit/recovery lifecycle.
 * Delegates host calls across the `ShellTransport` seam to either the Tauri desktop adapter or browser-preview adapter.
 */
import { isTauri } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { classifyExternalUrl } from "@/lib/externalUrl";
import { previewShellAdapter } from "./preview";
import { tauriShellAdapter } from "./tauri/shellAdapter";
import type { ShellTransport } from "./transport";
import type {
  ActiveTurnSummary,
  PendingInteractionKind,
  PendingInteractionSummary,
  PermissionMode,
  ReconciledTurn,
  RuntimeExitSummary,
  TurnStatus,
} from "./types";

export type ThemePreference = "system" | "light" | "dark";
export type LanguagePreference = "system" | "zh-cn" | "en-us";
export type HostPlatform = "windows" | "macos" | "linux";
export type MenuAction = "open-settings" | "open-about" | "toggle-sidebar";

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

export interface ProviderPreference {
  executablePath: string | null;
  lastPermissionMode?: PermissionMode | null;
  lastModelId?: string | null;
  lastReasoningEffort?: string | null;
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
  providers: Record<string, ProviderPreference>;
  defaultProvider: string | null;
  onboardingDismissed: boolean;
}

export interface DesktopSettingsPatch {
  theme?: ThemePreference;
  language?: LanguagePreference;
  providerPath?: ProviderPathPatch;
  providerDefaults?: ProviderDefaultsPatch;
  defaultProvider?: string;
  onboardingDismissed?: boolean;
}

export interface HostInfo {
  version: string;
  platform: HostPlatform;
  logDir: string | null;
}

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  version: 3,
  theme: "system",
  language: "system",
  window: null,
  providers: {},
  defaultProvider: null,
  onboardingDismissed: false,
};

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

// Returns whether a ProviderPreference still carries at least one persisted field.
function hasProviderPreferenceValues(entry: ProviderPreference): boolean {
  return (
    entry.executablePath !== null ||
    (entry.lastPermissionMode ?? null) !== null ||
    (entry.lastModelId ?? null) !== null ||
    (entry.lastReasoningEffort ?? null) !== null
  );
}

// Applies a DesktopSettingsPatch consistently with shell_ipc.rs for optimistic updates and preview mode.
export function applySettingsPatch(
  current: DesktopSettings,
  patch: DesktopSettingsPatch,
): DesktopSettings {
  const providers: Record<string, ProviderPreference> = {
    ...current.providers,
  };
  if (patch.providerPath) {
    const key = patch.providerPath.provider.trim();
    const cleaned = patch.providerPath.executablePath
      ? normalizePathInput(patch.providerPath.executablePath)
      : null;
    const nextEntry: ProviderPreference = {
      ...(providers[key] ?? { executablePath: null }),
      executablePath: cleaned,
    };
    if (hasProviderPreferenceValues(nextEntry)) {
      providers[key] = nextEntry;
    } else {
      delete providers[key];
    }
  }
  if (patch.providerDefaults) {
    const key = patch.providerDefaults.provider.trim();
    if (key) {
      const existing = providers[key] ?? { executablePath: null };
      const nextEntry: ProviderPreference = {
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
      if (hasProviderPreferenceValues(nextEntry)) {
        providers[key] = nextEntry;
      } else {
        delete providers[key];
      }
    }
  }
  return {
    ...current,
    theme: patch.theme ?? current.theme,
    language: patch.language ?? current.language,
    defaultProvider:
      patch.defaultProvider !== undefined
        ? patch.defaultProvider.trim() || null
        : current.defaultProvider,
    onboardingDismissed:
      patch.onboardingDismissed ?? current.onboardingDismissed,
    providers,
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
    payload.pendingInteractions.every(isPendingInteractionSummary)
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

// Fetches application version, host OS platform, and writable log directory.
export function getHostInfo(): Promise<HostInfo> {
  return resolveShellTransport().getHostInfo();
}

// Opens the host-owned diagnostic log directory in the system file manager.
export function openLocalLogDir(): Promise<void> {
  return resolveShellTransport().openLocalLogDir();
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

// Subscribes to host exit confirmation prompts carrying active turns and pending interactions.
export function subscribeExitPrompt(
  onPrompt: (summary: RuntimeExitSummary) => void,
): Promise<UnlistenFn> {
  return resolveShellTransport().subscribeExitPrompt(onPrompt);
}

// Subscribes to host exit-settling notifications so the UI locks controls during bounded shutdown.
export function subscribeExitSettling(
  onSettling: () => void,
): Promise<UnlistenFn> {
  return resolveShellTransport().subscribeExitSettling(onSettling);
}
