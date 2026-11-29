/**
 * In-memory browser-preview Git repository simulator and unit-test seeding helpers.
 * Mirrors the desktop Tauri Git IPC contract for browser preview and `bun test` suites.
 */

import type {
  GitBranchListResult,
  GitBranchMutationResult,
  GitChangedEvent,
  GitChangeEntry,
  GitCommitRequest,
  GitCommitResult,
  GitDiffResult,
  GitDiffScope,
  GitLocalBranch,
  GitStatusSnapshot,
  GitStatusSummary,
} from "@doot/contracts";
import { isTauri } from "@tauri-apps/api/core";
import { CommandFailure } from "../errors";
import { previewStore } from "./store";

const PREVIEW_GIT_DIFF_LIMIT_BYTES = 8 * 1024 * 1024;

// Builds a structured write-lease busy CommandFailure mirroring Rust `GitError::WriteLeaseBusy`.
function createPreviewWriteLeaseBusyError(): CommandFailure {
  return new CommandFailure({
    code: "git_write_lease_busy",
    message: "当前工作区有正在执行的 Agent 写入轮次，暂不可执行 Git 写操作",
  });
}

export interface PreviewGitWorkspaceSeed {
  summary?: Partial<GitStatusSummary>;
  unstaged?: GitChangeEntry[];
  staged?: GitChangeEntry[];
  branches?: GitLocalBranch[];
  diffs?: Record<string, GitDiffResult>;
}

interface PreviewGitWorkspaceState {
  summary: GitStatusSummary;
  unstaged: GitChangeEntry[];
  staged: GitChangeEntry[];
  branches: GitLocalBranch[];
  diffs: Map<string, GitDiffResult>;
}

const previewGitWorkspaces = new Map<string, PreviewGitWorkspaceState>();
const previewGitChangedListeners = new Set<(event: GitChangedEvent) => void>();
let previewWatchedWorkspaceId: string | null = null;
let previewGitRevision = 0;

// Builds a default clean Git status summary for a preview workspace.
function buildDefaultSummary(
  workspacePath: string,
  currentBranch: string | null,
): GitStatusSummary {
  return {
    available: true,
    reason: null,
    repoRoot: workspacePath,
    workspacePrefix: null,
    currentBranch: currentBranch ?? "main",
    detachedHead: false,
    headOid: "0000000000000000000000000000000000000000",
    dirty: false,
    unstagedCount: 0,
    stagedCount: 0,
    conflictedCount: 0,
    totalAdditions: 0,
    totalDeletions: 0,
    userName: "Preview User",
    userEmail: "preview@doot.local",
    operationInProgress: null,
    writeLeaseBusy: false,
  };
}

// Recomputes aggregate counters on a preview workspace summary from its unstaged and staged lists.
function syncSummaryCounters(state: PreviewGitWorkspaceState): void {
  state.summary.unstagedCount = state.unstaged.length;
  state.summary.stagedCount = state.staged.length;
  state.summary.conflictedCount = state.unstaged.filter(
    (entry) => entry.conflicted,
  ).length;
  state.summary.dirty = state.unstaged.length > 0 || state.staged.length > 0;
  state.summary.totalAdditions = [...state.unstaged, ...state.staged].reduce(
    (sum, item) => sum + item.additions,
    0,
  );
  state.summary.totalDeletions = [...state.unstaged, ...state.staged].reduce(
    (sum, item) => sum + item.deletions,
    0,
  );
}

// Resolves or initializes in-memory Git state for a preview workspace identifier.
function getOrCreateGitState(workspaceId: string): PreviewGitWorkspaceState {
  const existing = previewGitWorkspaces.get(workspaceId);
  if (existing) {
    return existing;
  }
  const workspace = previewStore.workspaces.find((ws) => ws.id === workspaceId);
  const path = workspace?.path ?? `/preview/${workspaceId}`;
  const branch = workspace?.gitBranch ?? "main";
  const created: PreviewGitWorkspaceState = {
    summary: buildDefaultSummary(path, branch),
    unstaged: [],
    staged: [],
    branches: [
      {
        name: branch,
        isCurrent: true,
        headOid: "0000000000000000000000000000000000000000",
        lastCommitTimestamp: Date.now(),
      },
    ],
    diffs: new Map(),
  };
  previewGitWorkspaces.set(workspaceId, created);
  return created;
}

