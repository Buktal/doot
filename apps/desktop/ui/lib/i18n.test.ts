/**
 * Localization completeness and shortcut-registry integrity tests.
 * Enforces exact zh-CN / en-US key and interpolation parity, ensures Chinese user-facing copy
 * uses "会话" rather than leaking internal "线程", verifies every static `t("...")` key in
 * desktop UI source resolves in both locales, and verifies shortcut specs are conflict-free.
 */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import i18n from "./i18n";
import { APP_SHORTCUTS } from "./shortcuts";

// Flattens a nested i18n translation resource tree into dotted `section.key` leaf entries.
function flattenBundle(
  bundle: Record<string, unknown>,
  prefix = "",
  out: Record<string, string> = {},
): Record<string, string> {
  for (const [key, value] of Object.entries(bundle)) {
    const dotted = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      flattenBundle(value as Record<string, unknown>, dotted, out);
    } else if (typeof value === "string") {
      out[dotted] = value;
    }
  }
  return out;
}

// Extracts sorted `{{placeholder}}` variable names from an i18next template string.
function extractPlaceholders(template: string): string[] {
  const matches = new Set<string>();
  for (const match of template.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)) {
    if (match[1]) matches.add(match[1]);
  }
  return [...matches].sort();
}

// Recursively collects non-test TypeScript/TSX source files under a directory.
function collectUiSourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectUiSourceFiles(full, acc);
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".test.tsx")
    ) {
      acc.push(full);
    }
  }
  return acc;
}

describe("i18n completeness, parity, and terminology", () => {
  const zhBundle = flattenBundle(
    i18n.getResourceBundle("zh-CN", "translation") as Record<string, unknown>,
  );
  const enBundle = flattenBundle(
    i18n.getResourceBundle("en-US", "translation") as Record<string, unknown>,
  );

  test("maintains exact key and interpolation placeholder parity between zh-CN and en-US", () => {
    const zhKeys = Object.keys(zhBundle).sort();
    const enKeys = Object.keys(enBundle).sort();

    const onlyInZh = zhKeys.filter((key) => !(key in enBundle));
    const onlyInEn = enKeys.filter((key) => !(key in zhBundle));
    expect(onlyInZh).toEqual([]);
    expect(onlyInEn).toEqual([]);
    expect(zhKeys).toEqual(enKeys);

    const placeholderMismatches: string[] = [];
    const emptyEntries: string[] = [];
    for (const key of zhKeys) {
      const zhVal = zhBundle[key] ?? "";
      const enVal = enBundle[key] ?? "";
      if (zhVal.trim().length === 0) emptyEntries.push(`zh-CN:${key}`);
      if (enVal.trim().length === 0) emptyEntries.push(`en-US:${key}`);
      const zhVars = extractPlaceholders(zhVal);
      const enVars = extractPlaceholders(enVal);
      if (zhVars.join(",") !== enVars.join(",")) {
        placeholderMismatches.push(
          `${key} (zh=[${zhVars.join(",")}], en=[${enVars.join(",")}])`,
        );
      }
    }

    expect(emptyEntries).toEqual([]);
    expect(placeholderMismatches).toEqual([]);
  });

  test("uses 会话 consistently in zh-CN user-facing copy without leaking internal 线程", () => {
    const leakedKeys = Object.entries(zhBundle)
      .filter(([, value]) => value.includes("线程"))
      .map(([key, value]) => `${key}: ${value}`);
    expect(leakedKeys).toEqual([]);
  });

  test("resolves every static t('section.key') call across apps/desktop/ui in both locales", () => {
    const uiRoot = path.resolve(import.meta.dir, "..");
    const files = collectUiSourceFiles(uiRoot);
    const missingKeys: string[] = [];

    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const pattern = /\bt\(\s*["']([a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)["']/g;
      for (const match of content.matchAll(pattern)) {
        const key = match[1];
        if (!key) continue;
        if (!(key in zhBundle) || !(key in enBundle)) {
          missingKeys.push(`${key} (${path.relative(uiRoot, file)})`);
        }
      }
    }

    expect([...new Set(missingKeys)].sort()).toEqual([]);
  });

  test("registers all application shortcuts without key-combo conflicts and with valid i18n labels", () => {
    const seenCombos = new Map<string, string>();
    const conflicts: string[] = [];
    const missingLabelKeys: string[] = [];

    for (const spec of APP_SHORTCUTS) {
      const combo = `${spec.requiresMod ? "Mod+" : ""}${spec.requiresShift ? "Shift+" : ""}${spec.key.toLowerCase()}`;
      const existing = seenCombos.get(combo);
      if (existing) {
        conflicts.push(`${combo}: ${existing} vs ${spec.id}`);
      } else {
        seenCombos.set(combo, spec.id);
      }
      if (!(spec.labelKey in zhBundle) || !(spec.labelKey in enBundle)) {
        missingLabelKeys.push(`${spec.id}:${spec.labelKey}`);
      }
    }

    expect(conflicts).toEqual([]);
    expect(missingLabelKeys).toEqual([]);
  });
});
