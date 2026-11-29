/**
 * In-memory browser-preview runtime operations used outside the Tauri desktop WebView and in unit tests.
 * Handles workspace registration, turn execution/interruption, history paging, subscriptions, and exports,
 * while delegating attachments, provider catalogs, workspace file search, and thread CRUD to domain modules.
 */

import {
  type HistoryPageDirection,
  MAX_THREAD_TITLE_CHARS,
  MAX_TURN_ATTACHMENTS,
  MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
  type StorageQuotaStatus,
  type StreamMessage,
  type ThreadExportFormat,
  type ThreadExportResult,
  type ThreadHistoryPage,
  type ThreadSnapshot,
  type Turn,
  type TurnInput,
  type TurnItemDetail,
  type Workspace,
} from "@doot/contracts";
import { CommandFailure } from "../errors";
import {
  AUTO_THREAD_TITLE_MAX_CHARS,
  isTurnStatusTerminal,
  turnItemDetailKey,
} from "../projection/reducer";
import {
  previewCancelStagedAttachment,
  previewGetAttachmentPreview,
  previewStageAttachment,
} from "./attachments";
import { previewListProviderCatalog, previewListProviders } from "./catalog";
import {
  formatPreviewExportContent,
  sanitizePreviewExportFileName,
} from "./export";
import { buildPreviewAnchorWindow, buildPreviewHistoryPage } from "./history";
import {
  buildPreviewSnapshot,
  currentPreviewQuotaStatus,
  emitPreviewEvent,
  getPreviewThreadState,
  type PreviewSeedThreadData,
  previewStore,
  pushPreviewStreamMessage,
  resetPreviewRuntimeData,
  seedPreviewRuntimeData,
  seedPreviewStorageQuota,
} from "./store";
import {
  previewArchiveThread,
  previewBatchDeleteImpact,
  previewCreateThread,
  previewDeleteArchivedThreads,
  previewDeleteThread,
  previewListArchivedThreads,
  previewListThreads,
  previewRenameThread,
  previewRestoreThread,
  previewSearchThreads,
  previewSetThreadExecutionSettings,
  previewSetThreadPermissionMode,
  previewSetThreadPinned,
  previewSingleDeleteImpact,
} from "./threads";
import {
  normalizePreviewPathKey,
  previewListWorkspaceDirectory,
  previewReadWorkspaceFilePreview,
  previewSearchWorkspaceFiles,
  previewValidateWorkspaceReferences,
  previewWriteWorkspaceFile,
} from "./workspaceFiles";

export {
  buildPreviewSnapshot,
  currentPreviewQuotaStatus,
  MAX_THREAD_TITLE_CHARS,
  type PreviewSeedThreadData,
  previewArchiveThread,
  previewBatchDeleteImpact,
  previewCancelStagedAttachment,
  previewCreateThread,
  previewDeleteArchivedThreads,
  previewDeleteThread,
  previewGetAttachmentPreview,
  previewListArchivedThreads,
  previewListProviderCatalog,
  previewListProviders,
  previewListThreads,
  previewListWorkspaceDirectory,
  previewReadWorkspaceFilePreview,
  previewRenameThread,
  previewRestoreThread,
  previewSearchThreads,
  previewSearchWorkspaceFiles,
  previewSetThreadExecutionSettings,
  previewSetThreadPermissionMode,
  previewSetThreadPinned,
  previewSingleDeleteImpact,
  previewStageAttachment,
  previewValidateWorkspaceReferences,
  previewWriteWorkspaceFile,
  pushPreviewStreamMessage,
  resetPreviewRuntimeData,
  seedPreviewRuntimeData,
  seedPreviewStorageQuota,
};

// Extracts the trailing folder name for browser-preview workspaces.
function previewFolderName(rawPath: string): string {
  const cleaned = rawPath.trim().replace(/[\\/]+$/, "");
  const segments = cleaned.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? cleaned;
}

// Lists preview workspaces ordered by most recently opened.
export function previewListWorkspaces(): Workspace[] {
  return [...previewStore.workspaces].sort(
    (a, b) => b.lastOpenedAt - a.lastOpenedAt,
  );
}

// Registers or updates a workspace entry in browser preview memory.
export function previewRegisterWorkspace(path: string): Workspace {
  const key = normalizePreviewPathKey(path);
  const now = Date.now();
  const existing = previewStore.workspaces.find(
    (ws) => normalizePreviewPathKey(ws.path) === key,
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
  if (!updated) {
    throw new CommandFailure({
      code: "workspace_not_found",
      message: "请选择有效的工作目录",
    });
  }
  return { ...updated };
}

// Removes a workspace in browser preview memory if no active or archived threads remain bound to it.
export function previewRemoveWorkspace(workspaceId: string): void {
  const hasThreads = previewStore.threads.some(
    (thread) => thread.workspaceId === workspaceId,
  );
  if (hasThreads) {
    throw new CommandFailure({
      code: "workspace_has_threads",
      message: "该工作区仍有会话，无法直接移除",
    });
  }
  previewStore.workspaces = previewStore.workspaces.filter(
    (ws) => ws.id !== workspaceId,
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
    throw new CommandFailure({
      code: "empty_message",
      message: "请输入消息",
    });
  }
  if (attachments.length > MAX_TURN_ATTACHMENTS) {
    throw new CommandFailure({
      code: "attachment_count_limit_exceeded",
      message: "单次提交最多可附带 8 个附件",
    });
  }
  const totalBytes = attachments.reduce((sum, item) => sum + item.sizeBytes, 0);
  if (totalBytes > MAX_TURN_ATTACHMENTS_TOTAL_BYTES) {
    throw new CommandFailure({
      code: "attachment_size_limit_exceeded",
      message: "单次提交附件合计体积超过 50 MiB 上限",
    });
  }
  const targetThread = previewStore.threads.find(
    (entry) => entry.id === params.threadId,
  );
  if (targetThread && targetThread.archivedAt !== null) {
    throw new CommandFailure({
      code: "archived_thread_read_only",
      message: "已归档会话为只读状态，请先恢复后再发送消息",
    });
  }
  const state = getPreviewThreadState(params.threadId);
  const existing = state.turns.find((turn) => turn.id === params.turnId);
  if (existing) {
    if (existing.prompt === params.prompt) return;
    throw new CommandFailure({
      code: "command_conflict",
      message: "命令 ID 已用于其他消息",
    });
  }
  if (currentPreviewQuotaStatus().readOnly) {
    throw new CommandFailure({
      code: "storage_quota_exceeded",
      message: "本地历史存储已达上限",
    });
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
    throw new CommandFailure({
      code: "request_closed",
      message: "交互请求已经关闭或不存在",
    });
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
    throw new CommandFailure({
      code: "turn_not_active",
      message: "轮次已经结束或不存在",
    });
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