// Seeds deterministic Git status, diffs, and branches for one workspace in preview or unit tests.
export function seedPreviewGitState(
  workspaceId: string,
  seed: PreviewGitWorkspaceSeed,
): void {
  if (isTauri()) return;
  const workspace = previewStore.workspaces.find((ws) => ws.id === workspaceId);
  const path = workspace?.path ?? `/preview/${workspaceId}`;
  const baseSummary = buildDefaultSummary(
    path,
    seed.summary?.currentBranch ?? workspace?.gitBranch ?? "main",
  );
  const summary: GitStatusSummary = {
    ...baseSummary,
    ...seed.summary,
  };
  const unstaged = (seed.unstaged ?? []).map((entry) => ({ ...entry }));
  const staged = (seed.staged ?? []).map((entry) => ({ ...entry }));
  const branches =
    seed.branches?.map((branch) => ({ ...branch })) ??
    (summary.currentBranch
      ? [
          {
            name: summary.currentBranch,
            isCurrent: !summary.detachedHead,
            headOid: summary.headOid,
            lastCommitTimestamp: Date.now(),
          },
        ]
      : []);
  const diffs = new Map<string, GitDiffResult>();
  if (seed.diffs) {
    for (const [key, value] of Object.entries(seed.diffs)) {
      diffs.set(key, { ...value });
    }
  }
  const state: PreviewGitWorkspaceState = {
    summary,
    unstaged,
    staged,
    branches,
    diffs,
  };
  syncSummaryCounters(state);
  previewGitWorkspaces.set(workspaceId, state);
}

// Emits a synthetic `GitChangedEvent` to registered browser-preview listeners in tests.
export function emitPreviewGitChangedEvent(event: GitChangedEvent): void {
  if (isTauri()) return;
  for (const listener of previewGitChangedListeners) {
    listener(event);
  }
}

// Returns the currently watched preview workspace identifier for unit-test assertions.
export function getPreviewWatchedGitWorkspaceId(): string | null {
  return previewWatchedWorkspaceId;
}

// Resets all in-memory preview Git state and listeners between unit tests.
export function resetPreviewGitState(): void {
  if (isTauri()) return;
  previewGitWorkspaces.clear();
  previewGitChangedListeners.clear();
  previewWatchedWorkspaceId = null;
  previewGitRevision = 0;
}

// Returns a cloned Git status snapshot for a preview workspace.
export function previewGetGitStatus(workspaceId: string): GitStatusSnapshot {
  const state = getOrCreateGitState(workspaceId);
  syncSummaryCounters(state);
  return {
    workspaceId,
    summary: { ...state.summary },
    unstaged: state.unstaged.map((entry) => ({ ...entry })),
    staged: state.staged.map((entry) => ({ ...entry })),
  };
}

// Returns a seeded or synthetic single-file diff for a preview workspace.
export function previewGetGitDiff(params: {
  workspaceId: string;
  path: string;
  scope: GitDiffScope;
}): GitDiffResult {
  const state = getOrCreateGitState(params.workspaceId);
  const seeded =
    state.diffs.get(`${params.scope}:${params.path}`) ??
    state.diffs.get(params.path);
  if (seeded) {
    return { ...seeded };
  }
  return {
    path: params.path,
    scope: params.scope,
    patch: "",
    oldContent: null,
    newContent: null,
    isBinary: false,
    truncated: false,
    byteLength: 0,
    limitBytes: PREVIEW_GIT_DIFF_LIMIT_BYTES,
  };
}

