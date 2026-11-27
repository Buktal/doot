/**
 * Browser-preview workspace file boundary, `@` file search, pre-submit reference validation,
 * single-level lazy directory listing, and 8 MiB read-only file preview mirror.
 */
import type {
  WorkspaceDirectoriesChangedEvent,
  WorkspaceDirectoryEntry,
  WorkspaceDirectoryListing,
  WorkspaceFileEntry,
  WorkspaceFilePreview,
  WorkspaceFileSearchResponse,
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "../types";
import { previewStore } from "./store";

const PREVIEW_DIR_MAX_ENTRIES = 2_000;
const PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
const PREVIEW_COMMON_IGNORED = new Set([
  "node_modules",
  "target",
  "dist",
  ".next",
  "build",
  ".turbo",
  ".cache",
  ".nuxt",
  ".output",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  "coverage",
  ".parcel-cache",
  ".svelte-kit",
  ".ds_store",
]);

// Normalizes a workspace path string for case-insensitive browser-preview lookup.
export function normalizePreviewPathKey(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

// Detects `.git` metadata aliases (including NTFS trailing dots/spaces, ADS `:`, and `GIT~1`).
function isPreviewGitMetadataName(segment: string): boolean {
  const base = segment.split(":")[0] ?? segment;
  const cleaned = base.replace(/[. ]+$/, "").toLowerCase();
  return cleaned === ".git" || cleaned === "git~1";
}

// Validates and normalizes a workspace-relative path against traversal, absolute paths, and `.git` metadata.
function normalizePreviewRelativePath(
  raw: string,
  allowRoot: boolean,
): string | null {
  const trimmed = raw.trim();
  if (trimmed.includes("\0")) return null;
  if (
    allowRoot &&
    (trimmed === "" || trimmed === "." || trimmed === "./" || trimmed === ".\\")
  ) {
    return "";
  }
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    return null;
  }
  if (/^[A-Za-z]:/.test(trimmed)) return null;

  const normalized = trimmed
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
  if (!normalized) return allowRoot ? "" : null;

  const segments: string[] = [];
  for (const segment of normalized.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === ".." || isPreviewGitMetadataName(segment)) return null;
    segments.push(segment);
  }
  if (segments.length === 0) return allowRoot ? "" : null;
  return segments.join("/");
}

// Default sample files exposed in browser preview when a workspace has not been explicitly seeded.
const DEFAULT_PREVIEW_WORKSPACE_FILES: readonly WorkspaceFileEntry[] = [
  { relativePath: "README.md", label: "README.md", kind: "file" },
  { relativePath: "src", label: "src", kind: "directory" },
  { relativePath: "src/main.rs", label: "main.rs", kind: "file" },
  { relativePath: "src/App.tsx", label: "App.tsx", kind: "file" },
];

const DEFAULT_PREVIEW_FILE_CONTENTS: Record<string, string> = {
  "README.md":
    "# Doot Preview Workspace\n\nRead-only workspace file preview.\n",
  "src/main.rs": 'fn main() {\n    println!("Hello from Doot");\n}\n',
  "src/App.tsx": "export function App() {\n  return null;\n}\n",
};

// Resolves a registered preview workspace path by workspaceId, falling back to the raw identifier.
function resolvePreviewWorkspaceLookupKeys(workspaceId: string): string[] {
  const ws = previewStore.workspaces.find((entry) => entry.id === workspaceId);
  const keys = [normalizePreviewPathKey(workspaceId)];
  if (ws) {
    keys.unshift(normalizePreviewPathKey(ws.path));
  }
  return keys;
}

