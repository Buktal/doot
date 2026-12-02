/**
 * Shared Zustand store orchestrating local Git branch listing & switching,
 * branch creation, 2-step overwrite switch-assist (delegated to `gitWorkflowSwitchAssist`),
 * and the local Commit dialog with mixed-scope toggles and draft preservation on failure.
 * Reads write-lease occupancy solely from the single-source write-lease store via `gitStore`.
 */
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  commitGitChanges,
  createGitBranch,
  listGitBranches,
  switchGitBranch,
} from "@/agent/client";
import { extractErrorMessage } from "@/lib/utils";
import { isWriteLeaseBusyError } from "../gitModel";
import {
  type WorkspaceGitStoreState,
  workspaceGitStore,
} from "../workspaceGitStore";
import {
  buildSwitchAssistContext,
  evaluateCommitSubmitGuard,
  isSwitchAssistOverwriteKind,
  resolveBranchMutationErrorKey,
  resolveDefaultIncludeUnstaged,
} from "./gitWorkflowModel";
import {
  commitBlockReasonToErrorKey,
  EMPTY_SWITCH_ASSIST_STATE,
  type GitWorkflowCallbacks,
  type GitWorkflowStoreState,
  type GitWorkflowTransport,
  INITIAL_GIT_WORKFLOW_STATE,
} from "./gitWorkflowState";
import { createSwitchAssistActions } from "./gitWorkflowSwitchAssist";

export {
  commitBlockReasonToErrorKey,
  type GitWorkflowCallbacks,
  type GitWorkflowStoreState,
  type GitWorkflowTransport,
  type SwitchAssistStep,
} from "./gitWorkflowState";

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

    const switchAssistActions = createSwitchAssistActions({
      set,
      get,
      transport,
      gitStore,
      activeWorkspaceId,
      getWorkspaceGen: () => workspaceGen,
      getCallbacks: () => callbacks,
    });

    return {
      ...INITIAL_GIT_WORKFLOW_STATE,
      ...switchAssistActions,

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
            ...INITIAL_GIT_WORKFLOW_STATE,
            workspaceId,
            syncedRevision: revision,
            syncedBranch: currentBranch,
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
      requestSwitchBranch: async (branchName) => {
        const wsId = activeWorkspaceId();
        const trimmedTarget = branchName.trim();
        if (!wsId || !trimmedTarget) return false;

        if (gitStore.getState().isWriteLeaseBusy()) {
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
            if (result.kind === "write_lease_busy") {
              gitStore.getState().markWriteLeaseBlocked(true);
            }
            if (isSwitchAssistOverwriteKind(result.kind)) {
              // Refresh Git status before opening switch-assist so working-tree edits invisible to `.git` watching are reflected.
              const refreshedStatus = await gitStore
                .getState()
                .refreshStatus({ silent: true, invalidateDiffs: true });
              if (workspaceGen !== expectedWsGen) return false;
              const latestStatus =
                refreshedStatus ?? gitStore.getState().status;
              const context = buildSwitchAssistContext({
                targetBranch: trimmedTarget,
                result,
                status: latestStatus,
              });
              if (context) {
                set({
                  commitDialogOpen: false,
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
            ...EMPTY_SWITCH_ASSIST_STATE,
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
          const writeLeaseBlocked = isWriteLeaseBusyError(error);
          if (writeLeaseBlocked) {
            gitStore.getState().markWriteLeaseBlocked(true);
          }
          set({ mutationPending: false });
          const errorKey = writeLeaseBlocked ? "git.errorWriteLeaseBusy" : null;
          callbacks.onErrorFeedback?.(errorKey, extractErrorMessage(error), {
            branch: trimmedTarget,
          });
          return false;
        }
      },

      // Opens the host-mounted Create Branch dialog (closing any open Commit dialog while preserving its draft).
      openCreateBranchDialog: () =>
        set({
          commitDialogOpen: false,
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
      submitCreateBranch: async () => {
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

        if (gitStore.getState().isWriteLeaseBusy()) {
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
            if (result.kind === "write_lease_busy") {
              gitStore.getState().markWriteLeaseBlocked(true);
            }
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
          const writeLeaseBlocked = isWriteLeaseBusyError(error);
          if (writeLeaseBlocked) {
            gitStore.getState().markWriteLeaseBlocked(true);
          }
          set({
            mutationPending: false,
            createBranchErrorKey: writeLeaseBlocked
              ? "git.errorWriteLeaseBusy"
              : "git.errorBranchMutationGeneric",
            createBranchErrorDetail: extractErrorMessage(error),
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
      submitCommit: async () => {
        const wsId = activeWorkspaceId();
        if (!wsId) return false;

        const state = get();
        const gitState = gitStore.getState();
        const guard = evaluateCommitSubmitGuard({
          status: gitState.status,
          includeUnstaged: state.commitIncludeUnstaged,
          message: state.commitMessageDraft,
          writeLeaseBusy: gitState.isWriteLeaseBusy(),
          pending: state.mutationPending,
        });
        if (!guard.canSubmit) {
          const errorKey = commitBlockReasonToErrorKey(guard.blockReason);
          if (errorKey) {
            set({ commitErrorKey: errorKey, commitError: null });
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
          const writeLeaseBlocked = isWriteLeaseBusyError(error);
          if (writeLeaseBlocked) {
            gitStore.getState().markWriteLeaseBlocked(true);
          }
          // Preserve commitMessageDraft intact so the user can adjust and retry without retyping.
          set({
            mutationPending: false,
            commitErrorKey: writeLeaseBlocked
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
        set({ ...INITIAL_GIT_WORKFLOW_STATE });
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
