/**
 * Pure formatting and grouping utilities for recent workspaces and their bound threads.
 * Kept React-free so sidebar filtering, grouping, and recency formatting remain directly testable.
 */
import type { Thread, Workspace } from "@/agent/types";

const PROVIDER_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  codex: "Codex",
  claude: "Claude Code",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  pi: "Pi",
};

export interface WorkspaceThreadGroup {
  workspace: Workspace;
  threads: Thread[];
}

export interface GroupedWorkspaceView {
  groups: WorkspaceThreadGroup[];
  unmatchedThreads: Thread[];
}

// Normalizes a workspace path for fallback matching when a thread predates `workspaceId`.
function normalizePathForMatch(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

// Returns a clean short display name for any thread's bound provider identifier.
export function providerDisplayLabel(providerId: string): string {
  return PROVIDER_DISPLAY_LABELS[providerId] ?? providerId;
}

// Groups threads under their owning workspace and applies case-insensitive search filtering.
export function groupThreadsByWorkspace(
  workspaces: readonly Workspace[],
  threads: readonly Thread[],
  rawFilter: string,
): GroupedWorkspaceView {
  const query = rawFilter.trim().toLowerCase();
  const threadsByWorkspaceId = new Map<string, Thread[]>();
  const workspaceIdByPath = new Map<string, string>();
  for (const workspace of workspaces) {
    threadsByWorkspaceId.set(workspace.id, []);
    workspaceIdByPath.set(normalizePathForMatch(workspace.path), workspace.id);
  }

  const unmatchedThreads: Thread[] = [];
  for (const thread of threads) {
    const ownerId =
      (thread.workspaceId && threadsByWorkspaceId.has(thread.workspaceId)
        ? thread.workspaceId
        : null) ??
      workspaceIdByPath.get(normalizePathForMatch(thread.workspace));
    if (ownerId) {
      threadsByWorkspaceId.get(ownerId)?.push(thread);
    } else if (!query || threadMatchesQuery(thread, query)) {
      unmatchedThreads.push(thread);
    }
  }

  const groups: WorkspaceThreadGroup[] = [];
  for (const workspace of workspaces) {
    const owned = threadsByWorkspaceId.get(workspace.id) ?? [];
    if (!query) {
      groups.push({ workspace, threads: owned });
      continue;
    }
    const workspaceMatches = workspaceMatchesQuery(workspace, query);
    const matchingThreads = workspaceMatches
      ? owned
      : owned.filter((thread) => threadMatchesQuery(thread, query));
    if (workspaceMatches || matchingThreads.length > 0) {
      groups.push({ workspace, threads: matchingThreads });
    }
  }

  return { groups, unmatchedThreads };
}

// Checks whether a workspace's name, path, or Git branch matches the normalized search query.
function workspaceMatchesQuery(workspace: Workspace, query: string): boolean {
  return (
    workspace.name.toLowerCase().includes(query) ||
    workspace.path.toLowerCase().includes(query) ||
    (workspace.gitBranch?.toLowerCase().includes(query) ?? false)
  );
}

// Checks whether a thread's title, provider, or workspace path matches the normalized search query.
function threadMatchesQuery(thread: Thread, query: string): boolean {
  return (
    (thread.title?.toLowerCase().includes(query) ?? false) ||
    thread.provider.provider.toLowerCase().includes(query) ||
    providerDisplayLabel(thread.provider.provider)
      .toLowerCase()
      .includes(query) ||
    thread.workspace.toLowerCase().includes(query)
  );
}

// Formats a compact ZCode-style relative timestamp (e.g. "刚刚", "5分", "2小时", "3天").
export function formatRelativeTime(
  timestampMs: number,
  locale: string,
  nowMs: number = Date.now(),
): string {
  const isChinese = locale.toLowerCase().startsWith("zh");
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return isChinese ? "刚刚" : "now";
  }
  const diffSeconds = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSeconds < 60) {
    return isChinese ? "刚刚" : "now";
  }
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) {
    return isChinese ? `${minutes}分` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return isChinese ? `${hours}小时` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  if (days < 30) {
    return isChinese ? `${days}天` : `${days}d`;
  }
  const months = Math.floor(days / 30);
  return isChinese ? `${months}月` : `${months}mo`;
}

// Shortens long filesystem paths from the middle so drive/root and leaf folder remain visible.
export function truncatePathMiddle(path: string, maxLength = 42): string {
  if (path.length <= maxLength || maxLength < 10) {
    return path;
  }
  const head = Math.ceil((maxLength - 1) * 0.4);
  const tail = maxLength - 1 - head;
  return `${path.slice(0, head)}…${path.slice(path.length - tail)}`;
}
