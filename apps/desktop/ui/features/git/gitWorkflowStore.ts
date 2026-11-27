/**
 * Shared Zustand store orchestrating local Git branch listing & switching,
 * branch creation, 2-step overwrite switch-assist (blocked -> commit -> auto-retry switch),
 * and the local Commit dialog with mixed-scope toggles and draft preservation on failure.
 * Mounted by `GitWorkflowHost` at app shell level so closing popovers never unmounts active dialogs.
 */
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  commitGitChanges,
  createGitBranch,
  listGitBranches,
  switchGitBranch,
} from "@/agent/client";
import type {
  GitBranchListResult,
  GitBranchMutationResult,
  GitCommitRequest,
  GitCommitResult,
} from "@/agent/types";
import { extractErrorMessage } from "@/lib/utils";
import { isWriteLeaseBusyError } from "./gitModel";
import {
  buildSwitchAssistContext,
  evaluateCommitSubmitGuard,
  type GitSwitchAssistContext,
  isSwitchAssistOverwriteKind,
  resolveBranchMutationErrorKey,
  resolveDefaultIncludeUnstaged,
} from "./gitWorkflowModel";
import {
  type WorkspaceGitStoreState,
  workspaceGitStore,
} from "./workspaceGitStore";

export type SwitchAssistStep = "blocked" | "commit";

export interface GitWorkflowTransport {
  listGitBranches: (workspaceId: string) => Promise<GitBranchListResult>;
  switchGitBranch: (params: {
    workspaceId: string;
    branchName: string;
  }) => Promise<GitBranchMutationResult>;
  createGitBranch: (params: {
    workspaceId: string;
    branchName: string;
    startPoint?: string | null;
  }) => Promise<GitBranchMutationResult>;
  commitGitChanges: (request: GitCommitRequest) => Promise<GitCommitResult>;
}

export interface GitWorkflowCallbacks {
  onSuccessNotice?: (
    i18nKey: string,
    params?: Record<string, string | number>,
  ) => void;
  onErrorFeedback?: (
    i18nKey: string | null,
    detail: string | null,
    params?: Record<string, string | number>,
  ) => void;
  onMutationSettled?: () => void;
}

export interface GitWorkflowStoreState {
  workspaceId: string | null;
  syncedRevision: number;
  syncedBranch: string | null;

  branchesResult: GitBranchListResult | null;
  loadingBranches: boolean;
  branchesError: string | null;
  mutationPending: boolean;

  createBranchOpen: boolean;
  createBranchName: string;
  createBranchErrorKey: string | null;
  createBranchErrorDetail: string | null;

  switchAssistStep: SwitchAssistStep | null;
  switchAssistContext: GitSwitchAssistContext | null;
  switchAssistCommitDraft: string;
  switchAssistErrorKey: string | null;
  switchAssistError: string | null;

  commitDialogOpen: boolean;
  commitIncludeUnstaged: boolean;
  commitMessageDraft: string;
  commitErrorKey: string | null;
  commitError: string | null;

  setCallbacks: (callbacks: GitWorkflowCallbacks) => void;
  syncWorkspaceGitSnapshot: (params: {
    workspaceId: string | null;
    revision: number;
    currentBranch: string | null;
  }) => void;
  loadBranches: (options?: { force?: boolean }) => Promise<void>;
  requestSwitchBranch: (
    branchName: string,
    options?: { writeLeaseBusy?: boolean },
  ) => Promise<boolean>;

  openCreateBranchDialog: () => void;
  closeCreateBranchDialog: () => void;
  setCreateBranchName: (name: string) => void;
  submitCreateBranch: (options?: {
    writeLeaseBusy?: boolean;
  }) => Promise<boolean>;

  proceedSwitchAssistToCommit: () => void;
  backSwitchAssistToBlocked: () => void;
  closeSwitchAssistDialog: () => void;
  setSwitchAssistCommitMessage: (message: string) => void;
  submitSwitchAssistCommit: (options?: {
    writeLeaseBusy?: boolean;
  }) => Promise<boolean>;

