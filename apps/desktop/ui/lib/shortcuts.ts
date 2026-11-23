/**
 * Central registry for application-level keyboard shortcuts required by DESIGN.md.
 * Every shortcut check skips active IME composition so CJK input is never intercepted.
 */
import type { HostPlatform } from "@/agent/shell";

export type ShortcutId = "toggle-sidebar" | "open-settings" | "close-view";

export interface ShortcutSpec {
  id: ShortcutId;
  labelKey: string;
  key: string;
  requiresMod: boolean;
}

// Single source of truth for registered application shortcuts.
export const APP_SHORTCUTS: readonly ShortcutSpec[] = [
  {
    id: "toggle-sidebar",
    labelKey: "settings.shortcutToggleSidebar",
    key: "b",
    requiresMod: true,
  },
  {
    id: "open-settings",
    labelKey: "settings.shortcutOpenSettings",
    key: ",",
    requiresMod: true,
  },
  {
    id: "close-view",
    labelKey: "settings.shortcutCloseView",
    key: "Escape",
    requiresMod: false,
  },
];

// Detects active IME composition, including WebKit/WebView2 keyCode 229 fallback.
export function isImeComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

// Formats a shortcut spec into platform-conventional key labels for UI display.
export function formatShortcutKeys(
  spec: ShortcutSpec,
  platform: HostPlatform,
): string[] {
  const keyLabel = spec.key === "Escape" ? "Esc" : spec.key.toUpperCase();
  if (!spec.requiresMod) return [keyLabel];
  return [platform === "macos" ? "⌘" : "Ctrl", keyLabel];
}

// Matches a keyboard event against the registered application shortcuts.
export function matchAppShortcut(
  event: KeyboardEvent,
  platform: HostPlatform,
): ShortcutId | null {
  if (isImeComposing(event) || event.altKey || event.shiftKey) return null;
  const modPressed =
    platform === "macos"
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey;
  const normalizedKey =
    event.key.length === 1 ? event.key.toLowerCase() : event.key;

  for (const spec of APP_SHORTCUTS) {
    if (spec.requiresMod !== modPressed) continue;
    if (normalizedKey === spec.key) return spec.id;
  }
  return null;
}
