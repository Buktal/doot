/**
 * Agent Runtime IPC boundary: provider probing, workspace management, thread creation, turn submission, and live streaming.
 * Keeps all `@tauri-apps/api` runtime invocations encapsulated inside `apps/desktop/ui/agent/`.
 * Delegates non-Tauri browser-preview simulation to `./previewRuntime`.
 */
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  HISTORY_PAGE_MAX_BYTES,
  HISTORY_PAGE_MAX_TURNS,
} from "./previewHistory";
import {
  buildPreviewSnapshot,
  currentPreviewQuotaStatus,
  MAX_THREAD_TITLE_CHARS,
  type PreviewSeedThreadData,
  previewArchiveThread,
  previewBatchDeleteImpact,
  previewCreateThread,
  previewDeleteArchivedThreads,
  previewDeleteThread,
  previewExportThread,
  previewGetThreadHistoryAroundTurn,
  previewGetThreadHistoryPage,
  previewGetTurnItemDetail,
  previewInterruptTurn,
  previewListArchivedThreads,
  previewListThreads,
  previewListWorkspaces,
  previewRegisterWorkspace,
  previewRelocateWorkspace,
  previewRemoveWorkspace,
  previewRenameThread,
  previewRespondInteraction,
  previewRestoreThread,
  previewSearchThreads,
  previewSendTurn,
  previewSetThreadPinned,
  previewSingleDeleteImpact,
  previewSubscribeStorageQuota,
  previewSubscribeThread,
  pushPreviewStreamMessage,
  RUNTIME_ERROR_REQUEST_CLOSED,
  RUNTIME_ERROR_TURN_NOT_ACTIVE,
  resetPreviewRuntimeData,
  seedPreviewRuntimeData,
  seedPreviewStorageQuota,
} from "./previewRuntime";
import type {
  ArchivedThreadsQuery,
  BatchDeleteThreadsResult,
  BatchThreadDeletePreview,
  CreateThreadInput,
  DeleteThreadResult,
  HistoryPageDirection,
  InteractionReply,
  ProviderSettings,
  ProviderStatus,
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
  TurnItemDetail,
  Workspace,
} from "./types";

// Sentinel reason returned outside the desktop WebView so UI renders a localized message.
export const BROWSER_PREVIEW_UNAVAILABLE_REASON = "DESKTOP_HOST_REQUIRED";

export {
  HISTORY_PAGE_MAX_BYTES,
  HISTORY_PAGE_MAX_TURNS,
  MAX_THREAD_TITLE_CHARS,
  type PreviewSeedThreadData,
  pushPreviewStreamMessage,
  RUNTIME_ERROR_REQUEST_CLOSED,
  RUNTIME_ERROR_TURN_NOT_ACTIVE,
  resetPreviewRuntimeData,
  seedPreviewRuntimeData,
  seedPreviewStorageQuota,
};

/** Host event emitted when SQLite history storage quota metrics change. */
const STORAGE_QUOTA_EVENT = "doot://storage-quota-changed";

export interface ThreadSubscriptionHandle {
  subscriptionId: string;
  unsubscribe: () => Promise<void>;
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
    return previewListWorkspaces();
  }
  return invoke<Workspace[]>("agent_workspaces");
}

// Canonicalizes and registers a local workspace directory without duplicating physical aliases.
export async function registerWorkspace(path: string): Promise<Workspace> {
  if (!isTauri()) {
    return previewRegisterWorkspace(path);
  }
  return invoke<Workspace>("agent_register_workspace", { path });
}

// Relocates a moved workspace directory and updates its bound threads to the new canonical path.
export async function relocateWorkspace(
  workspaceId: string,
  path: string,
): Promise<Workspace> {
  if (!isTauri()) {
    return previewRelocateWorkspace(workspaceId, path);
  }
  return invoke<Workspace>("agent_relocate_workspace", { workspaceId, path });
}

// Removes an empty workspace from the recent list when no threads (active or archived) are bound to it.
export async function removeWorkspace(workspaceId: string): Promise<void> {
  if (!isTauri()) {
    previewRemoveWorkspace(workspaceId);
    return;
  }
  await invoke("agent_remove_workspace", { workspaceId });
}

// Lists all active (non-archived) persisted threads ordered pinned-first, then by recency.
export async function listThreads(): Promise<Thread[]> {
  if (!isTauri()) {
    return previewListThreads();
  }
  return invoke<Thread[]>("agent_threads");
}

// Searches active (non-archived) threads across titles, prompts, and assistant responses via FTS5 or bounded short-scan.
export async function searchThreads(
  query: ThreadSearchQuery,
): Promise<ThreadSearchResponse> {
  if (!isTauri()) {
    return previewSearchThreads(query);
  }
  return invoke<ThreadSearchResponse>("agent_search_threads", { query });
}

// Creates a new thread bound to a canonical workspace and provider connection settings.
export async function createThread(input: CreateThreadInput): Promise<Thread> {
  if (!isTauri()) {
    return previewCreateThread(input);
  }
  return invoke<Thread>("agent_create_thread", { input });
}

// Renames a thread with a validated manual title (<= 120 chars) and locks it against automatic overwrites.
export async function renameThread(params: {
  threadId: string;
  title: string;
}): Promise<Thread> {
  if (!isTauri()) {
    return previewRenameThread(params.threadId, params.title);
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
    return previewSetThreadPinned(params.threadId, params.pinned);
  }
  return invoke<Thread>("agent_set_thread_pinned", {
    threadId: params.threadId,
    pinned: params.pinned,
  });
}

// Archives an idle thread (auto-unpinning it) while rejecting threads with active turns or pending interactions.
export async function archiveThread(threadId: string): Promise<Thread> {
  if (!isTauri()) {
    return previewArchiveThread(threadId);
  }
  return invoke<Thread>("agent_archive_thread", { threadId });
}

// Restores an archived thread back to its workspace's active thread list.
export async function restoreThread(threadId: string): Promise<Thread> {
  if (!isTauri()) {
    return previewRestoreThread(threadId);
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
    return previewListArchivedThreads(normalized);
  }
  return invoke<Thread[]>("agent_archived_threads", { query: normalized });
}

// Summarizes aggregated turn counts and native session bindings before batch deletion.
export async function previewBatchThreadDelete(
  threadIds: string[],
): Promise<BatchThreadDeletePreview> {
  if (!isTauri()) {
    return previewBatchDeleteImpact(threadIds);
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
    return previewDeleteArchivedThreads(threadIds);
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
    return previewSingleDeleteImpact(threadId);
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
    return previewDeleteThread(threadId);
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
    previewSendTurn(params);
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
    previewRespondInteraction(params.threadId, params.requestId);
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
    previewInterruptTurn(params.threadId, params.turnId);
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
    return previewGetThreadHistoryPage({
      threadId: params.threadId,
      cursor: params.cursor,
      direction,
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
    return previewGetThreadHistoryAroundTurn(params);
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
    return previewGetTurnItemDetail(params);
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
    const unsubscribe = previewSubscribeThread(threadId, onMessage);
    return {
      subscriptionId,
      async unsubscribe() {
        unsubscribe();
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
    return previewSubscribeStorageQuota(onStatus);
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
    return previewExportThread(params);
  }
  return invoke<ThreadExportResult>("agent_export_thread", {
    threadId: params.threadId,
    format: params.format,
  });
}
