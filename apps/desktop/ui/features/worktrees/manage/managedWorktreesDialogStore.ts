/**
 * Dedicated Zustand store coordinating the Managed Worktrees management dialog, live backend listing
 * with stale-response sequence protection, safe removal confirmation state, force escalation,
 * structured blocker reporting, stale-record pruning, and post-removal editor-tab cleanup.
 */

import type {
  ManagedWorktreeInfo,
  ManagedWorktreeListResult,
  PruneManagedWorktreesResult,
  RemoveManagedWorktreeRequest,
  RemoveManagedWorktreeResult,
  WorktreeDirtySummary,
  WorktreeRemovalBlocker,
} from "@pamu/contracts";
import { create, type StoreApi, type UseBoundStore } from "zustand";
import {
  listManagedWorktrees,
  pruneManagedWorktrees,
  removeManagedWorktree,
} from "@/agent/client";
import { useWorkspaceFileEditorStore } from "@/features/workspace-pane/file-editor";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  THREADS_QUERY_KEY,
  WORKSPACES_QUERY_KEY,
} from "@/features/workspaces";
import i18n, { extractErrorMessage } from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { appQueryClient } from "@/lib/queryClient";
import { requiresWorktreeForceConfirmation } from "./worktreeManageModel";

export interface WorktreeRowError {
  message: string;
  blockers: WorktreeRemovalBlocker[];
}

export interface RemoveWorktreeConfirmState {
  worktree: ManagedWorktreeInfo;
  dirty: WorktreeDirtySummary | null;
  locked: boolean;
  lockReason: string | null;
  hasSubmodules: boolean;
  serverRequiresForce: boolean;
  forceConfirmed: boolean;
  blockers: WorktreeRemovalBlocker[];
  errorMessage: string | null;
}

export interface ManagedWorktreesDialogDeps {
  listManagedWorktrees: (
    workspaceId: string,
  ) => Promise<ManagedWorktreeListResult>;
  removeManagedWorktree: (
    request: RemoveManagedWorktreeRequest,
  ) => Promise<RemoveManagedWorktreeResult>;
  pruneManagedWorktrees: (
    workspaceId: string,
  ) => Promise<PruneManagedWorktreesResult>;
  closeExecutionRootTabs: (rootKey: string) => void;
  invalidateWorkspaceQueries: () => Promise<void>;
}

export interface ManagedWorktreesDialogState {
  open: boolean;
  workspaceId: string | null;
  list: ManagedWorktreeListResult | null;
  loading: boolean;
  loadError: string | null;
  pruningPath: string | null;
  rowErrors: Record<string, WorktreeRowError>;
  confirmTarget: RemoveWorktreeConfirmState | null;
  removing: boolean;
  openDialog: (workspaceId: string) => Promise<void>;
  closeDialog: () => void;
  reload: () => Promise<void>;
  requestRemove: (worktree: ManagedWorktreeInfo) => void;
  cancelRemove: () => void;
  setForceConfirmed: (checked: boolean) => void;
  confirmRemove: () => Promise<boolean>;
  pruneWorktree: (worktree: ManagedWorktreeInfo) => Promise<boolean>;
  reset: () => void;
}

// Default production dependencies delegating to desktop transport, editor store, and query cache.
const defaultDeps: ManagedWorktreesDialogDeps = {
  listManagedWorktrees,
  removeManagedWorktree,
  pruneManagedWorktrees,
  closeExecutionRootTabs: (rootKey) => {
    useWorkspaceFileEditorStore.getState().closeExecutionRootTabs(rootKey);
  },
  invalidateWorkspaceQueries: async () => {
    await Promise.all([
      appQueryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
      appQueryClient.invalidateQueries({
        queryKey: ARCHIVED_THREADS_QUERY_KEY,
      }),
      appQueryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
    ]);
  },
};

// Removes one row error entry immutably when present.
function clearRowError(
  rowErrors: Record<string, WorktreeRowError>,
  path: string,
): Record<string, WorktreeRowError> {
  if (!(path in rowErrors)) return rowErrors;
  const next = { ...rowErrors };
  delete next[path];
  return next;
}

