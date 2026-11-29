/**
 * In-memory browser-preview state store, storage quota simulator, snapshot builder, and test seed helpers.
 * Shared by `previewRuntime.ts` and re-exported through `client.ts` for non-Tauri preview and unit tests.
 */

import {
  DEFAULT_HISTORY_QUOTA_BYTES,
  DEFAULT_WARNING_THRESHOLD_PERCENT,
  type ExecutionPlan,
  HISTORY_PAGE_MAX_BYTES,
  HISTORY_PAGE_MAX_TURNS,
  type InteractionRequest,
  MAX_THREAD_TITLE_CHARS,
  type ProviderCapabilities,
  type ProviderCatalogSnapshot,
  type ProviderDescription,
  type StagedAttachment,
  type StorageQuotaLevel,
  type StorageQuotaStatus,
  type StreamMessage,
  type Thread,
  type ThreadSnapshot,
  type Turn,
  type TurnItemDetail,
  type UnsavedFileBufferSummary,
  type Workspace,
  type WorkspaceDirectoriesChangedEvent,
  type WorkspaceFileEntry,
  type WorkspaceFilePreview,
  type WorkspaceReferenceIssue,
} from "@doot/contracts";
import { isTauri } from "@tauri-apps/api/core";
import { applyStreamMessage } from "../projection/reducer";
import {
  RUNTIME_ERROR_REQUEST_CLOSED,
  RUNTIME_ERROR_THREAD_NOT_FOUND,
  RUNTIME_ERROR_TURN_NOT_ACTIVE,
  RUNTIME_ERROR_WORKSPACE_HAS_THREADS,
} from "../runtimeConstants";
import { encodePreviewCursor, selectPreviewTurnsBackward } from "./history";

export {
  MAX_THREAD_TITLE_CHARS,
  RUNTIME_ERROR_REQUEST_CLOSED,
  RUNTIME_ERROR_THREAD_NOT_FOUND,
  RUNTIME_ERROR_TURN_NOT_ACTIVE,
  RUNTIME_ERROR_WORKSPACE_HAS_THREADS,
};

export interface PreviewThreadState {
  seq: number;
  turns: Turn[];
  requests: InteractionRequest[];
  plan: ExecutionPlan | null;
  capabilities: ProviderCapabilities | null;
  itemDetails: Map<string, TurnItemDetail>;
  listeners: Set<(message: StreamMessage) => void>;
  pageMaxTurns: number;
  pageMaxBytes: number;
}

export interface PreviewSeedThreadData {
  snapshot: ThreadSnapshot;
  itemDetails?: Record<string, TurnItemDetail>;
  pageMaxTurns?: number;
  pageMaxBytes?: number;
}

export const DEFAULT_PREVIEW_PROVIDERS: readonly ProviderDescription[] = [
  {
    id: "codex",
    name: "Codex",
    supportsServerUrl: false,
    capabilities: {
      textStreaming: true,
      toolProgress: true,
      interrupt: true,
      approval: true,
      question: true,
      resume: true,
      imageInline: true,
      pdfInline: false,
      maxInlineAttachmentBytes: 20 * 1024 * 1024,
      maxInlineTotalBytes: 50 * 1024 * 1024,
      modelCatalog: true,
      slashCommands: false,
      hotSwitchModel: true,
      hotSwitchPermission: true,
    },
  },
  {
    id: "claude",
    name: "Claude Code",
    supportsServerUrl: false,
    capabilities: {
      textStreaming: true,
      toolProgress: true,
      interrupt: true,
      approval: true,
      question: true,
      resume: true,
      imageInline: true,
      pdfInline: true,
      maxInlineAttachmentBytes: 28 * 1024 * 1024,
      maxInlineTotalBytes: 28 * 1024 * 1024,
      modelCatalog: true,
      slashCommands: true,
      hotSwitchModel: true,
      hotSwitchPermission: true,
    },
  },
  {
    id: "antigravity",
    name: "Google Antigravity",
    supportsServerUrl: false,
    capabilities: {
      textStreaming: true,
      toolProgress: true,
      interrupt: true,
      approval: true,
      question: false,
      resume: true,
      imageInline: true,
      pdfInline: false,
      maxInlineAttachmentBytes: 20 * 1024 * 1024,
      maxInlineTotalBytes: 50 * 1024 * 1024,
      modelCatalog: true,
      slashCommands: true,
      hotSwitchModel: true,
      hotSwitchPermission: true,
    },
  },
  {
    id: "opencode",
    name: "OpenCode",
    supportsServerUrl: true,
    capabilities: {
      textStreaming: true,
      toolProgress: true,
      interrupt: true,
      approval: true,
      question: true,
      resume: true,
      imageInline: true,
      pdfInline: false,
      maxInlineAttachmentBytes: 10 * 1024 * 1024,
      maxInlineTotalBytes: 20 * 1024 * 1024,
      modelCatalog: true,
      slashCommands: true,
      hotSwitchModel: true,
      hotSwitchPermission: true,
    },
  },
  {
    id: "pi",
    name: "Pi",
    supportsServerUrl: false,
    capabilities: {
      textStreaming: true,
      toolProgress: true,
      interrupt: true,
      approval: true,
      question: true,
      resume: true,
      imageInline: true,
      pdfInline: false,
      maxInlineAttachmentBytes: 10 * 1024 * 1024,
      maxInlineTotalBytes: 20 * 1024 * 1024,
      modelCatalog: true,
      slashCommands: true,
      hotSwitchModel: true,
      hotSwitchPermission: false,
    },
  },
  {
    id: "acp",
    name: "ACP Agent",
    supportsServerUrl: false,
    capabilities: {
      textStreaming: true,
      toolProgress: false,
      interrupt: true,
      approval: true,
      question: false,
      resume: false,
      imageInline: false,
      pdfInline: false,
      maxInlineAttachmentBytes: null,
      maxInlineTotalBytes: null,
      modelCatalog: false,
      slashCommands: false,
      hotSwitchModel: false,
      hotSwitchPermission: false,
    },
  },
];

