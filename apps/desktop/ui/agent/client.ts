/**
 * Agent Runtime facade selecting the active `AgentTransport` adapter once (Tauri IPC vs browser preview).
 * Production UI modules consume runtime operations and mirrored runtime constants exclusively through here;
 * preview test seeders live separately in `./preview`.
 */
import { isTauri } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { previewAgentAdapter } from "./preview";
import {
  BROWSER_PREVIEW_UNAVAILABLE_REASON,
  HISTORY_PAGE_MAX_BYTES,
  HISTORY_PAGE_MAX_TURNS,
  MAX_ACTIVE_TERMINALS_GLOBAL,
  MAX_STAGING_CONCURRENCY_PER_SCOPE,
  MAX_TERMINAL_SHELL_CHARS,
  MAX_TERMINALS_PER_WORKSPACE,
  MAX_THREAD_TITLE_CHARS,
  MAX_TURN_ATTACHMENTS,
  MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
  MAX_UNSAVED_EXIT_BUFFERS,
  OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES,
  RUNTIME_ERROR_REQUEST_CLOSED,
  RUNTIME_ERROR_TURN_NOT_ACTIVE,
  TERMINAL_DEFAULT_COLS,
  TERMINAL_DEFAULT_ROWS,
  TERMINAL_GLOBAL_LIMIT_ERROR_CODE,
  TERMINAL_MAX_WRITE_BYTES,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  TERMINAL_NOT_FOUND_ERROR_CODE,
  TERMINAL_SCROLLBACK_MAX_BYTES,
  TERMINAL_SCROLLBACK_MAX_LINES,
  TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES,
  TERMINAL_WORKSPACE_LIMIT_ERROR_CODE,
  TERMINAL_WRITE_TOO_LARGE_ERROR_CODE,
  WORKSPACE_EDIT_MAX_BYTES,
  WORKSPACE_ENTRY_NOT_FOUND_ERROR_CODE,
  WORKSPACE_FILE_TOO_LARGE_ERROR_CODE,
  WORKSPACE_PATH_NOT_FILE_ERROR_CODE,
  WORKSPACE_PREVIEW_MAX_BYTES,
} from "./runtimeConstants";
import { tauriAgentAdapter } from "./tauri/agentAdapter";
import type {
  AgentTransport,
  TerminalAttachmentHandle,
  ThreadSubscriptionHandle,
} from "./transport";
import type {
  ArchivedThreadsQuery,
  BatchDeleteThreadsResult,
  BatchThreadDeletePreview,
  CreateTerminalInput,
  CreateThreadInput,
  DeleteThreadResult,
  GitBranchListResult,
  GitBranchMutationResult,
  GitChangedEvent,
  GitCommitRequest,
  GitCommitResult,
  GitDiffResult,
  GitDiffScope,
  GitStatusSnapshot,
  HistoryPageDirection,
  InteractionReply,
  PermissionMode,
  ProviderCatalogSnapshot,
  ProviderDescription,
  ProviderSettings,
  ProviderStatus,
  StageAttachmentInput,
  StagedAttachment,
  StorageQuotaStatus,
  StreamMessage,
  TerminalSessionInfo,
  TerminalStreamEvent,
  Thread,
  ThreadDeletePreview,
  ThreadExportFormat,
  ThreadExportResult,
  ThreadHistoryPage,
  ThreadSearchQuery,
  ThreadSearchResponse,
  ThreadSnapshot,
  TurnInput,
  TurnItemDetail,
  Workspace,
  WorkspaceDirectoriesChangedEvent,
  WorkspaceDirectoryListing,
  WorkspaceFilePreview,
  WorkspaceFileSearchResponse,
  WorkspaceFileWriteResult,
  WorkspaceReference,
  WorkspaceReferenceValidation,
  WriteWorkspaceFileRequest,
} from "./types";

