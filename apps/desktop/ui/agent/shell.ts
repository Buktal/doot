/**
 * Desktop shell IPC boundary: settings, host diagnostics info, native window controls, and menu events.
 * Mirrors apps/desktop/src-tauri/src/settings.rs and shell_ipc.rs as the single source of truth.
 */
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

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

export interface DesktopSettings {
  version: number;
  theme: ThemePreference;
  language: LanguagePreference;
  window: WindowState | null;
}

export interface DesktopSettingsPatch {
  theme?: ThemePreference;
  language?: LanguagePreference;
}

export interface HostInfo {
  version: string;
  platform: HostPlatform;
  logDir: string | null;
}

const DEFAULT_SETTINGS: DesktopSettings = {
  version: 1,
  theme: "system",
  language: "system",
  window: null,
};

const MENU_ACTION_EVENT = "doot://menu-action";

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

// Returns whether the UI is running inside the Tauri desktop WebView.
export function isDesktopHost(): boolean {
  return isTauri();
}

// Reads current persisted desktop settings from the host or browser fallback.
export async function getDesktopSettings(): Promise<DesktopSettings> {
  if (!isTauri()) return DEFAULT_SETTINGS;
  return invoke<DesktopSettings>("shell_get_settings");
}

// Persists a validated settings patch atomically via the desktop host.
export async function updateDesktopSettings(
  patch: DesktopSettingsPatch,
): Promise<DesktopSettings> {
  if (!isTauri()) {
    return { ...DEFAULT_SETTINGS, ...patch };
  }
  return invoke<DesktopSettings>("shell_update_settings", { patch });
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

// Queries whether the primary desktop window is currently maximized.
export async function isWindowMaximized(): Promise<boolean> {
  if (!isTauri()) return false;
  return getCurrentWindow().isMaximized();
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
