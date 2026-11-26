/**
 * Agent Runtime IPC boundary: provider probing, workspace management, thread creation, turn submission, and live streaming.
 * Keeps all `@tauri-apps/api` runtime invocations encapsulated inside `apps/desktop/ui/agent/`.
 * Mirrored runtime error summaries below originate from `core/src/error.rs` as the single source of truth.
 */
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  DEFAULT_HISTORY_QUOTA_BYTES,
  DEFAULT_WARNING_THRESHOLD_PERCENT,
  formatPreviewExportContent,
  RUNTIME_ERROR_STORAGE_QUOTA_EXCEEDED,
  sanitizePreviewExportFileName,
} from "@/features/storage/storageUtils";
import {
  buildPreviewAnchorWindow,
  buildPreviewHistoryPage,
  encodePreviewCursor,
  HISTORY_PAGE_MAX_BYTES,
  HISTORY_PAGE_MAX_TURNS,
  selectPreviewTurnsBackward,
} from "./previewHistory";
import { searchPreviewThreads } from "./previewSearch";
import {
  applyStreamMessage,
  isTurnStatusTerminal,
  THREAD_TITLE_MAX_CHARS,
  turnItemDetailKey,
} from "./projection";
import type {
  ArchivedThreadsQuery,
  BatchDeleteThreadsResult,
  BatchThreadDeletePreview,
  CreateThreadInput,
  DeleteThreadResult,
  ExecutionPlan,
  HistoryPageDirection,
  InteractionReply,
  InteractionRequest,
  ProviderSettings,
  ProviderStatus,
  StorageQuotaLevel,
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
  TurnItemDetail,
  Workspace,
} from "./types";

// Sentinel reason returned outside the desktop WebView so UI renders a localized message.
export const BROWSER_PREVIEW_UNAVAILABLE_REASON = "DESKTOP_HOST_REQUIRED";

/** Mirrored from core/src/store_threads.rs::MAX_THREAD_TITLE_CHARS. */
export const MAX_THREAD_TITLE_CHARS = 120;

export { HISTORY_PAGE_MAX_BYTES, HISTORY_PAGE_MAX_TURNS };

/** Mirrored from core/src/error.rs::RuntimeError::RequestClosed. */
export const RUNTIME_ERROR_REQUEST_CLOSED = "交互请求已经关闭或不存在";

/** Mirrored from core/src/error.rs::RuntimeError::TurnNotActive. */
export const RUNTIME_ERROR_TURN_NOT_ACTIVE = "轮次已经结束或不存在";

/** Host event emitted when SQLite history storage quota metrics change. */
const STORAGE_QUOTA_EVENT = "doot://storage-quota-changed";

export interface ThreadSubscriptionHandle {
  subscriptionId: string;
  unsubscribe: () => Promise<void>;
}

interface PreviewThreadState {
  seq: number;
  turns: Turn[];
  requests: InteractionRequest[];
  plan: ExecutionPlan | null;
  itemDetails: Map<string, TurnItemDetail>;
  listeners: Set<(message: StreamMessage) => void>;
  pageMaxTurns: number;
  pageMaxBytes: number;
}

let previewWorkspaces: Workspace[] = [];
let previewThreads: Thread[] = [];
const previewStates = new Map<string, PreviewThreadState>();
let previewQuotaOverride: StorageQuotaStatus | null = null;
const previewQuotaListeners = new Set<(status: StorageQuotaStatus) => void>();

// Evaluates a StorageQuotaStatus from raw used/limit byte counts for browser preview parity.
function buildPreviewQuotaStatus(
  usedBytes: number,
  limitBytes = DEFAULT_HISTORY_QUOTA_BYTES,
  reclaimableBytes = 0,
): StorageQuotaStatus {
  const safeLimit = Math.max(1, limitBytes);
  const safeUsed = Math.max(0, usedBytes);
  const warningBytes = Math.floor(
    (safeLimit * DEFAULT_WARNING_THRESHOLD_PERCENT) / 100,
  );
  const readOnly = safeUsed >= safeLimit;
  const level: StorageQuotaLevel = readOnly
    ? "exceeded"
    : safeUsed >= warningBytes
      ? "warning"
      : "normal";
  return {
    level,
    usedBytes: safeUsed,
    limitBytes: safeLimit,
    warningBytes,
    totalFileBytes: safeUsed + Math.max(0, reclaimableBytes),
    reclaimableBytes: Math.max(0, reclaimableBytes),
    usageRatio: safeUsed / safeLimit,
    readOnly,
  };
}