export {
  BROWSER_PREVIEW_UNAVAILABLE_REASON,
  HISTORY_PAGE_MAX_BYTES,
  HISTORY_PAGE_MAX_TURNS,
  MAX_ACTIVE_TERMINALS_GLOBAL,
  MAX_STAGING_CONCURRENCY_PER_SCOPE,
  MAX_TERMINAL_SHELL_CHARS,
  MAX_TERMINALS_PER_WORKSPACE,
  MAX_THREAD_TITLE_CHARS,
  MAX_TURN_ATTACHMENTS,
  MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
  MAX_UNSAVED_EXIT_BUFFERS,
  OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES,
  RUNTIME_ERROR_REQUEST_CLOSED,
  RUNTIME_ERROR_TURN_NOT_ACTIVE,
  TERMINAL_DEFAULT_COLS,
  TERMINAL_DEFAULT_ROWS,
  TERMINAL_GLOBAL_LIMIT_ERROR_CODE,
  TERMINAL_MAX_WRITE_BYTES,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  TERMINAL_NOT_FOUND_ERROR_CODE,
  TERMINAL_SCROLLBACK_MAX_BYTES,
  TERMINAL_SCROLLBACK_MAX_LINES,
  TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES,
  TERMINAL_WORKSPACE_LIMIT_ERROR_CODE,
  TERMINAL_WRITE_TOO_LARGE_ERROR_CODE,
  type TerminalAttachmentHandle,
  type ThreadSubscriptionHandle,
  WORKSPACE_EDIT_MAX_BYTES,
  WORKSPACE_ENTRY_NOT_FOUND_ERROR_CODE,
  WORKSPACE_FILE_TOO_LARGE_ERROR_CODE,
  WORKSPACE_PATH_NOT_FILE_ERROR_CODE,
  WORKSPACE_PREVIEW_MAX_BYTES,
};

// Resolves the concrete AgentTransport adapter for the current host environment.
function resolveAgentTransport(): AgentTransport {
  return isTauri() ? tauriAgentAdapter : previewAgentAdapter;
}

// Lists all registered runtime providers and their authoritative capability declarations.
export function listProviders(): Promise<ProviderDescription[]> {
  return resolveAgentTransport().listProviders();
}

// Probes a provider's CLI executable availability, version, and account login status.
export function probeProvider(
  settings: ProviderSettings,
): Promise<ProviderStatus> {
  return resolveAgentTransport().probeProvider(settings);
}

// Probes one configured provider instance by ID, hydrating secrets and data_dir strictly server-side.
export function probeProviderInstance(
  instanceId: string,
): Promise<ProviderStatus> {
  return resolveAgentTransport().probeProviderInstance(instanceId);
}

// Fetches the cached or freshly probed model and native slash-command catalog for one provider + workspace.
export function listProviderCatalog(params: {
  settings: ProviderSettings;
  workspacePath: string;
  forceRefresh?: boolean;
}): Promise<ProviderCatalogSnapshot> {
  return resolveAgentTransport().listProviderCatalog(params);
}

// Fetches the cached or freshly probed model and native slash-command catalog for one configured instance ID + workspace.
export function listInstanceCatalog(params: {
  instanceId: string;
  workspacePath: string;
  forceRefresh?: boolean;
}): Promise<ProviderCatalogSnapshot> {
  return resolveAgentTransport().listInstanceCatalog(params);
}

// Lists all registered local workspaces enriched with live availability and Git metadata.
export function listWorkspaces(): Promise<Workspace[]> {
  return resolveAgentTransport().listWorkspaces();
}

// Canonicalizes and registers a local workspace directory without duplicating physical aliases.
export function registerWorkspace(path: string): Promise<Workspace> {
  return resolveAgentTransport().registerWorkspace(path);
}

// Relocates a moved workspace directory and updates its bound threads to the new canonical path.
export function relocateWorkspace(
  workspaceId: string,
  path: string,
): Promise<Workspace> {
  return resolveAgentTransport().relocateWorkspace(workspaceId, path);
}

// Removes an empty workspace from the recent list when no threads (active or archived) are bound to it.
export function removeWorkspace(workspaceId: string): Promise<void> {
  return resolveAgentTransport().removeWorkspace(workspaceId);
}

// Searches files and directories inside a local workspace for `@` reference completion.
export function searchWorkspaceFiles(params: {
  workspacePath: string;
  query: string;
  forceRescan?: boolean;
  limit?: number;
}): Promise<WorkspaceFileSearchResponse> {
  return resolveAgentTransport().searchWorkspaceFiles(params);
}

// Batch-validates structured workspace references before turn submission.
export function validateWorkspaceReferences(params: {
  workspacePath: string;
  references: WorkspaceReference[];
}): Promise<WorkspaceReferenceValidation[]> {
  return resolveAgentTransport().validateWorkspaceReferences(params);
}

// Lists direct children of one directory inside a registered local workspace under the unified path boundary.
export function listWorkspaceDirectory(params: {
  workspaceId: string;
  relativeDir?: string | null;
}): Promise<WorkspaceDirectoryListing> {
  return resolveAgentTransport().listWorkspaceDirectory(params);
}

