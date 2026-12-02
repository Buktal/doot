/**
 * Unit tests for `scripts/check-structure.mjs`, covering file-size caps, Rust inline test
 * exclusion, flat directory caps, and UI/Rust unidirectional dependency boundaries.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  checkProviderApiManifest,
  countProductionLines,
  MAX_DIR_PROD_FILES,
  MAX_PROD_FILE_LINES,
  validateStructure,
} from "../check-structure.mjs";

const tempDirs: string[] = [];

// Creates an isolated temporary directory cleaned up after each test.
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Writes a UTF-8 fixture file inside a temporary workspace, creating parent directories.
function writeFixture(root: string, relPath: string, content: string): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

// Generates a string with an exact line count ending in a trailing newline.
function repeatLines(count: number, line = "export const x = 1;"): string {
  return `${Array.from({ length: count }, () => line).join("\n")}\n`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("check-structure.mjs", () => {
  test("passes at exactly 800 production lines and fails at 801 lines", () => {
    const passRoot = makeTempDir("pamu-struct-lines-pass-");
    writeFixture(
      passRoot,
      "apps/desktop/ui/features/demo/exact.ts",
      repeatLines(MAX_PROD_FILE_LINES),
    );
    const passResult = validateStructure(passRoot);
    expect(passResult.ok).toBe(true);
    expect(passResult.violations).toEqual([]);

    const failRoot = makeTempDir("pamu-struct-lines-fail-");
    writeFixture(
      failRoot,
      "apps/desktop/ui/features/demo/over.ts",
      repeatLines(MAX_PROD_FILE_LINES + 1),
    );
    const failResult = validateStructure(failRoot);
    expect(failResult.ok).toBe(false);
    expect(failResult.violations).toHaveLength(1);
    expect(failResult.violations[0]).toContain("[max-file-lines]");
    expect(failResult.violations[0]).toContain("801");
  });

  test("excludes trailing Rust #[cfg(test)] inline test modules from production line counts", () => {
    const prodPart = repeatLines(700, "fn prod_line() {}");
    const inlineTests = [
      "#[cfg(test)]",
      "mod tests {",
      ...Array.from({ length: 200 }, () => "    // inline test line"),
      "}",
      "",
    ].join("\n");
    const rustSource = `${prodPart}${inlineTests}`;

    expect(countProductionLines(rustSource, true)).toBe(700);

    const root = makeTempDir("pamu-struct-rust-inline-tests-");
    writeFixture(root, "core/runtime/src/sample.rs", rustSource);
    const result = validateStructure(root);
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);

    // Non-inline `#[cfg(test)]\nmod tests;` declarations must not truncate production counting.
    const externalTestDecl = [
      "#[cfg(test)]",
      "mod tests;",
      repeatLines(MAX_PROD_FILE_LINES, "fn prod_line() {}"),
    ].join("\n");
    expect(countProductionLines(externalTestDecl, true)).toBe(
      MAX_PROD_FILE_LINES + 2,
    );
  });

  test("skips generated, third-party, and test files/directories", () => {
    const root = makeTempDir("pamu-struct-exclusions-");
    const oversized = repeatLines(MAX_PROD_FILE_LINES + 100);
    writeFixture(root, "apps/desktop/ui/components/ui/button.tsx", oversized);
    writeFixture(root, "apps/desktop/ui/features/demo/demo.test.ts", oversized);
    writeFixture(root, "packages/contracts/index.ts", oversized);
    writeFixture(root, "core/runtime/src/tests.rs", oversized);
    writeFixture(root, "core/runtime/src/foo_tests.rs", oversized);
    writeFixture(root, "core/runtime/tests/integration.rs", oversized);
    writeFixture(root, "core/target/debug/gen.rs", oversized);

    const result = validateStructure(root);
    expect(result.ok).toBe(true);
    expect(result.stats.scannedFiles).toBe(0);
  });

  test("passes at 15 direct production files per directory and fails at 16", () => {
    const passRoot = makeTempDir("pamu-struct-dir-pass-");
    for (let i = 1; i <= MAX_DIR_PROD_FILES; i += 1) {
      writeFixture(
        passRoot,
        `apps/desktop/ui/features/demo/file${i}.ts`,
        "export const ok = true;\n",
      );
    }
    // Test files in the same directory do not count against the production cap.
    writeFixture(
      passRoot,
      "apps/desktop/ui/features/demo/extra.test.ts",
      "export {};\n",
    );
    expect(validateStructure(passRoot).ok).toBe(true);

    const failRoot = makeTempDir("pamu-struct-dir-fail-");
    for (let i = 1; i <= MAX_DIR_PROD_FILES + 1; i += 1) {
      writeFixture(
        failRoot,
        `apps/desktop/ui/features/demo/file${i}.ts`,
        "export const ok = true;\n",
      );
    }
    const failResult = validateStructure(failRoot);
    expect(failResult.ok).toBe(false);
    expect(failResult.violations).toHaveLength(1);
    expect(failResult.violations[0]).toContain("[max-dir-files]");
    expect(failResult.violations[0]).toContain("16");

    // Legacy ratchet caps allow exact pinned count and block any +1 growth.
    const ratchetPass = validateStructure(failRoot, {
      legacyDirCaps: { "apps/desktop/ui/features/demo": 16 },
    });
    expect(ratchetPass.ok).toBe(true);

    writeFixture(
      failRoot,
      "apps/desktop/ui/features/demo/file17.ts",
      "export const ok = true;\n",
    );
    const ratchetFail = validateStructure(failRoot, {
      legacyDirCaps: { "apps/desktop/ui/features/demo": 16 },
    });
    expect(ratchetFail.ok).toBe(false);
    expect(ratchetFail.violations[0]).toContain("legacy ratchet cap of 16");
  });

  test("enforces unidirectional UI boundaries for ui/lib and ui/state with the i18n.ts exception", () => {
    const libFailRoot = makeTempDir("pamu-struct-lib-fail-");
    writeFixture(
      libFailRoot,
      "apps/desktop/ui/lib/helper.ts",
      'import { foo } from "@/features/foo";\nexport const x = foo;\n',
    );
    const libFail = validateStructure(libFailRoot);
    expect(libFail.ok).toBe(false);
    expect(libFail.violations[0]).toContain("[unidirectional-dep]");
    expect(libFail.violations[0]).toContain("@/features/foo");

    const i18nPassRoot = makeTempDir("pamu-struct-i18n-pass-");
    writeFixture(
      i18nPassRoot,
      "apps/desktop/ui/lib/i18n.ts",
      [
        'import { fooLocale } from "@/features/foo/i18n";',
        'import { mdLocale } from "@/components/markdown/i18n";',
        "export const all = { fooLocale, mdLocale };",
        "",
      ].join("\n"),
    );
    expect(validateStructure(i18nPassRoot).ok).toBe(true);

    const i18nNonLocaleFailRoot = makeTempDir("pamu-struct-i18n-fail-");
    writeFixture(
      i18nNonLocaleFailRoot,
      "apps/desktop/ui/lib/i18n.ts",
      'import { widget } from "@/features/foo/widget";\nexport const w = widget;\n',
    );
    expect(validateStructure(i18nNonLocaleFailRoot).ok).toBe(false);

    const stateFailRoot = makeTempDir("pamu-struct-state-fail-");
    writeFixture(
      stateFailRoot,
      "apps/desktop/ui/state/store.ts",
      'import { foo } from "@/features/foo";\nexport const s = foo;\n',
    );
    const stateFail = validateStructure(stateFailRoot);
    expect(stateFail.ok).toBe(false);
    expect(stateFail.violations[0]).toContain("[unidirectional-dep]");
    expect(stateFail.violations[0]).toContain("@/features/foo");
  });

  test("forbids runtime, adapter, or desktop dependencies in core/provider-api/Cargo.toml", () => {
    const cleanManifest = [
      "[package]",
      'name = "pamu-provider-api"',
      "",
      "[dependencies]",
      'serde = "1"',
      'uuid = "1"',
      "",
    ].join("\n");
    expect(
      checkProviderApiManifest(cleanManifest, "core/provider-api/Cargo.toml"),
    ).toEqual([]);

    const root = makeTempDir("pamu-struct-provider-api-");
    writeFixture(
      root,
      "core/provider-api/Cargo.toml",
      [
        "[package]",
        'name = "pamu-provider-api"',
        "",
        "[dependencies]",
        'pamu-agent-runtime = { path = ".." }',
        'pamu-adapter-acp = { path = "../adapters/acp" }',
        'pamu = { path = "../../apps/desktop/src-tauri" }',
        "",
      ].join("\n"),
    );
    const result = validateStructure(root);
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(3);
    expect(result.violations[0]).toContain("pamu-agent-runtime");
    expect(result.violations[1]).toContain("pamu-adapter-acp");
    expect(result.violations[2]).toContain("pamu");
  });
});
