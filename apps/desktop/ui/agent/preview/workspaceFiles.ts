/**
 * Browser-preview workspace file boundary, `@` file search, pre-submit reference validation,
 * single-level lazy directory listing, and 8 MiB read-only file preview mirror.
 */
import {
  WORKSPACE_EDIT_MAX_BYTES,
  WORKSPACE_PREVIEW_MAX_BYTES,
  type WorkspaceDirectoriesChangedEvent,
  type WorkspaceDirectoryEntry,
  type WorkspaceDirectoryListing,
  type WorkspaceFileConflictDiskContent,
  type WorkspaceFileEntry,
  type WorkspaceFilePreview,
  type WorkspaceFileSearchResponse,
  type WorkspaceFileWriteResult,
  type WorkspaceLineEnding,
  type WorkspaceReference,
  type WorkspaceReferenceValidation,
  type WriteWorkspaceFileRequest,
} from "@doot/contracts";
import { CommandFailure } from "../errors";
import { previewStore } from "./store";

const PREVIEW_DIR_MAX_ENTRIES = 2_000;
const UTF8_BOM_BYTES = new Uint8Array([0xef, 0xbb, 0xbf]);
const textEncoder = new TextEncoder();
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
    throw new CommandFailure({
      code: "invalid_workspace_path",
      message: "工作区路径无效或越界",
    });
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

