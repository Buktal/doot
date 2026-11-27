/**
 * App-shell level host mounting shared Git workflow dialogs (`GitCreateBranchDialog`,
 * `GitBranchSwitchAssistDialog`, `GitCommitDialog`) and synchronizing `gitWorkflowStore`
 * with `workspaceGitStore` revisions, shell notices/errors, and workspace query invalidation.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useShellStore } from "@/features/shell/shellStore";
import { WORKSPACES_QUERY_KEY } from "@/features/workspaces/useWorkspaces";
import { GitBranchSwitchAssistDialog } from "./GitBranchSwitchAssistDialog";
import { GitCommitDialog } from "./GitCommitDialog";
import { GitCreateBranchDialog } from "./GitCreateBranchDialog";
import { gitWorkflowStore } from "./gitWorkflowStore";
import { useWorkspaceGitStore } from "./workspaceGitStore";

export interface GitWorkflowHostProps {
  writeLeaseBusy: boolean;
}

// Keeps shared Git dialogs mounted at shell level so closing popovers never interrupts active workflows.
export function GitWorkflowHost({ writeLeaseBusy }: GitWorkflowHostProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const workspaceId = useWorkspaceGitStore((state) => state.workspaceId);
  const revision = useWorkspaceGitStore((state) => state.revision);
  const currentBranch = useWorkspaceGitStore(
    (state) => state.status?.summary.currentBranch ?? null,
  );

  // Syncs workspace identity, watcher revisions, and external branch switches into the workflow store.
  useEffect(() => {
    gitWorkflowStore.getState().syncWorkspaceGitSnapshot({
      workspaceId,
      revision,
      currentBranch,
    });
  }, [currentBranch, revision, workspaceId]);

  // Wires localized success notices, error banners, and workspace metadata query invalidation.
  useEffect(() => {
    gitWorkflowStore.getState().setCallbacks({
      onSuccessNotice: (key, params) => {
        const message = params ? t(key, params) : t(key);
        useShellStore.getState().setNoticeMessage(message);
      },
      onErrorFeedback: (key, detail, params) => {
        const message = key
          ? params
            ? t(key, params)
            : t(key)
          : (detail ?? t("git.errorBranchMutationGeneric"));
        useShellStore.getState().setErrorMessage(message);
      },
      onMutationSettled: () => {
        void queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
      },
    });
    return () => {
      gitWorkflowStore.getState().setCallbacks({});
    };
  }, [queryClient, t]);

  return (
    <>
      <GitCreateBranchDialog writeLeaseBusy={writeLeaseBusy} />
      <GitBranchSwitchAssistDialog writeLeaseBusy={writeLeaseBusy} />
      <GitCommitDialog writeLeaseBusy={writeLeaseBusy} />
    </>
  );
}