// Reads an 8 MiB hard-bounded read-only file preview inside a registered local workspace.
export function readWorkspaceFilePreview(params: {
  workspaceId: string;
  relativePath: string;
}): Promise<WorkspaceFilePreview> {
  return resolveAgentTransport().readWorkspaceFilePreview(params);
}

// Atomically writes one UTF-8 text file (<= 2 MiB) inside a registered local workspace with CAS revision validation.
export function writeWorkspaceFile(
  request: WriteWorkspaceFileRequest,
): Promise<WorkspaceFileWriteResult> {
  return resolveAgentTransport().writeWorkspaceFile(request);
}

// Synchronizes non-recursive OS directory watches strictly for currently expanded workspace directories.
export function watchWorkspaceDirectories(params: {
  workspaceId: string | null;
  relativeDirs: string[];
}): Promise<void> {
  return resolveAgentTransport().watchWorkspaceDirectories(params);
}

// Subscribes to debounced change notifications for watched expanded workspace directories.
export function onWorkspaceDirectoriesChanged(
  onEvent: (event: WorkspaceDirectoriesChangedEvent) => void,
): Promise<UnlistenFn> {
  return resolveAgentTransport().onWorkspaceDirectoriesChanged(onEvent);
}

// Lists all active (non-archived) persisted threads ordered pinned-first, then by recency.
export function listThreads(): Promise<Thread[]> {
  return resolveAgentTransport().listThreads();
}

// Searches active (non-archived) threads across titles, prompts, and assistant responses via FTS5 or bounded short-scan.
export function searchThreads(
  query: ThreadSearchQuery,
): Promise<ThreadSearchResponse> {
  return resolveAgentTransport().searchThreads(query);
}

// Creates a new thread bound to a canonical workspace and provider connection settings.
export function createThread(input: CreateThreadInput): Promise<Thread> {
  return resolveAgentTransport().createThread(input);
}

// Renames a thread with a validated manual title (<= 120 chars) and locks it against automatic overwrites.
export function renameThread(params: {
  threadId: string;
  title: string;
}): Promise<Thread> {
  return resolveAgentTransport().renameThread(params);
}

// Pins or unpins a non-archived thread in its workspace list.
export function setThreadPinned(params: {
  threadId: string;
  pinned: boolean;
}): Promise<Thread> {
  return resolveAgentTransport().setThreadPinned(params);
}

// Updates a single thread's persisted permission mode without affecting other threads or provider defaults.
export function setThreadPermissionMode(params: {
  threadId: string;
  permissionMode: PermissionMode;
}): Promise<Thread> {
  return resolveAgentTransport().setThreadPermissionMode(params);
}

// Updates a single thread's persisted execution settings (permission mode, model, and/or reasoning effort).
export function setThreadExecutionSettings(params: {
  threadId: string;
  permissionMode?: PermissionMode;
  modelId?: string | null;
  reasoningEffort?: string | null;
}): Promise<Thread> {
  return resolveAgentTransport().setThreadExecutionSettings(params);
}

// Archives an idle thread (auto-unpinning it) while rejecting threads with active turns or pending interactions.
export function archiveThread(threadId: string): Promise<Thread> {
  return resolveAgentTransport().archiveThread(threadId);
}

// Restores an archived thread back to its workspace's active thread list.
export function restoreThread(threadId: string): Promise<Thread> {
  return resolveAgentTransport().restoreThread(threadId);
}

// Lists archived threads filtered by workspace, keyword, and sort order.
export function listArchivedThreads(
  query?: Partial<ArchivedThreadsQuery>,
): Promise<Thread[]> {
  const normalized: ArchivedThreadsQuery = {
    workspaceId: query?.workspaceId ?? null,
    query: query?.query ?? null,
    sort: query?.sort ?? "updatedAt",
  };
  return resolveAgentTransport().listArchivedThreads(normalized);
}

// Summarizes aggregated turn counts and native session bindings before batch deletion.
export function previewBatchThreadDelete(
  threadIds: string[],
): Promise<BatchThreadDeletePreview> {
  return resolveAgentTransport().previewBatchThreadDelete(threadIds);
}

// Permanently deletes a batch of archived threads and reclaims freed SQLite pages.
export function deleteArchivedThreads(
  threadIds: string[],
): Promise<BatchDeleteThreadsResult> {
  return resolveAgentTransport().deleteArchivedThreads(threadIds);
}

// Summarizes local turn count, live activity, and native session binding before thread deletion.
export function previewThreadDelete(
  threadId: string,
): Promise<ThreadDeletePreview> {
  return resolveAgentTransport().previewThreadDelete(threadId);
}

