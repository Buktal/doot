/**
 * Shell-level Managed Worktrees dialog aligned with ZCode's `ManagedWorktreesDialog` layout.
 * Opens from the sidebar workspace overflow menu or the `"pamu:open-manage-worktrees"` custom event,
 * reconciles live managed worktree state from the host, and coordinates session navigation,
 * `"pamu:start-thread-in-worktree"` handoff, stale-record pruning, and safe removal confirmation.
 */

import type {
  ManagedWorktreeInfo,
  ManagedWorktreeListResult,
  ManagedWorktreeThreadRef,
} from "@pamu/contracts";
import { AlertTriangle, FolderGit2, RefreshCw } from "lucide-react";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { revealWorkspacePath } from "@/agent/shell";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog, DialogHeader } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { useUnsavedGuardStore } from "@/features/workspace-pane/unsaved-guard";
import { useWorkspacesQuery } from "@/features/workspaces";
import { useModalScope, useNavigationStore } from "@/state";
import {
  useManagedWorktreesDialogStore,
  type WorktreeRowError,
} from "./managedWorktreesDialogStore";
import { RemoveWorktreeConfirmDialog } from "./RemoveWorktreeConfirmDialog";
import { WorktreeManageRow } from "./WorktreeManageRow";
import {
  dispatchStartThreadInWorktree,
  OPEN_MANAGE_WORKTREES_EVENT,
  type OpenManageWorktreesEventDetail,
} from "./worktreeManageModel";

export interface ManagedWorktreesDialogBodyProps {
  workspaceName: string;
  list: ManagedWorktreeListResult | null;
  loading: boolean;
  loadError: string | null;
  pruningPath: string | null;
  busy: boolean;
  rowErrors: Record<string, WorktreeRowError>;
  onReload: () => void;
  onOpenThread: (thread: ManagedWorktreeThreadRef) => void;
  onStartThreadInWorktree: (worktree: ManagedWorktreeInfo) => void;
  onRevealPath: (worktree: ManagedWorktreeInfo) => void;
  onRequestRemove: (worktree: ManagedWorktreeInfo) => void;
  onPrune: (worktree: ManagedWorktreeInfo) => void;
}

