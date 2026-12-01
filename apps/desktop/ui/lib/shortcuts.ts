/**
 * Central registry for application-level keyboard shortcuts required by DESIGN.md.
 * Every shortcut check skips active IME composition so CJK input is never intercepted.
 */
import type { HostPlatform } from "@pamu/contracts";
import type { TranslationKey } from "./i18n";

export type ShortcutId =
  | "new-task"
  | "search-threads"
  | "toggle-sidebar"
  | "toggle-side-pane"
  | "toggle-terminal"
  | "find-in-thread"
  | "save-file"
  | "open-model-picker"
  | "cycle-reasoning-effort"
  | "cycle-permission-mode"
  | "open-settings"
  | "quit-app"
  | "close-view";

export interface ShortcutSpec {
  id: ShortcutId;
  labelKey: TranslationKey;
  key: string;
  requiresMod: boolean;
  requiresShift?: boolean;
}

// Single source of truth for registered application shortcuts.
export const APP_SHORTCUTS: readonly ShortcutSpec[] = [
  {
    id: "new-task",
    labelKey: "settings.shortcutNewTask",
    key: "n",
    requiresMod: true,
  },
  {
    id: "search-threads",
    labelKey: "settings.shortcutSearchThreads",
    key: "k",
    requiresMod: true,
  },
  {
    id: "toggle-sidebar",
    labelKey: "settings.shortcutToggleSidebar",
    key: "b",
    requiresMod: true,
  },
  {
    id: "toggle-side-pane",
    labelKey: "settings.shortcutToggleSidePane",
    key: "e",
    requiresMod: true,
    requiresShift: true,
  },
  {
    id: "toggle-terminal",
    labelKey: "settings.shortcutToggleTerminal",
    key: "j",
    requiresMod: true,
  },
  {
    id: "find-in-thread",
    labelKey: "settings.shortcutFindInThread",
    key: "f",
    requiresMod: true,
  },
  {
    id: "save-file",
    labelKey: "settings.shortcutSaveFile",
    key: "s",
    requiresMod: true,
  },
  {
    id: "open-model-picker",
    labelKey: "settings.shortcutOpenModelPicker",
    key: "m",
    requiresMod: true,
  },
  {
    id: "cycle-reasoning-effort",
    labelKey: "settings.shortcutCycleReasoningEffort",
    key: "t",
    requiresMod: true,
  },
  {
    id: "cycle-permission-mode",
    labelKey: "settings.shortcutCyclePermissionMode",
    key: "m",
    requiresMod: true,
    requiresShift: true,
  },
  {
    id: "open-settings",
    labelKey: "settings.shortcutOpenSettings",
    key: ",",
    requiresMod: true,
  },
  {
    id: "quit-app",
    labelKey: "settings.shortcutQuitApp",
    key: "q",
    requiresMod: true,
  },
  {
    id: "close-view",
    labelKey: "settings.shortcutCloseView",
    key: "Escape",
    requiresMod: false,
  },
];

// Finds a registered shortcut specification by identifier.
export function getShortcutSpec(id: ShortcutId): ShortcutSpec {
  const spec = APP_SHORTCUTS.find((entry) => entry.id === id);
  if (!spec) {
    throw new Error(`Unknown shortcut id: ${id}`);
  }
  return spec;
}

// Detects active IME composition, including WebKit/WebView2 keyCode 229 fallback.
export function isImeComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

// Checks whether a keyboard event is an IME-safe platform Mod+Enter submit chord (Cmd+Enter on macOS, Ctrl+Enter elsewhere).
export function isModEnterSubmit(
  event: KeyboardEvent,
  platform: HostPlatform,
): boolean {
  if (isImeComposing(event) || event.altKey || event.key !== "Enter") {
    return false;
  }
  return platform === "macos"
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

// Formats a shortcut spec into platform-conventional key labels for UI display.
export function formatShortcutKeys(
  spec: ShortcutSpec,
  platform: HostPlatform,
): string[] {
  const keyLabel = spec.key === "Escape" ? "Esc" : spec.key.toUpperCase();
  const keys: string[] = [];
  if (spec.requiresMod) {
    keys.push(platform === "macos" ? "⌘" : "Ctrl");
  }
  if (spec.requiresShift) {
    keys.push(platform === "macos" ? "⇧" : "Shift");
  }
  keys.push(keyLabel);
  return keys;
}

// Matches a keyboard event against the registered application shortcuts.
export function matchAppShortcut(
  event: KeyboardEvent,
  platform: HostPlatform,
): ShortcutId | null {
  if (isImeComposing(event) || event.altKey) return null;
  const modPressed =
    platform === "macos"
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey;
  const normalizedKey =
    event.key.length === 1 ? event.key.toLowerCase() : event.key;

  for (const spec of APP_SHORTCUTS) {
    if (spec.requiresMod !== modPressed) continue;
    if (Boolean(spec.requiresShift) !== event.shiftKey) continue;
    if (normalizedKey === spec.key) return spec.id;
  }
  return null;
}
