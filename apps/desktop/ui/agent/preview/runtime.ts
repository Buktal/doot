/**
 * In-memory browser-preview runtime operations used outside the Tauri desktop WebView and in unit tests.
 * Mirrors core/src/error.rs summaries, thread lifecycle semantics, pagination, FTS search, storage quota, and exports.
 */
import {
  AUTO_THREAD_TITLE_MAX_CHARS,
  isTurnStatusTerminal,
  turnItemDetailKey,
} from "../projection/reducer";
import {
  MAX_THREAD_TITLE_CHARS,
  MAX_TURN_ATTACHMENTS,
  MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
  RUNTIME_ERROR_REQUEST_CLOSED,
  RUNTIME_ERROR_STORAGE_QUOTA_EXCEEDED,
  RUNTIME_ERROR_THREAD_NOT_FOUND,
  RUNTIME_ERROR_TURN_NOT_ACTIVE,
  RUNTIME_ERROR_WORKSPACE_HAS_THREADS,
} from "../runtimeConstants";
import type {
  ArchivedThreadsQuery,
  BatchDeleteThreadsResult,
  BatchThreadDeletePreview,
  CreateThreadInput,
  DeleteThreadResult,
  HistoryPageDirection,
  PermissionMode,
  ProviderCatalogSnapshot,
  ProviderDescription,
  ProviderSettings,
  StageAttachmentInput,
  StagedAttachment,
  StorageQuotaStatus,
  StreamMessage,
  Thread,
  ThreadDeletePreview,
  ThreadExportFormat,
  ThreadExportResult,
  ThreadHistoryPage,
  ThreadSearchQuery,
  ThreadSearchResponse,
  ThreadSnapshot,
  Turn,
  TurnInput,
  TurnItemDetail,
  Workspace,
  WorkspaceFileEntry,
  WorkspaceFileSearchResponse,
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "../types";
import {
  formatPreviewExportContent,
  sanitizePreviewExportFileName,
} from "./export";
import { buildPreviewAnchorWindow, buildPreviewHistoryPage } from "./history";
import { searchPreviewThreads } from "./search";
import {
  buildPreviewCatalogKey,
  buildPreviewSnapshot,
  commitPreviewThreadMetadata,
  currentPreviewQuotaStatus,
  emitPreviewEvent,
  getPreviewThreadState,
  type PreviewSeedThreadData,
  previewStore,
  pushPreviewStreamMessage,
  reclaimPreviewQuotaAfterDelete,
  resetPreviewRuntimeData,
  seedPreviewRuntimeData,
  seedPreviewStorageQuota,
} from "./store";

export {
  buildPreviewSnapshot,
  currentPreviewQuotaStatus,
  MAX_THREAD_TITLE_CHARS,
  type PreviewSeedThreadData,
  pushPreviewStreamMessage,
  RUNTIME_ERROR_REQUEST_CLOSED,
  RUNTIME_ERROR_TURN_NOT_ACTIVE,
  resetPreviewRuntimeData,
  seedPreviewRuntimeData,
  seedPreviewStorageQuota,
};

// Normalizes a path string for browser-preview deduplication when running outside Tauri.
function normalizePreviewKey(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

// Extracts the trailing folder name for browser-preview workspaces.
function previewFolderName(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/[\\/]+$/, "");
  const segments = cleaned.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? cleaned;
}

// Orders active threads matching core/src/store.rs: pinned first (most recently pinned first), then updatedAt DESC.
function compareActiveThreads(a: Thread, b: Thread): number {
  const aPinned = a.pinnedAt !== null;
  const bPinned = b.pinnedAt !== null;
  if (aPinned !== bPinned) return aPinned ? -1 : 1;
  if (a.pinnedAt !== null && b.pinnedAt !== null && a.pinnedAt !== b.pinnedAt) {
    return b.pinnedAt - a.pinnedAt;
  }
  return b.updatedAt - a.updatedAt;
}

// Lists preview workspaces ordered by most recently opened.
export function previewListWorkspaces(): Workspace[] {
  return [...previewStore.workspaces].sort(
    (a, b) => b.lastOpenedAt - a.lastOpenedAt,
  );
}

// Registers or updates a workspace entry in browser preview memory.
export function previewRegisterWorkspace(path: string): Workspace {
  const key = normalizePreviewKey(path);
  const now = Date.now();
  const existing = previewStore.workspaces.find(
    (ws) => normalizePreviewKey(ws.path) === key,
  );
  if (existing) {
    existing.lastOpenedAt = now;
    return { ...existing };
  }
  const created: Workspace = {
    id: crypto.randomUUID(),
    path: path.trim(),
    name: previewFolderName(path),
    available: true,
    isGitRepo: false,
    gitBranch: null,
    lastOpenedAt: now,
  };
  previewStore.workspaces = [created, ...previewStore.workspaces];
  return created;
}

// Relocates a workspace path in browser preview memory and updates its bound threads.
export function previewRelocateWorkspace(
  workspaceId: string,
  path: string,
): Workspace {
  const now = Date.now();
  const name = previewFolderName(path);
  previewStore.workspaces = previewStore.workspaces.map((ws) =>
    ws.id === workspaceId
      ? { ...ws, path: path.trim(), name, available: true, lastOpenedAt: now }
      : ws,
  );
  previewStore.threads = previewStore.threads.map((thread) =>
    thread.workspaceId === workspaceId
      ? { ...thread, workspace: path.trim() }
      : thread,
  );
  const updated = previewStore.workspaces.find((ws) => ws.id === workspaceId);
  if (!updated) throw new Error("请选择有效的工作目录");
  return { ...updated };
}

// Removes a workspace in browser preview memory if no active or archived threads remain bound to it.
export function previewRemoveWorkspace(workspaceId: string): void {
  const hasThreads = previewStore.threads.some(
    (thread) => thread.workspaceId === workspaceId,
  );
  if (hasThreads) {
    throw new Error(RUNTIME_ERROR_WORKSPACE_HAS_THREADS);
  }
  previewStore.workspaces = previewStore.workspaces.filter(
    (ws) => ws.id !== workspaceId,
  );
}

// Default sample files exposed in browser preview when a workspace has not been explicitly seeded.
const DEFAULT_PREVIEW_WORKSPACE_FILES: readonly WorkspaceFileEntry[] = [
  { relativePath: "README.md", label: "README.md", kind: "file" },
  { relativePath: "src", label: "src", kind: "directory" },
  { relativePath: "src/main.rs", label: "main.rs", kind: "file" },
  { relativePath: "src/App.tsx", label: "App.tsx", kind: "file" },
];

// Searches seeded browser-preview workspace files matching query with simple prefix/substring ranking.
export function previewSearchWorkspaceFiles(params: {
  workspacePath: string;
  query: string;
  forceRescan?: boolean;
  limit?: number;
}): WorkspaceFileSearchResponse {
  const key = normalizePreviewKey(params.workspacePath);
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

// Validates structured workspace references against seeded browser-preview workspace entries and issue overrides.
export function previewValidateWorkspaceReferences(params: {
  workspacePath: string;
  references: WorkspaceReference[];
}): WorkspaceReferenceValidation[] {
  const key = normalizePreviewKey(params.workspacePath);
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
    const raw = reference.relativePath.trim();
    const normalized = raw
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");

    if (
      !normalized ||
      raw.startsWith("/") ||
      raw.startsWith("\\") ||
      /^[A-Za-z]:/.test(raw) ||
      normalized
        .split("/")
        .some((segment) => segment === ".." || segment === ".git")
    ) {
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

// Lists active preview threads ordered pinned-first, then by updatedAt descending.
export function previewListThreads(): Thread[] {
  return previewStore.threads
    .filter((thread) => thread.archivedAt === null)
    .sort(compareActiveThreads);
}

// Searches active preview threads using the browser-preview search mirror.
export function previewSearchThreads(
  query: ThreadSearchQuery,
): ThreadSearchResponse {
  const turnsByThreadId = new Map<string, readonly Turn[]>();
  for (const [threadId, state] of previewStore.states.entries()) {
    turnsByThreadId.set(threadId, state.turns);
  }
  return searchPreviewThreads({
    query,
    workspaces: previewStore.workspaces,
    threads: previewStore.threads,
    turnsByThreadId,
  });
}

// Creates a preview thread when storage quota allows writes.
export function previewCreateThread(input: CreateThreadInput): Thread {
  if (currentPreviewQuotaStatus().readOnly) {
    throw new Error(
      `${RUNTIME_ERROR_STORAGE_QUOTA_EXCEEDED}，当前处于只读模式，请导出备份或删除旧会话后重试`,
    );
  }
  const workspace = previewRegisterWorkspace(input.workspace);
  const now = Date.now();
  const created: Thread = {
    id: crypto.randomUUID(),
    workspaceId: workspace.id,
    workspace: workspace.path,
    provider: input.provider,
    title: null,
    titleLocked: false,
    nativeSession: null,
    permissionMode: input.permissionMode ?? "read_only",
    modelId: input.modelId ?? null,
    reasoningEffort: input.reasoningEffort ?? null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  previewStore.threads = [created, ...previewStore.threads];
  return created;
}

// Validates and persists a manual locked title for one preview thread.
export function previewRenameThread(threadId: string, title: string): Thread {
  const normalized = title.replace(/[\r\n]+/g, " ").trim();
  if (!normalized) {
    throw new Error("会话标题不能为空");
  }
  if (Array.from(normalized).length > MAX_THREAD_TITLE_CHARS) {
    throw new Error("会话标题不能超过 120 个字符");
  }
  const existing = previewStore.threads.find((entry) => entry.id === threadId);
  if (!existing) {
    throw new Error(RUNTIME_ERROR_THREAD_NOT_FOUND);
  }
  return commitPreviewThreadMetadata({
    ...existing,
    title: normalized,
    titleLocked: true,
  });
}

// Pins or unpins a non-archived preview thread and broadcasts updated metadata.
export function previewSetThreadPinned(
  threadId: string,
  pinned: boolean,
): Thread {
  const existing = previewStore.threads.find((entry) => entry.id === threadId);
  if (!existing) {
    throw new Error(RUNTIME_ERROR_THREAD_NOT_FOUND);
  }
  if (pinned && existing.archivedAt !== null) {
    throw new Error("已归档会话无法置顶");
  }
  return commitPreviewThreadMetadata({
    ...existing,
    pinnedAt: pinned ? Date.now() : null,
  });
}

// Default sample catalogs exposed in browser preview when no explicit test catalog is seeded.
const DEFAULT_PREVIEW_CATALOGS: Record<string, ProviderCatalogSnapshot> = {
  claude: {
    models: [
      {
        id: "claude-sonnet-4-6",
        displayName: "Claude Sonnet 4.6",
        description: "Balanced reasoning and coding speed",
        supportsVision: true,
        effortLevels: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
      {
        id: "claude-opus-4-6",
        displayName: "Claude Opus 4.6",
        description: "Deep reasoning for complex engineering tasks",
        supportsVision: true,
        effortLevels: ["low", "medium", "high", "max"],
        defaultEffort: "high",
      },
    ],
    slashCommands: [
      {
        name: "review",
        description: "Review local workspace changes",
        argumentHint: "[path]",
        source: "native",
      },
      {
        name: "init",
        description: "Initialize project guidance",
        argumentHint: null,
        source: "native",
      },
    ],
    fetchedAt: Date.now(),
    stale: false,
    error: null,
  },
  codex: {
    models: [
      {
        id: "gpt-5.4",
        displayName: "GPT-5.4",
        description: "Flagship coding model",
        supportsVision: true,
        effortLevels: ["low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
      },
      {
        id: "gpt-5.4-mini",
        displayName: "GPT-5.4 Mini",
        description: "Fast lightweight coding model",
        supportsVision: false,
        effortLevels: ["low", "medium"],
        defaultEffort: "low",
      },
    ],
    slashCommands: [],
    fetchedAt: Date.now(),
    stale: false,
    error: null,
  },
  antigravity: {
    models: [
      {
        id: "gemini-2.5-pro",
        displayName: "Gemini 2.5 Pro",
        description: "High capability multimodal model",
        supportsVision: true,
        effortLevels: ["low", "medium", "high"],
        defaultEffort: "medium",
      },
      {
        id: "gemini-2.5-flash",
        displayName: "Gemini 2.5 Flash",
        description: "Low-latency coding assistant",
        supportsVision: true,
        effortLevels: ["low", "medium"],
        defaultEffort: "low",
      },
    ],
    slashCommands: [
      {
        name: "plan",
        description: "Create a structured execution plan",
        argumentHint: "<goal>",
        source: "native",
      },
    ],
    fetchedAt: Date.now(),
    stale: false,
    error: null,
  },
};

// Returns a seeded, fetcher-produced, or default preview provider catalog snapshot.
export async function previewListProviderCatalog(params: {
  settings: ProviderSettings;
  workspacePath: string;
  forceRefresh?: boolean;
}): Promise<ProviderCatalogSnapshot> {
  const provider = params.settings.provider.trim().toLowerCase();
  if (previewStore.providerCatalogFetcher) {
    return previewStore.providerCatalogFetcher({
      provider,
      workspacePath: params.workspacePath,
      forceRefresh: Boolean(params.forceRefresh),
    });
  }
  const exact = previewStore.providerCatalogs.get(
    buildPreviewCatalogKey(provider, params.workspacePath),
  );
  if (exact) return { ...exact };
  const wildcard = previewStore.providerCatalogs.get(
    buildPreviewCatalogKey(provider, ""),
  );
  if (wildcard) return { ...wildcard };
  const fallback = DEFAULT_PREVIEW_CATALOGS[provider];
  if (fallback) {
    return {
      ...fallback,
      models: fallback.models.map((m) => ({
        ...m,
        effortLevels: [...m.effortLevels],
      })),
      slashCommands: fallback.slashCommands.map((c) => ({ ...c })),
    };
  }
  return {
    models: [],
    slashCommands: [],
    fetchedAt: Date.now(),
    stale: false,
    error: null,
  };
}

// Updates a single preview thread's permission mode without modifying any other thread.
export function previewSetThreadPermissionMode(
  threadId: string,
  permissionMode: PermissionMode,
): Thread {
  const existing = previewStore.threads.find((entry) => entry.id === threadId);
  if (!existing) {
    throw new Error(RUNTIME_ERROR_THREAD_NOT_FOUND);
  }
  return commitPreviewThreadMetadata({
    ...existing,
    permissionMode,
  });
}

// Updates a single preview thread's execution settings (permission mode, model, effort) without mutating other threads.
export function previewSetThreadExecutionSettings(params: {
  threadId: string;
  permissionMode?: PermissionMode;
  modelId?: string | null;
  reasoningEffort?: string | null;
}): Thread {
  const existing = previewStore.threads.find(
    (entry) => entry.id === params.threadId,
  );
  if (!existing) {
    throw new Error(RUNTIME_ERROR_THREAD_NOT_FOUND);
  }
  const nextModelId =
    params.modelId === undefined
      ? existing.modelId
      : params.modelId?.trim() || null;
  const nextEffort =
    params.reasoningEffort === undefined
      ? existing.reasoningEffort
      : params.reasoningEffort?.trim() || null;
  return commitPreviewThreadMetadata({
    ...existing,
    permissionMode: params.permissionMode ?? existing.permissionMode,
    modelId: nextModelId,
    reasoningEffort: nextEffort,
  });
}

// Archives an idle preview thread while rejecting threads with active turns or pending interactions.
export function previewArchiveThread(threadId: string): Thread {
  const existing = previewStore.threads.find((entry) => entry.id === threadId);
  if (!existing) {
    throw new Error(RUNTIME_ERROR_THREAD_NOT_FOUND);
  }
  const state = previewStore.states.get(threadId);
  const hasActiveTurn =
    state?.turns.some((turn) => !isTurnStatusTerminal(turn.status)) ?? false;
  const hasPendingRequests = (state?.requests.length ?? 0) > 0;
  if (hasActiveTurn || hasPendingRequests) {
    throw new Error("会话有正在执行的轮次或待处理交互，请先停止后再归档");
  }
  return commitPreviewThreadMetadata({
    ...existing,
    pinnedAt: null,
    archivedAt: existing.archivedAt ?? Date.now(),
  });
}

// Restores an archived preview thread back to its workspace's active list.
export function previewRestoreThread(threadId: string): Thread {
  const existing = previewStore.threads.find((entry) => entry.id === threadId);
  if (!existing) {
    throw new Error(RUNTIME_ERROR_THREAD_NOT_FOUND);
  }
  return commitPreviewThreadMetadata({
    ...existing,
    archivedAt: null,
  });
}

// Lists archived preview threads filtered by workspace, keyword, and sort order.
export function previewListArchivedThreads(
  query: ArchivedThreadsQuery,
): Thread[] {
  const needle = query.query?.trim().toLowerCase() ?? "";
  const workspaceNameById = new Map(
    previewStore.workspaces.map((ws) => [ws.id, ws.name.toLowerCase()]),
  );
  return previewStore.threads
    .filter((thread) => {
      if (thread.archivedAt === null) return false;
      if (
        query.workspaceId !== null &&
        thread.workspaceId !== query.workspaceId
      ) {
        return false;
      }
      if (!needle) return true;
      const wsName = thread.workspaceId
        ? (workspaceNameById.get(thread.workspaceId) ?? "")
        : "";
      return (
        (thread.title?.toLowerCase().includes(needle) ?? false) ||
        thread.provider.provider.toLowerCase().includes(needle) ||
        thread.workspace.toLowerCase().includes(needle) ||
        wsName.includes(needle)
      );
    })
    .sort((a, b) => {
      const diff =
        query.sort === "createdAt"
          ? b.createdAt - a.createdAt
          : b.updatedAt - a.updatedAt;
      if (diff !== 0) return diff;
      return (b.archivedAt ?? 0) - (a.archivedAt ?? 0);
    });
}

// Summarizes batch deletion impact across preview threads.
export function previewBatchDeleteImpact(
  threadIds: string[],
): BatchThreadDeletePreview {
  const uniqueIds = Array.from(new Set(threadIds));
  let threadCount = 0;
  let totalLocalTurnCount = 0;
  let nativeSessionCount = 0;
  let activeTurnCount = 0;
  let pendingInteractionCount = 0;
  for (const threadId of uniqueIds) {
    const existing = previewStore.threads.find(
      (entry) => entry.id === threadId,
    );
    if (!existing) continue;
    threadCount += 1;
    const state = previewStore.states.get(threadId);
    totalLocalTurnCount += state?.turns.length ?? 0;
    if (existing.nativeSession?.trim()) {
      nativeSessionCount += 1;
    }
    if (state?.turns.some((turn) => !isTurnStatusTerminal(turn.status))) {
      activeTurnCount += 1;
    }
    pendingInteractionCount += state?.requests.length ?? 0;
  }
  return {
    threadCount,
    totalLocalTurnCount,
    nativeSessionCount,
    activeTurnCount,
    pendingInteractionCount,
  };
}

// Permanently deletes archived preview threads and updates preview storage quota.
export function previewDeleteArchivedThreads(
  threadIds: string[],
): BatchDeleteThreadsResult {
  const uniqueIds = Array.from(new Set(threadIds));
  const deletedThreadIds: string[] = [];
  const skippedThreadIds: string[] = [];
  for (const threadId of uniqueIds) {
    const existing = previewStore.threads.find(
      (entry) => entry.id === threadId,
    );
    if (!existing || existing.archivedAt === null) {
      skippedThreadIds.push(threadId);
      continue;
    }
    deletedThreadIds.push(threadId);
    previewStore.states.delete(threadId);
  }
  const deletedSet = new Set(deletedThreadIds);
  previewStore.threads = previewStore.threads.filter(
    (entry) => !deletedSet.has(entry.id),
  );
  if (deletedThreadIds.length > 0) {
    reclaimPreviewQuotaAfterDelete();
  }
  return {
    deletedThreadIds,
    skippedThreadIds,
    reclaimedPages: deletedThreadIds.length > 0 ? 16 : 0,
  };
}

// Summarizes single-thread deletion impact in browser preview memory.
export function previewSingleDeleteImpact(
  threadId: string,
): ThreadDeletePreview {
  const existing = previewStore.threads.find((entry) => entry.id === threadId);
  if (!existing) {
    throw new Error(RUNTIME_ERROR_THREAD_NOT_FOUND);
  }
  const state = previewStore.states.get(threadId);
  const turns = state?.turns ?? [];
  const hasActiveTurn = turns.some(
    (turn) => !isTurnStatusTerminal(turn.status),
  );
  return {
    threadId: existing.id,
    threadTitle: existing.title,
    provider: existing.provider.provider,
    localTurnCount: turns.length,
    hasActiveTurn,
    pendingInteractionCount: state?.requests.length ?? 0,
    hasNativeSession: Boolean(existing.nativeSession?.trim()),
    isArchived: existing.archivedAt !== null,
  };
}

// Permanently deletes one preview thread and emits an updated storage quota status.
export function previewDeleteThread(threadId: string): DeleteThreadResult {
  const existing = previewStore.threads.find((entry) => entry.id === threadId);
  if (!existing) {
    throw new Error(RUNTIME_ERROR_THREAD_NOT_FOUND);
  }
  const state = previewStore.states.get(threadId);
  const stoppedActiveTurn =
    state?.turns.some((turn) => !isTurnStatusTerminal(turn.status)) ?? false;
  const closedPendingInteractions = state?.requests.length ?? 0;
  previewStore.threads = previewStore.threads.filter(
    (entry) => entry.id !== threadId,
  );
  previewStore.states.delete(threadId);
  reclaimPreviewQuotaAfterDelete();
  return {
    threadId,
    stoppedActiveTurn,
    closedPendingInteractions,
    reclaimedPages: 8,
  };
}

// Lists preview provider capability descriptors mirrored from the Rust adapters.
export function previewListProviders(): ProviderDescription[] {
  return previewStore.providers.map((entry) => ({
    ...entry,
    capabilities: { ...entry.capabilities },
  }));
}

// Infers a simple MIME type from a filename extension for browser-preview attachment staging.
function inferPreviewMime(fileName: string, explicit?: string | null): string {
  if (explicit?.trim()) return explicit.trim().toLowerCase();
  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "pdf":
      return "application/pdf";
    case "md":
      return "text/markdown";
    case "json":
      return "application/json";
    case "txt":
    case "log":
      return "text/plain";
    default:
      return "application/octet-stream";
  }
}

// Stages one attachment in browser-preview memory enforcing quota and 50 MiB limits.
export function previewStageAttachment(params: {
  scopeKey: string;
  stagingId?: string | null;
  input: StageAttachmentInput;
}): StagedAttachment {
  if (currentPreviewQuotaStatus().readOnly) {
    throw new Error(
      `${RUNTIME_ERROR_STORAGE_QUOTA_EXCEEDED}，当前处于只读模式，请导出备份或删除旧会话后重试`,
    );
  }
  const rawId = params.stagingId?.trim();
  const id = rawId
    ? rawId.startsWith("pending-")
      ? rawId
      : `pending-${rawId}`
    : `pending-${crypto.randomUUID()}`;

  let fileName: string;
  let mimeType: string;
  let sizeBytes: number;
  let source = params.input.source;
  let thumbnailDataUrl: string | null = null;

  if (params.input.kind === "localFile") {
    const parts = params.input.path.split(/[\\/]/).filter(Boolean);
    fileName = parts[parts.length - 1] ?? "attachment";
    mimeType = inferPreviewMime(fileName);
    sizeBytes = 1024;
  } else if (params.input.kind === "inlineBytes") {
    fileName = params.input.fileName || "clipboard-attachment";
    mimeType = inferPreviewMime(fileName, params.input.mimeType);
    const cleaned = params.input.dataBase64.replace(/\s+/g, "");
    sizeBytes = Math.floor((cleaned.length * 3) / 4);
    if (mimeType.startsWith("image/") && sizeBytes <= 32 * 1024) {
      thumbnailDataUrl = `data:${mimeType};base64,${cleaned}`;
    }
    if (mimeType.startsWith("image/")) {
      previewStore.claimedPreviews.set(
        id,
        `data:${mimeType};base64,${cleaned}`,
      );
    }
  } else {
    fileName = params.input.fileName?.trim() || `pasted-text-${Date.now()}.txt`;
    if (!fileName.toLowerCase().endsWith(".txt")) fileName += ".txt";
    mimeType = "text/plain";
    sizeBytes = new TextEncoder().encode(params.input.text).byteLength;
    source = params.input.source;
  }

  if (sizeBytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES) {
    throw new Error("单次提交附件合计体积不能超过 50 MiB");
  }

  const staged: StagedAttachment = {
    id,
    fileName,
    mimeType,
    sizeBytes,
    source,
    thumbnailDataUrl,
  };
  previewStore.stagedAttachments.set(id, staged);
  return staged;
}

// Cancels or removes a staged attachment from browser-preview memory.
export function previewCancelStagedAttachment(attachmentId: string): void {
  previewStore.stagedAttachments.delete(attachmentId);
  previewStore.claimedPreviews.delete(attachmentId);
}

// Reads a staged or claimed image preview data URL in browser-preview memory.
export function previewGetAttachmentPreview(params: {
  threadId: string | null;
  attachmentId: string;
}): string | null {
  const key = params.threadId
    ? `${params.threadId}:${params.attachmentId}`
    : params.attachmentId;
  return (
    previewStore.claimedPreviews.get(key) ??
    previewStore.claimedPreviews.get(params.attachmentId) ??
    previewStore.stagedAttachments.get(params.attachmentId)?.thumbnailDataUrl ??
    null
  );
}

// Submits and simulates a streaming preview turn with idempotent turnId handling.
export function previewSendTurn(params: {
  threadId: string;
  turnId: string;
  prompt: string;
  input?: TurnInput;
}): void {
  const trimmed = params.prompt.trim();
  const attachments = params.input?.attachments ?? [];
  const references = params.input?.references ?? [];
  if (!trimmed && attachments.length === 0 && references.length === 0) {
    throw new Error("请输入消息");
  }
  if (attachments.length > MAX_TURN_ATTACHMENTS) {
    throw new Error("单次提交最多可附带 8 个附件");
  }
  const totalBytes = attachments.reduce((sum, item) => sum + item.sizeBytes, 0);
  if (totalBytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES) {
    throw new Error("单次提交附件合计体积不能超过 50 MiB");
  }
  const targetThread = previewStore.threads.find(
    (entry) => entry.id === params.threadId,
  );
  if (targetThread && targetThread.archivedAt !== null) {
    throw new Error("已归档会话为只读状态，请先恢复后再发送消息");
  }
  const state = getPreviewThreadState(params.threadId);
  const existing = state.turns.find((turn) => turn.id === params.turnId);
  if (existing) {
    if (existing.prompt === params.prompt) return;
    throw new Error("命令 ID 已用于其他消息");
  }
  if (currentPreviewQuotaStatus().readOnly) {
    throw new Error(
      `${RUNTIME_ERROR_STORAGE_QUOTA_EXCEEDED}，当前处于只读模式，请导出备份或删除旧会话后重试`,
    );
  }
  const startedAt = Date.now();
  const claimedAttachments = attachments.map((item) => {
    const previewUrl =
      previewStore.claimedPreviews.get(item.id) ?? item.thumbnailDataUrl;
    if (previewUrl) {
      previewStore.claimedPreviews.set(
        `${params.threadId}:${item.id}`,
        previewUrl,
      );
    }
    previewStore.stagedAttachments.delete(item.id);
    return {
      ...item,
      claimedPath: `/preview/attachments/${params.threadId}/${item.id}`,
    };
  });
  const autoTitleSource =
    trimmed || claimedAttachments[0]?.fileName || "Untitled";
  const turn: Turn = {
    id: params.turnId,
    prompt: params.prompt,
    response: "",
    status: "starting",
    permissionMode:
      params.input?.permissionMode ??
      targetThread?.permissionMode ??
      "read_only",
    attachments: claimedAttachments,
    references: params.input?.references ?? [],
    queue: null,
    error: null,
    items: [],
    failure: null,
    startedAt,
    completedAt: null,
  };
  state.turns.push(turn);
  previewStore.threads = previewStore.threads.map((thread) =>
    thread.id === params.threadId
      ? {
          ...thread,
          title: thread.titleLocked
            ? thread.title
            : (thread.title ??
              autoTitleSource.slice(0, AUTO_THREAD_TITLE_MAX_CHARS)),
          updatedAt: startedAt,
        }
      : thread,
  );
  state.seq += 1;
  emitPreviewEvent(params.threadId, {
    type: "event",
    seq: state.seq,
    change: { type: "turnAdded", turn: { ...turn, items: [] } },
  });
  const reply = `[Preview] Received: ${params.prompt}`;
  const textItemId = `text-${params.turnId}-0`;
  setTimeout(() => {
    turn.status = "running";
    state.seq += 1;
    emitPreviewEvent(params.threadId, {
      type: "event",
      seq: state.seq,
      change: {
        type: "turnState",
        turnId: params.turnId,
        status: "running",
        error: null,
        failure: null,
        completedAt: null,
        queue: null,
      },
    });
    turn.response += reply;
    turn.items.push({
      kind: "assistant_text",
      id: textItemId,
      text: reply,
      createdAt: Date.now(),
    });
    state.seq += 1;
    emitPreviewEvent(params.threadId, {
      type: "event",
      seq: state.seq,
      change: {
        type: "textDelta",
        turnId: params.turnId,
        itemId: textItemId,
        text: reply,
      },
    });
    const completedAt = Date.now();
    turn.status = "completed";
    turn.completedAt = completedAt;
    state.seq += 1;
    emitPreviewEvent(params.threadId, {
      type: "event",
      seq: state.seq,
      change: {
        type: "turnState",
        turnId: params.turnId,
        status: "completed",
        error: null,
        failure: null,
        completedAt,
        queue: null,
      },
    });
  }, 80);
}

// Closes one pending preview interaction request and broadcasts interactionClosed.
export function previewRespondInteraction(
  threadId: string,
  requestId: string,
): void {
  const state = getPreviewThreadState(threadId);
  const index = state.requests.findIndex((request) => request.id === requestId);
  if (index === -1) {
    throw new Error(RUNTIME_ERROR_REQUEST_CLOSED);
  }
  state.requests.splice(index, 1);
  state.seq += 1;
  emitPreviewEvent(threadId, {
    type: "event",
    seq: state.seq,
    change: { type: "interactionClosed", requestId },
  });
}

// Interrupts an active preview turn and closes its pending interactions.
export function previewInterruptTurn(threadId: string, turnId: string): void {
  const state = getPreviewThreadState(threadId);
  const turn = state.turns.find((entry) => entry.id === turnId);
  if (!turn || isTurnStatusTerminal(turn.status)) {
    throw new Error(RUNTIME_ERROR_TURN_NOT_ACTIVE);
  }
  if (turn.status === "stopping") return;
  if (turn.status === "queued") {
    const completedAt = Date.now();
    turn.status = "interrupted";
    turn.completedAt = completedAt;
    turn.queue = null;
    state.seq += 1;
    emitPreviewEvent(threadId, {
      type: "event",
      seq: state.seq,
      change: {
        type: "turnState",
        turnId,
        status: "interrupted",
        error: null,
        failure: null,
        completedAt,
        queue: null,
      },
    });
    return;
  }
  turn.status = "stopping";
  state.seq += 1;
  emitPreviewEvent(threadId, {
    type: "event",
    seq: state.seq,
    change: {
      type: "turnState",
      turnId,
      status: "stopping",
      error: null,
      failure: null,
      completedAt: null,
      queue: null,
    },
  });
  const openIds = state.requests.map((request) => request.id);
  state.requests = [];
  for (const requestId of openIds) {
    state.seq += 1;
    emitPreviewEvent(threadId, {
      type: "event",
      seq: state.seq,
      change: { type: "interactionClosed", requestId },
    });
  }
  const completedAt = Date.now();
  turn.status = "interrupted";
  turn.completedAt = completedAt;
  state.seq += 1;
  emitPreviewEvent(threadId, {
    type: "event",
    seq: state.seq,
    change: {
      type: "turnState",
      turnId,
      status: "interrupted",
      error: null,
      failure: null,
      completedAt,
      queue: null,
    },
  });
}

// Builds one bounded older/newer preview history page relative to cursor.
export function previewGetThreadHistoryPage(params: {
  threadId: string;
  cursor: string;
  direction: HistoryPageDirection;
}): ThreadHistoryPage {
  const state = getPreviewThreadState(params.threadId);
  return buildPreviewHistoryPage({
    threadId: params.threadId,
    seq: state.seq,
    turns: state.turns,
    cursor: params.cursor,
    direction: params.direction,
    maxTurns: state.pageMaxTurns,
    maxBytes: state.pageMaxBytes,
  });
}

// Builds a bounded contiguous preview history window centered on turnId.
export function previewGetThreadHistoryAroundTurn(params: {
  threadId: string;
  turnId: string;
}): ThreadHistoryPage {
  const state = getPreviewThreadState(params.threadId);
  return buildPreviewAnchorWindow({
    threadId: params.threadId,
    seq: state.seq,
    turns: state.turns,
    turnId: params.turnId,
    maxTurns: state.pageMaxTurns,
    maxBytes: state.pageMaxBytes,
  });
}

// Resolves full on-demand reasoning or tool item details from preview state.
export function previewGetTurnItemDetail(params: {
  threadId: string;
  turnId: string;
  itemId: string;
}): TurnItemDetail {
  const state = getPreviewThreadState(params.threadId);
  const seeded = state.itemDetails.get(
    turnItemDetailKey(params.turnId, params.itemId),
  );
  if (seeded) return seeded;
  const turn = state.turns.find((entry) => entry.id === params.turnId);
  const item = turn?.items.find((entry) => entry.id === params.itemId);
  if (item?.kind === "reasoning") {
    return {
      kind: "reasoning",
      itemId: item.id,
      text: item.text,
      truncated: item.truncated,
    };
  }
  if (item?.kind === "tool_call") {
    return {
      kind: "tool_call",
      itemId: item.id,
      input: item.input,
      inputTruncated: item.inputTruncated,
      output: item.output,
      outputTruncated: item.outputTruncated,
      result: item.result,
      resultTruncated: item.resultTruncated,
      error: item.error,
    };
  }
  throw new Error("轮次项不存在或不包含按需详情");
}

// Registers a preview stream subscriber, emits the initial snapshot, and returns its unsubscribe callback.
export function previewSubscribeThread(
  threadId: string,
  onMessage: (message: StreamMessage) => void,
): () => void {
  const state = getPreviewThreadState(threadId);
  state.listeners.add(onMessage);
  onMessage({ type: "snapshot", snapshot: buildPreviewSnapshot(threadId) });
  return () => {
    state.listeners.delete(onMessage);
  };
}

// Registers a listener for preview storage quota changes and returns an unsubscribe callback.
export function previewSubscribeStorageQuota(
  onStatus: (status: StorageQuotaStatus) => void,
): () => void {
  previewStore.quotaListeners.add(onStatus);
  return () => {
    previewStore.quotaListeners.delete(onStatus);
  };
}

// Formats a preview thread's complete history and triggers a browser blob download when running in a DOM.
export function previewExportThread(params: {
  threadId: string;
  format: ThreadExportFormat;
}): ThreadExportResult {
  const state = getPreviewThreadState(params.threadId);
  const snapshot: ThreadSnapshot = {
    ...buildPreviewSnapshot(params.threadId),
    turns: state.turns.map((turn) => ({ ...turn, items: [...turn.items] })),
    olderCursor: null,
    hasMoreHistory: false,
    totalTurnCount: state.turns.length,
  };
  const content = formatPreviewExportContent(snapshot, params.format);
  const fileName = sanitizePreviewExportFileName(
    snapshot.thread.title,
    snapshot.thread.id,
    params.format,
  );
  const bytesWritten = new TextEncoder().encode(content).byteLength;
  if (
    typeof document !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    const mime =
      params.format === "markdown"
        ? "text/markdown;charset=utf-8"
        : "application/json;charset=utf-8";
    const blob = new Blob([content], { type: mime });
    const href = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(href), 1_000);
  }
  return {
    saved: true,
    filePath: fileName,
    format: params.format,
    turnCount: snapshot.turns.length,
    bytesWritten,
  };
}