// Estimates current browser-preview quota status, preferring an explicit test override when seeded.
function currentPreviewQuotaStatus(): StorageQuotaStatus {
  if (previewQuotaOverride) {
    return { ...previewQuotaOverride };
  }
  let estimatedBytes = 65_536;
  for (const state of previewStates.values()) {
    for (const turn of state.turns) {
      estimatedBytes += (turn.prompt.length + turn.response.length) * 2 + 1024;
    }
  }
  return buildPreviewQuotaStatus(estimatedBytes);
}

// Notifies browser-preview storage quota listeners after a seeded or deletion change.
function emitPreviewQuotaChange(): void {
  const next = currentPreviewQuotaStatus();
  for (const listener of previewQuotaListeners) {
    listener(next);
  }
}

// Seeds a deterministic storage quota status in non-Tauri browser preview and Playwright tests.
export function seedPreviewStorageQuota(
  override: {
    usedBytes: number;
    limitBytes?: number;
    reclaimableBytes?: number;
  } | null,
): void {
  if (isTauri()) return;
  previewQuotaOverride = override
    ? buildPreviewQuotaStatus(
        override.usedBytes,
        override.limitBytes ?? DEFAULT_HISTORY_QUOTA_BYTES,
        override.reclaimableBytes ?? 0,
      )
    : null;
  emitPreviewQuotaChange();
}

// Validates a StorageQuotaStatus payload delivered across the Tauri host event boundary.
function isStorageQuotaStatus(value: unknown): value is StorageQuotaStatus {
  if (!value || typeof value !== "object") return false;
  const payload = value as Record<string, unknown>;
  return (
    (payload.level === "normal" ||
      payload.level === "warning" ||
      payload.level === "exceeded") &&
    typeof payload.usedBytes === "number" &&
    typeof payload.limitBytes === "number" &&
    typeof payload.warningBytes === "number" &&
    typeof payload.totalFileBytes === "number" &&
    typeof payload.reclaimableBytes === "number" &&
    typeof payload.usageRatio === "number" &&
    typeof payload.readOnly === "boolean"
  );
}

export interface PreviewSeedThreadData {
  snapshot: ThreadSnapshot;
  itemDetails?: Record<string, TurnItemDetail>;
  pageMaxTurns?: number;
  pageMaxBytes?: number;
}

// Clones snapshot payload arrays so browser-preview state stays isolated from caller mutations.
function clonePreviewSnapshotFields(snapshot: ThreadSnapshot): {
  seq: number;
  turns: Turn[];
  requests: InteractionRequest[];
  plan: ExecutionPlan | null;
} {
  return {
    seq: snapshot.seq,
    turns: snapshot.turns.map((turn) => ({ ...turn, items: [...turn.items] })),
    requests: snapshot.requests.map((req) => ({ ...req })),
    plan: snapshot.plan
      ? { ...snapshot.plan, steps: [...snapshot.plan.steps] }
      : null,
  };
}

// Seeds workspaces, threads, snapshots, and on-demand item details for non-Tauri browser preview tests.
export function seedPreviewRuntimeData(seed: {
  workspaces: Workspace[];
  threads: Thread[];
  snapshots: Record<string, PreviewSeedThreadData>;
}): void {
  if (isTauri()) return;
  previewWorkspaces = seed.workspaces.map((ws) => ({ ...ws }));
  previewThreads = seed.threads.map((thread) => ({ ...thread }));
  previewStates.clear();
  for (const [threadId, entry] of Object.entries(seed.snapshots)) {
    const details = new Map<string, TurnItemDetail>();
    if (entry.itemDetails) {
      for (const [key, detail] of Object.entries(entry.itemDetails)) {
        details.set(key, detail);
      }
    }
    previewStates.set(threadId, {
      ...clonePreviewSnapshotFields(entry.snapshot),
      itemDetails: details,
      listeners: new Set(),
      pageMaxTurns: entry.pageMaxTurns ?? HISTORY_PAGE_MAX_TURNS,
      pageMaxBytes: entry.pageMaxBytes ?? HISTORY_PAGE_MAX_BYTES,
    });
  }
}