// Creates an isolated Managed Worktrees dialog store with injectable transport and cache seams.
export function createManagedWorktreesDialogStore(
  deps: ManagedWorktreesDialogDeps = defaultDeps,
): UseBoundStore<StoreApi<ManagedWorktreesDialogState>> {
  let listSeq = 0;

  return create<ManagedWorktreesDialogState>((set, get) => ({
    open: false,
    workspaceId: null,
    list: null,
    loading: false,
    loadError: null,
    pruningPath: null,
    rowErrors: {},
    confirmTarget: null,
    removing: false,

    // Opens the dialog for one workspace and triggers a live backend worktree reconciliation.
    openDialog: async (workspaceId) => {
      set({
        open: true,
        workspaceId,
        list: null,
        loading: true,
        loadError: null,
        pruningPath: null,
        rowErrors: {},
        confirmTarget: null,
        removing: false,
      });
      await get().reload();
    },

    // Closes the dialog unless a removal or prune operation is actively running.
    closeDialog: () => {
      const state = get();
      if (state.removing || state.pruningPath !== null) return;
      listSeq += 1;
      set({
        open: false,
        workspaceId: null,
        list: null,
        loading: false,
        loadError: null,
        rowErrors: {},
        confirmTarget: null,
      });
    },

    // Fetches the latest live managed worktree listing, dropping stale out-of-order responses.
    reload: async () => {
      const workspaceId = get().workspaceId;
      if (!workspaceId) return;
      const seq = ++listSeq;
      set({ loading: true, loadError: null });
      try {
        const result = await deps.listManagedWorktrees(workspaceId);
        if (seq !== listSeq) return;
        set({ list: result, loading: false, loadError: null });
      } catch (error) {
        if (seq !== listSeq) return;
        set({
          loading: false,
          loadError:
            extractErrorMessage(error) ?? i18n.t("worktreeManage.loadFailed"),
        });
      }
    },

    // Stages one managed worktree for confirmation inside the safe removal modal.
    requestRemove: (worktree) => {
      if (get().removing || worktree.health === "creating") return;
      set({
        confirmTarget: {
          worktree,
          dirty: worktree.dirty,
          locked: worktree.locked,
          lockReason: worktree.lockReason,
          hasSubmodules: worktree.hasSubmodules,
          serverRequiresForce: false,
          forceConfirmed: false,
          blockers: [],
          errorMessage: null,
        },
      });
    },

    // Dismisses the removal confirmation modal unless removal is actively executing.
    cancelRemove: () => {
      if (get().removing) return;
      set({ confirmTarget: null });
    },

    // Toggles explicit user opt-in for discarding uncommitted changes or force-unlocking.
    setForceConfirmed: (checked) => {
      set((state) =>
        state.confirmTarget
          ? {
              confirmTarget: {
                ...state.confirmTarget,
                forceConfirmed: checked,
              },
            }
          : state,
      );
    },

    // Executes safe worktree removal through the backend removal gate with force and blocker handling.
    confirmRemove: async () => {
      const state = get();
      const target = state.confirmTarget;
      const workspaceId = state.workspaceId;
      if (!target || !workspaceId || state.removing) return false;

      const needsForce = requiresWorktreeForceConfirmation({
        health: target.worktree.health,
        dirty: target.dirty,
        locked: target.locked,
        hasSubmodules: target.hasSubmodules,
        serverRequiresForce: target.serverRequiresForce,
      });
      if (needsForce && !target.forceConfirmed) {
        return false;
      }

      set({
        removing: true,
        rowErrors: clearRowError(state.rowErrors, target.worktree.path),
        confirmTarget: {
          ...target,
          blockers: [],
          errorMessage: null,
        },
      });

      try {
        const result = await deps.removeManagedWorktree({
          workspaceId,
          worktreePath: target.worktree.path,
          force: needsForce ? target.forceConfirmed : false,
        });

        if (result.status === "removed") {
          deps.closeExecutionRootTabs(
            buildExecutionRootKey(workspaceId, target.worktree.path),
          );
          await deps.invalidateWorkspaceQueries();
          set((prev) => ({
            removing: false,
            confirmTarget: null,
            rowErrors: clearRowError(prev.rowErrors, target.worktree.path),
          }));
          await get().reload();
          return true;
        }

        if (result.status === "requires_force") {
          set((prev) => ({
            removing: false,
            confirmTarget: prev.confirmTarget
              ? {
                  ...prev.confirmTarget,
                  dirty: result.dirty ?? prev.confirmTarget.dirty,
                  locked: result.locked,
                  lockReason: result.lockReason,
                  hasSubmodules: result.hasSubmodules,
                  serverRequiresForce: true,
                  forceConfirmed: false,
                  blockers: [],
                  errorMessage: null,
                }
              : null,
          }));
          return false;
        }

        const blockedMessage = i18n.t("worktreeManage.blockedSummary");
        set((prev) => ({
          removing: false,
          confirmTarget: prev.confirmTarget
            ? {
                ...prev.confirmTarget,
                blockers: result.blockers,
                errorMessage:
                  result.blockers.length > 0 ? null : blockedMessage,
              }
            : null,
          rowErrors: {
            ...prev.rowErrors,
            [target.worktree.path]: {
              message: blockedMessage,
              blockers: result.blockers,
            },
          },
        }));
        return false;
      } catch (error) {
        const message =
          extractErrorMessage(error) ?? i18n.t("worktreeManage.removeFailed");
        set((prev) => ({
          removing: false,
          confirmTarget: prev.confirmTarget
            ? {
                ...prev.confirmTarget,
                errorMessage: message,
              }
            : null,
          rowErrors: {
            ...prev.rowErrors,
            [target.worktree.path]: { message, blockers: [] },
          },
        }));
        return false;
      }
    },

    // Prunes stale missing/prunable worktree metadata for the workspace and reloads the live list.
    pruneWorktree: async (worktree) => {
      const state = get();
      const workspaceId = state.workspaceId;
      if (!workspaceId || state.removing || state.pruningPath !== null) {
        return false;
      }
      set({
        pruningPath: worktree.path,
        rowErrors: clearRowError(state.rowErrors, worktree.path),
      });
      try {
        await deps.pruneManagedWorktrees(workspaceId);
        await deps.invalidateWorkspaceQueries();
        set({ pruningPath: null });
        await get().reload();
        return true;
      } catch (error) {
        const message =
          extractErrorMessage(error) ?? i18n.t("worktreeManage.pruneFailed");
        set((prev) => ({
          pruningPath: null,
          rowErrors: {
            ...prev.rowErrors,
            [worktree.path]: { message, blockers: [] },
          },
        }));
        return false;
      }
    },

    // Resets dialog state completely for clean isolation between unit tests.
    reset: () => {
      listSeq += 1;
      set({
        open: false,
        workspaceId: null,
        list: null,
        loading: false,
        loadError: null,
        pruningPath: null,
        rowErrors: {},
        confirmTarget: null,
        removing: false,
      });
    },
  }));
}

/** Application singleton store backing `<ManagedWorktreesDialog />`. */
export const useManagedWorktreesDialogStore =
  createManagedWorktreesDialogStore();

// Imperative helper opening the Managed Worktrees dialog for a local Git workspace.
export function openManagedWorktreesDialog(workspaceId: string): void {
  void useManagedWorktreesDialogStore.getState().openDialog(workspaceId);
}