export const previewStore = {
  providers: DEFAULT_PREVIEW_PROVIDERS.map((entry) => ({
    ...entry,
    capabilities: { ...entry.capabilities },
  })),
  workspaces: [] as Workspace[],
  threads: [] as Thread[],
  states: new Map<string, PreviewThreadState>(),
  stagedAttachments: new Map<string, StagedAttachment>(),
  claimedPreviews: new Map<string, string>(),
  workspaceFiles: new Map<string, WorkspaceFileEntry[]>(),
  workspaceFilePreviews: new Map<string, Map<string, WorkspaceFilePreview>>(),
  workspaceReferenceIssues: new Map<
    string,
    Map<string, WorkspaceReferenceIssue>
  >(),
  providerCatalogs: new Map<string, ProviderCatalogSnapshot>(),
  providerCatalogFetcher: null as
    | ((params: {
        provider: string;
        workspacePath: string;
        forceRefresh: boolean;
      }) => Promise<ProviderCatalogSnapshot> | ProviderCatalogSnapshot)
    | null,
  quotaOverride: null as StorageQuotaStatus | null,
  quotaListeners: new Set<(status: StorageQuotaStatus) => void>(),
  watchedWorkspaceId: null as string | null,
  watchedWorkspaceDirs: [] as string[],
  workspaceDirListeners: new Set<
    (event: WorkspaceDirectoriesChangedEvent) => void
  >(),
  unsavedBuffers: [] as UnsavedFileBufferSummary[],
};