// Moves matching unstaged entries into the staged list in preview memory.
export function previewStageGitFiles(params: {
  workspaceId: string;
  paths: string[];
}): GitStatusSnapshot {
  const state = getOrCreateGitState(params.workspaceId);
  if (state.summary.writeLeaseBusy) {
    throw createPreviewWriteLeaseBusyError();
  }
  const targets = new Set(params.paths);
  const remainingUnstaged: GitChangeEntry[] = [];
  for (const entry of state.unstaged) {
    if (targets.has(entry.path)) {
      const stagedEntry: GitChangeEntry = {
        ...entry,
        kind: entry.kind === "untracked" ? "added" : entry.kind,
        staged: true,
        untracked: false,
      };
      const existingIdx = state.staged.findIndex(
        (item) => item.path === entry.path,
      );
      if (existingIdx >= 0) {
        state.staged[existingIdx] = stagedEntry;
      } else {
        state.staged.push(stagedEntry);
      }
    } else {
      remainingUnstaged.push(entry);
    }
  }
  state.unstaged = remainingUnstaged;
  syncSummaryCounters(state);
  return previewGetGitStatus(params.workspaceId);
}

// Moves matching staged entries back to the unstaged list in preview memory.
export function previewUnstageGitFiles(params: {
  workspaceId: string;
  paths: string[];
}): GitStatusSnapshot {
  const state = getOrCreateGitState(params.workspaceId);
  if (state.summary.writeLeaseBusy) {
    throw createPreviewWriteLeaseBusyError();
  }
  const targets = new Set(params.paths);
  const remainingStaged: GitChangeEntry[] = [];
  for (const entry of state.staged) {
    if (targets.has(entry.path)) {
      const unstagedEntry: GitChangeEntry = {
        ...entry,
        staged: false,
      };
      const existingIdx = state.unstaged.findIndex(
        (item) => item.path === entry.path,
      );
      if (existingIdx >= 0) {
        state.unstaged[existingIdx] = unstagedEntry;
      } else {
        state.unstaged.push(unstagedEntry);
      }
    } else {
      remainingStaged.push(entry);
    }
  }
  state.staged = remainingStaged;
  syncSummaryCounters(state);
  return previewGetGitStatus(params.workspaceId);
}

// Simulates a local Git commit in preview memory respecting includeUnstaged and path scoping.
export function previewCommitGitChanges(
  request: GitCommitRequest,
): GitCommitResult {
  const state = getOrCreateGitState(request.workspaceId);
  if (state.summary.writeLeaseBusy) {
    throw createPreviewWriteLeaseBusyError();
  }
  if (!request.message.trim()) {
    throw new CommandFailure({
      code: "git_empty_commit_message",
      message: "提交说明不能为空",
    });
  }
  const targetSet =
    request.paths && request.paths.length > 0 ? new Set(request.paths) : null;
  if (request.includeUnstaged) {
    if (targetSet) {
      state.unstaged = state.unstaged.filter(
        (entry) => !targetSet.has(entry.path),
      );
      state.staged = state.staged.filter((entry) => !targetSet.has(entry.path));
    } else {
      state.unstaged = [];
      state.staged = [];
    }
  } else if (targetSet) {
    state.staged = state.staged.filter((entry) => !targetSet.has(entry.path));
  } else {
    state.staged = [];
  }
  const commitOid = crypto.randomUUID().replace(/-/g, "").padEnd(40, "0");
  state.summary.headOid = commitOid;
  syncSummaryCounters(state);
  return {
    commitOid,
    branch: state.summary.currentBranch,
    summary: { ...state.summary },
  };
}

// Lists local branches for a preview workspace.
export function previewListGitBranches(
  workspaceId: string,
): GitBranchListResult {
  const state = getOrCreateGitState(workspaceId);
  return {
    available: state.summary.available,
    reason: state.summary.reason,
    currentBranch: state.summary.currentBranch,
    detachedHead: state.summary.detachedHead,
    branches: state.branches.map((branch) => ({ ...branch })),
  };
}

