/**
 * Verification tests for Early Preview documentation alignment across README.md,
 * docs/user/install.md, docs/operations/release-and-signing.md, docs/README.md, and docs/ROADMAP.md.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

// Extracts local relative Markdown link targets (excluding URLs, mailto, and pure fragment anchors).
function extractRelativeMarkdownLinks(markdown: string): string[] {
  const withoutCodeFences = markdown.replace(/```[\s\S]*?```/g, "");
  const matches = withoutCodeFences.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g);
  const targets: string[] = [];
  for (const match of matches) {
    const rawTarget = match[1].trim();
    if (
      !rawTarget ||
      rawTarget.startsWith("#") ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawTarget)
    ) {
      continue;
    }
    const withoutTitle = rawTarget.split(/\s+/)[0];
    const withoutFragment = withoutTitle.split("#")[0];
    if (withoutFragment) {
      targets.push(withoutFragment);
    }
  }
  return targets;
}

// Recursively collects POSIX-normalized relative paths of all `.md` files under `dir`.
function collectMarkdownFiles(rootDir: string, dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMarkdownFiles(rootDir, fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      results.push(relative(rootDir, fullPath).split("\\").join("/"));
    }
  }
  return results.sort();
}

// Extracts direct child doc paths listed in bullet items (`- [...]`) of an index markdown snippet.
function extractIndexBulletTargets(
  docsRoot: string,
  indexRelPath: string,
  markdownSection: string,
): string[] {
  const indexDir = dirname(join(docsRoot, indexRelPath));
  const bulletLines = markdownSection
    .split(/\r?\n/)
    .filter((line) => /^\s*-\s+/.test(line))
    .join("\n");
  const targets = extractRelativeMarkdownLinks(bulletLines)
    .map((target) =>
      relative(docsRoot, resolve(indexDir, target)).split("\\").join("/"),
    )
    .filter((rel) => rel.endsWith(".md") && !rel.startsWith(".."));
  return [...new Set(targets)];
}

describe("Early Preview documentation alignment", () => {
  test("README.md (English primary) and README.zh-CN.md stay aligned with bilingual links, downloads, feedback, and license", () => {
    const readmePath = join(REPO_ROOT, "README.md");
    const zhReadmePath = join(REPO_ROOT, "README.zh-CN.md");
    const readme = readFileSync(readmePath, "utf8");
    const zhReadme = readFileSync(zhReadmePath, "utf8");

    expect(readme).toContain("README.zh-CN.md");
    expect(readme).toContain("Pamu Error ID");
    expect(readme).toContain("Diagnostic Bundle");
    expect(zhReadme).toContain("README.md");
    expect(zhReadme).toContain("Pamu 错误编号");
    expect(zhReadme).toContain("诊断包");

    for (const content of [readme, zhReadme]) {
      expect(content).toContain("Early Preview");
      expect(content).not.toContain("第 29 步");
      expect(content).toContain(
        "https://github.com/Buktal/pamu/releases/latest",
      );
      expect(content).toContain("docs/user/install.md");
      expect(content).toContain(
        "https://github.com/Buktal/pamu/issues/new?template=bug_report.yml",
      );
      expect(content).toContain(
        "https://github.com/Buktal/pamu/discussions/categories/ideas",
      );
      expect(content).toContain("LICENSE");

      for (const provider of [
        "Claude Code",
        "Codex",
        "Antigravity",
        "OpenCode",
        "Pi",
        "ACP",
      ]) {
        expect(content).toContain(provider);
      }

      for (const target of extractRelativeMarkdownLinks(content)) {
        const resolved = resolve(REPO_ROOT, target);
        expect(existsSync(resolved)).toBe(true);
      }
    }
  });

  test("docs/user/install.md exists and covers installers, checksums, OS bypass, Providers, updater, and bug reporting", () => {
    const installGuidePath = join(REPO_ROOT, "docs", "user", "install.md");
    expect(existsSync(installGuidePath)).toBe(true);

    const content = readFileSync(installGuidePath, "utf8");

    expect(content).toContain("SHA256SUMS");
    expect(content).toContain("Get-FileHash");
    expect(content).toContain("shasum -a 256");
    expect(content).toContain("sha256sum");
    expect(content).toContain("SmartScreen");
    expect(content).toContain("Gatekeeper");
    expect(content).toContain("xattr -dr com.apple.quarantine");
    expect(content).toContain("Ed25519");
    expect(content).toContain("Node.js 24+");
    expect(content).toContain(".deb");
    expect(content).toContain(".AppImage");
    expect(content).toContain("Pamu 错误编号");
    expect(content).toContain("诊断包");
    expect(content).toContain("10 MiB");
    expect(content).toContain("https://github.com/Buktal/pamu/releases/latest");
    expect(content).toContain(
      "https://github.com/Buktal/pamu/issues/new?template=bug_report.yml",
    );
    expect(content).toContain(
      "https://github.com/Buktal/pamu/discussions/categories/ideas",
    );

    for (const provider of [
      "Claude Code",
      "Codex",
      "Antigravity",
      "OpenCode",
      "Pi",
      "ACP",
    ]) {
      expect(content).toContain(provider);
    }

    const guideDir = join(REPO_ROOT, "docs", "user");
    for (const target of extractRelativeMarkdownLinks(content)) {
      const resolved = resolve(guideDir, target);
      expect(existsSync(resolved)).toBe(true);
    }
  });

  test("docs/operations/release-and-signing.md documents 0.x non-prerelease SemVer, <details> release notes, and public latest.json check", () => {
    const runbookPath = join(
      REPO_ROOT,
      "docs",
      "operations",
      "release-and-signing.md",
    );
    const content = readFileSync(runbookPath, "utf8");

    expect(content).toContain("Pamu vX.Y.Z");
    expect(content).toContain("build-release-notes.mjs");
    expect(content).toContain("<details>");
    expect(content).toContain("Full changelog");
    expect(content).toContain("latest.json");
    expect(content).toMatch(/0\.1\.0/);
    expect(content).toMatch(/非\s*Prerelease|non-prerelease/i);
    expect(content).toMatch(/公开|Public/);

    const opsDir = join(REPO_ROOT, "docs", "operations");
    for (const target of extractRelativeMarkdownLinks(content)) {
      const resolved = resolve(opsDir, target);
      expect(existsSync(resolved)).toBe(true);
    }
  });

  test("docs/README.md links docs/user/install.md, preserves tree index order, resolves all links, and ROADMAP keeps Step 17 open", () => {
    const docsRoot = join(REPO_ROOT, "docs");
    const docsIndex = readFileSync(join(docsRoot, "README.md"), "utf8");

    expect(docsIndex).toContain("user/install.md");
    const archPos = docsIndex.indexOf("## 架构");
    const collabPos = docsIndex.indexOf("## 协作");
    const researchPos = docsIndex.indexOf("## 调研");
    expect(archPos).toBeGreaterThan(-1);
    expect(collabPos).toBeGreaterThan(archPos);
    expect(researchPos).toBeGreaterThan(collabPos);

    for (const target of extractRelativeMarkdownLinks(docsIndex)) {
      const resolved = resolve(docsRoot, target);
      expect(existsSync(resolved)).toBe(true);
    }

    const roadmap = readFileSync(join(docsRoot, "ROADMAP.md"), "utf8");
    const step17Line = roadmap
      .split(/\r?\n/)
      .find((line) => line.startsWith("| 17 "));
    expect(step17Line).toBeDefined();
    expect(step17Line).not.toContain("（已完成）");
  });

  test("docs/ maintains a reachable unique-parent tree index and architecture docs contain zero stale paths", () => {
    const docsRoot = join(REPO_ROOT, "docs");
    const allDocs = collectMarkdownFiles(docsRoot, docsRoot);

    // Define each index document's direct-child index section.
    const indexChildren = new Map<string, string[]>();
    indexChildren.set(
      "README.md",
      extractIndexBulletTargets(
        docsRoot,
        "README.md",
        readFileSync(join(docsRoot, "README.md"), "utf8"),
      ),
    );
    const overviewMd = readFileSync(
      join(docsRoot, "architecture", "overview.md"),
      "utf8",
    );
    const overviewChildSection = overviewMd.split("## 模块文档")[1] ?? "";
    indexChildren.set(
      "architecture/overview.md",
      extractIndexBulletTargets(
        docsRoot,
        "architecture/overview.md",
        overviewChildSection,
      ),
    );
    indexChildren.set(
      "research/capabilities/README.md",
      extractIndexBulletTargets(
        docsRoot,
        "research/capabilities/README.md",
        readFileSync(
          join(docsRoot, "research", "capabilities", "README.md"),
          "utf8",
        ),
      ),
    );
    for (const project of ["kettu", "loopforge", "t3code", "zcode"]) {
      const readmeRel = `research/capabilities/${project}/README.md`;
      const content = readFileSync(join(docsRoot, readmeRel), "utf8");
      const dir = dirname(join(docsRoot, readmeRel));
      const targets = [
        ...new Set(
          extractRelativeMarkdownLinks(content)
            .map((target) =>
              relative(docsRoot, resolve(dir, target)).split("\\").join("/"),
            )
            .filter(
              (rel) =>
                rel.startsWith(`research/capabilities/${project}/`) &&
                rel !== readmeRel &&
                rel.endsWith(".md"),
            ),
        ),
      ];
      indexChildren.set(readmeRel, targets);
    }

    // Root index must not duplicate architecture child docs owned by `architecture/overview.md`.
    const rootChildren = indexChildren.get("README.md") ?? [];
    expect(rootChildren).toContain("architecture/overview.md");
    expect(rootChildren).not.toContain("architecture/agent-runtime.md");
    expect(rootChildren).not.toContain("architecture/ui-layer.md");

    // Traverse tree from `README.md` and assert every doc is reachable with a unique parent index.
    const parents = new Map<string, string[]>();
    const visited = new Set<string>(["README.md"]);
    const queue = ["README.md"];
    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) continue;
      for (const child of indexChildren.get(current) ?? []) {
        expect(existsSync(join(docsRoot, child))).toBe(true);
        const list = parents.get(child) ?? [];
        list.push(current);
        parents.set(child, list);
        if (!visited.has(child)) {
          visited.add(child);
          queue.push(child);
        }
      }
    }

    const unreachable = allDocs.filter((doc) => !visited.has(doc));
    expect(unreachable).toEqual([]);
    for (const doc of allDocs) {
      if (doc === "README.md") continue;
      expect(parents.get(doc)).toHaveLength(1);
    }

    // Architecture docs must have valid relative links and zero legacy pre-reorg paths.
    const stalePatterns = [
      /(?<![-\w/])core\/bindings\b/,
      /(?<![-\w/])core\/src\//,
      /(?<![-\w/])core\/tests\//,
      /(?<![-\w/])ui\/agent\/testing\.ts\b/,
      /(?<![-\w/])ui\/lib\/i18n\.ts\b/,
      /\bstep12_acceptance\.rs\b/,
      /\bstep13_acceptance\.rs\b/,
      /\.github\/scripts\b/,
    ];
    for (const archFile of ["overview.md", "ui-layer.md", "agent-runtime.md"]) {
      const archPath = join(docsRoot, "architecture", archFile);
      const content = readFileSync(archPath, "utf8");
      const withoutUrls = content.replace(/https?:\/\/\S+/g, "");
      for (const target of extractRelativeMarkdownLinks(content)) {
        expect(existsSync(resolve(dirname(archPath), target))).toBe(true);
      }
      for (const stale of stalePatterns) {
        expect(withoutUrls).not.toMatch(stale);
      }
    }
  });
});