// Computes a lowercase 64-character SHA-256 hex digest using WebCrypto with a deterministic fallback.
async function computePreviewSha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const copied = new Uint8Array(bytes.byteLength);
    copied.set(bytes);
    const digest = await crypto.subtle.digest("SHA-256", copied);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  }
  // Fallback for non-secure browser preview contexts without SubtleCrypto.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (const byte of bytes) {
    h1 = Math.imul(h1 ^ byte, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ byte, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`.repeat(
    4,
  );
}

// Detects dominant line ending style (`lf` vs `crlf`) in a decoded text string.
function detectPreviewLineEnding(text: string): WorkspaceLineEnding {
  let crlfCount = 0;
  let lfOnlyCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") {
      if (i > 0 && text[i - 1] === "\r") {
        crlfCount += 1;
      } else {
        lfOnlyCount += 1;
      }
    }
  }
  return crlfCount > 0 && crlfCount >= lfOnlyCount ? "crlf" : "lf";
}

// Restores target line endings and optional UTF-8 BOM into raw bytes matching Rust's `encode_text_for_disk`.
function encodePreviewTextForDisk(
  content: string,
  hasUtf8Bom: boolean,
  lineEnding: WorkspaceLineEnding,
): Uint8Array {
  const lfNormalized = content.replace(/\r\n/g, "\n");
  const finalText =
    lineEnding === "crlf" ? lfNormalized.replace(/\n/g, "\r\n") : lfNormalized;
  const needsBom = hasUtf8Bom && !finalText.startsWith("\uFEFF");
  const bodyBytes = textEncoder.encode(finalText);
  if (!needsBom) {
    return bodyBytes;
  }
  const combined = new Uint8Array(UTF8_BOM_BYTES.length + bodyBytes.length);
  combined.set(UTF8_BOM_BYTES, 0);
  combined.set(bodyBytes, UTF8_BOM_BYTES.length);
  return combined;
}

// Builds a default text preview entry from built-in browser-preview sample files when present.
async function buildDefaultSamplePreview(
  cleanPath: string,
): Promise<Extract<WorkspaceFilePreview, { kind: "text" }> | null> {
  const sample = DEFAULT_PREVIEW_FILE_CONTENTS[cleanPath];
  if (sample === undefined) return null;
  const ext = cleanPath.includes(".")
    ? (cleanPath.split(".").pop()?.toLowerCase() ?? null)
    : null;
  const raw = textEncoder.encode(sample);
  return {
    kind: "text",
    relativePath: cleanPath,
    content: sample,
    byteLength: raw.byteLength,
    lineCount: sample
      .split(/\r?\n/)
      .filter((_, i, arr) => i < arr.length - 1 || Boolean(arr[i])).length,
    truncated: false,
    limitBytes: WORKSPACE_PREVIEW_MAX_BYTES,
    extension: ext,
    revision: await computePreviewSha256Hex(raw),
    modifiedUnixMs: Date.now(),
    hasUtf8Bom: false,
    lineEnding: detectPreviewLineEnding(sample),
  };
}

// Checks whether a normalized workspace path matches a seeded preview directory entry.
function hasSeededPreviewDirectory(
  keys: readonly string[],
  cleanPath: string,
): boolean {
  for (const key of keys) {
    const dirHit = previewStore.workspaceFiles
      .get(key)
      ?.find(
        (entry) =>
          normalizePreviewRelativePath(entry.relativePath, false) ===
            cleanPath && entry.kind === "directory",
      );
    if (dirHit) return true;
  }
  return false;
}

// Looks up an existing preview file entry across seeded workspace keys or default samples.
async function resolveExistingPreviewEntry(
  keys: readonly string[],
  primaryKey: string,
  cleanPath: string,
): Promise<{
  existingKey: string | null;
  existingPreview: WorkspaceFilePreview | undefined;
}> {
  for (const key of keys) {
    const hit = previewStore.workspaceFilePreviews.get(key)?.get(cleanPath);
    if (hit) {
      return { existingKey: key, existingPreview: hit };
    }
  }
  const samplePreview = await buildDefaultSamplePreview(cleanPath);
  if (samplePreview) {
    return { existingKey: primaryKey, existingPreview: samplePreview };
  }
  return { existingKey: null, existingPreview: undefined };
}

// Evaluates CAS revision conflict against an existing preview file entry before committing a write.
async function checkPreviewWriteConflict(
  existingPreview: WorkspaceFilePreview,
  cleanPath: string,
  expectedRevision: string | null,
): Promise<Extract<WorkspaceFileWriteResult, { kind: "conflict" }> | null> {
  let currentRevision: string;
  let currentByteLength = existingPreview.byteLength;
  let currentModifiedUnixMs: number | null = Date.now();
  let diskContent: WorkspaceFileConflictDiskContent;

  if (existingPreview.kind === "text") {
    const rawExisting = encodePreviewTextForDisk(
      existingPreview.content,
      existingPreview.hasUtf8Bom,
      existingPreview.lineEnding,
    );
    currentRevision =
      existingPreview.revision ?? (await computePreviewSha256Hex(rawExisting));
    currentByteLength = existingPreview.byteLength;
    currentModifiedUnixMs = existingPreview.modifiedUnixMs;
    diskContent =
      existingPreview.truncated ||
      existingPreview.byteLength > WORKSPACE_EDIT_MAX_BYTES
        ? { kind: "too_large", limitBytes: WORKSPACE_EDIT_MAX_BYTES }
        : {
            kind: "text",
            content: existingPreview.content,
            hasUtf8Bom: existingPreview.hasUtf8Bom,
            lineEnding: existingPreview.lineEnding,
          };
  } else {
    currentRevision = await computePreviewSha256Hex(
      textEncoder.encode(
        `${existingPreview.kind}:${cleanPath}:${existingPreview.byteLength}`,
      ),
    );
    diskContent = { kind: "binary" };
  }

  if (expectedRevision === currentRevision) {
    return null;
  }
  return {
    kind: "conflict",
    relativePath: cleanPath,
    currentRevision,
    currentByteLength,
    currentModifiedUnixMs,
    diskContent,
  };
}

// Persists an encoded preview text buffer into memory and returns its saved write metadata.
async function commitPreviewWrite(
  targetKey: string,
  cleanPath: string,
  request: WriteWorkspaceFileRequest,
  encoded: Uint8Array,
): Promise<Extract<WorkspaceFileWriteResult, { kind: "saved" }>> {
  const nextRevision = await computePreviewSha256Hex(encoded);
  const modifiedUnixMs = Date.now();
  const displayContent = request.content.startsWith("\uFEFF")
    ? request.content.slice(1)
    : request.content;
  const normalizedDisplay =
    request.lineEnding === "crlf"
      ? displayContent.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n")
      : displayContent.replace(/\r\n/g, "\n");
  const ext = cleanPath.includes(".")
    ? (cleanPath.split(".").pop()?.toLowerCase() ?? null)
    : null;

  let map = previewStore.workspaceFilePreviews.get(targetKey);
  if (!map) {
    map = new Map<string, WorkspaceFilePreview>();
    previewStore.workspaceFilePreviews.set(targetKey, map);
  }
  map.set(cleanPath, {
    kind: "text",
    relativePath: cleanPath,
    content: normalizedDisplay,
    byteLength: encoded.byteLength,
    lineCount: normalizedDisplay
      .split(/\r?\n/)
      .filter((_, i, arr) => i < arr.length - 1 || Boolean(arr[i])).length,
    truncated: false,
    limitBytes: WORKSPACE_PREVIEW_MAX_BYTES,
    extension: ext,
    revision: nextRevision,
    modifiedUnixMs,
    hasUtf8Bom: request.hasUtf8Bom,
    lineEnding: request.lineEnding,
  });

  return {
    kind: "saved",
    relativePath: cleanPath,
    revision: nextRevision,
    byteLength: encoded.byteLength,
    modifiedUnixMs,
    hasUtf8Bom: request.hasUtf8Bom,
    lineEnding: request.lineEnding,
  };
}

// Reads a seeded or sample bounded file preview inside a browser-preview workspace under the path boundary.
export async function previewReadWorkspaceFilePreview(params: {
  workspaceId: string;
  relativePath: string;
}): Promise<WorkspaceFilePreview> {
  const cleanPath = normalizePreviewRelativePath(params.relativePath, false);
  if (cleanPath === null) {
    throw new CommandFailure({
      code: "invalid_workspace_path",
      message: "工作区路径无效或越界",
    });
  }
  const keys = resolvePreviewWorkspaceLookupKeys(params.workspaceId);
  if (hasSeededPreviewDirectory(keys, cleanPath)) {
    throw new CommandFailure({
      code: "workspace_path_not_file",
      message: "目标路径不是文件",
    });
  }
  for (const key of keys) {
    const hit = previewStore.workspaceFilePreviews.get(key)?.get(cleanPath);
    if (hit) {
      if (hit.kind === "text" && !hit.truncated && hit.revision === null) {
        const raw = encodePreviewTextForDisk(
          hit.content,
          hit.hasUtf8Bom,
          hit.lineEnding,
        );
        return {
          ...hit,
          revision: await computePreviewSha256Hex(raw),
          modifiedUnixMs: hit.modifiedUnixMs ?? Date.now(),
        };
      }
      return { ...hit };
    }
  }
  const samplePreview = await buildDefaultSamplePreview(cleanPath);
  if (samplePreview) {
    return samplePreview;
  }
  throw new CommandFailure({
    code: "workspace_entry_not_found",
    message: "工作区文件或目录不存在",
  });
}

// Atomically writes one UTF-8 text file in browser preview memory, mirroring Rust path boundary,
// 2 MiB editable cap, BOM/line-ending restoration, CAS conflict detection, and path-change handling.
export async function previewWriteWorkspaceFile(
  request: WriteWorkspaceFileRequest,
): Promise<WorkspaceFileWriteResult> {
  const cleanPath = normalizePreviewRelativePath(request.relativePath, false);
  if (cleanPath === null) {
    throw new CommandFailure({
      code: "invalid_workspace_path",
      message: "工作区路径无效或越界",
    });
  }

  const encoded = encodePreviewTextForDisk(
    request.content,
    request.hasUtf8Bom,
    request.lineEnding,
  );
  if (encoded.byteLength > WORKSPACE_EDIT_MAX_BYTES) {
    throw new CommandFailure({
      code: "workspace_file_too_large",
      message: "单文件编辑保存超过 2 MiB 上限",
    });
  }

  const keys = resolvePreviewWorkspaceLookupKeys(request.workspaceId);
  const primaryKey = keys[0] ?? normalizePreviewPathKey(request.workspaceId);
  if (hasSeededPreviewDirectory(keys, cleanPath)) {
    return {
      kind: "path_changed",
      relativePath: cleanPath,
      reason: "replaced_by_directory",
    };
  }

  const { existingKey, existingPreview } = await resolveExistingPreviewEntry(
    keys,
    primaryKey,
    cleanPath,
  );
  if (!existingPreview && !request.allowCreateIfMissing) {
    return {
      kind: "path_changed",
      relativePath: cleanPath,
      reason: "deleted",
    };
  }

  if (existingPreview && !request.force) {
    const conflict = await checkPreviewWriteConflict(
      existingPreview,
      cleanPath,
      request.expectedRevision,
    );
    if (conflict) return conflict;
  }

  return commitPreviewWrite(
    existingKey ?? primaryKey,
    cleanPath,
    request,
    encoded,
  );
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
      throw new CommandFailure({
        code: "invalid_workspace_path",
        message: "工作区路径无效或越界",
      });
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