// Safely stops any active turn, hard-deletes local records, and reclaims SQLite pages.
export function deleteThread(threadId: string): Promise<DeleteThreadResult> {
  return resolveAgentTransport().deleteThread(threadId);
}

// Phase-1 attachment staging into the managed `attachments/staged/` directory.
export function stageAttachment(params: {
  scopeKey: string;
  stagingId?: string | null;
  input: StageAttachmentInput;
}): Promise<StagedAttachment> {
  return resolveAgentTransport().stageAttachment(params);
}

// Aborts an in-flight attachment staging operation or removes an already-staged pending file.
export function cancelStagedAttachment(attachmentId: string): Promise<void> {
  return resolveAgentTransport().cancelStagedAttachment(attachmentId);
}

// Fetches a bounded base64 `data:` image preview URL for a staged or claimed attachment.
export function getAttachmentPreview(params: {
  threadId: string | null;
  attachmentId: string;
}): Promise<string | null> {
  return resolveAgentTransport().getAttachmentPreview(params);
}

// Submits one user turn with a caller-generated idempotent turnId to prevent duplicate execution.
export function sendTurn(params: {
  threadId: string;
  turnId: string;
  prompt: string;
  input?: TurnInput;
}): Promise<void> {
  return resolveAgentTransport().sendTurn(params);
}

// Submits a user reply (choice, answers, or dismiss) to a pending interaction request.
export function respondInteraction(params: {
  threadId: string;
  requestId: string;
  reply: InteractionReply;
}): Promise<void> {
  return resolveAgentTransport().respondInteraction(params);
}

// Requests cancellation of the currently active turn and closes its pending interaction cards.
export function interruptTurn(params: {
  threadId: string;
  turnId: string;
}): Promise<void> {
  return resolveAgentTransport().interruptTurn(params);
}

// Fetches an authoritative sequenced snapshot for gap recovery or initial hydration.
export function fetchThreadSnapshot(threadId: string): Promise<ThreadSnapshot> {
  return resolveAgentTransport().fetchThreadSnapshot(threadId);
}

// Fetches one bounded historical page strictly older or newer than cursor for a thread.
export function getThreadHistoryPage(params: {
  threadId: string;
  cursor: string;
  direction?: HistoryPageDirection;
}): Promise<ThreadHistoryPage> {
  return resolveAgentTransport().getThreadHistoryPage({
    threadId: params.threadId,
    cursor: params.cursor,
    direction: params.direction ?? "older",
  });
}

// Fetches a bounded contiguous history window centered on turnId for cross-page search jumps.
export function getThreadHistoryAroundTurn(params: {
  threadId: string;
  turnId: string;
}): Promise<ThreadHistoryPage> {
  return resolveAgentTransport().getThreadHistoryAroundTurn(params);
}

// Fetches the full retained payload (up to 64 KiB / 32 KiB) of one historical reasoning or tool item on demand.
export function getTurnItemDetail(params: {
  threadId: string;
  turnId: string;
  itemId: string;
}): Promise<TurnItemDetail> {
  return resolveAgentTransport().getTurnItemDetail(params);
}

// Opens a live subscription for a thread and guarantees cleanup via the returned handle.
export function subscribeThread(
  threadId: string,
  onMessage: (message: StreamMessage) => void,
): Promise<ThreadSubscriptionHandle> {
  return resolveAgentTransport().subscribeThread(threadId, onMessage);
}

// Queries current local SQLite history storage consumption and read-only quota gate state.
export function getStorageQuota(): Promise<StorageQuotaStatus> {
  return resolveAgentTransport().getStorageQuota();
}

// Subscribes to live storage quota transitions pushed from the desktop runtime host.
export function subscribeStorageQuota(
  onStatus: (status: StorageQuotaStatus) => void,
): Promise<UnlistenFn> {
  return resolveAgentTransport().subscribeStorageQuota(onStatus);
}

// Exports one thread's complete history to Markdown or JSON via native Save dialog (or browser blob download in preview).
export function exportThread(params: {
  threadId: string;
  format: ThreadExportFormat;
}): Promise<ThreadExportResult> {
  return resolveAgentTransport().exportThread(params);
}

// Fetches an aggregated local Git status snapshot (summary, unstaged, staged) for one workspace.
export function getGitStatus(workspaceId: string): Promise<GitStatusSnapshot> {
  return resolveAgentTransport().getGitStatus(workspaceId);
}