// Evaluates a StorageQuotaStatus from raw used/limit byte counts for browser preview parity.
export function buildPreviewQuotaStatus(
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
export function currentPreviewQuotaStatus(): StorageQuotaStatus {
  if (previewStore.quotaOverride) {
    return { ...previewStore.quotaOverride };
  }
  let estimatedBytes = 65_536;
  for (const state of previewStore.states.values()) {
    for (const turn of state.turns) {
      estimatedBytes += (turn.prompt.length + turn.response.length) * 2 + 1024;
    }
  }
  return buildPreviewQuotaStatus(estimatedBytes);
}

// Notifies browser-preview storage quota listeners after a seeded or deletion change.
export function emitPreviewQuotaChange(): void {
  const next = currentPreviewQuotaStatus();
  for (const listener of previewStore.quotaListeners) {
    listener(next);
  }
}

// Halves any seeded quota override after deleting preview threads to simulate reclaimed SQLite space.
export function reclaimPreviewQuotaAfterDelete(): void {
  if (previewStore.quotaOverride) {
    previewStore.quotaOverride = buildPreviewQuotaStatus(
      Math.floor(previewStore.quotaOverride.usedBytes * 0.5),
      previewStore.quotaOverride.limitBytes,
      0,
    );
  }
  emitPreviewQuotaChange();
}

// Clones snapshot payload arrays so browser-preview state stays isolated from caller mutations.
function clonePreviewSnapshotFields(snapshot: ThreadSnapshot): {
  seq: number;
  turns: Turn[];
  requests: InteractionRequest[];
  plan: ExecutionPlan | null;
  capabilities: ProviderCapabilities | null;
} {
  return {
    seq: snapshot.seq,
    turns: snapshot.turns.map((turn) => ({ ...turn, items: [...turn.items] })),
    requests: snapshot.requests.map((req) => ({ ...req })),
    plan: snapshot.plan
      ? { ...snapshot.plan, steps: [...snapshot.plan.steps] }
      : null,
    capabilities: snapshot.capabilities ? { ...snapshot.capabilities } : null,
  };
}

// Retrieves or initializes in-memory preview turn state for a thread outside Tauri.
export function getPreviewThreadState(threadId: string): PreviewThreadState {
  let existing = previewStore.states.get(threadId);
  if (!existing) {
    existing = {
      seq: 0,
      turns: [],
      requests: [],
      plan: null,
      capabilities: null,
      itemDetails: new Map(),
      listeners: new Set(),
      pageMaxTurns: HISTORY_PAGE_MAX_TURNS,
      pageMaxBytes: HISTORY_PAGE_MAX_BYTES,
    };
    previewStore.states.set(threadId, existing);
  }
  return existing;
}

// Broadcasts one preview event to all listeners subscribed to a preview thread.
export function emitPreviewEvent(
  threadId: string,
  message: StreamMessage,
): void {
  const state = previewStore.states.get(threadId);
  if (!state) return;
  for (const listener of state.listeners) {
    listener(message);
  }
}

// Persists updated thread metadata in preview storage and broadcasts a threadMetadataUpdated frame.
export function commitPreviewThreadMetadata(updated: Thread): Thread {
  previewStore.threads = previewStore.threads.map((entry) =>
    entry.id === updated.id ? updated : entry,
  );
  const state = getPreviewThreadState(updated.id);
  state.seq += 1;
  emitPreviewEvent(updated.id, {
    type: "event",
    seq: state.seq,
    change: {
      type: "threadMetadataUpdated",
      title: updated.title,
      titleLocked: updated.titleLocked,
      pinnedAt: updated.pinnedAt,
      archivedAt: updated.archivedAt,
      permissionMode: updated.permissionMode,
      modelId: updated.modelId,
      reasoningEffort: updated.reasoningEffort,
    },
  });
  return { ...updated };
}

// Builds a bounded latest-page ThreadSnapshot from browser-preview state.
export function buildPreviewSnapshot(threadId: string): ThreadSnapshot {
  const thread = previewStore.threads.find((entry) => entry.id === threadId);
  if (!thread) {
    throw new Error(RUNTIME_ERROR_THREAD_NOT_FOUND);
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
    capabilities: state.capabilities ? { ...state.capabilities } : null,
    olderCursor:
      hasMoreHistory && oldestTurn
        ? encodePreviewCursor(startIndex, oldestTurn.id)
        : null,
    hasMoreHistory,
    totalTurnCount: state.turns.length,
  };
}

// Seeds a deterministic storage quota status in non-Tauri browser preview and unit tests.
export function seedPreviewStorageQuota(
  override: {
    usedBytes: number;
    limitBytes?: number;
    reclaimableBytes?: number;
  } | null,
): void {
  if (isTauri()) return;
  previewStore.quotaOverride = override
    ? buildPreviewQuotaStatus(
        override.usedBytes,
        override.limitBytes ?? DEFAULT_HISTORY_QUOTA_BYTES,
        override.reclaimableBytes ?? 0,
      )
    : null;
  emitPreviewQuotaChange();
}

// Seeds workspaces, threads, snapshots, and on-demand item details for non-Tauri browser preview tests.
export function seedPreviewRuntimeData(seed: {
  workspaces: Workspace[];
  threads: Thread[];
  snapshots: Record<string, PreviewSeedThreadData>;
}): void {
  if (isTauri()) return;
  previewStore.workspaces = seed.workspaces.map((ws) => ({ ...ws }));
  previewStore.threads = seed.threads.map((thread) => ({ ...thread }));
  previewStore.states.clear();
  for (const [threadId, entry] of Object.entries(seed.snapshots)) {
    const details = new Map<string, TurnItemDetail>();
    if (entry.itemDetails) {
      for (const [key, detail] of Object.entries(entry.itemDetails)) {
        details.set(key, detail);
      }
    }
    previewStore.states.set(threadId, {
      ...clonePreviewSnapshotFields(entry.snapshot),
      itemDetails: details,
      listeners: new Set(),
      pageMaxTurns: entry.pageMaxTurns ?? HISTORY_PAGE_MAX_TURNS,
      pageMaxBytes: entry.pageMaxBytes ?? HISTORY_PAGE_MAX_BYTES,
    });
  }
}

// Seeds indexed file entries and optional validation issues for one workspace in browser preview / tests.
export function seedPreviewWorkspaceFiles(
  workspacePath: string,
  entries: readonly WorkspaceFileEntry[],
  issues?: Record<string, WorkspaceReferenceIssue>,
): void {
  if (isTauri()) return;
  const key = workspacePath
    .trim()
    .replace(/[\\/]+$/, "")
    .toLowerCase();
  previewStore.workspaceFiles.set(
    key,
    entries.map((entry) => ({ ...entry })),
  );
  if (issues) {
    previewStore.workspaceReferenceIssues.set(
      key,
      new Map(Object.entries(issues)),
    );
  } else {
    previewStore.workspaceReferenceIssues.delete(key);
  }
}

// Seeds bounded read-only file previews for one workspace (keyed by workspaceId or path) in browser preview / tests.
export function seedPreviewWorkspaceFilePreviews(
  workspaceKey: string,
  previews: Record<string, WorkspaceFilePreview>,
): void {
  if (isTauri()) return;
  const key = workspaceKey
    .trim()
    .replace(/[\\/]+$/, "")
    .toLowerCase();
  const normalized = new Map<string, WorkspaceFilePreview>();
  for (const [rawPath, preview] of Object.entries(previews)) {
    const cleanPath = rawPath
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");
    normalized.set(cleanPath, { ...preview });
  }
  previewStore.workspaceFilePreviews.set(key, normalized);
}

// Seeds a deterministic provider catalog snapshot for browser preview and frontend unit tests.
export function seedPreviewProviderCatalog(
  provider: string,
  snapshot: ProviderCatalogSnapshot,
  workspacePath?: string,
): void {
  if (isTauri()) return;
  const key = buildPreviewCatalogKey(provider, workspacePath ?? "");
  previewStore.providerCatalogs.set(key, {
    ...snapshot,
    models: snapshot.models.map((m) => ({
      ...m,
      effortLevels: [...m.effortLevels],
    })),
    slashCommands: snapshot.slashCommands.map((c) => ({ ...c })),
  });
}

// Installs a custom catalog fetcher hook in browser preview / unit tests for error, retry, and refresh assertions.
export function setPreviewProviderCatalogFetcher(
  fetcher:
    | ((params: {
        provider: string;
        workspacePath: string;
        forceRefresh: boolean;
      }) => Promise<ProviderCatalogSnapshot> | ProviderCatalogSnapshot)
    | null,
): void {
  if (isTauri()) return;
  previewStore.providerCatalogFetcher = fetcher;
}

// Builds a normalized lookup key for seeded preview provider catalogs.
export function buildPreviewCatalogKey(
  provider: string,
  workspacePath: string,
): string {
  const normalizedWs = workspacePath
    .trim()
    .replace(/[\\/]+$/, "")
    .toLowerCase();
  return `${provider.trim().toLowerCase()}|${normalizedWs}`;
}

// Resets all in-memory browser-preview workspaces, threads, stream states, attachments, workspace files, catalogs, and quota overrides.
export function resetPreviewRuntimeData(): void {
  if (isTauri()) return;
  previewStore.providers = DEFAULT_PREVIEW_PROVIDERS.map((entry) => ({
    ...entry,
    capabilities: { ...entry.capabilities },
  }));
  previewStore.workspaces = [];
  previewStore.threads = [];
  previewStore.states.clear();
  previewStore.stagedAttachments.clear();
  previewStore.claimedPreviews.clear();
  previewStore.workspaceFiles.clear();
  previewStore.workspaceFilePreviews.clear();
  previewStore.workspaceReferenceIssues.clear();
  previewStore.providerCatalogs.clear();
  previewStore.providerCatalogFetcher = null;
  previewStore.quotaOverride = null;
  previewStore.quotaListeners.clear();
  previewStore.watchedWorkspaceId = null;
  previewStore.watchedWorkspaceDirs = [];
  previewStore.workspaceDirListeners.clear();
  previewStore.unsavedBuffers = [];
}

// Emits a synthetic expanded-directory change event to preview listeners in non-Tauri unit tests.
export function emitPreviewWorkspaceDirectoriesChanged(
  event: WorkspaceDirectoriesChangedEvent,
): void {
  if (isTauri()) return;
  for (const listener of previewStore.workspaceDirListeners) {
    listener({
      workspaceId: event.workspaceId,
      relativeDirs: [...event.relativeDirs],
    });
  }
}

// Returns the currently active preview watch state for unit-test assertions.
export function getPreviewWatchedWorkspaceDirs(): {
  workspaceId: string | null;
  relativeDirs: string[];
} {
  return {
    workspaceId: previewStore.watchedWorkspaceId,
    relativeDirs: [...previewStore.watchedWorkspaceDirs],
  };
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
