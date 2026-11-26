/**
 * Unit tests for the global shortcut registry, platform formatting, and IME composition guard.
 */
import { describe, expect, test } from "bun:test";
import {
  formatShortcutKeys,
  getShortcutSpec,
  matchAppShortcut,
} from "./shortcuts";

// Builds a minimal KeyboardEvent-like object for pure shortcut matching tests.
function keyEvent(overrides: Partial<KeyboardEvent>): KeyboardEvent {
  return {
    key: "",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 0,
    ...overrides,
  } as KeyboardEvent;
}

describe("shortcuts", () => {
  test("matches Ctrl shortcuts on Windows/Linux and Cmd shortcuts on macOS", () => {
    expect(
      matchAppShortcut(keyEvent({ key: "n", ctrlKey: true }), "windows"),
    ).toBe("new-task");
    expect(
      matchAppShortcut(keyEvent({ key: "n", metaKey: true }), "macos"),
    ).toBe("new-task");
    expect(
      matchAppShortcut(keyEvent({ key: "k", ctrlKey: true }), "windows"),
    ).toBe("search-threads");
    expect(
      matchAppShortcut(keyEvent({ key: "k", metaKey: true }), "macos"),
    ).toBe("search-threads");
    expect(
      matchAppShortcut(keyEvent({ key: "b", ctrlKey: true }), "windows"),
    ).toBe("toggle-sidebar");
    expect(
      matchAppShortcut(keyEvent({ key: "f", ctrlKey: true }), "windows"),
    ).toBe("find-in-thread");
    expect(
      matchAppShortcut(keyEvent({ key: "f", metaKey: true }), "macos"),
    ).toBe("find-in-thread");
    expect(
      matchAppShortcut(keyEvent({ key: ",", ctrlKey: true }), "linux"),
    ).toBe("open-settings");
    expect(
      matchAppShortcut(keyEvent({ key: "b", metaKey: true }), "macos"),
    ).toBe("toggle-sidebar");
    expect(
      matchAppShortcut(keyEvent({ key: "b", ctrlKey: true }), "macos"),
    ).toBeNull();
  });

  test("ignores keyboard events during active IME composition", () => {
    expect(
      matchAppShortcut(
        keyEvent({ key: "Escape", isComposing: true }),
        "windows",
      ),
    ).toBeNull();
    expect(
      matchAppShortcut(
        keyEvent({ key: "b", ctrlKey: true, keyCode: 229 }),
        "windows",
      ),
    ).toBeNull();
  });

  test("formats platform-specific shortcut labels", () => {
    expect(formatShortcutKeys(getShortcutSpec("new-task"), "windows")).toEqual([
      "Ctrl",
      "N",
    ]);
    expect(formatShortcutKeys(getShortcutSpec("new-task"), "macos")).toEqual([
      "⌘",
      "N",
    ]);
    expect(
      formatShortcutKeys(getShortcutSpec("toggle-sidebar"), "windows"),
    ).toEqual(["Ctrl", "B"]);
    expect(
      formatShortcutKeys(getShortcutSpec("toggle-sidebar"), "macos"),
    ).toEqual(["⌘", "B"]);
    expect(
      formatShortcutKeys(getShortcutSpec("close-view"), "windows"),
    ).toEqual(["Esc"]);
  });
});