  openCommitDialog: () => void;
  closeCommitDialog: (options?: { clearDraft?: boolean }) => void;
  setCommitMessage: (message: string) => void;
  setCommitIncludeUnstaged: (includeUnstaged: boolean) => void;
  submitCommit: (options?: { writeLeaseBusy?: boolean }) => Promise<boolean>;

  reset: () => void;
}

const defaultTransport: GitWorkflowTransport = {
  listGitBranches,
  switchGitBranch,
  createGitBranch,
  commitGitChanges,
};

// Creates an isolated Git workflow store coordinating branch operations, switch-assist recovery, and local commits.
export function createGitWorkflowStore(
  transport: GitWorkflowTransport = defaultTransport,
  gitStore: StoreApi<WorkspaceGitStoreState> = workspaceGitStore,
  initialCallbacks: GitWorkflowCallbacks = {},
) {
  let callbacks: GitWorkflowCallbacks = { ...initialCallbacks };
  let workspaceGen = 0;
  let branchRequestGen = 0;

  return createStore<GitWorkflowStoreState>((set, get) => {
    // Resolves the currently active workspace identifier from the workflow or backing Git status store.
    function activeWorkspaceId(): string | null {
      return get().workspaceId ?? gitStore.getState().workspaceId;
    }

    return {
      workspaceId: null,
      syncedRevision: 0,
      syncedBranch: null,

      branchesResult: null,
      loadingBranches: false,
      branchesError: null,
      mutationPending: false,

      createBranchOpen: false,
      createBranchName: "",
      createBranchErrorKey: null,
      createBranchErrorDetail: null,

      switchAssistStep: null,
      switchAssistContext: null,
      switchAssistCommitDraft: "",
      switchAssistErrorKey: null,
      switchAssistError: null,

      commitDialogOpen: false,
      commitIncludeUnstaged: false,
      commitMessageDraft: "",
      commitErrorKey: null,
      commitError: null,

      // Attaches host-level feedback and query-invalidation callbacks without recreating the store.
      setCallbacks: (nextCallbacks) => {
        callbacks = { ...nextCallbacks };
      },

      // Syncs workspace binding and invalidates stale cached branch snapshots whenever external Git state changes.
      syncWorkspaceGitSnapshot: ({ workspaceId, revision, currentBranch }) => {
        const current = get();
        if (current.workspaceId !== workspaceId) {
          workspaceGen += 1;
          branchRequestGen += 1;
          set({
            workspaceId,
            syncedRevision: revision,
            syncedBranch: currentBranch,
            branchesResult: null,
            loadingBranches: false,
            branchesError: null,
            mutationPending: false,
            createBranchOpen: false,
            createBranchName: "",
            createBranchErrorKey: null,
            createBranchErrorDetail: null,
            switchAssistStep: null,
            switchAssistContext: null,
            switchAssistCommitDraft: "",
            switchAssistErrorKey: null,
            switchAssistError: null,
            commitDialogOpen: false,
            commitIncludeUnstaged: false,
            commitMessageDraft: "",
            commitErrorKey: null,
            commitError: null,
          });
          return;
        }

        const branchOrRevisionChanged =
          current.syncedRevision !== revision ||
          current.syncedBranch !== currentBranch;
        if (branchOrRevisionChanged) {
          // Drop stale local branch list snapshots so TitleBar and popovers stay consistent after external `git switch`.
          set({
            syncedRevision: revision,
            syncedBranch: currentBranch,
            branchesResult: null,
          });
        }
      },

      // Fetches local branches for the active workspace with generation guards against stale workspace responses.
      loadBranches: async (options) => {
        const wsId = activeWorkspaceId();
        if (!wsId) {
          set({
            branchesResult: null,
            loadingBranches: false,
            branchesError: null,
          });
          return;
        }
        if (!options?.force && get().branchesResult && !get().branchesError) {
          return;
        }

        const expectedWsGen = workspaceGen;
        branchRequestGen += 1;
        const expectedBranchGen = branchRequestGen;
        set({ loadingBranches: true, branchesError: null });

        try {
          const result = await transport.listGitBranches(wsId);
          if (
            workspaceGen !== expectedWsGen ||
            branchRequestGen !== expectedBranchGen
          ) {
            return;
          }
          set({
            branchesResult: result,
            loadingBranches: false,
            branchesError: null,
          });
        } catch (error) {
          if (
            workspaceGen !== expectedWsGen ||
            branchRequestGen !== expectedBranchGen
          ) {
            return;
          }
          set({
            loadingBranches: false,
            branchesError: extractErrorMessage(error),
          });
        }
      },

      // Switches HEAD to an existing local branch, launching the 2-step switch-assist dialog on overwrite blocks.
      requestSwitchBranch: async (branchName, options) => {
        const wsId = activeWorkspaceId();
        const trimmedTarget = branchName.trim();
        if (!wsId || !trimmedTarget) return false;

        const status = gitStore.getState().status;
        if (options?.writeLeaseBusy || status?.summary.writeLeaseBusy) {
          callbacks.onErrorFeedback?.("git.errorWriteLeaseBusy", null);
          return false;
        }

        const expectedWsGen = workspaceGen;
        set({ mutationPending: true });

        try {
          const result = await transport.switchGitBranch({
            workspaceId: wsId,
            branchName: trimmedTarget,
          });
          if (workspaceGen !== expectedWsGen) return false;

          if (!result.ok) {
            set({ mutationPending: false });
            if (isSwitchAssistOverwriteKind(result.kind)) {
              const latestStatus = gitStore.getState().status;
              const context = buildSwitchAssistContext({
                targetBranch: trimmedTarget,
                result,
                status: latestStatus,
                writeLeaseBusy: Boolean(options?.writeLeaseBusy),
              });
              if (context) {
                set({
                  switchAssistContext: context,
                  switchAssistStep: "blocked",
                  switchAssistCommitDraft: "",
                  switchAssistErrorKey: null,
                  switchAssistError: null,
                });
                return false;
              }
            }
            const errorKey = resolveBranchMutationErrorKey(result.kind);
            callbacks.onErrorFeedback?.(
              errorKey,
              result.detail ?? result.message,
              { branch: result.branchName ?? trimmedTarget },
            );
            return false;
          }

          set({
            mutationPending: false,
            branchesResult: null,
            switchAssistStep: null,
            switchAssistContext: null,
            switchAssistCommitDraft: "",
            switchAssistErrorKey: null,
            switchAssistError: null,
          });

          if (result.didChange || result.created) {
            await gitStore
              .getState()
              .refreshStatus({ silent: true, invalidateDiffs: true });
            callbacks.onMutationSettled?.();
            callbacks.onSuccessNotice?.("git.switchBranchSuccess", {
              branch: result.branchName ?? trimmedTarget,
            });
          }
          return true;
        } catch (error) {
          if (workspaceGen !== expectedWsGen) return false;
          set({ mutationPending: false });
          const errorKey = isWriteLeaseBusyError(error)
            ? "git.errorWriteLeaseBusy"
            : null;
          callbacks.onErrorFeedback?.(errorKey, extractErrorMessage(error), {
            branch: trimmedTarget,
          });
          return false;
        }
      },

      // Opens the host-mounted Create Branch dialog and clears prior validation errors.
      openCreateBranchDialog: () =>
        set({
          createBranchOpen: true,
          createBranchErrorKey: null,
          createBranchErrorDetail: null,
        }),

      // Closes the Create Branch dialog and clears its transient input and error state.
      closeCreateBranchDialog: () =>
        set({
          createBranchOpen: false,
          createBranchName: "",
          createBranchErrorKey: null,
          createBranchErrorDetail: null,
        }),

      // Updates the Create Branch input value and clears inline validation feedback.
      setCreateBranchName: (name) =>
        set({
          createBranchName: name,
          createBranchErrorKey: null,
          createBranchErrorDetail: null,
        }),

      // Validates and creates a new local branch, switching HEAD and surfacing structured errors on failure.
      submitCreateBranch: async (options) => {
        const wsId = activeWorkspaceId();
        const trimmedName = get().createBranchName.trim();
        if (!wsId) return false;
        if (!trimmedName) {
          set({
            createBranchErrorKey: "git.errorInvalidBranchName",
            createBranchErrorDetail: null,
          });
          return false;
        }

        const status = gitStore.getState().status;
        if (options?.writeLeaseBusy || status?.summary.writeLeaseBusy) {
          set({
            createBranchErrorKey: "git.errorWriteLeaseBusy",
            createBranchErrorDetail: null,
          });
          return false;
        }

        const expectedWsGen = workspaceGen;
        set({
          mutationPending: true,
          createBranchErrorKey: null,
          createBranchErrorDetail: null,
        });

        try {
          const result = await transport.createGitBranch({
            workspaceId: wsId,
            branchName: trimmedName,
          });
          if (workspaceGen !== expectedWsGen) return false;

          if (!result.ok) {
            set({
              mutationPending: false,
              createBranchErrorKey: resolveBranchMutationErrorKey(result.kind),
              createBranchErrorDetail: result.detail ?? result.message,
            });
            return false;
          }

          set({
            mutationPending: false,
            createBranchOpen: false,
            createBranchName: "",
            createBranchErrorKey: null,
            createBranchErrorDetail: null,
            branchesResult: null,
          });
          await gitStore
            .getState()
            .refreshStatus({ silent: true, invalidateDiffs: true });
          callbacks.onMutationSettled?.();
          callbacks.onSuccessNotice?.("git.createBranchSuccess", {
            branch: result.branchName ?? trimmedName,
          });
          return true;
        } catch (error) {
          if (workspaceGen !== expectedWsGen) return false;
          set({
            mutationPending: false,
            createBranchErrorKey: isWriteLeaseBusyError(error)
              ? "git.errorWriteLeaseBusy"
              : "git.errorBranchMutationGeneric",
            createBranchErrorDetail: extractErrorMessage(error),
          });
          return false;
        }
      },

      // Advances the switch-assist dialog from Step 1 (blocked overview) to Step 2 (manual commit + retry).
      proceedSwitchAssistToCommit: () =>
        set((state) =>
          state.switchAssistContext
            ? {
                switchAssistStep: "commit",
                switchAssistErrorKey: null,
                switchAssistError: null,
              }
            : state,
        ),

      // Returns the switch-assist dialog from Step 2 back to Step 1 while keeping the typed draft intact.
      backSwitchAssistToBlocked: () =>
        set((state) =>
          state.switchAssistContext
            ? {
                switchAssistStep: "blocked",
                switchAssistErrorKey: null,
                switchAssistError: null,
              }
            : state,
        ),

      // Dismisses the switch-assist flow cleanly and resets its transient draft and errors.
      closeSwitchAssistDialog: () =>
        set({
          switchAssistStep: null,
          switchAssistContext: null,
          switchAssistCommitDraft: "",
          switchAssistErrorKey: null,
          switchAssistError: null,
        }),

      // Updates the switch-assist Step 2 commit message draft while clearing inline errors.
      setSwitchAssistCommitMessage: (message) =>
        set({
          switchAssistCommitDraft: message,
          switchAssistErrorKey: null,
          switchAssistError: null,
        }),

      // Commits current changes (`includeUnstaged: true`) and automatically retries switching to the target branch.
      submitSwitchAssistCommit: async (options) => {
        const wsId = activeWorkspaceId();
        const context = get().switchAssistContext;
        const draft = get().switchAssistCommitDraft;
        if (!wsId || !context) return false;

        const status = gitStore.getState().status;
        if (
          options?.writeLeaseBusy ||
          context.writeLeaseBusy ||
          status?.summary.writeLeaseBusy
        ) {
          set({
            switchAssistErrorKey: "git.errorWriteLeaseBusy",
            switchAssistError: null,
          });
          return false;
        }
        if (context.missingIdentity) {
          set({
            switchAssistErrorKey: "git.commitIdentityMissing",
            switchAssistError: null,
          });
          return false;
        }
        if (context.hasConflicts) {
          set({
            switchAssistErrorKey: "git.errorConflictsPresent",
            switchAssistError: null,
          });
          return false;
        }
        if (context.operationInProgress !== null) {
          set({
            switchAssistErrorKey: "git.errorOperationInProgress",
            switchAssistError: null,
          });
          return false;
        }
        if (draft.trim().length === 0) {
          set({
            switchAssistErrorKey: "git.commitMessageRequired",
            switchAssistError: null,
          });
          return false;
        }

        const expectedWsGen = workspaceGen;
        set({
          mutationPending: true,
          switchAssistErrorKey: null,
          switchAssistError: null,
        });

        try {
          await transport.commitGitChanges({
            workspaceId: wsId,
            message: draft,
            includeUnstaged: true,
            paths: null,
          });
          if (workspaceGen !== expectedWsGen) return false;

          await gitStore
            .getState()
            .refreshStatus({ silent: true, invalidateDiffs: true });
          if (workspaceGen !== expectedWsGen) return false;

          const retryResult = await transport.switchGitBranch({
            workspaceId: wsId,
            branchName: context.targetBranch,
          });
          if (workspaceGen !== expectedWsGen) return false;

          if (!retryResult.ok) {
            set({
              mutationPending: false,
              switchAssistErrorKey: resolveBranchMutationErrorKey(
                retryResult.kind,
              ),
              switchAssistError: retryResult.detail ?? retryResult.message,
            });
            return false;
          }

          set({
            mutationPending: false,
            branchesResult: null,
            switchAssistStep: null,
            switchAssistContext: null,
            switchAssistCommitDraft: "",
            switchAssistErrorKey: null,
            switchAssistError: null,
          });
          await gitStore
            .getState()
            .refreshStatus({ silent: true, invalidateDiffs: true });
          callbacks.onMutationSettled?.();
          callbacks.onSuccessNotice?.("git.switchBranchSuccess", {
            branch: retryResult.branchName ?? context.targetBranch,
          });
          return true;
        } catch (error) {
          if (workspaceGen !== expectedWsGen) return false;
          // Preserve typed commit draft on error so the user can fix hook/lock issues without retyping.
          set({
            mutationPending: false,
            switchAssistErrorKey: isWriteLeaseBusyError(error)
              ? "git.errorWriteLeaseBusy"
              : null,
            switchAssistError: extractErrorMessage(error),
          });
          return false;
        }
      },

      // Opens the local Commit Dialog with smart default `includeUnstaged` initialization.
      openCommitDialog: () => {
        const status = gitStore.getState().status;
        set({
          commitDialogOpen: true,
          commitIncludeUnstaged: resolveDefaultIncludeUnstaged(status),
          commitErrorKey: null,
          commitError: null,
        });
      },

      // Closes the local Commit Dialog, preserving or clearing the draft as requested.
      closeCommitDialog: (options) =>
        set((state) => ({
          commitDialogOpen: false,
          commitErrorKey: null,
          commitError: null,
          commitMessageDraft: options?.clearDraft
            ? ""
            : state.commitMessageDraft,
        })),

      // Updates the multiline commit message draft and clears prior submission errors.
      setCommitMessage: (message) =>
        set({
          commitMessageDraft: message,
          commitErrorKey: null,
          commitError: null,
        }),

      // Toggles whether unstaged working-tree edits are included in the pending commit.
      setCommitIncludeUnstaged: (includeUnstaged) =>
        set({
          commitIncludeUnstaged: includeUnstaged,
          commitErrorKey: null,
          commitError: null,
        }),

      // Submits a local Git commit, preserving the user's draft on failure and clearing it after success.
      submitCommit: async (options) => {
        const wsId = activeWorkspaceId();
        if (!wsId) return false;

        const state = get();
        const status = gitStore.getState().status;
        const guard = evaluateCommitSubmitGuard({
          status,
          includeUnstaged: state.commitIncludeUnstaged,
          message: state.commitMessageDraft,
          writeLeaseBusy: Boolean(options?.writeLeaseBusy),
          pending: state.mutationPending,
        });
        if (!guard.canSubmit) {
          if (guard.blockReason === "write_lease_busy") {
            set({
              commitErrorKey: "git.errorWriteLeaseBusy",
              commitError: null,
            });
          } else if (guard.blockReason === "missing_identity") {
            set({
              commitErrorKey: "git.commitIdentityMissing",
              commitError: null,
            });
          } else if (guard.blockReason === "empty_message") {
            set({
              commitErrorKey: "git.commitMessageRequired",
              commitError: null,
            });
          } else if (guard.blockReason === "no_changes") {
            set({
              commitErrorKey: "git.commitNoChangesInScope",
              commitError: null,
            });
          }
          return false;
        }

        const expectedWsGen = workspaceGen;
        set({
          mutationPending: true,
          commitErrorKey: null,
          commitError: null,
        });

        try {
          const result = await transport.commitGitChanges({
            workspaceId: wsId,
            message: state.commitMessageDraft,
            includeUnstaged: state.commitIncludeUnstaged,
            paths: null,
          });
          if (workspaceGen !== expectedWsGen) return false;

          // Clear draft only after commit succeeds (T3Code draft-preservation UX).
          set({
            mutationPending: false,
            commitDialogOpen: false,
            commitMessageDraft: "",
            commitErrorKey: null,
            commitError: null,
            branchesResult: null,
          });
          await gitStore
            .getState()
            .refreshStatus({ silent: true, invalidateDiffs: true });
          callbacks.onMutationSettled?.();
          callbacks.onSuccessNotice?.("git.commitSuccess", {
            shortOid: result.commitOid.slice(0, 7),
          });
          return true;
        } catch (error) {
          if (workspaceGen !== expectedWsGen) return false;
          // Preserve commitMessageDraft intact so the user can adjust and retry without retyping.
          set({
            mutationPending: false,
            commitErrorKey: isWriteLeaseBusyError(error)
              ? "git.errorWriteLeaseBusy"
              : null,
            commitError: extractErrorMessage(error),
          });
          return false;
        }
      },

      // Resets all Git workflow state cleanly (used in test isolation).
      reset: () => {
        workspaceGen += 1;
        branchRequestGen += 1;
        callbacks = {};
        set({
          workspaceId: null,
          syncedRevision: 0,
          syncedBranch: null,
          branchesResult: null,
          loadingBranches: false,
          branchesError: null,
          mutationPending: false,
          createBranchOpen: false,
          createBranchName: "",
          createBranchErrorKey: null,
          createBranchErrorDetail: null,
          switchAssistStep: null,
          switchAssistContext: null,
          switchAssistCommitDraft: "",
          switchAssistErrorKey: null,
          switchAssistError: null,
          commitDialogOpen: false,
          commitIncludeUnstaged: false,
          commitMessageDraft: "",
          commitErrorKey: null,
          commitError: null,
        });
      },
    };
  });
}

/** Singleton Git workflow store shared across TitleBar, Composer Changes Pill, Changes Pane, and GitWorkflowHost. */
export const gitWorkflowStore = createGitWorkflowStore();

// React selector hook bound to the shared singleton `gitWorkflowStore`.
export function useGitWorkflowStore<T>(
  selector: (state: GitWorkflowStoreState) => T,
): T {
  return useStore(gitWorkflowStore, selector);
}
