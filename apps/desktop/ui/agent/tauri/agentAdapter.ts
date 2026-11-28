/**
 * Tauri IPC adapter implementing `AgentTransport`.
 * Encapsulates all `@tauri-apps/api` runtime invocations and channel subscriptions.
 */
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AgentTransport } from "../transport";
import type {
  BatchDeleteThreadsResult,
  BatchThreadDeletePreview,
  DeleteThreadResult,
  GitBranchListResult,
  GitBranchMutationResult,
  GitChangedEvent,
  GitCommitResult,
  GitDiffResult,
  GitStatusSnapshot,
  ProviderCatalogSnapshot,
  ProviderDescription,
  ProviderStatus,
  StagedAttachment,
  StorageQuotaStatus,
  StreamMessage,
  TerminalSessionInfo,
  TerminalSnapshot,
  TerminalStreamEvent,
  Thread,
  ThreadDeletePreview,
  ThreadExportResult,
  ThreadHistoryPage,
  ThreadSearchResponse,
  ThreadSnapshot,
  TurnItemDetail,
  Workspace,
  WorkspaceDirectoriesChangedEvent,
  WorkspaceDirectoryListing,
  WorkspaceFilePreview,
  WorkspaceFileSearchResponse,
  WorkspaceFileWriteResult,
  WorkspaceReferenceValidation,
} from "../types";
import { createTerminalAckBatcher } from "./terminalAckBatcher";

/** Host event emitted when SQLite history storage quota metrics change. */
const STORAGE_QUOTA_EVENT = "doot://storage-quota-changed";

/** Host event emitted when watched expanded workspace directories change on disk. */
const WORKSPACE_DIRS_CHANGED_EVENT = "doot://workspace-dirs-changed";

/** Host event emitted when watched Git metadata directories detect a debounced change. */
const GIT_CHANGED_EVENT = "doot://git-changed";

// Validates a WorkspaceDirectoriesChangedEvent payload delivered across the Tauri host event seam.
function isWorkspaceDirectoriesChangedEvent(
  value: unknown,
): value is WorkspaceDirectoriesChangedEvent {
  if (!value || typeof value !== "object") return false;
  const payload = value as Record<string, unknown>;
  return (
    typeof payload.workspaceId === "string" &&
    Array.isArray(payload.relativeDirs) &&
    payload.relativeDirs.every((entry) => typeof entry === "string")
  );
}

// Validates a GitChangedEvent payload delivered across the Tauri host event seam.
function isGitChangedEvent(value: unknown): value is GitChangedEvent {
  if (!value || typeof value !== "object") return false;
  const payload = value as Record<string, unknown>;
  return (
    typeof payload.workspaceId === "string" &&
    typeof payload.repoRoot === "string" &&
    (payload.currentBranch === null ||
      typeof payload.currentBranch === "string") &&
    typeof payload.detachedHead === "boolean" &&
    typeof payload.revision === "number"
  );
}

// Validates a StorageQuotaStatus payload delivered across the Tauri host event seam.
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