// Injects one live StreamMessage into a browser-preview thread, updating preview state and notifying subscribers.
export function pushPreviewStreamMessage(
  threadId: string,
  message: StreamMessage,
): void {
  if (isTauri()) return;
  const state = getPreviewThreadState(threadId);
  const fullSnapshot: ThreadSnapshot = {
    ...buildPreviewSnapshot(threadId),
    turns: state.turns.map((turn) => ({ ...turn, items: [...turn.items] })),
    olderCursor: null,
    hasMoreHistory: false,
    totalTurnCount: state.turns.length,
  };
  const applied = applyStreamMessage(fullSnapshot, message, Date.now());
  if (applied.kind === "replaced" || applied.kind === "applied") {
    Object.assign(state, clonePreviewSnapshotFields(applied.snapshot));
  }
  emitPreviewEvent(threadId, message);
}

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

// Retrieves or initializes in-memory preview turn state for a thread outside Tauri.
function getPreviewThreadState(threadId: string): PreviewThreadState {
  let existing = previewStates.get(threadId);
  if (!existing) {
    existing = {
      seq: 0,
      turns: [],
      requests: [],
      plan: null,
      itemDetails: new Map(),
      listeners: new Set(),
      pageMaxTurns: HISTORY_PAGE_MAX_TURNS,
      pageMaxBytes: HISTORY_PAGE_MAX_BYTES,
    };
    previewStates.set(threadId, existing);
  }
  return existing;
}

// Builds a bounded latest-page ThreadSnapshot from browser-preview state.
function buildPreviewSnapshot(threadId: string): ThreadSnapshot {
  const thread = previewThreads.find((entry) => entry.id === threadId);
  if (!thread) {
    throw new Error("Thread not found");
  }
  const state = getPreviewThreadState(threadId);
  const { selected, startIndex } = selectPreviewTurnsBackward(
    state.turns,
    state.turns.length,
    state.pageMaxTurns,
    state.pageMaxBytes,
  );
  const hasMoreHistory = startIndex > 0;
  const oldestTurn = selected[0];
  return {
    thread: { ...thread },
    seq: state.seq,
    turns: selected,
    requests: state.requests.map((request) => ({ ...request })),
    plan: state.plan ? { ...state.plan, steps: [...state.plan.steps] } : null,
    olderCursor:
      hasMoreHistory && oldestTurn
        ? encodePreviewCursor(startIndex, oldestTurn.id)
        : null,
    hasMoreHistory,
    totalTurnCount: state.turns.length,
  };
}

// Broadcasts one preview event to all listeners subscribed to a preview thread.
function emitPreviewEvent(threadId: string, message: StreamMessage): void {
  const state = previewStates.get(threadId);
  if (!state) return;
  for (const listener of state.listeners) {
    listener(message);
  }
}

// Probes a provider's CLI executable availability, version, and account login status.
export async function probeProvider(
  settings: ProviderSettings,
): Promise<ProviderStatus> {
  if (!isTauri()) {
    return {
      status: "unavailable",
      reason: BROWSER_PREVIEW_UNAVAILABLE_REASON,
    };
  }
  return invoke<ProviderStatus>("agent_probe", { settings });
}

// Lists all registered local workspaces enriched with live availability and Git metadata.
export async function listWorkspaces(): Promise<Workspace[]> {
  if (!isTauri()) {
    return [...previewWorkspaces].sort(
      (a, b) => b.lastOpenedAt - a.lastOpenedAt,
    );
  }
  return invoke<Workspace[]>("agent_workspaces");
}

