/**
 * Desktop shell IPC boundary: settings, host diagnostics info, native pickers, window controls, menu events, and exit/recovery lifecycle.
 * Mirrors apps/desktop/src-tauri/src/{exit,settings,shell_ipc,startup}.rs as the single source of truth.
 */
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { classifyExternalUrl } from "@/lib/externalUrl";
import type {
  ActiveTurnSummary,
  PendingInteractionKind,
  PendingInteractionSummary,
  ReconciledTurn,
  RuntimeExitSummary,
  TurnStatus,
} from "./types";

export type ThemePreference = "system" | "light" | "dark";
export type LanguagePreference = "system" | "zh-cn" | "en-us";
export type HostPlatform = "windows" | "macos" | "linux";
export type MenuAction = "open-settings" | "open-about" | "toggle-sidebar";

export interface WindowState {
  width: number;
  height: number;
  x: number;
  y: number;
  maximized: boolean;
}

export interface ProviderPreference {
  executablePath: string | null;
}

export interface ProviderPathPatch {
  provider: string;
  executablePath: string | null;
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
  defaultProvider?: string;
  onboardingDismissed?: boolean;
}

export interface HostInfo {
  version: string;
  platform: HostPlatform;
  logDir: string | null;
}

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  version: 2,
  theme: "system",
  language: "system",
  window: null,
  providers: {},
  defaultProvider: null,
  onboardingDismissed: false,
};