/** Concrete Tauri IPC adapter for all `AgentRuntime` commands and subscriptions. */
export const tauriAgentAdapter: AgentTransport = {
  listProviders: () => invoke<ProviderDescription[]>("agent_providers"),
  probeProvider: (settings) =>
    invoke<ProviderStatus>("agent_probe", { settings }),
  probeProviderInstance: (instanceId) =>
    invoke<ProviderStatus>("agent_probe_instance", { instanceId }),
  listProviderCatalog: (params) =>
    invoke<ProviderCatalogSnapshot>("agent_list_provider_catalog", {
      settings: params.settings,
      workspacePath: params.workspacePath,
      forceRefresh: params.forceRefresh ?? false,
    }),
  listInstanceCatalog: (params) =>
    invoke<ProviderCatalogSnapshot>("agent_list_instance_catalog", {
      instanceId: params.instanceId,
      workspacePath: params.workspacePath,
      forceRefresh: params.forceRefresh ?? false,
    }),
  listWorkspaces: () => invoke<Workspace[]>("agent_workspaces"),
  registerWorkspace: (path) =>
    invoke<Workspace>("agent_register_workspace", { path }),
  relocateWorkspace: (workspaceId, path) =>
    invoke<Workspace>("agent_relocate_workspace", { workspaceId, path }),
  removeWorkspace: async (workspaceId) => {
    await invoke("agent_remove_workspace", { workspaceId });
  },
  searchWorkspaceFiles: (params) =>
    invoke<WorkspaceFileSearchResponse>("agent_search_workspace_files", {
      workspacePath: params.workspacePath,
      query: params.query,
      forceRescan: params.forceRescan ?? false,
      limit: params.limit ?? null,
    }),
  validateWorkspaceReferences: (params) =>
    invoke<WorkspaceReferenceValidation[]>(
      "agent_validate_workspace_references",
      {
        workspacePath: params.workspacePath,
        references: params.references,
      },
    ),
  listWorkspaceDirectory: (params) =>
    invoke<WorkspaceDirectoryListing>("agent_list_workspace_directory", {
      workspaceId: params.workspaceId,
      relativeDir: params.relativeDir ?? null,
    }),
  readWorkspaceFilePreview: (params) =>
    invoke<WorkspaceFilePreview>("agent_read_workspace_file_preview", {
      workspaceId: params.workspaceId,
      relativePath: params.relativePath,
    }),
  writeWorkspaceFile: (request) =>
    invoke<WorkspaceFileWriteResult>("agent_write_workspace_file", { request }),
  watchWorkspaceDirectories: async (params) => {
    await invoke("agent_watch_workspace_directories", {
      workspaceId: params.workspaceId,
      relativeDirs: params.relativeDirs,
    });
  },
  onWorkspaceDirectoriesChanged: (onEvent) =>
    listen<unknown>(WORKSPACE_DIRS_CHANGED_EVENT, (event) => {
      if (isWorkspaceDirectoriesChangedEvent(event.payload)) {
        onEvent(event.payload);
      }
    }),
  listThreads: () => invoke<Thread[]>("agent_threads"),
  searchThreads: (query) =>
    invoke<ThreadSearchResponse>("agent_search_threads", { query }),
  createThread: (input) => invoke<Thread>("agent_create_thread", { input }),
  renameThread: (params) =>
    invoke<Thread>("agent_rename_thread", {
      threadId: params.threadId,
      title: params.title,
    }),
  setThreadPinned: (params) =>
    invoke<Thread>("agent_set_thread_pinned", {
      threadId: params.threadId,
      pinned: params.pinned,
    }),
  setThreadPermissionMode: (params) =>
    invoke<Thread>("agent_set_thread_permission_mode", {
      threadId: params.threadId,
      permissionMode: params.permissionMode,
    }),
  setThreadExecutionSettings: (params) => {
    const patch: Record<string, unknown> = {};
    if (params.permissionMode !== undefined) {
      patch.permissionMode = params.permissionMode;
    }
    if (params.modelId !== undefined) {
      patch.modelId = params.modelId;
    }
    if (params.reasoningEffort !== undefined) {
      patch.reasoningEffort = params.reasoningEffort;
    }
    return invoke<Thread>("agent_set_thread_execution_settings", {
      threadId: params.threadId,
      patch,
    });
  },
  archiveThread: (threadId) =>
    invoke<Thread>("agent_archive_thread", { threadId }),
  restoreThread: (threadId) =>
    invoke<Thread>("agent_restore_thread", { threadId }),
  listArchivedThreads: (query) =>
    invoke<Thread[]>("agent_archived_threads", { query }),
  previewBatchThreadDelete: (threadIds) =>
    invoke<BatchThreadDeletePreview>("agent_preview_batch_thread_delete", {
      threadIds,
    }),
  deleteArchivedThreads: (threadIds) =>
    invoke<BatchDeleteThreadsResult>("agent_delete_archived_threads", {
      threadIds,
    }),
  previewThreadDelete: (threadId) =>
    invoke<ThreadDeletePreview>("agent_preview_thread_delete", { threadId }),
  deleteThread: (threadId) =>
    invoke<DeleteThreadResult>("agent_delete_thread", { threadId }),
  stageAttachment: (params) =>
    invoke<StagedAttachment>("agent_stage_attachment", {
      scopeKey: params.scopeKey,
      stagingId: params.stagingId ?? null,
      input: params.input,
    }),
  cancelStagedAttachment: async (attachmentId) => {
    await invoke("agent_cancel_staged_attachment", { attachmentId });
  },
  getAttachmentPreview: (params) =>
    invoke<string | null>("agent_get_attachment_preview", {
      threadId: params.threadId,
      attachmentId: params.attachmentId,
    }),
  sendTurn: async (params) => {
    await invoke("agent_send", {
      threadId: params.threadId,
      turnId: params.turnId,
      prompt: params.prompt,
      input: params.input ?? null,
    });
  },
  respondInteraction: async (params) => {
    await invoke("agent_respond", {
      threadId: params.threadId,
      requestId: params.requestId,
      reply: params.reply,
    });
  },
  interruptTurn: async (params) => {
    await invoke("agent_interrupt", {
      threadId: params.threadId,
      turnId: params.turnId,
    });
  },
  fetchThreadSnapshot: (threadId) =>
    invoke<ThreadSnapshot>("agent_snapshot", { threadId }),
  getThreadHistoryPage: (params) =>
    invoke<ThreadHistoryPage>("agent_get_thread_history_page", {
      threadId: params.threadId,
      cursor: params.cursor,
      direction: params.direction,
    }),
  getThreadHistoryAroundTurn: (params) =>
    invoke<ThreadHistoryPage>("agent_get_thread_history_around_turn", {
      threadId: params.threadId,
      turnId: params.turnId,
    }),
  getTurnItemDetail: (params) =>
    invoke<TurnItemDetail>("agent_get_turn_item_detail", {
      threadId: params.threadId,
      turnId: params.turnId,
      itemId: params.itemId,
    }),
  subscribeThread: async (threadId, onMessage) => {
    const subscriptionId = crypto.randomUUID();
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
  },
  getStorageQuota: () => invoke<StorageQuotaStatus>("agent_storage_quota"),
  subscribeStorageQuota: (onStatus) =>
    listen<unknown>(STORAGE_QUOTA_EVENT, (event) => {
      if (isStorageQuotaStatus(event.payload)) {
        onStatus(event.payload);
      }
    }),
  exportThread: (params) =>
    invoke<ThreadExportResult>("agent_export_thread", {
      threadId: params.threadId,
      format: params.format,
    }),
  getGitStatus: (workspaceId) =>
    invoke<GitStatusSnapshot>("agent_git_status", { workspaceId }),
  getGitDiff: (params) =>
    invoke<GitDiffResult>("agent_git_diff", {
      workspaceId: params.workspaceId,
      path: params.path,
      scope: params.scope,
    }),
  stageGitFiles: (params) =>
    invoke<GitStatusSnapshot>("agent_git_stage_files", {
      workspaceId: params.workspaceId,
      paths: params.paths,
    }),
  unstageGitFiles: (params) =>
    invoke<GitStatusSnapshot>("agent_git_unstage_files", {
      workspaceId: params.workspaceId,
      paths: params.paths,
    }),
  commitGitChanges: (request) =>
    invoke<GitCommitResult>("agent_git_commit", { request }),
  listGitBranches: (workspaceId) =>
    invoke<GitBranchListResult>("agent_git_list_branches", { workspaceId }),
  switchGitBranch: (params) =>
    invoke<GitBranchMutationResult>("agent_git_switch_branch", {
      workspaceId: params.workspaceId,
      branchName: params.branchName,
    }),
  createGitBranch: (params) =>
    invoke<GitBranchMutationResult>("agent_git_create_branch", {
      workspaceId: params.workspaceId,
      branchName: params.branchName,
      startPoint: params.startPoint ?? null,
    }),
  watchWorkspaceGit: async (workspaceId) => {
    await invoke("agent_git_watch_workspace", { workspaceId });
  },
  onGitChanged: (onEvent) =>
    listen<unknown>(GIT_CHANGED_EVENT, (event) => {
      if (isGitChangedEvent(event.payload)) {
        onEvent(event.payload);
      }
    }),
  createTerminal: (input) =>
    invoke<TerminalSessionInfo>("agent_terminal_create", { input }),
  listTerminals: (workspaceId) =>
    invoke<TerminalSessionInfo[]>("agent_terminal_list", {
      workspaceId: workspaceId ?? null,
    }),
  attachTerminal: async (terminalId, onEvent) => {
    const subscriptionId = crypto.randomUUID();
    const utf8Encoder = new TextEncoder();
    let closed = false;
    const ackBatcher = createTerminalAckBatcher({
      sendAck: (ackedBytes) => {
        if (closed) return;
        void invoke("agent_terminal_ack", {
          subscriptionId,
          ackedBytes,
        }).catch(() => {});
      },
    });
    const channel = new Channel<TerminalStreamEvent>();
    channel.onmessage = (event) => {
      if (closed) return;
      onEvent(event);
      if (event.type === "output") {
        ackBatcher.recordOutput(utf8Encoder.encode(event.data).byteLength);
      } else if (event.type === "resyncRequired" || event.type === "closed") {
        ackBatcher.reset();
      }
    };
    const snapshot = await invoke<TerminalSnapshot>("agent_terminal_attach", {
      terminalId,
      subscriptionId,
      events: channel,
    });
    return {
      subscriptionId,
      snapshot,
      async detach() {
        if (closed) return;
        closed = true;
        ackBatcher.dispose();
        await invoke("agent_terminal_detach", {
          terminalId,
          subscriptionId,
        }).catch(() => {});
      },
    };
  },
  writeTerminal: async (params) => {
    await invoke("agent_terminal_write", {
      terminalId: params.terminalId,
      data: params.data,
    });
  },
  resizeTerminal: (params) =>
    invoke<TerminalSessionInfo>("agent_terminal_resize", {
      terminalId: params.terminalId,
      cols: params.cols,
      rows: params.rows,
    }),
  stopTerminal: (terminalId) =>
    invoke<TerminalSessionInfo>("agent_terminal_stop", { terminalId }),
  restartTerminal: (terminalId) =>
    invoke<TerminalSessionInfo>("agent_terminal_restart", { terminalId }),
  clearTerminal: async (terminalId) => {
    await invoke("agent_terminal_clear", { terminalId });
  },
  closeTerminal: async (terminalId) => {
    await invoke("agent_terminal_close", { terminalId });
  },
};
