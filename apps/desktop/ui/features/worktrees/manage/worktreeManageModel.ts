/**
 * Pure domain helpers and cross-feature window custom-event contracts for Managed Worktrees management.
 * Keeps display label formatting, action eligibility, force-confirmation gating, blocker localization keys,
 * and cross-ticket window events decoupled from React rendering.
 */

import type {
  ManagedWorktreeInfo,
  WorktreeDirtySummary,
  WorktreeRemovalBlocker,
} from "@pamu/contracts";
import type { TranslationKey } from "@/i18n";

/** Window custom event listened to by `ManagedWorktreesDialog` to open for a target workspace. */
export const OPEN_MANAGE_WORKTREES_EVENT = "pamu:open-manage-worktrees";

/** Window custom event dispatched when the user starts a new session inside an existing managed worktree. */
export const START_THREAD_IN_WORKTREE_EVENT = "pamu:start-thread-in-worktree";

export interface OpenManageWorktreesEventDetail {
  workspaceId: string;
}

export interface StartThreadInWorktreeEventDetail {
  workspaceId: string;
  worktreePath: string;
}

export interface ForceConfirmationInput {
  health: ManagedWorktreeInfo["health"];
  dirty: WorktreeDirtySummary | null;
  locked: boolean;
  hasSubmodules: boolean;
  serverRequiresForce?: boolean;
}

// Resolves the default event target (`window` in WebViews, `globalThis` when EventTarget-capable).
function getDefaultEventTarget(): EventTarget | null {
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

// Dispatches `pamu:open-manage-worktrees` to open the Managed Worktrees dialog for `workspaceId`.
export function dispatchOpenManageWorktrees(
  workspaceId: string,
  target: EventTarget | null = getDefaultEventTarget(),
): void {
  if (!target) return;
  target.dispatchEvent(
    new CustomEvent<OpenManageWorktreesEventDetail>(
      OPEN_MANAGE_WORKTREES_EVENT,
      { detail: { workspaceId } },
    ),
  );
}

// Subscribes to `pamu:open-manage-worktrees` events and invokes `onOpen` with each non-empty workspace ID.
export function subscribeOpenManageWorktrees(
  onOpen: (workspaceId: string) => void,
  target: EventTarget | null = getDefaultEventTarget(),
): () => void {
  if (!target) return () => {};
  const handleEvent = (event: Event) => {
    const detail = (
      event as CustomEvent<Partial<OpenManageWorktreesEventDetail>>
    ).detail;
    const workspaceId =
      typeof detail?.workspaceId === "string" ? detail.workspaceId.trim() : "";
    if (workspaceId) {
      onOpen(workspaceId);
    }
  };
  target.addEventListener(OPEN_MANAGE_WORKTREES_EVENT, handleEvent);
  return () => {
    target.removeEventListener(OPEN_MANAGE_WORKTREES_EVENT, handleEvent);
  };
}

// Dispatches `pamu:start-thread-in-worktree` so the Home composer pre-selects `existing_worktree`.
export function dispatchStartThreadInWorktree(
  workspaceId: string,
  worktreePath: string,
  target: EventTarget | null = getDefaultEventTarget(),
): void {
  if (!target) return;
  target.dispatchEvent(
    new CustomEvent<StartThreadInWorktreeEventDetail>(
      START_THREAD_IN_WORKTREE_EVENT,
      { detail: { workspaceId, worktreePath } },
    ),
  );
}

// Formats the concise ZCode-style managed worktree title (`<repoName> · <bucket>`).
export function formatManagedWorktreeLabel(
  worktree: Pick<ManagedWorktreeInfo, "repoName" | "bucket">,
): string {
  const repo = worktree.repoName.trim();
  const bucket = worktree.bucket.trim();
  if (repo && bucket) return `${repo} · ${bucket}`;
  return repo || bucket;
}

// Returns whether a managed worktree is healthy on disk and eligible for starting a new session.
export function isWorktreeUsableForNewThread(
  worktree: Pick<ManagedWorktreeInfo, "health">,
): boolean {
  return worktree.health === "ready" || worktree.health === "orphan";
}

// Returns whether a managed worktree row should expose the `Prune record` action.
export function isWorktreePrunable(
  worktree: Pick<ManagedWorktreeInfo, "health" | "prunable">,
): boolean {
  return worktree.health === "missing" || worktree.prunable;
}

// Returns whether a managed worktree row should expose the `Remove` action (hidden while creating or missing+prunable).
export function isWorktreeRemovable(
  worktree: Pick<ManagedWorktreeInfo, "health" | "prunable">,
): boolean {
  if (worktree.health === "creating") return false;
  if (worktree.health === "missing" && worktree.prunable) return false;
  return true;
}

// Returns whether removing a worktree requires explicit force confirmation from the user.
export function requiresWorktreeForceConfirmation(
  input: ForceConfirmationInput,
): boolean {
  return Boolean(
    input.dirty?.isDirty ||
      input.locked ||
      input.hasSubmodules ||
      input.health === "crash_leftover" ||
      input.serverRequiresForce,
  );
}

// Maps a structured worktree removal blocker kind to its `worktreeManage.blockers.*` translation key.
export function worktreeBlockerTranslationKey(
  kind: WorktreeRemovalBlocker["kind"],
): TranslationKey {
  switch (kind) {
    case "creating":
      return "worktreeManage.blockers.creating";
    case "active_turn":
      return "worktreeManage.blockers.active_turn";
    case "queued_turn":
      return "worktreeManage.blockers.queued_turn";
    case "pending_interaction":
      return "worktreeManage.blockers.pending_interaction";
    case "active_terminal":
      return "worktreeManage.blockers.active_terminal";
    case "unsaved_file":
      return "worktreeManage.blockers.unsaved_file";
    case "removing":
      return "worktreeManage.blockers.removing";
  }
}