// Fetches a bounded 8 MiB single-file unified diff for one workspace path and scope.
export function getGitDiff(params: {
  workspaceId: string;
  path: string;
  scope: GitDiffScope;
}): Promise<GitDiffResult> {
  return resolveAgentTransport().getGitDiff(params);
}

// Stages one or more workspace files and returns the refreshed Git status snapshot.
export function stageGitFiles(params: {
  workspaceId: string;
  paths: string[];
}): Promise<GitStatusSnapshot> {
  return resolveAgentTransport().stageGitFiles(params);
}

// Unstages one or more workspace files and returns the refreshed Git status snapshot.
export function unstageGitFiles(params: {
  workspaceId: string;
  paths: string[];
}): Promise<GitStatusSnapshot> {
  return resolveAgentTransport().unstageGitFiles(params);
}

// Creates a local Git commit honoring staged-only vs include-unstaged scope and optional file subset.
export function commitGitChanges(
  request: GitCommitRequest,
): Promise<GitCommitResult> {
  return resolveAgentTransport().commitGitChanges(request);
}

// Lists local Git branches for a workspace sorted current-first then by committer timestamp.
export function listGitBranches(
  workspaceId: string,
): Promise<GitBranchListResult> {
  return resolveAgentTransport().listGitBranches(workspaceId);
}

// Switches HEAD to an existing local branch and returns structured overwrite/conflict diagnostics on failure.
export function switchGitBranch(params: {
  workspaceId: string;
  branchName: string;
}): Promise<GitBranchMutationResult> {
  return resolveAgentTransport().switchGitBranch(params);
}

// Creates a new local branch (optionally from startPoint) and switches HEAD to it.
export function createGitBranch(params: {
  workspaceId: string;
  branchName: string;
  startPoint?: string | null;
}): Promise<GitBranchMutationResult> {
  return resolveAgentTransport().createGitBranch(params);
}

// Switches the active backend `.git` metadata watcher to the specified workspace (or stops watching when null).
export function watchWorkspaceGit(workspaceId: string | null): Promise<void> {
  return resolveAgentTransport().watchWorkspaceGit(workspaceId);
}

// Subscribes to debounced local/external Git metadata change notifications emitted by the runtime host.
export function onGitChanged(
  onEvent: (event: GitChangedEvent) => void,
): Promise<UnlistenFn> {
  return resolveAgentTransport().onGitChanged(onEvent);
}

// Creates and spawns a new interactive PTY terminal session bound to a registered local workspace.
export function createTerminal(
  input: CreateTerminalInput,
): Promise<TerminalSessionInfo> {
  return resolveAgentTransport().createTerminal(input);
}

// Lists all open terminal sessions (optionally filtered to one workspace).
export function listTerminals(
  workspaceId?: string | null,
): Promise<TerminalSessionInfo[]> {
  return resolveAgentTransport().listTerminals(workspaceId);
}

// Attaches a live bounded event stream to one terminal session and returns its initial snapshot + detach handle.
export function attachTerminal(
  terminalId: string,
  onEvent: (event: TerminalStreamEvent) => void,
): Promise<TerminalAttachmentHandle> {
  return resolveAgentTransport().attachTerminal(terminalId, onEvent);
}

// Writes validated UTF-8 input (<= 64 KiB) to a running terminal session.
export function writeTerminal(params: {
  terminalId: string;
  data: string;
}): Promise<void> {
  return resolveAgentTransport().writeTerminal(params);
}

// Resizes an open terminal session's PTY grid dimensions.
export function resizeTerminal(params: {
  terminalId: string;
  cols: number;
  rows: number;
}): Promise<TerminalSessionInfo> {
  return resolveAgentTransport().resizeTerminal(params);
}

// Gracefully stops a running terminal session and force-reclaims its process tree on timeout.
export function stopTerminal(terminalId: string): Promise<TerminalSessionInfo> {
  return resolveAgentTransport().stopTerminal(terminalId);
}

// Restarts a terminal session in place using the latest resolved shell configuration.
export function restartTerminal(
  terminalId: string,
): Promise<TerminalSessionInfo> {
  return resolveAgentTransport().restartTerminal(terminalId);
}

// Clears the in-memory scrollback history for one terminal session.
export function clearTerminal(terminalId: string): Promise<void> {
  return resolveAgentTransport().clearTerminal(terminalId);
}

// Terminates and removes one terminal session, reclaiming its full OS process tree.
export function closeTerminal(terminalId: string): Promise<void> {
  return resolveAgentTransport().closeTerminal(terminalId);
}
