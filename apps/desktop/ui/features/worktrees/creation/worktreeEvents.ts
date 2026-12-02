/**
 * Lightweight cross-feature `window` custom event bridge decouples TitleBar / Home worktree controls
 * from the Managed Worktrees dialog so parallel feature modules communicate without tight coupling.
 */

import { useNavigationStore } from "@/state";

/** Custom event dispatched when the user clicks "Manage Worktrees..." without an explicit callback prop. */
export const OPEN_MANAGE_WORKTREES_EVENT = "pamu:open-manage-worktrees";

/** Custom event dispatched by Manage Worktrees dialog to start a new thread pre-bound to an existing worktree. */
export const START_THREAD_IN_WORKTREE_EVENT = "pamu:start-thread-in-worktree";

/** Payload attached to `pamu:open-manage-worktrees`. */
export interface OpenManageWorktreesDetail {
  workspaceId: string;
}

/** Payload attached to `pamu:start-thread-in-worktree`. */
export interface StartThreadInWorktreeDetail {
  workspaceId: string;
  worktreePath: string;
}

type StartInWorktreeListener = (detail: StartThreadInWorktreeDetail) => void;

let pendingStartInWorktree: StartThreadInWorktreeDetail | null = null;
const startListeners = new Set<StartInWorktreeListener>();
let globalListenerInstalled = false;

// Handles incoming `pamu:start-thread-in-worktree` events, buffering the handoff and navigating to Home.
function handleWindowStartThreadInWorktree(event: Event): void {
  const detail = (event as CustomEvent<Partial<StartThreadInWorktreeDetail>>)
    .detail;
  const workspaceId = detail?.workspaceId?.trim();
  const worktreePath = detail?.worktreePath?.trim();
  if (!workspaceId || !worktreePath) return;

  const normalized: StartThreadInWorktreeDetail = {
    workspaceId,
    worktreePath,
  };
  pendingStartInWorktree = normalized;
  useNavigationStore.getState().startNewTask(workspaceId);
  for (const listener of [...startListeners]) {
    listener(normalized);
  }
}

// Returns the global event bus target (`window` in browser/Tauri webviews, `globalThis` in Bun tests).
function getEventBusTarget(): EventTarget | null {
  if (typeof window !== "undefined") return window;
  if (
    typeof globalThis !== "undefined" &&
    typeof globalThis.addEventListener === "function" &&
    typeof globalThis.dispatchEvent === "function"
  ) {
    return globalThis;
  }
  return null;
}

// Ensures the global listener for `pamu:start-thread-in-worktree` is attached once.
export function ensureWorktreeWindowEventBridge(): void {
  if (globalListenerInstalled) return;
  const target = getEventBusTarget();
  if (!target) return;
  target.addEventListener(
    START_THREAD_IN_WORKTREE_EVENT,
    handleWindowStartThreadInWorktree,
  );
  globalListenerInstalled = true;
}

// Dispatches `pamu:open-manage-worktrees` so any mounted Manage Worktrees dialog opens for `workspaceId`.
export function dispatchOpenManageWorktrees(workspaceId: string): void {
  const target = getEventBusTarget();
  if (!target || !workspaceId.trim()) return;
  target.dispatchEvent(
    new CustomEvent<OpenManageWorktreesDetail>(OPEN_MANAGE_WORKTREES_EVENT, {
      detail: { workspaceId },
    }),
  );
}

// Dispatches `pamu:start-thread-in-worktree` to jump to Home with Worktree reuse pre-selected.
export function dispatchStartThreadInWorktree(
  workspaceId: string,
  worktreePath: string,
): void {
  ensureWorktreeWindowEventBridge();
  const target = getEventBusTarget();
  if (!target) return;
  target.dispatchEvent(
    new CustomEvent<StartThreadInWorktreeDetail>(
      START_THREAD_IN_WORKTREE_EVENT,
      {
        detail: { workspaceId, worktreePath },
      },
    ),
  );
}

// Consumes any buffered `pamu:start-thread-in-worktree` handoff matching `workspaceId`.
export function consumePendingStartInWorktree(
  workspaceId: string | null | undefined,
): string | null {
  ensureWorktreeWindowEventBridge();
  if (!workspaceId || !pendingStartInWorktree) return null;
  if (pendingStartInWorktree.workspaceId !== workspaceId) return null;
  const matched = pendingStartInWorktree.worktreePath;
  pendingStartInWorktree = null;
  return matched;
}

// Subscribes to live `pamu:start-thread-in-worktree` handoff notifications while HomeView is mounted.
export function subscribeStartThreadInWorktree(
  listener: StartInWorktreeListener,
): () => void {
  ensureWorktreeWindowEventBridge();
  startListeners.add(listener);
  return () => {
    startListeners.delete(listener);
  };
}

// Resets buffered handoff state (intended solely for test isolation).
export function resetWorktreeEventStateForTests(): void {
  pendingStartInWorktree = null;
}

ensureWorktreeWindowEventBridge();