// Pure dialog content tree shared between ManagedWorktreesDialog and static-markup tests.
export function ManagedWorktreesDialogBody({
  workspaceName,
  list,
  loading,
  loadError,
  pruningPath,
  busy,
  rowErrors,
  onReload,
  onOpenThread,
  onStartThreadInWorktree,
  onRevealPath,
  onRequestRemove,
  onPrune,
}: ManagedWorktreesDialogBodyProps) {
  const { t } = useTranslation();
  const worktrees = list?.worktrees ?? [];

  return (
    <>
      <DialogHeader className="pr-8">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <FolderGit2 className="size-5 shrink-0 text-muted-foreground" />
            <AppDialogTitle className="truncate">
              {t("worktreeManage.dialogTitle")}
            </AppDialogTitle>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="managed-worktrees-refresh"
            disabled={loading || busy}
            aria-label={t("worktreeManage.refreshAria")}
            onClick={onReload}
            className="shrink-0 text-muted-foreground hover:text-foreground"
          >
            {loading ? <Spinner className="size-3.5" /> : <RefreshCw />}
          </Button>
        </div>
        <AppDialogDescription className="break-words">
          {list
            ? t("worktreeManage.dialogDescriptionWithUsage", {
                workspace: workspaceName,
                workspaceCount: list.workspaceCount,
                workspaceLimit: list.workspaceLimit,
                globalCount: list.globalCount,
                globalLimit: list.globalLimit,
              })
            : t("worktreeManage.dialogDescription", {
                workspace: workspaceName,
              })}
        </AppDialogDescription>
      </DialogHeader>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
        {loadError && (
          <StatusAlert
            tone="destructive"
            data-testid="managed-worktrees-error"
            icon={<AlertTriangle />}
            title={t("worktreeManage.loadFailed")}
            description={loadError}
            className="rounded-xl"
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading}
                onClick={onReload}
              >
                {t("worktreeManage.retry")}
              </Button>
            }
          />
        )}

        {list === null && loading && (
          <div
            role="status"
            data-testid="managed-worktrees-loading"
            className="flex items-center justify-center gap-2 py-8 text-ui-control text-muted-foreground"
          >
            <Spinner className="size-4" />
            <span>{t("worktreeManage.loading")}</span>
          </div>
        )}

        {list !== null && worktrees.length === 0 && (
          <EmptyState
            data-testid="managed-worktrees-empty"
            icon={<FolderGit2 />}
            title={t("worktreeManage.emptyTitle")}
            description={t("worktreeManage.emptyDescription")}
            className="rounded-xl border border-border-subtle bg-surface py-10"
          />
        )}

        {worktrees.length > 0 && (
          <ul
            data-testid="managed-worktrees-list"
            className="divide-y divide-border-subtle rounded-xl border border-border-subtle bg-surface"
          >
            {worktrees.map((worktree) => (
              <WorktreeManageRow
                key={worktree.path}
                worktree={worktree}
                error={rowErrors[worktree.path]}
                pruning={pruningPath === worktree.path}
                busy={busy}
                onOpenThread={onOpenThread}
                onStartThreadInWorktree={onStartThreadInWorktree}
                onRevealPath={onRevealPath}
                onRequestRemove={onRequestRemove}
                onPrune={onPrune}
              />
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

// Store-connected Managed Worktrees dialog mounted at the app shell level and listening for open events.
export function ManagedWorktreesDialog() {
  const open = useManagedWorktreesDialogStore((state) => state.open);
  const workspaceId = useManagedWorktreesDialogStore(
    (state) => state.workspaceId,
  );
  const list = useManagedWorktreesDialogStore((state) => state.list);
  const loading = useManagedWorktreesDialogStore((state) => state.loading);
  const loadError = useManagedWorktreesDialogStore((state) => state.loadError);
  const pruningPath = useManagedWorktreesDialogStore(
    (state) => state.pruningPath,
  );
  const rowErrors = useManagedWorktreesDialogStore((state) => state.rowErrors);
  const confirmTarget = useManagedWorktreesDialogStore(
    (state) => state.confirmTarget,
  );
  const removing = useManagedWorktreesDialogStore((state) => state.removing);
  const openDialog = useManagedWorktreesDialogStore(
    (state) => state.openDialog,
  );
  const closeDialog = useManagedWorktreesDialogStore(
    (state) => state.closeDialog,
  );
  const reload = useManagedWorktreesDialogStore((state) => state.reload);
  const requestRemove = useManagedWorktreesDialogStore(
    (state) => state.requestRemove,
  );
  const cancelRemove = useManagedWorktreesDialogStore(
    (state) => state.cancelRemove,
  );
  const setForceConfirmed = useManagedWorktreesDialogStore(
    (state) => state.setForceConfirmed,
  );
  const confirmRemove = useManagedWorktreesDialogStore(
    (state) => state.confirmRemove,
  );
  const pruneWorktree = useManagedWorktreesDialogStore(
    (state) => state.pruneWorktree,
  );

  useModalScope("managed-worktrees-dialog", open);

  const { workspaces } = useWorkspacesQuery();
  const activeWorkspaceId = useNavigationStore(
    (state) => state.activeWorkspaceId,
  );
  const selectThread = useNavigationStore((state) => state.selectThread);
  const startNewTask = useNavigationStore((state) => state.startNewTask);
  const requestWorkspaceSwitch = useUnsavedGuardStore(
    (state) => state.requestWorkspaceSwitch,
  );

  // Listens for the cross-feature `pamu:open-manage-worktrees` custom event dispatched by TitleBar popover.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOpenEvent = (event: Event) => {
      const detail = (event as CustomEvent<OpenManageWorktreesEventDetail>)
        .detail;
      if (
        detail &&
        typeof detail.workspaceId === "string" &&
        detail.workspaceId
      ) {
        void openDialog(detail.workspaceId);
      }
    };
    window.addEventListener(OPEN_MANAGE_WORKTREES_EVENT, handleOpenEvent);
    return () => {
      window.removeEventListener(OPEN_MANAGE_WORKTREES_EVENT, handleOpenEvent);
    };
  }, [openDialog]);

  const workspace = workspaces.find((item) => item.id === workspaceId) ?? null;
  const workspaceName = workspace?.name ?? workspaceId ?? "";
  const busy = removing || pruningPath !== null;

  // Navigates to a linked session from the dialog, respecting unsaved-buffer guards across workspaces.
  const handleOpenThread = (thread: ManagedWorktreeThreadRef) => {
    if (!workspaceId) return;
    closeDialog();
    requestWorkspaceSwitch({
      fromWorkspaceId: activeWorkspaceId,
      toWorkspaceId: workspaceId,
      onProceed: () => selectThread(thread.threadId, workspaceId),
    });
  };

  // Switches to the workspace Home view and dispatches `pamu:start-thread-in-worktree` for composer pre-selection.
  const handleStartThreadInWorktree = (worktree: ManagedWorktreeInfo) => {
    closeDialog();
    requestWorkspaceSwitch({
      fromWorkspaceId: activeWorkspaceId,
      toWorkspaceId: worktree.workspaceId,
      onProceed: () => {
        startNewTask(worktree.workspaceId);
        dispatchStartThreadInWorktree(worktree.workspaceId, worktree.path);
      },
    });
  };

  // Reveals a managed worktree root directory in the OS file manager via validated workspace IPC.
  const handleRevealPath = (worktree: ManagedWorktreeInfo) => {
    void revealWorkspacePath({
      workspaceId: worktree.workspaceId,
      relativePath: "",
      worktreePath: worktree.path,
    }).catch(() => {});
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !busy) {
            closeDialog();
          }
        }}
      >
        <AppDialogContent
          data-testid="managed-worktrees-dialog"
          showCloseButton={!busy}
          className="flex max-h-[85vh] flex-col gap-4 sm:max-w-2xl"
        >
          <ManagedWorktreesDialogBody
            workspaceName={workspaceName}
            list={list}
            loading={loading}
            loadError={loadError}
            pruningPath={pruningPath}
            busy={busy}
            rowErrors={rowErrors}
            onReload={() => void reload()}
            onOpenThread={handleOpenThread}
            onStartThreadInWorktree={handleStartThreadInWorktree}
            onRevealPath={handleRevealPath}
            onRequestRemove={requestRemove}
            onPrune={(worktree) => void pruneWorktree(worktree)}
          />
        </AppDialogContent>
      </Dialog>

      <RemoveWorktreeConfirmDialog
        target={confirmTarget}
        removing={removing}
        onForceConfirmedChange={setForceConfirmed}
        onCancel={cancelRemove}
        onConfirm={() => void confirmRemove()}
      />
    </>
  );
}
