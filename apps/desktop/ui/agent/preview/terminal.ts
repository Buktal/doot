/**
 * In-memory browser-preview terminal simulator and unit-test helpers.
 * Mirrors Rust `TerminalManager` capacity bounds (4/workspace, 8/global, 64 KiB write cap) and
 * live snapshot/delta/resync stream semantics for browser preview and `bun test` suites.
 */

import {
  type CreateTerminalInput,
  MAX_ACTIVE_TERMINALS_GLOBAL,
  MAX_TERMINALS_PER_WORKSPACE,
  TERMINAL_DEFAULT_COLS,
  TERMINAL_DEFAULT_ROWS,
  TERMINAL_MAX_WRITE_BYTES,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  type TerminalSessionInfo,
  type TerminalShellInfo,
  type TerminalSnapshot,
  type TerminalStreamEvent,
} from "@doot/contracts";
import { isTauri } from "@tauri-apps/api/core";
import { CommandFailure } from "../errors";
import type { TerminalAttachmentHandle } from "../transport";
import { previewStore } from "./store";

interface PreviewTerminalSession {
  info: TerminalSessionInfo;
  seq: number;
  scrollback: string;
  truncated: boolean;
  listeners: Map<string, (event: TerminalStreamEvent) => void>;
}

const previewTerminals = new Map<string, PreviewTerminalSession>();
let previewPidCounter = 10_000;
let previewShellEnvOverride: string | null = null;
let previewAutoDetectedShell = "pwsh";

const textEncoder = new TextEncoder();

// Allocates the smallest unused stable tab label (`<workspace>`, `<workspace> 2`, ...) in a workspace.
function allocatePreviewLabel(workspaceId: string, baseName: string): string {
  const used = new Set<string>();
  for (const session of previewTerminals.values()) {
    if (session.info.workspaceId === workspaceId) {
      used.add(session.info.label);
    }
  }
  if (!used.has(baseName)) {
    return baseName;
  }
  let index = 2;
  while (used.has(`${baseName} ${index}`)) {
    index += 1;
  }
  return `${baseName} ${index}`;
}

// Publishes one terminal stream event to every currently attached preview subscriber for `session`.
function broadcastPreviewEvent(
  session: PreviewTerminalSession,
  event: TerminalStreamEvent,
): void {
  for (const listener of session.listeners.values()) {
    listener(event);
  }
}

// Returns the resolved preview `TerminalShellInfo` reflecting env override > settings > auto-detect.
export function previewGetTerminalShellInfo(
  configuredShell: string | null,
): TerminalShellInfo {
  const envOverride = previewShellEnvOverride?.trim() || null;
  const configured = configuredShell?.trim() || null;
  if (envOverride) {
    return {
      effectiveShell: envOverride,
      source: "envOverride",
      envOverride,
      configuredShell: configured,
      autoDetectedShell: previewAutoDetectedShell,
    };
  }
  if (configured) {
    return {
      effectiveShell: configured,
      source: "settings",
      envOverride: null,
      configuredShell: configured,
      autoDetectedShell: previewAutoDetectedShell,
    };
  }
  return {
    effectiveShell: previewAutoDetectedShell,
    source: "autoDetected",
    envOverride: null,
    configuredShell: null,
    autoDetectedShell: previewAutoDetectedShell,
  };
}

// Seeds preview terminal shell override/auto-detect defaults for Settings unit tests.
export function seedPreviewTerminalShellInfo(options: {
  envOverride?: string | null;
  autoDetectedShell?: string;
}): void {
  if (isTauri()) return;
  if (options.envOverride !== undefined) {
    previewShellEnvOverride = options.envOverride;
  }
  if (options.autoDetectedShell !== undefined) {
    previewAutoDetectedShell = options.autoDetectedShell;
  }
}

// Emits synthetic output text on a preview terminal session, appending scrollback and broadcasting `output`.
export function emitPreviewTerminalOutput(
  terminalId: string,
  data: string,
): void {
  if (isTauri()) return;
  const session = previewTerminals.get(terminalId);
  if (!session) return;
  session.scrollback += data;
  session.seq += 1;
  session.info = { ...session.info, updatedAt: Date.now() };
  broadcastPreviewEvent(session, {
    type: "output",
    terminalId,
    seq: session.seq,
    data,
  });
}

// Transitions a preview terminal session to `exited` with explicit exit code/signal and broadcasts `stateChanged`.
export function emitPreviewTerminalExit(
  terminalId: string,
  exitCode: number | null,
  exitSignal: string | null = null,
): void {
  if (isTauri()) return;
  const session = previewTerminals.get(terminalId);
  if (!session) return;
  session.seq += 1;
  session.info = {
    ...session.info,
    status: "exited",
    pid: null,
    exitCode,
    exitSignal,
    updatedAt: Date.now(),
  };
  broadcastPreviewEvent(session, {
    type: "stateChanged",
    session: { ...session.info },
    seq: session.seq,
  });
}