// Switches to an existing local branch in preview memory.
export function previewSwitchGitBranch(params: {
  workspaceId: string;
  branchName: string;
}): GitBranchMutationResult {
  const state = getOrCreateGitState(params.workspaceId);
  if (state.summary.writeLeaseBusy) {
    throw createPreviewWriteLeaseBusyError();
  }
  const name = params.branchName.trim();
  const exists = state.branches.some((branch) => branch.name === name);
  if (!exists) {
    return {
      ok: false,
      kind: "target_branch_not_found",
      branchName: name,
      created: false,
      didChange: false,
      affectedPaths: [],
      message: "Target branch was not found.",
      detail: null,
      summary: { ...state.summary },
    };
  }
  const didChange = state.summary.currentBranch !== name;
  state.summary.currentBranch = name;
  state.summary.detachedHead = false;
  state.branches = state.branches.map((branch) => ({
    ...branch,
    isCurrent: branch.name === name,
  }));
  previewStore.workspaces = previewStore.workspaces.map((ws) =>
    ws.id === params.workspaceId ? { ...ws, gitBranch: name } : ws,
  );
  if (didChange) {
    previewGitRevision += 1;
    emitPreviewGitChangedEvent({
      workspaceId: params.workspaceId,
      repoRoot: state.summary.repoRoot ?? `/preview/${params.workspaceId}`,
      currentBranch: name,
      detachedHead: false,
      revision: previewGitRevision,
    });
  }
  return {
    ok: true,
    kind: "ok",
    branchName: name,
    created: false,
    didChange,
    affectedPaths: [],
    message: null,
    detail: null,
    summary: { ...state.summary },
  };
}

// Creates a new local branch and switches to it in preview memory.
export function previewCreateGitBranch(params: {
  workspaceId: string;
  branchName: string;
  startPoint?: string | null;
}): GitBranchMutationResult {
  const state = getOrCreateGitState(params.workspaceId);
  if (state.summary.writeLeaseBusy) {
    throw createPreviewWriteLeaseBusyError();
  }
  const name = params.branchName.trim();
  if (!name || name.includes("..")) {
    return {
      ok: false,
      kind: "invalid_branch_name",
      branchName: name || null,
      created: false,
      didChange: false,
      affectedPaths: [],
      message: "Branch name is invalid.",
      detail: null,
      summary: { ...state.summary },
    };
  }
  if (state.branches.some((branch) => branch.name === name)) {
    return {
      ok: false,
      kind: "branch_already_exists",
      branchName: name,
      created: false,
      didChange: false,
      affectedPaths: [],
      message: "Branch already exists.",
      detail: null,
      summary: { ...state.summary },
    };
  }
  state.summary.currentBranch = name;
  state.summary.detachedHead = false;
  state.branches = [
    {
      name,
      isCurrent: true,
      headOid: state.summary.headOid,
      lastCommitTimestamp: Date.now(),
    },
    ...state.branches.map((branch) => ({ ...branch, isCurrent: false })),
  ];
  previewStore.workspaces = previewStore.workspaces.map((ws) =>
    ws.id === params.workspaceId ? { ...ws, gitBranch: name } : ws,
  );
  previewGitRevision += 1;
  emitPreviewGitChangedEvent({
    workspaceId: params.workspaceId,
    repoRoot: state.summary.repoRoot ?? `/preview/${params.workspaceId}`,
    currentBranch: name,
    detachedHead: false,
    revision: previewGitRevision,
  });
  return {
    ok: true,
    kind: "ok",
    branchName: name,
    created: true,
    didChange: true,
    affectedPaths: [],
    message: null,
    detail: null,
    summary: { ...state.summary },
  };
}

// Records which workspace is currently watched in browser preview memory.
export function previewWatchWorkspaceGit(workspaceId: string | null): void {
  previewWatchedWorkspaceId = workspaceId;
}

// Subscribes to synthetic preview Git metadata change events.
export function previewOnGitChanged(
  onEvent: (event: GitChangedEvent) => void,
): () => void {
  previewGitChangedListeners.add(onEvent);
  return () => {
    previewGitChangedListeners.delete(onEvent);
  };
}