// Searches seeded browser-preview workspace files matching query with simple prefix/substring ranking.
export function previewSearchWorkspaceFiles(params: {
  workspacePath: string;
  query: string;
  forceRescan?: boolean;
  limit?: number;
}): WorkspaceFileSearchResponse {
  const key = normalizePreviewPathKey(params.workspacePath);
  const allEntries = previewStore.workspaceFiles.get(key) ?? [
    ...DEFAULT_PREVIEW_WORKSPACE_FILES,
  ];
  const normalizedQuery = params.query
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.?\//, "")
    .toLowerCase();
  const limit = Math.max(1, Math.min(200, params.limit ?? 80));

  const matched = normalizedQuery
    ? allEntries.filter(
        (entry) =>
          entry.label.toLowerCase().includes(normalizedQuery) ||
          entry.relativePath.toLowerCase().includes(normalizedQuery),
      )
    : allEntries;

  return {
    query: params.query,
    entries: matched.slice(0, limit).map((entry) => ({ ...entry })),
    truncated: matched.length > limit,
    rescanned: Boolean(params.forceRescan),
  };
}

// Lists direct children of one directory inside a browser-preview workspace under the unified path boundary.
export function previewListWorkspaceDirectory(params: {
  workspaceId: string;
  relativeDir?: string | null;
}): WorkspaceDirectoryListing {
  const cleanDir = normalizePreviewRelativePath(params.relativeDir ?? "", true);
  if (cleanDir === null) {
    throw new Error("工作区路径越界或包含不允许访问的路径");
  }
  const keys = resolvePreviewWorkspaceLookupKeys(params.workspaceId);
  const seeded =
    keys
      .map((key) => previewStore.workspaceFiles.get(key))
      .find((value) => value !== undefined) ?? DEFAULT_PREVIEW_WORKSPACE_FILES;

  const direct = new Map<string, WorkspaceDirectoryEntry>();
  const prefix = cleanDir ? `${cleanDir}/` : "";
  for (const item of seeded) {
    const cleanRel = normalizePreviewRelativePath(item.relativePath, false);
    if (!cleanRel) continue;
    if (prefix && !cleanRel.startsWith(prefix)) continue;
    const remainder = prefix ? cleanRel.slice(prefix.length) : cleanRel;
    if (!remainder) continue;
    const slashIndex = remainder.indexOf("/");
    const name = slashIndex === -1 ? remainder : remainder.slice(0, slashIndex);
    if (isPreviewGitMetadataName(name)) continue;
    const isDirectLeaf = slashIndex === -1;
    const kind = isDirectLeaf ? item.kind : "directory";
    const entryRel = prefix ? `${prefix}${name}` : name;
    const existing = direct.get(entryRel);
    if (existing && existing.kind === "directory") continue;
    direct.set(entryRel, {
      relativePath: entryRel,
      name,
      kind,
      sizeBytes: kind === "file" ? 128 : null,
      hidden: name.startsWith("."),
      ignored: PREVIEW_COMMON_IGNORED.has(name.toLowerCase()),
      isSymlink: false,
    });
  }

  const entries = [...direct.values()].sort((left, right) => {
    const rankDiff =
      Number(left.kind !== "directory") - Number(right.kind !== "directory");
    if (rankDiff !== 0) return rankDiff;
    const lowerDiff = left.name
      .toLowerCase()
      .localeCompare(right.name.toLowerCase());
    if (lowerDiff !== 0) return lowerDiff;
    return left.name.localeCompare(right.name);
  });

  return {
    relativeDir: cleanDir,
    entries: entries.slice(0, PREVIEW_DIR_MAX_ENTRIES),
    truncated: entries.length > PREVIEW_DIR_MAX_ENTRIES,
    maxEntries: PREVIEW_DIR_MAX_ENTRIES,
  };
}

