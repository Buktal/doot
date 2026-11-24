/**
 * Agent Runtime IPC boundary: provider probing, workspace registration/relocation, and thread creation.
 * Keeps all `@tauri-apps/api` runtime invocations encapsulated inside `apps/desktop/ui/agent/`.
 */
import { invoke, isTauri } from "@tauri-apps/api/core";
import type {
  CreateThreadInput,
  ProviderSettings,
  ProviderStatus,
  Thread,
  Workspace,
} from "./types";

// Sentinel reason returned outside the desktop WebView so UI renders a localized message.
export const BROWSER_PREVIEW_UNAVAILABLE_REASON = "DESKTOP_HOST_REQUIRED";

let previewWorkspaces: Workspace[] = [];
let previewThreads: Thread[] = [];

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