// Emits a synthetic `resyncRequired` backpressure signal to all attached preview listeners of `terminalId`.
export function emitPreviewTerminalResync(
  terminalId: string,
  droppedBytes: number,
): void {
  if (isTauri()) return;
  const session = previewTerminals.get(terminalId);
  if (!session) return;
  session.seq += 1;
  broadcastPreviewEvent(session, {
    type: "resyncRequired",
    terminalId,
    seq: session.seq,
    droppedBytes,
  });
}

// Resets all in-memory preview terminal sessions and shell overrides between unit tests.
export function resetPreviewTerminalState(): void {
  if (isTauri()) return;
  previewTerminals.clear();
  previewPidCounter = 10_000;
  previewShellEnvOverride = null;
  previewAutoDetectedShell = "pwsh";
}

// Creates a new preview terminal session enforcing 4/workspace and 8/global caps.
export function previewCreateTerminal(
  input: CreateTerminalInput,
  configuredShell: string | null,
): TerminalSessionInfo {
  const workspace = previewStore.workspaces.find(
    (ws) => ws.id === input.workspaceId,
  );
  if (!workspace) {
    throw new CommandFailure({
      code: "workspace_not_found",
      message: "请选择有效的工作目录",
    });
  }
  const workspaceCount = [...previewTerminals.values()].filter(
    (session) => session.info.workspaceId === input.workspaceId,
  ).length;
  if (workspaceCount >= MAX_TERMINALS_PER_WORKSPACE) {
    throw new CommandFailure({
      code: "terminal_workspace_limit_reached",
      message: "当前工作区终端标签数量已达上限",
    });
  }
  const activeGlobalCount = [...previewTerminals.values()].filter(
    (session) =>
      session.info.status === "starting" || session.info.status === "running",
  ).length;
  if (activeGlobalCount >= MAX_ACTIVE_TERMINALS_GLOBAL) {
    throw new CommandFailure({
      code: "terminal_global_limit_reached",
      message: "全局活跃终端数量已达上限",
    });
  }

  const trimmedCwd = input.cwd?.trim() || "";
  if (
    trimmedCwd.includes("..") ||
    trimmedCwd.startsWith("/") ||
    trimmedCwd.startsWith("\\")
  ) {
    throw new CommandFailure({
      code: "invalid_workspace_path",
      message: "工作区路径无效或越界",
    });
  }

  const now = Date.now();
  const terminalId = crypto.randomUUID();
  const shell =
    input.shell?.trim() ||
    previewGetTerminalShellInfo(configuredShell).effectiveShell;
  const label =
    input.label?.trim() ||
    allocatePreviewLabel(input.workspaceId, workspace.name || "terminal");
  const cwd =
    trimmedCwd && trimmedCwd !== "."
      ? `${workspace.path}/${trimmedCwd}`
      : workspace.path;

  const info: TerminalSessionInfo = {
    terminalId,
    workspaceId: input.workspaceId,
    cwd,
    shell,
    label,
    status: "running",
    pid: ++previewPidCounter,
    exitCode: null,
    exitSignal: null,
    cols: input.cols ?? TERMINAL_DEFAULT_COLS,
    rows: input.rows ?? TERMINAL_DEFAULT_ROWS,
    error: null,
    createdAt: now,
    updatedAt: now,
  };
  previewTerminals.set(terminalId, {
    info,
    seq: 1,
    scrollback: "",
    truncated: false,
    listeners: new Map(),
  });
  return { ...info };
}

// Lists all open preview terminal sessions (optionally filtered to one workspace).
export function previewListTerminals(
  workspaceId?: string | null,
): TerminalSessionInfo[] {
  return [...previewTerminals.values()]
    .filter(
      (session) => !workspaceId || session.info.workspaceId === workspaceId,
    )
    .sort((a, b) => a.info.createdAt - b.info.createdAt)
    .map((session) => ({ ...session.info }));
}

// Attaches a preview subscriber, delivering an immediate `snapshot` frame followed by live events.
export function previewAttachTerminal(
  terminalId: string,
  onEvent: (event: TerminalStreamEvent) => void,
): TerminalAttachmentHandle {
  const session = previewTerminals.get(terminalId);
  if (!session) {
    throw new CommandFailure({
      code: "terminal_not_found",
      message: "终端会话不存在",
    });
  }
  const subscriptionId = crypto.randomUUID();
  const snapshot: TerminalSnapshot = {
    session: { ...session.info },
    seq: session.seq,
    scrollback: session.scrollback,
    truncated: session.truncated,
  };
  session.listeners.set(subscriptionId, onEvent);
  onEvent({ type: "snapshot", snapshot });
  return {
    subscriptionId,
    snapshot,
    async detach() {
      session.listeners.delete(subscriptionId);
    },
  };
}