// Reads a seeded or sample bounded file preview inside a browser-preview workspace under the path boundary.
export function previewReadWorkspaceFilePreview(params: {
  workspaceId: string;
  relativePath: string;
}): WorkspaceFilePreview {
  const cleanPath = normalizePreviewRelativePath(params.relativePath, false);
  if (cleanPath === null) {
    throw new Error("工作区路径越界或包含不允许访问的路径");
  }
  const keys = resolvePreviewWorkspaceLookupKeys(params.workspaceId);
  for (const key of keys) {
    const hit = previewStore.workspaceFilePreviews.get(key)?.get(cleanPath);
    if (hit) return { ...hit };
  }
  const sample = DEFAULT_PREVIEW_FILE_CONTENTS[cleanPath];
  if (sample !== undefined) {
    const ext = cleanPath.includes(".")
      ? (cleanPath.split(".").pop()?.toLowerCase() ?? null)
      : null;
    return {
      kind: "text",
      relativePath: cleanPath,
      content: sample,
      byteLength: new TextEncoder().encode(sample).byteLength,
      lineCount: sample
        .split(/\r?\n/)
        .filter((_, i, arr) => i < arr.length - 1 || Boolean(arr[i])).length,
      truncated: false,
      limitBytes: PREVIEW_MAX_BYTES,
      extension: ext,
    };
  }
  throw new Error("找不到指定的工作区文件或目录");
}

// Validates structured workspace references against seeded browser-preview workspace entries and issue overrides.
export function previewValidateWorkspaceReferences(params: {
  workspacePath: string;
  references: WorkspaceReference[];
}): WorkspaceReferenceValidation[] {
  const key = normalizePreviewPathKey(params.workspacePath);
  const entries = previewStore.workspaceFiles.get(key);
  const issueOverrides = previewStore.workspaceReferenceIssues.get(key);
  const entryMap = entries
    ? new Map(
        entries.map((entry) => [
          entry.relativePath.replace(/\\/g, "/").replace(/^\.\//, ""),
          entry,
        ]),
      )
    : null;

  return params.references.map((reference) => {
    const normalized = normalizePreviewRelativePath(
      reference.relativePath,
      false,
    );
    if (normalized === null) {
      return {
        relativePath: reference.relativePath,
        valid: false,
        kind: null,
        issue: "out_of_workspace",
      };
    }

    const explicitIssue =
      issueOverrides?.get(reference.relativePath) ??
      issueOverrides?.get(normalized);
    if (explicitIssue) {
      return {
        relativePath: reference.relativePath,
        valid: false,
        kind: null,
        issue: explicitIssue,
      };
    }

    if (entryMap) {
      const found = entryMap.get(normalized);
      if (!found) {
        return {
          relativePath: reference.relativePath,
          valid: false,
          kind: null,
          issue: "missing",
        };
      }
      return {
        relativePath: reference.relativePath,
        valid: true,
        kind: found.kind,
        issue: null,
      };
    }

    return {
      relativePath: reference.relativePath,
      valid: true,
      kind: reference.kind,
      issue: null,
    };
  });
}

// Updates the active preview watched expanded directories, enforcing the workspace path boundary and 64-dir cap.
export function previewWatchWorkspaceDirectories(params: {
  workspaceId: string | null;
  relativeDirs: string[];
}): void {
  if (!params.workspaceId || params.relativeDirs.length === 0) {
    previewStore.watchedWorkspaceId = null;
    previewStore.watchedWorkspaceDirs = [];
    return;
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of params.relativeDirs) {
    const clean = normalizePreviewRelativePath(raw, true);
    if (clean === null) {
      throw new Error("工作区路径越界或包含不允许访问的路径");
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      normalized.push(clean);
      if (normalized.length >= 64) break;
    }
  }
  previewStore.watchedWorkspaceId = params.workspaceId;
  previewStore.watchedWorkspaceDirs = normalized;
}

// Registers a preview listener for debounced expanded-directory change notifications.
export function previewOnWorkspaceDirectoriesChanged(
  onEvent: (event: WorkspaceDirectoriesChangedEvent) => void,
): () => void {
  previewStore.workspaceDirListeners.add(onEvent);
  return () => {
    previewStore.workspaceDirListeners.delete(onEvent);
  };
}
