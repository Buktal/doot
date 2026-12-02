/**
 * Enforces statically verifiable architecture and structure constraints from AGENTS.md:
 * 1. Hand-written production file size hard cap (<= 800 lines, excluding trailing Rust `#[cfg(test)] mod ... {` blocks).
 * 2. Flat directory production file hard cap (<= 15 direct production files per directory).
 * 3. Unidirectional dependency boundaries for `apps/desktop/ui/lib/`, `apps/desktop/ui/state/`,
 *    and `core/provider-api/Cargo.toml`.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const MAX_PROD_FILE_LINES = 800;
export const MAX_DIR_PROD_FILES = 15;
// Non-growing ratchet caps for pre-existing directories awaiting vertical subdivision.
// Do not raise these numbers; remove each entry once subdivided to <= 15 direct files.
export const LEGACY_DIR_PROD_FILE_CAPS = Object.freeze({
  "apps/desktop/src-tauri/src": 21,
  "apps/desktop/ui/agent/tauri": 21,
  "apps/desktop/ui/features/git": 18,
  "apps/desktop/ui/features/providers": 23,
  "apps/desktop/ui/features/shell": 28,
  "apps/desktop/ui/features/workspace-pane/files": 33,
});
export const SCAN_ROOTS = [
  "apps/desktop/ui",
  "packages",
  "core",
  "apps/desktop/src-tauri/src",
];

const EXCLUDED_DIR_NAMES = new Set([
  "node_modules",
  "dist",
  "target",
  "tests",
  "test",
]);
const EXCLUDED_REL_DIRS = new Set([
  "packages/contracts",
  "apps/desktop/ui/components/ui",
]);
const PROD_EXTENSIONS = new Set([".ts", ".tsx", ".rs"]);
const UI_I18N_EXCEPTION_FILE = "apps/desktop/ui/lib/i18n.ts";
const INLINE_RUST_TEST_MOD =
  /^(?:pub(?:\([^)]*\))?\s+)?mod\s+[a-zA-Z_][a-zA-Z0-9_]*\s*\{/;
const CARGO_DEP_SECTION = /(?:^|\.)(?:dev-|build-)?dependencies$/;
const CARGO_DEP_SUBTABLE =
  /(?:^|\.)(?:dev-|build-)?dependencies\.([a-zA-Z0-9_-]+)$/;

// Converts an absolute path to a POSIX-style path relative to `rootDir`.
function toPosixRel(rootDir, fullPath) {
  return path.relative(rootDir, fullPath).split(path.sep).join("/");
}

// Returns whether a filename is a hand-written production `.ts`, `.tsx`, or `.rs` source file.
export function isProductionSourceFile(fileName) {
  const ext = path.extname(fileName);
  if (!PROD_EXTENSIONS.has(ext)) return false;
  if (
    fileName.endsWith(".test.ts") ||
    fileName.endsWith(".test.tsx") ||
    fileName.endsWith(".d.ts") ||
    fileName === "tests.rs" ||
    fileName.endsWith("_tests.rs")
  ) {
    return false;
  }
  return true;
}

// Returns whether a directory should be skipped during production structure scans.
function isExcludedDirectory(relPosixDir, dirName) {
  return EXCLUDED_DIR_NAMES.has(dirName) || EXCLUDED_REL_DIRS.has(relPosixDir);
}

// Counts production lines in a file, ignoring a trailing top-level Rust `#[cfg(test)] mod ... {` block.
export function countProductionLines(content, isRust) {
  if (content.length === 0) return 0;
  const lines = content.replace(/\r?\n$/, "").split(/\r?\n/);
  if (!isRust) return lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    // Only top-level (unindented) `#[cfg(test)]` followed by an inline `mod <name> {` starts an inline test module.
    if (lines[i].trimEnd() !== "#[cfg(test)]") continue;
    let j = i + 1;
    while (j < lines.length) {
      const trimmed = lines[j].trim();
      if (
        trimmed === "" ||
        trimmed.startsWith("//") ||
        trimmed.startsWith("#[")
      ) {
        j += 1;
        continue;
      }
      break;
    }
    if (j < lines.length && INLINE_RUST_TEST_MOD.test(lines[j])) {
      return i;
    }
  }
  return lines.length;
}

// Replaces JS/TS line and block comments with spaces while preserving string literals and newline positions.
function stripTsComments(content) {
  let out = "";
  let i = 0;
  while (i < content.length) {
    const ch = content[i];
    const next = content[i + 1];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < content.length) {
        const cur = content[i];
        out += cur;
        i += 1;
        if (cur === "\\" && i < content.length) {
          out += content[i];
          i += 1;
          continue;
        }
        if (cur === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < content.length && content[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (
        i < content.length &&
        !(content[i] === "*" && content[i + 1] === "/")
      ) {
        out += content[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

// Extracts module import/export specifiers with 1-based line numbers from TypeScript source text.
export function extractTsImports(content) {
  const stripped = stripTsComments(content);
  const imports = [];
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /(?:^|[\n;])\s*import\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of stripped.matchAll(pattern)) {
      const line = stripped.slice(0, match.index).split("\n").length;
      imports.push({ specifier: match[1], line });
    }
  }
  return imports;
}

// Resolves a TS specifier to a path relative to `apps/desktop/ui` when it targets the UI alias or a relative path.
function resolveUiRelativeTarget(relPosixFile, specifier) {
  if (specifier.startsWith("@/")) {
    return specifier.slice(2);
  }
  if (specifier.startsWith(".")) {
    const fileRelToUi = relPosixFile.slice("apps/desktop/ui/".length);
    const dirRelToUi = path.posix.dirname(fileRelToUi);
    return path.posix.normalize(path.posix.join(dirRelToUi, specifier));
  }
  return null;
}

// Checks whether a UI-relative import target points into `features/` or `components/`.
function targetsFeaturesOrComponents(uiRelTarget) {
  return (
    uiRelTarget === "features" ||
    uiRelTarget.startsWith("features/") ||
    uiRelTarget === "components" ||
    uiRelTarget.startsWith("components/")
  );
}

// Checks whether a file under `apps/desktop/ui/lib/` or `apps/desktop/ui/state/` violates UI layering.
function checkUiLayerImports(relPosixFile, content, violations) {
  const isLib = relPosixFile.startsWith("apps/desktop/ui/lib/");
  const isState = relPosixFile.startsWith("apps/desktop/ui/state/");
  if (!isLib && !isState) return;

  for (const { specifier, line } of extractTsImports(content)) {
    const uiTarget = resolveUiRelativeTarget(relPosixFile, specifier);
    if (!uiTarget || !targetsFeaturesOrComponents(uiTarget)) continue;

    // Documented exception: `apps/desktop/ui/lib/i18n.ts` aggregates `*/i18n` locale dictionaries only.
    if (
      relPosixFile === UI_I18N_EXCEPTION_FILE &&
      /^(?:features|components)\/.+\/i18n$/.test(uiTarget)
    ) {
      continue;
    }

    violations.push(
      `${relPosixFile}:${line} [unidirectional-dep] disallowed import "${specifier}"`,
    );
  }
}

// Returns whether a Cargo crate name is forbidden as a dependency of `core/provider-api`.
function isForbiddenProviderApiDep(crateName) {
  return (
    crateName === "pamu-agent-runtime" ||
    crateName === "pamu" ||
    crateName.startsWith("pamu-adapter-")
  );
}

// Validates that `core/provider-api/Cargo.toml` does not depend on runtime, adapter, or desktop crates.
export function checkProviderApiManifest(manifestContent, relPath) {
  const violations = [];
  const lines = manifestContent.split(/\r?\n/);
  let inDepSection = false;

  lines.forEach((rawLine, index) => {
    const lineNo = index + 1;
    const stripped = rawLine.replace(/#.*$/, "").trim();
    if (!stripped) return;

    const sectionMatch = stripped.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      const section = sectionMatch[1].trim();
      const subtableMatch = section.match(CARGO_DEP_SUBTABLE);
      if (subtableMatch) {
        inDepSection = true;
        const depName = subtableMatch[1];
        if (isForbiddenProviderApiDep(depName)) {
          violations.push(
            `${relPath}:${lineNo} [unidirectional-dep] core/provider-api must not depend on "${depName}"`,
          );
        }
        return;
      }
      inDepSection = CARGO_DEP_SECTION.test(section);
      return;
    }

    if (!inDepSection) return;
    const keyMatch = stripped.match(/^["']?([a-zA-Z0-9_-]+)["']?\s*=/);
    if (keyMatch && isForbiddenProviderApiDep(keyMatch[1])) {
      violations.push(
        `${relPath}:${lineNo} [unidirectional-dep] core/provider-api must not depend on "${keyMatch[1]}"`,
      );
    }
    const pkgMatch = stripped.match(/\bpackage\s*=\s*["']([^"']+)["']/);
    if (pkgMatch && isForbiddenProviderApiDep(pkgMatch[1])) {
      violations.push(
        `${relPath}:${lineNo} [unidirectional-dep] core/provider-api must not depend on "${pkgMatch[1]}"`,
      );
    }
  });

  return violations;
}

// Recursively inspects directories for file-size, flat-directory-count, and UI dependency rules.
function scanDirectory(rootDir, currentDir, violations, stats, legacyDirCaps) {
  const relDir = toPosixRel(rootDir, currentDir);
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  stats.scannedDirs += 1;

  let directProdFileCount = 0;
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    const relPath = toPosixRel(rootDir, fullPath);

    if (entry.isDirectory()) {
      if (isExcludedDirectory(relPath, entry.name)) continue;
      scanDirectory(rootDir, fullPath, violations, stats, legacyDirCaps);
      continue;
    }
    if (!entry.isFile() || !isProductionSourceFile(entry.name)) continue;

    directProdFileCount += 1;
    stats.scannedFiles += 1;

    const content = fs.readFileSync(fullPath, "utf8");
    const isRust = entry.name.endsWith(".rs");
    const prodLines = countProductionLines(content, isRust);
    if (prodLines > MAX_PROD_FILE_LINES) {
      violations.push(
        `${relPath} [max-file-lines] ${prodLines} production lines exceeds hard cap of ${MAX_PROD_FILE_LINES}`,
      );
    }
    if (!isRust) {
      checkUiLayerImports(relPath, content, violations);
    }
  }

  const dirCap = legacyDirCaps[relDir] ?? MAX_DIR_PROD_FILES;
  if (directProdFileCount > dirCap) {
    const capLabel =
      dirCap > MAX_DIR_PROD_FILES
        ? `legacy ratchet cap of ${dirCap} (target <= ${MAX_DIR_PROD_FILES})`
        : `hard cap of ${MAX_DIR_PROD_FILES}`;
    violations.push(
      `${relDir} [max-dir-files] ${directProdFileCount} direct production files exceeds ${capLabel}`,
    );
  }
}

// Runs all static structure checks against `rootDir` and returns a structured validation report.
export function validateStructure(rootDir = process.cwd(), options = {}) {
  const scanRoots = options.scanRoots ?? SCAN_ROOTS;
  const legacyDirCaps = options.legacyDirCaps ?? LEGACY_DIR_PROD_FILE_CAPS;
  const violations = [];
  const stats = { scannedFiles: 0, scannedDirs: 0 };

  for (const relRoot of scanRoots) {
    const absRoot = path.resolve(rootDir, relRoot);
    if (!fs.existsSync(absRoot)) continue;
    scanDirectory(rootDir, absRoot, violations, stats, legacyDirCaps);
  }

  const providerApiManifest = path.resolve(
    rootDir,
    "core/provider-api/Cargo.toml",
  );
  if (fs.existsSync(providerApiManifest)) {
    const manifestContent = fs.readFileSync(providerApiManifest, "utf8");
    violations.push(
      ...checkProviderApiManifest(
        manifestContent,
        "core/provider-api/Cargo.toml",
      ),
    );
  }

  return { ok: violations.length === 0, violations, stats };
}

// Executes the CLI entry point against the current working directory.
function runCli() {
  const result = validateStructure(process.cwd());
  if (!result.ok) {
    console.error("Structure static check failed:");
    for (const violation of result.violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }
  console.log(
    `Structure static check passed (${result.stats.scannedFiles} files across ${result.stats.scannedDirs} directories).`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  runCli();
}