const MENU_ACTION_EVENT = "doot://menu-action";
const EXIT_PROMPT_EVENT = "doot://exit-requested";
const EXIT_SETTLING_EVENT = "doot://exit-settling";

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
  const providers = { ...current.providers };
  if (patch.providerPath) {
    const key = patch.providerPath.provider.trim();
    const cleaned = patch.providerPath.executablePath
      ? normalizePathInput(patch.providerPath.executablePath)
      : null;
    if (cleaned) {
      providers[key] = { executablePath: cleaned };
    } else {
      delete providers[key];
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

// Detects the runtime platform when previewed outside Tauri.
function detectBrowserPlatform(): HostPlatform {
  const agent = navigator.userAgent.toLowerCase();
  if (agent.includes("mac")) return "macos";
  if (agent.includes("linux")) return "linux";
  return "windows";
}

// Validates that an incoming menu action matches a known application command.
function isMenuAction(value: unknown): value is MenuAction {
  return (
    value === "open-settings" ||
    value === "open-about" ||
    value === "toggle-sidebar"
  );
}

// Validates a TurnStatus union string delivered across the host event boundary.
function isTurnStatus(value: unknown): value is TurnStatus {
  return (
    value === "starting" ||
    value === "running" ||
    value === "stopping" ||
    value === "completed" ||
    value === "interrupted" ||
    value === "failed"
  );
}

// Validates a PendingInteractionKind union string delivered across the host event boundary.
function isPendingInteractionKind(
  value: unknown,
): value is PendingInteractionKind {
  return value === "approval" || value === "question";
}

// Validates an ActiveTurnSummary item delivered across the host event boundary.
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

// Validates a PendingInteractionSummary item delivered across the host event boundary.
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

let previewSettings: DesktopSettings = DEFAULT_DESKTOP_SETTINGS;

// Seeds initial desktop settings for non-Tauri browser preview and Playwright tests.
export function seedPreviewSettings(patch: DesktopSettingsPatch): void {
  if (isTauri()) return;
  previewSettings = applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, patch);
}

// Reads current persisted desktop settings from the host or browser fallback.
export async function getDesktopSettings(): Promise<DesktopSettings> {
  if (!isTauri()) return previewSettings;
  return invoke<DesktopSettings>("shell_get_settings");
}

// Persists a validated settings patch atomically via the desktop host.
export async function updateDesktopSettings(
  patch: DesktopSettingsPatch,
): Promise<DesktopSettings> {
  if (!isTauri()) {
    previewSettings = applySettingsPatch(previewSettings, patch);
    return previewSettings;
  }
  return invoke<DesktopSettings>("shell_update_settings", { patch });
}

// Opens a native single-file dialog so the user can choose a local CLI executable.
export async function pickProviderExecutable(): Promise<string | null> {
  if (!isTauri()) return null;
  return invoke<string | null>("shell_pick_provider_executable");
}

// Opens a native folder dialog so the user can select or relocate a local workspace directory.
export async function pickWorkspaceDirectory(): Promise<string | null> {
  if (!isTauri()) return null;
  return invoke<string | null>("shell_pick_workspace_directory");
}

// Opens an allowlisted official provider documentation page in the system browser.
export async function openProviderDocs(providerId: string): Promise<void> {
  if (!isTauri()) return;
  await invoke("shell_open_provider_docs", { providerId });
}

// Opens a validated http:, https:, or mailto: external URL via the desktop host opener.
export async function openExternalUrl(url: string): Promise<void> {
  const classified = classifyExternalUrl(url);
  if (classified.kind !== "allowed") {
    throw new Error("Unsupported external URL protocol");
  }
  if (!isTauri()) {
    window.open(classified.url, "_blank", "noopener,noreferrer");
    return;
  }
  await invoke("shell_open_external_url", { url: classified.url });
}

// Fetches application version, host OS platform, and writable log directory.
export async function getHostInfo(): Promise<HostInfo> {
  if (!isTauri()) {
    return {
      version: "0.1.0",
      platform: detectBrowserPlatform(),
      logDir: null,
    };
  }
  return invoke<HostInfo>("shell_host_info");
}

// Opens the host-owned diagnostic log directory in the system file manager.
export async function openLocalLogDir(): Promise<void> {
  if (!isTauri()) return;
  await invoke("shell_open_log_dir");
}

// Minimizes the primary desktop window.
export async function minimizeWindow(): Promise<void> {
  if (!isTauri()) return;
  await getCurrentWindow().minimize();
}

// Toggles the primary desktop window between maximized and restored states.
export async function toggleMaximizeWindow(): Promise<boolean> {
  if (!isTauri()) return false;
  const current = getCurrentWindow();
  await current.toggleMaximize();
  return current.isMaximized();
}

// Closes the primary desktop window.
export async function closeWindow(): Promise<void> {
  if (!isTauri()) return;
  await getCurrentWindow().close();
}

// Subscribes to native window resize events so custom window controls reflect maximize state.
export async function subscribeWindowMaximized(
  onChange: (maximized: boolean) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  const current = getCurrentWindow();
  onChange(await current.isMaximized());
  return current.onResized(async () => {
    onChange(await current.isMaximized());
  });
}

// Subscribes to native menu commands dispatched by the desktop host (primarily macOS app menu).
export async function subscribeMenuActions(
  onAction: (action: MenuAction) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listen<unknown>(MENU_ACTION_EVENT, (event) => {
    if (isMenuAction(event.payload)) {
      onAction(event.payload);
    }
  });
}

// Fetches turns reconciled from unfinished states to interrupted when this run opened SQLite.
export async function getStartupRecovery(): Promise<ReconciledTurn[]> {
  if (!isTauri()) {
    return [];
  }
  return invoke<ReconciledTurn[]>("shell_startup_recovery");
}

// Routes an explicit quit command (such as Mod+Q) through the host exit barrier.
export async function requestAppExit(): Promise<void> {
  if (!isTauri()) return;
  await invoke("shell_request_exit");
}

// Cancels an open exit confirmation prompt on the desktop host.
export async function cancelAppExit(): Promise<void> {
  if (!isTauri()) return;
  await invoke("shell_cancel_exit");
}

// Confirms desktop exit and begins bounded 15-second settlement and child process reclamation.
export async function confirmAppExit(): Promise<void> {
  if (!isTauri()) return;
  await invoke("shell_confirm_exit");
}

// Subscribes to host exit confirmation prompts carrying active turns and pending interactions.
export async function subscribeExitPrompt(
  onPrompt: (summary: RuntimeExitSummary) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listen<unknown>(EXIT_PROMPT_EVENT, (event) => {
    if (isRuntimeExitSummary(event.payload)) {
      onPrompt(event.payload);
    }
  });
}

// Subscribes to host exit-settling notifications so the UI locks controls during bounded shutdown.
export async function subscribeExitSettling(
  onSettling: () => void,
): Promise<UnlistenFn> {
  if (!isTauri()) return () => {};
  return listen<unknown>(EXIT_SETTLING_EVENT, () => {
    onSettling();
  });
}