// Writes UTF-8 input (<= 64 KiB) into a running preview terminal and echoes it to subscribers.
export function previewWriteTerminal(params: {
  terminalId: string;
  data: string;
}): void {
  if (textEncoder.encode(params.data).byteLength > TERMINAL_MAX_WRITE_BYTES) {
    throw new CommandFailure({
      code: "terminal_write_too_large",
      message: "单次终端输入超过 64 KiB 上限",
    });
  }
  const session = previewTerminals.get(params.terminalId);
  if (!session) {
    throw new CommandFailure({
      code: "terminal_not_found",
      message: "终端会话不存在",
    });
  }
  if (session.info.status !== "running" && session.info.status !== "starting") {
    throw new CommandFailure({
      code: "terminal_not_running",
      message: "终端会话当前未在运行",
    });
  }
  emitPreviewTerminalOutput(params.terminalId, params.data);
}

// Resizes one preview terminal session's grid dimensions.
export function previewResizeTerminal(params: {
  terminalId: string;
  cols: number;
  rows: number;
}): TerminalSessionInfo {
  const session = previewTerminals.get(params.terminalId);
  if (!session) {
    throw new CommandFailure({
      code: "terminal_not_found",
      message: "终端会话不存在",
    });
  }
  if (params.cols < TERMINAL_MIN_COLS || params.rows < TERMINAL_MIN_ROWS) {
    throw new CommandFailure({
      code: "terminal_invalid_size",
      message: "终端行列尺寸无效",
    });
  }
  session.info = {
    ...session.info,
    cols: params.cols,
    rows: params.rows,
    updatedAt: Date.now(),
  };
  return { ...session.info };
}

// Stops a running preview terminal session, retaining scrollback and marking it `exited`.
export function previewStopTerminal(terminalId: string): TerminalSessionInfo {
  const session = previewTerminals.get(terminalId);
  if (!session) {
    throw new CommandFailure({
      code: "terminal_not_found",
      message: "终端会话不存在",
    });
  }
  if (session.info.status === "running" || session.info.status === "starting") {
    emitPreviewTerminalExit(terminalId, 0, null);
  }
  return { ...session.info };
}

// Restarts a preview terminal session in place while respecting the global active PTY cap.
export function previewRestartTerminal(
  terminalId: string,
  configuredShell: string | null,
): TerminalSessionInfo {
  const session = previewTerminals.get(terminalId);
  if (!session) {
    throw new CommandFailure({
      code: "terminal_not_found",
      message: "终端会话不存在",
    });
  }
  if (session.info.status !== "running" && session.info.status !== "starting") {
    const activeGlobalCount = [...previewTerminals.values()].filter(
      (item) =>
        item.info.status === "starting" || item.info.status === "running",
    ).length;
    if (activeGlobalCount >= MAX_ACTIVE_TERMINALS_GLOBAL) {
      throw new CommandFailure({
        code: "terminal_global_limit_reached",
        message: "全局活跃终端数量已达上限",
      });
    }
  }
  session.seq += 1;
  session.info = {
    ...session.info,
    shell: previewGetTerminalShellInfo(configuredShell).effectiveShell,
    status: "running",
    pid: ++previewPidCounter,
    exitCode: null,
    exitSignal: null,
    error: null,
    updatedAt: Date.now(),
  };
  broadcastPreviewEvent(session, {
    type: "stateChanged",
    session: { ...session.info },
    seq: session.seq,
  });
  return { ...session.info };
}

// Clears in-memory scrollback for a preview terminal session and broadcasts `cleared`.
export function previewClearTerminal(terminalId: string): void {
  const session = previewTerminals.get(terminalId);
  if (!session) {
    throw new CommandFailure({
      code: "terminal_not_found",
      message: "终端会话不存在",
    });
  }
  session.scrollback = "";
  session.truncated = false;
  session.seq += 1;
  broadcastPreviewEvent(session, {
    type: "cleared",
    terminalId,
    seq: session.seq,
  });
}

// Closes and removes a preview terminal session after notifying attached subscribers.
export function previewCloseTerminal(terminalId: string): void {
  const session = previewTerminals.get(terminalId);
  if (!session) {
    throw new CommandFailure({
      code: "terminal_not_found",
      message: "终端会话不存在",
    });
  }
  previewTerminals.delete(terminalId);
  session.seq += 1;
  broadcastPreviewEvent(session, {
    type: "closed",
    terminalId,
    seq: session.seq,
  });
  session.listeners.clear();
}
