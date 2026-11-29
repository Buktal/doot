/**
 * Browser-preview thread lifecycle operations: creation, ordering, search, rename, pin,
 * execution settings, archive/restore, and single/batch delete with quota reclamation.
 */

import {
  type ArchivedThreadsQuery,
  type BatchDeleteThreadsResult,
  type BatchThreadDeletePreview,
  type CreateThreadInput,
  type DeleteThreadResult,
  MAX_THREAD_TITLE_CHARS,
  type PermissionMode,
  type Thread,
  type ThreadDeletePreview,
  type ThreadSearchQuery,
  type ThreadSearchResponse,
  type Turn,
} from "@doot/contracts";
import { CommandFailure } from "../errors";
import { isTurnStatusTerminal } from "../projection/reducer";
import { previewRegisterWorkspace } from "./runtime";
import { searchPreviewThreads } from "./search";
import {
  commitPreviewThreadMetadata,
  currentPreviewQuotaStatus,
  previewStore,
  reclaimPreviewQuotaAfterDelete,
} from "./store";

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
    throw new CommandFailure({
      code: "storage_quota_exceeded",
      message: "本地历史存储已达上限",
    });
  }
  const workspace = previewRegisterWorkspace(input.workspace);
  const now = Date.now();
  const resolvedInstanceId =
    input.instanceId?.trim() ||
    input.provider.instanceId?.trim() ||
    input.provider.provider;
  const created: Thread = {
    id: crypto.randomUUID(),
    workspaceId: workspace.id,
    workspace: workspace.path,
    provider: {
      ...input.provider,
      instanceId: resolvedInstanceId,
    },
    instanceId: resolvedInstanceId,
    instanceDisplayName: null,
    instanceAccentColor: null,
    instanceDeleted: false,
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
    throw new CommandFailure({
      code: "empty_thread_title",
      message: "会话标题不能为空",
    });
  }
  if (Array.from(normalized).length > MAX_THREAD_TITLE_CHARS) {
    throw new CommandFailure({
      code: "thread_title_too_long",
      message: "会话标题不能超过 120 个字符",
    });
  }
  const existing = previewStore.threads.find((entry) => entry.id === threadId);
  if (!existing) {
    throw new CommandFailure({
      code: "thread_not_found",
      message: "会话不存在",
    });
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
    throw new CommandFailure({
      code: "thread_not_found",
      message: "会话不存在",
    });
  }
  if (pinned && existing.archivedAt !== null) {
    throw new CommandFailure({
      code: "archived_thread_cannot_pin",
      message: "已归档会话无法置顶",
    });
  }
  return commitPreviewThreadMetadata({
    ...existing,
    pinnedAt: pinned ? Date.now() : null,
  });
}

// Updates a single preview thread's permission mode without modifying any other thread.
export function previewSetThreadPermissionMode(
  threadId: string,
  permissionMode: PermissionMode,
): Thread {
  const existing = previewStore.threads.find((entry) => entry.id === threadId);
  if (!existing) {
    throw new CommandFailure({
      code: "thread_not_found",
      message: "会话不存在",
    });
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
    throw new CommandFailure({
      code: "thread_not_found",
      message: "会话不存在",
    });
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
    throw new CommandFailure({
      code: "thread_not_found",
      message: "会话不存在",
    });
  }
  const state = previewStore.states.get(threadId);
  const hasActiveTurn =
    state?.turns.some((turn) => !isTurnStatusTerminal(turn.status)) ?? false;
  const hasPendingRequests = (state?.requests.length ?? 0) > 0;
  if (hasActiveTurn || hasPendingRequests) {
    throw new CommandFailure({
      code: "active_turn_cannot_archive",
      message: "会话有正在执行的轮次或待处理交互，请先停止后再归档",
    });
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
    throw new CommandFailure({
      code: "thread_not_found",
      message: "会话不存在",
    });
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
    throw new CommandFailure({
      code: "thread_not_found",
      message: "会话不存在",
    });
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
    throw new CommandFailure({
      code: "thread_not_found",
      message: "会话不存在",
    });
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