// Canonicalizes and registers a local workspace directory without duplicating physical aliases.
export async function registerWorkspace(path: string): Promise<Workspace> {
  if (!isTauri()) {
    const key = normalizePreviewKey(path);
    const now = Date.now();
    const existing = previewWorkspaces.find(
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
    previewWorkspaces = [created, ...previewWorkspaces];
    return created;
  }
  return invoke<Workspace>("agent_register_workspace", { path });
}

// Relocates a moved workspace directory and updates its bound threads to the new canonical path.
export async function relocateWorkspace(
  workspaceId: string,
  path: string,
): Promise<Workspace> {
  if (!isTauri()) {
    const now = Date.now();
    const name = previewFolderName(path);
    previewWorkspaces = previewWorkspaces.map((ws) =>
      ws.id === workspaceId
        ? { ...ws, path: path.trim(), name, available: true, lastOpenedAt: now }
        : ws,
    );
    previewThreads = previewThreads.map((thread) =>
      thread.workspaceId === workspaceId
        ? { ...thread, workspace: path.trim() }
        : thread,
    );
    const updated = previewWorkspaces.find((ws) => ws.id === workspaceId);
    if (!updated) throw new Error("Workspace not found");
    return { ...updated };
  }
  return invoke<Workspace>("agent_relocate_workspace", { workspaceId, path });
}

// Removes an empty workspace from the recent list when no threads (active or archived) are bound to it.
export async function removeWorkspace(workspaceId: string): Promise<void> {
  if (!isTauri()) {
    const hasThreads = previewThreads.some(
      (thread) => thread.workspaceId === workspaceId,
    );
    if (hasThreads) {
      throw new Error("该工作区仍有线程，无法直接移除");
    }
    previewWorkspaces = previewWorkspaces.filter((ws) => ws.id !== workspaceId);
    return;
  }
  await invoke("agent_remove_workspace", { workspaceId });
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

// Lists all active (non-archived) persisted threads ordered pinned-first, then by recency.
export async function listThreads(): Promise<Thread[]> {
  if (!isTauri()) {
    return previewThreads
      .filter((thread) => thread.archivedAt === null)
      .sort(compareActiveThreads);
  }
  return invoke<Thread[]>("agent_threads");
}

// Searches active (non-archived) threads across titles, prompts, and assistant responses via FTS5 or bounded short-scan.
export async function searchThreads(
  query: ThreadSearchQuery,
): Promise<ThreadSearchResponse> {
  if (!isTauri()) {
    const turnsByThreadId = new Map<string, readonly Turn[]>();
    for (const [threadId, state] of previewStates.entries()) {
      turnsByThreadId.set(threadId, state.turns);
    }
    return searchPreviewThreads({
      query,
      workspaces: previewWorkspaces,
      threads: previewThreads,
      turnsByThreadId,
    });
  }
  return invoke<ThreadSearchResponse>("agent_search_threads", { query });
}

// Creates a new thread bound to a canonical workspace and provider connection settings.
export async function createThread(input: CreateThreadInput): Promise<Thread> {
  if (!isTauri()) {
    if (currentPreviewQuotaStatus().readOnly) {
      throw new Error(
        `${RUNTIME_ERROR_STORAGE_QUOTA_EXCEEDED}，当前处于只读模式，请导出备份或删除旧会话后重试`,
      );
    }
    const workspace = await registerWorkspace(input.workspace);
    const now = Date.now();
    const created: Thread = {
      id: crypto.randomUUID(),
      workspaceId: workspace.id,
      workspace: workspace.path,
      provider: input.provider,
      title: null,
      titleLocked: false,
      nativeSession: null,
      pinnedAt: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    previewThreads = [created, ...previewThreads];
    return created;
  }
  return invoke<Thread>("agent_create_thread", { input });
}

// Renames a thread with a validated manual title (<= 120 chars) and locks it against automatic overwrites.
export async function renameThread(params: {
  threadId: string;
  title: string;
}): Promise<Thread> {
  if (!isTauri()) {
    const normalized = params.title.replace(/[\r\n]+/g, " ").trim();
    if (!normalized) {
      throw new Error("会话标题不能为空");
    }
    if (Array.from(normalized).length > MAX_THREAD_TITLE_CHARS) {
      throw new Error("会话标题不能超过 120 个字符");
    }
    const existing = previewThreads.find(
      (entry) => entry.id === params.threadId,
    );
    if (!existing) {
      throw new Error("线程不存在");
    }
    const updated: Thread = {
      ...existing,
      title: normalized,
      titleLocked: true,
    };
    previewThreads = previewThreads.map((entry) =>
      entry.id === params.threadId ? updated : entry,
    );
    const state = getPreviewThreadState(params.threadId);
    state.seq += 1;
    emitPreviewEvent(params.threadId, {
      type: "event",
      seq: state.seq,
      change: {
        type: "threadMetadataUpdated",
        title: updated.title,
        titleLocked: updated.titleLocked,
        pinnedAt: updated.pinnedAt,
        archivedAt: updated.archivedAt,
      },
    });
    return { ...updated };
  }
  return invoke<Thread>("agent_rename_thread", {
    threadId: params.threadId,
    title: params.title,
  });
}

// Pins or unpins a non-archived thread in its workspace list.
export async function setThreadPinned(params: {
  threadId: string;
  pinned: boolean;
}): Promise<Thread> {
  if (!isTauri()) {
    const existing = previewThreads.find(
      (entry) => entry.id === params.threadId,
    );
    if (!existing) {
      throw new Error("线程不存在");
    }
    if (params.pinned && existing.archivedAt !== null) {
      throw new Error("已归档会话无法置顶");
    }
    const updated: Thread = {
      ...existing,
      pinnedAt: params.pinned ? Date.now() : null,
    };
    previewThreads = previewThreads.map((entry) =>
      entry.id === params.threadId ? updated : entry,
    );
    const state = getPreviewThreadState(params.threadId);
    state.seq += 1;
    emitPreviewEvent(params.threadId, {
      type: "event",
      seq: state.seq,
      change: {
        type: "threadMetadataUpdated",
        title: updated.title,
        titleLocked: updated.titleLocked,
        pinnedAt: updated.pinnedAt,
        archivedAt: updated.archivedAt,
      },
    });
    return { ...updated };
  }
  return invoke<Thread>("agent_set_thread_pinned", {
    threadId: params.threadId,
    pinned: params.pinned,
  });
}

// Archives an idle thread (auto-unpinning it) while rejecting threads with active turns or pending interactions.
export async function archiveThread(threadId: string): Promise<Thread> {
  if (!isTauri()) {
    const existing = previewThreads.find((entry) => entry.id === threadId);
    if (!existing) {
      throw new Error("线程不存在");
    }
    const state = previewStates.get(threadId);
    const hasActiveTurn =
      state?.turns.some((turn) => !isTurnStatusTerminal(turn.status)) ?? false;
    const hasPendingRequests = (state?.requests.length ?? 0) > 0;
    if (hasActiveTurn || hasPendingRequests) {
      throw new Error("会话有正在执行的轮次或待处理交互，请先停止后再归档");
    }
    const updated: Thread = {
      ...existing,
      pinnedAt: null,
      archivedAt: existing.archivedAt ?? Date.now(),
    };
    previewThreads = previewThreads.map((entry) =>
      entry.id === threadId ? updated : entry,
    );
    const previewState = getPreviewThreadState(threadId);
    previewState.seq += 1;
    emitPreviewEvent(threadId, {
      type: "event",
      seq: previewState.seq,
      change: {
        type: "threadMetadataUpdated",
        title: updated.title,
        titleLocked: updated.titleLocked,
        pinnedAt: updated.pinnedAt,
        archivedAt: updated.archivedAt,
      },
    });
    return { ...updated };
  }
  return invoke<Thread>("agent_archive_thread", { threadId });
}

// Restores an archived thread back to its workspace's active thread list.
export async function restoreThread(threadId: string): Promise<Thread> {
  if (!isTauri()) {
    const existing = previewThreads.find((entry) => entry.id === threadId);
    if (!existing) {
      throw new Error("线程不存在");
    }
    const updated: Thread = {
      ...existing,
      archivedAt: null,
    };
    previewThreads = previewThreads.map((entry) =>
      entry.id === threadId ? updated : entry,
    );
    const previewState = getPreviewThreadState(threadId);
    previewState.seq += 1;
    emitPreviewEvent(threadId, {
      type: "event",
      seq: previewState.seq,
      change: {
        type: "threadMetadataUpdated",
        title: updated.title,
        titleLocked: updated.titleLocked,
        pinnedAt: updated.pinnedAt,
        archivedAt: updated.archivedAt,
      },
    });
    return { ...updated };
  }
  return invoke<Thread>("agent_restore_thread", { threadId });
}

// Lists archived threads filtered by workspace, keyword, and sort order.
export async function listArchivedThreads(
  query?: Partial<ArchivedThreadsQuery>,
): Promise<Thread[]> {
  const normalized: ArchivedThreadsQuery = {
    workspaceId: query?.workspaceId ?? null,
    query: query?.query ?? null,
    sort: query?.sort ?? "updatedAt",
  };
  if (!isTauri()) {
    const needle = normalized.query?.trim().toLowerCase() ?? "";
    const workspaceNameById = new Map(
      previewWorkspaces.map((ws) => [ws.id, ws.name.toLowerCase()]),
    );
    return previewThreads
      .filter((thread) => {
        if (thread.archivedAt === null) return false;
        if (
          normalized.workspaceId !== null &&
          thread.workspaceId !== normalized.workspaceId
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
          normalized.sort === "createdAt"
            ? b.createdAt - a.createdAt
            : b.updatedAt - a.updatedAt;
        if (diff !== 0) return diff;
        return (b.archivedAt ?? 0) - (a.archivedAt ?? 0);
      });
  }
  return invoke<Thread[]>("agent_archived_threads", { query: normalized });
}

// Summarizes aggregated turn counts and native session bindings before batch deletion.
export async function previewBatchThreadDelete(
  threadIds: string[],
): Promise<BatchThreadDeletePreview> {
  if (!isTauri()) {
    const uniqueIds = Array.from(new Set(threadIds));
    let threadCount = 0;
    let totalLocalTurnCount = 0;
    let nativeSessionCount = 0;
    let activeTurnCount = 0;
    let pendingInteractionCount = 0;
    for (const threadId of uniqueIds) {
      const existing = previewThreads.find((entry) => entry.id === threadId);
      if (!existing) continue;
      threadCount += 1;
      const state = previewStates.get(threadId);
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
  return invoke<BatchThreadDeletePreview>("agent_preview_batch_thread_delete", {
    threadIds,
  });
}

// Permanently deletes a batch of archived threads and reclaims freed SQLite pages.
export async function deleteArchivedThreads(
  threadIds: string[],
): Promise<BatchDeleteThreadsResult> {
  if (!isTauri()) {
    const uniqueIds = Array.from(new Set(threadIds));
    const deletedThreadIds: string[] = [];
    const skippedThreadIds: string[] = [];
    for (const threadId of uniqueIds) {
      const existing = previewThreads.find((entry) => entry.id === threadId);
      if (!existing || existing.archivedAt === null) {
        skippedThreadIds.push(threadId);
        continue;
      }
      deletedThreadIds.push(threadId);
      previewStates.delete(threadId);
    }
    const deletedSet = new Set(deletedThreadIds);
    previewThreads = previewThreads.filter(
      (entry) => !deletedSet.has(entry.id),
    );
    if (deletedThreadIds.length > 0 && previewQuotaOverride) {
      previewQuotaOverride = buildPreviewQuotaStatus(
        Math.floor(previewQuotaOverride.usedBytes * 0.5),
        previewQuotaOverride.limitBytes,
        0,
      );
    }
    emitPreviewQuotaChange();
    return {
      deletedThreadIds,
      skippedThreadIds,
      reclaimedPages: deletedThreadIds.length > 0 ? 16 : 0,
    };
  }
  return invoke<BatchDeleteThreadsResult>("agent_delete_archived_threads", {
    threadIds,
  });
}

// Summarizes local turn count, live activity, and native session binding before thread deletion.
export async function previewThreadDelete(
  threadId: string,
): Promise<ThreadDeletePreview> {
  if (!isTauri()) {
    const existing = previewThreads.find((entry) => entry.id === threadId);
    if (!existing) {
      throw new Error("线程不存在");
    }
    const state = previewStates.get(threadId);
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
  return invoke<ThreadDeletePreview>("agent_preview_thread_delete", {
    threadId,
  });
}

// Safely stops any active turn, hard-deletes local records, and reclaims SQLite pages.
export async function deleteThread(
  threadId: string,
): Promise<DeleteThreadResult> {
  if (!isTauri()) {
    const existing = previewThreads.find((entry) => entry.id === threadId);
    if (!existing) {
      throw new Error("线程不存在");
    }
    const state = previewStates.get(threadId);
    const stoppedActiveTurn =
      state?.turns.some((turn) => !isTurnStatusTerminal(turn.status)) ?? false;
    const closedPendingInteractions = state?.requests.length ?? 0;
    previewThreads = previewThreads.filter((entry) => entry.id !== threadId);
    previewStates.delete(threadId);
    if (previewQuotaOverride) {
      previewQuotaOverride = buildPreviewQuotaStatus(
        Math.floor(previewQuotaOverride.usedBytes * 0.5),
        previewQuotaOverride.limitBytes,
        0,
      );
    }
    emitPreviewQuotaChange();
    return {
      threadId,
      stoppedActiveTurn,
      closedPendingInteractions,
      reclaimedPages: 8,
    };
  }
  return invoke<DeleteThreadResult>("agent_delete_thread", { threadId });
}

// Submits one user turn with a caller-generated idempotent turnId to prevent duplicate execution.
export async function sendTurn(params: {
  threadId: string;
  turnId: string;
  prompt: string;
}): Promise<void> {
  if (!isTauri()) {
    const trimmed = params.prompt.trim();
    if (!trimmed) throw new Error("Message cannot be empty");
    const targetThread = previewThreads.find(
      (entry) => entry.id === params.threadId,
    );
    if (targetThread && targetThread.archivedAt !== null) {
      throw new Error("已归档会话为只读状态，请先恢复后再发送消息");
    }
    const state = getPreviewThreadState(params.threadId);
    const existing = state.turns.find((turn) => turn.id === params.turnId);
    if (existing) {
      if (existing.prompt === params.prompt) return;
      throw new Error("Turn ID conflict");
    }
    if (currentPreviewQuotaStatus().readOnly) {
      throw new Error(
        `${RUNTIME_ERROR_STORAGE_QUOTA_EXCEEDED}，当前处于只读模式，请导出备份或删除旧会话后重试`,
      );
    }
    const startedAt = Date.now();
    const turn: Turn = {
      id: params.turnId,
      prompt: params.prompt,
      response: "",
      status: "starting",
      error: null,
      items: [],
      failure: null,
      startedAt,
      completedAt: null,
    };
    state.turns.push(turn);
    previewThreads = previewThreads.map((thread) =>
      thread.id === params.threadId
        ? {
            ...thread,
            title: thread.titleLocked
              ? thread.title
              : (thread.title ??
                params.prompt.slice(0, THREAD_TITLE_MAX_CHARS)),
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
        },
      });
    }, 80);
    return;
  }

  await invoke("agent_send", {
    threadId: params.threadId,
    turnId: params.turnId,
    prompt: params.prompt,
  });
}

// Submits a user reply (choice, answers, or dismiss) to a pending interaction request.
export async function respondInteraction(params: {
  threadId: string;
  requestId: string;
  reply: InteractionReply;
}): Promise<void> {
  if (!isTauri()) {
    const state = getPreviewThreadState(params.threadId);
    const index = state.requests.findIndex(
      (request) => request.id === params.requestId,
    );
    if (index === -1) {
      throw new Error(RUNTIME_ERROR_REQUEST_CLOSED);
    }
    state.requests.splice(index, 1);
    state.seq += 1;
    emitPreviewEvent(params.threadId, {
      type: "event",
      seq: state.seq,
      change: { type: "interactionClosed", requestId: params.requestId },
    });
    return;
  }

  await invoke("agent_respond", {
    threadId: params.threadId,
    requestId: params.requestId,
    reply: params.reply,
  });
}

// Requests cancellation of the currently active turn and closes its pending interaction cards.
export async function interruptTurn(params: {
  threadId: string;
  turnId: string;
}): Promise<void> {
  if (!isTauri()) {
    const state = getPreviewThreadState(params.threadId);
    const turn = state.turns.find((entry) => entry.id === params.turnId);
    if (!turn || isTurnStatusTerminal(turn.status)) {
      throw new Error(RUNTIME_ERROR_TURN_NOT_ACTIVE);
    }
    if (turn.status === "stopping") return;
    turn.status = "stopping";
    state.seq += 1;
    emitPreviewEvent(params.threadId, {
      type: "event",
      seq: state.seq,
      change: {
        type: "turnState",
        turnId: params.turnId,
        status: "stopping",
        error: null,
        failure: null,
        completedAt: null,
      },
    });
    const openIds = state.requests.map((request) => request.id);
    state.requests = [];
    for (const requestId of openIds) {
      state.seq += 1;
      emitPreviewEvent(params.threadId, {
        type: "event",
        seq: state.seq,
        change: { type: "interactionClosed", requestId },
      });
    }
    const completedAt = Date.now();
    turn.status = "interrupted";
    turn.completedAt = completedAt;
    state.seq += 1;
    emitPreviewEvent(params.threadId, {
      type: "event",
      seq: state.seq,
      change: {
        type: "turnState",
        turnId: params.turnId,
        status: "interrupted",
        error: null,
        failure: null,
        completedAt,
      },
    });
    return;
  }

  await invoke("agent_interrupt", {
    threadId: params.threadId,
    turnId: params.turnId,
  });
}

// Fetches an authoritative sequenced snapshot for gap recovery or initial hydration.
export async function fetchThreadSnapshot(
  threadId: string,
): Promise<ThreadSnapshot> {
  if (!isTauri()) {
    return buildPreviewSnapshot(threadId);
  }
  return invoke<ThreadSnapshot>("agent_snapshot", { threadId });
}

// Fetches one bounded historical page strictly older or newer than cursor for a thread.
export async function getThreadHistoryPage(params: {
  threadId: string;
  cursor: string;
  direction?: HistoryPageDirection;
}): Promise<ThreadHistoryPage> {
  const direction = params.direction ?? "older";
  if (!isTauri()) {
    const state = getPreviewThreadState(params.threadId);
    return buildPreviewHistoryPage({
      threadId: params.threadId,
      seq: state.seq,
      turns: state.turns,
      cursor: params.cursor,
      direction,
      maxTurns: state.pageMaxTurns,
      maxBytes: state.pageMaxBytes,
    });
  }
  return invoke<ThreadHistoryPage>("agent_get_thread_history_page", {
    threadId: params.threadId,
    cursor: params.cursor,
    direction,
  });
}

// Fetches a bounded contiguous history window centered on turnId for cross-page search jumps.
export async function getThreadHistoryAroundTurn(params: {
  threadId: string;
  turnId: string;
}): Promise<ThreadHistoryPage> {
  if (!isTauri()) {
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
  return invoke<ThreadHistoryPage>("agent_get_thread_history_around_turn", {
    threadId: params.threadId,
    turnId: params.turnId,
  });
}

// Fetches the full retained payload (up to 64 KiB / 32 KiB) of one historical reasoning or tool item on demand.
export async function getTurnItemDetail(params: {
  threadId: string;
  turnId: string;
  itemId: string;
}): Promise<TurnItemDetail> {
  if (!isTauri()) {
    const state = getPreviewThreadState(params.threadId);
    const seeded = state.itemDetails.get(
      turnItemDetailKey(params.turnId, params.itemId),
    );
    if (seeded) {
      return seeded;
    }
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
    throw new Error("Turn item detail not found");
  }
  return invoke<TurnItemDetail>("agent_get_turn_item_detail", {
    threadId: params.threadId,
    turnId: params.turnId,
    itemId: params.itemId,
  });
}

// Opens a live Tauri channel subscription for a thread and guarantees cleanup via agent_unsubscribe.
export async function subscribeThread(
  threadId: string,
  onMessage: (message: StreamMessage) => void,
): Promise<ThreadSubscriptionHandle> {
  const subscriptionId = crypto.randomUUID();

  if (!isTauri()) {
    const state = getPreviewThreadState(threadId);
    state.listeners.add(onMessage);
    onMessage({ type: "snapshot", snapshot: buildPreviewSnapshot(threadId) });
    return {
      subscriptionId,
      async unsubscribe() {
        state.listeners.delete(onMessage);
      },
    };
  }

  let closed = false;
  const channel = new Channel<StreamMessage>();
  channel.onmessage = (message) => {
    if (!closed) {
      onMessage(message);
    }
  };

  await invoke("agent_subscribe", {
    threadId,
    subscriptionId,
    events: channel,
  });

  return {
    subscriptionId,
    async unsubscribe() {
      if (closed) return;
      closed = true;
      await invoke("agent_unsubscribe", { subscriptionId }).catch(() => {});
    },
  };
}

// Queries current local SQLite history storage consumption and read-only quota gate state.
export async function getStorageQuota(): Promise<StorageQuotaStatus> {
  if (!isTauri()) {
    return currentPreviewQuotaStatus();
  }
  return invoke<StorageQuotaStatus>("agent_storage_quota");
}

// Subscribes to live storage quota transitions pushed from the desktop runtime host.
export async function subscribeStorageQuota(
  onStatus: (status: StorageQuotaStatus) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) {
    previewQuotaListeners.add(onStatus);
    return () => {
      previewQuotaListeners.delete(onStatus);
    };
  }
  return listen<unknown>(STORAGE_QUOTA_EVENT, (event) => {
    if (isStorageQuotaStatus(event.payload)) {
      onStatus(event.payload);
    }
  });
}

// Exports one thread's complete history to Markdown or JSON via native Save dialog (or browser blob download in preview).
export async function exportThread(params: {
  threadId: string;
  format: ThreadExportFormat;
}): Promise<ThreadExportResult> {
  if (!isTauri()) {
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

  return invoke<ThreadExportResult>("agent_export_thread", {
    threadId: params.threadId,
    format: params.format,
  });
}
