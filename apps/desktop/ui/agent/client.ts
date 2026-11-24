/**
 * Agent Runtime IPC boundary: provider probing, workspace management, thread creation, turn submission, and live streaming.
 * Keeps all `@tauri-apps/api` runtime invocations encapsulated inside `apps/desktop/ui/agent/`.
 * Mirrored runtime error summaries below originate from `core/src/error.rs` as the single source of truth.
 */
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { isTurnStatusTerminal, THREAD_TITLE_MAX_CHARS } from "./projection";
import type {
  CreateThreadInput,
  InteractionReply,
  InteractionRequest,
  ProviderSettings,
  ProviderStatus,
  StreamMessage,
  Thread,
  ThreadSnapshot,
  Turn,
  Workspace,
} from "./types";

// Sentinel reason returned outside the desktop WebView so UI renders a localized message.
export const BROWSER_PREVIEW_UNAVAILABLE_REASON = "DESKTOP_HOST_REQUIRED";

/** Mirrored from core/src/error.rs::RuntimeError::RequestClosed. */
export const RUNTIME_ERROR_REQUEST_CLOSED = "交互请求已经关闭或不存在";

/** Mirrored from core/src/error.rs::RuntimeError::TurnNotActive. */
export const RUNTIME_ERROR_TURN_NOT_ACTIVE = "轮次已经结束或不存在";

export interface ThreadSubscriptionHandle {
  subscriptionId: string;
  unsubscribe: () => Promise<void>;
}

interface PreviewThreadState {
  seq: number;
  turns: Turn[];
  requests: InteractionRequest[];
  listeners: Set<(message: StreamMessage) => void>;
}

let previewWorkspaces: Workspace[] = [];
let previewThreads: Thread[] = [];
const previewStates = new Map<string, PreviewThreadState>();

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
    existing = { seq: 0, turns: [], requests: [], listeners: new Set() };
    previewStates.set(threadId, existing);
  }
  return existing;
}

// Builds a ThreadSnapshot from browser-preview state.
function buildPreviewSnapshot(threadId: string): ThreadSnapshot {
  const thread = previewThreads.find((entry) => entry.id === threadId);
  if (!thread) {
    throw new Error("Thread not found");
  }
  const state = getPreviewThreadState(threadId);
  return {
    thread: { ...thread },
    seq: state.seq,
    turns: state.turns.map((turn) => ({ ...turn })),
    requests: state.requests.map((request) => ({ ...request })),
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

// Removes an empty workspace from the recent list when no threads are bound to it.
export async function removeWorkspace(workspaceId: string): Promise<void> {
  if (!isTauri()) {
    previewWorkspaces = previewWorkspaces.filter((ws) => ws.id !== workspaceId);
    return;
  }
  await invoke("agent_remove_workspace", { workspaceId });
}

// Lists all persisted threads ordered by most recently updated first.
export async function listThreads(): Promise<Thread[]> {
  if (!isTauri()) {
    return [...previewThreads].sort((a, b) => b.updatedAt - a.updatedAt);
  }
  return invoke<Thread[]>("agent_threads");
}

// Creates a new thread bound to a canonical workspace and provider connection settings.
export async function createThread(input: CreateThreadInput): Promise<Thread> {
  if (!isTauri()) {
    const workspace = await registerWorkspace(input.workspace);
    const created: Thread = {
      id: crypto.randomUUID(),
      workspaceId: workspace.id,
      workspace: workspace.path,
      provider: input.provider,
      title: null,
      nativeSession: null,
      updatedAt: Date.now(),
    };
    previewThreads = [created, ...previewThreads];
    return created;
  }
  return invoke<Thread>("agent_create_thread", { input });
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
    const state = getPreviewThreadState(params.threadId);
    const existing = state.turns.find((turn) => turn.id === params.turnId);
    if (existing) {
      if (existing.prompt === params.prompt) return;
      throw new Error("Turn ID conflict");
    }
    const turn: Turn = {
      id: params.turnId,
      prompt: params.prompt,
      response: "",
      status: "starting",
      error: null,
    };
    state.turns.push(turn);
    previewThreads = previewThreads.map((thread) =>
      thread.id === params.threadId
        ? {
            ...thread,
            title:
              thread.title ?? params.prompt.slice(0, THREAD_TITLE_MAX_CHARS),
            updatedAt: Date.now(),
          }
        : thread,
    );
    state.seq += 1;
    emitPreviewEvent(params.threadId, {
      type: "event",
      seq: state.seq,
      change: { type: "turnAdded", turn: { ...turn } },
    });
    const reply = `[Preview] Received: ${params.prompt}`;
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
        },
      });
      turn.response += reply;
      state.seq += 1;
      emitPreviewEvent(params.threadId, {
        type: "event",
        seq: state.seq,
        change: { type: "textDelta", turnId: params.turnId, text: reply },
      });
      turn.status = "completed";
      state.seq += 1;
      emitPreviewEvent(params.threadId, {
        type: "event",
        seq: state.seq,
        change: {
          type: "turnState",
          turnId: params.turnId,
          status: "completed",
          error: null,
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
    turn.status = "interrupted";
    state.seq += 1;
    emitPreviewEvent(params.threadId, {
      type: "event",
      seq: state.seq,
      change: {
        type: "turnState",
        turnId: params.turnId,
        status: "interrupted",
        error: null,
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
