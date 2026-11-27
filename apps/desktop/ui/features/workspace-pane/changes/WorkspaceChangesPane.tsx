/**
 * Complete Changes workbench view mounted in `WorkspaceSidePane`'s `changesSlot`.
 * Combines ZCode-style unstaged/staged source switching, batch & per-file staging,
 * virtualized change list, unified `<CodeView>` diff viewer, active write-lease protection,
 * and graceful shadcn `<Empty>` states for clean trees, plain folders, and missing `git` CLI.
 */
import {
  AlertCircle,
  CheckCircle2,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  Lock,
  Minus,
  Plus,
  RefreshCw,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openWorkspacePath, revealWorkspacePath } from "@/agent/shell";
import type { GitChangeEntry, Workspace } from "@/agent/types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  gitWorkflowStore,
  useWorkspaceGitStore,
  workspaceGitStore,
} from "@/features/git";
import { useShellStore } from "@/features/shell/shellStore";
import { sanitizePreviewErrorMessage } from "@/features/workspace-pane/files/filePreviewModel";
import { joinWorkspaceAbsolutePath } from "@/features/workspace-pane/files/fileTreeModel";
import { cn } from "@/lib/utils";
import { GitChangeList } from "./GitChangeList";
import { GitDiffViewerPane } from "./GitDiffViewerPane";

const WIDE_SPLIT_BREAKPOINT_PX = 560;

export interface WorkspaceChangesPaneProps {
  workspace: Workspace | null;
  writeLeaseBusy: boolean;
}

// Mounts the local Git changes list and unified `<CodeView>` diff workbench inside the right sibling sheet.
export function WorkspaceChangesPane({
  workspace,
  writeLeaseBusy,
}: WorkspaceChangesPaneProps) {
  const { t } = useTranslation();
  const setNoticeMessage = useShellStore((state) => state.setNoticeMessage);
  const setErrorMessage = useShellStore((state) => state.setErrorMessage);

  const status = useWorkspaceGitStore((state) => state.status);
  const loading = useWorkspaceGitStore((state) => state.loading);
  const refreshing = useWorkspaceGitStore((state) => state.refreshing);
  const mutating = useWorkspaceGitStore((state) => state.mutating);
  const error = useWorkspaceGitStore((state) => state.error);
  const mutationError = useWorkspaceGitStore((state) => state.mutationError);
  const mutationWriteLeaseBlocked = useWorkspaceGitStore(
    (state) => state.mutationWriteLeaseBlocked,
  );
  const activeSource = useWorkspaceGitStore((state) => state.activeSource);
  const selectedPath = useWorkspaceGitStore((state) => state.selectedPath);
  const diffStyle = useWorkspaceGitStore((state) => state.diffStyle);
  const wrapLines = useWorkspaceGitStore((state) => state.wrapLines);
  const diffLoading = useWorkspaceGitStore((state) => state.diffLoading);
  const diffError = useWorkspaceGitStore((state) => state.diffError);
  const activeDiff = useWorkspaceGitStore((state) => state.activeDiff);

  const [isWideLayout, setIsWideLayout] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  // Adapts change-list + diff split cleanly between horizontal (wide) and vertical (narrow) layouts.
  useEffect(() => {
    const element = containerRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const syncWidth = () => {
      setIsWideLayout(element.clientWidth >= WIDE_SPLIT_BREAKPOINT_PX);
    };
    syncWidth();
    const observer = new ResizeObserver(syncWidth);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const unstagedEntries = status?.unstaged ?? [];
  const stagedEntries = status?.staged ?? [];
  const visibleEntries =
    activeSource === "staged" ? stagedEntries : unstagedEntries;

  const selectedEntry = useMemo<GitChangeEntry | null>(
    () => visibleEntries.find((entry) => entry.path === selectedPath) ?? null,
    [selectedPath, visibleEntries],
  );

  // Handles source toggle between unstaged and staged change lists.
  const handleSourceChange = useCallback((nextValues: string[]) => {
    const next = nextValues[0];
    if (next === "unstaged" || next === "staged") {
      void workspaceGitStore.getState().setActiveSource(next);
    }
  }, []);

  // Selects a change entry and lazily fetches its diff for the current scope.
  const handleSelectEntry = useCallback(
    (entry: GitChangeEntry) => {
      void workspaceGitStore.getState().selectChange(entry.path, activeSource);
    },
    [activeSource],
  );

  // Stages or unstages a single file while enforcing active write-lease protection.
  const handleToggleStageEntry = useCallback(
    (entry: GitChangeEntry) => {
      const store = workspaceGitStore.getState();
      if (activeSource === "staged") {
        void store.unstageFiles([entry.path], { writeLeaseBusy });
      } else {
        void store.stageFiles([entry.path], { writeLeaseBusy });
      }
    },
    [activeSource, writeLeaseBusy],
  );

  // Runs batch stage-all or unstage-all for the active source tab.
  const handleBatchStageAction = useCallback(() => {
    const store = workspaceGitStore.getState();
    if (activeSource === "staged") {
      void store.unstageAll({ writeLeaseBusy });
    } else {
      void store.stageAll({ writeLeaseBusy });
    }
  }, [activeSource, writeLeaseBusy]);

  // Refreshes status and active diff manually.
  const handleManualRefresh = useCallback(() => {
    void workspaceGitStore
      .getState()
      .refreshStatus({ silent: false, invalidateDiffs: true });
  }, []);

  // Jumps to the Files tab and expands/highlights the changed file inside `WorkspaceFilesPane`.
  const handleRevealInTree = useCallback((entry: GitChangeEntry) => {
    if (!entry.workspaceRelativePath) return;
    workspaceGitStore.getState().revealFileInTree(entry.workspaceRelativePath);
  }, []);

  // Opens the changed file in the OS default application via the host path boundary.
  const handleOpenExternal = useCallback(
    (entry: GitChangeEntry) => {
      if (!workspace || !entry.workspaceRelativePath) return;
      void openWorkspacePath({
        workspaceId: workspace.id,
        relativePath: entry.workspaceRelativePath,
      }).catch((err) =>
        setErrorMessage(sanitizePreviewErrorMessage(err, workspace.path)),
      );
    },
    [setErrorMessage, workspace],
  );

  // Reveals the changed file in the OS file manager via the host path boundary.
  const handleRevealInFileManager = useCallback(
    (entry: GitChangeEntry) => {
      if (!workspace || !entry.workspaceRelativePath) return;
      void revealWorkspacePath({
        workspaceId: workspace.id,
        relativePath: entry.workspaceRelativePath,
      }).catch((err) =>
        setErrorMessage(sanitizePreviewErrorMessage(err, workspace.path)),
      );
    },
    [setErrorMessage, workspace],
  );

  // Copies the workspace-relative (or repo-relative fallback) POSIX path to clipboard.
  const handleCopyRelativePath = useCallback(
    (entry: GitChangeEntry) => {
      const target = entry.workspaceRelativePath ?? entry.path;
      void navigator.clipboard
        .writeText(target)
        .then(() => setNoticeMessage(t("files.copiedRelativePath")))
        .catch(() => setErrorMessage(t("files.copyFailed")));
    },
    [setErrorMessage, setNoticeMessage, t],
  );

  // Copies the native absolute path to clipboard using repoRoot or workspace path.
  const handleCopyAbsolutePath = useCallback(
    (entry: GitChangeEntry) => {
      if (!workspace) return;
      const baseRoot =
        entry.workspaceRelativePath !== null
          ? workspace.path
          : (status?.summary.repoRoot ?? workspace.path);
      const rel = entry.workspaceRelativePath ?? entry.path;
      const absolutePath = joinWorkspaceAbsolutePath(baseRoot, rel);
      void navigator.clipboard
        .writeText(absolutePath)
        .then(() => setNoticeMessage(t("files.copiedAbsolutePath")))
        .catch(() => setErrorMessage(t("files.copyFailed")));
    },
    [setErrorMessage, setNoticeMessage, status?.summary.repoRoot, t, workspace],
  );

  // Retries loading the currently selected file's diff.
  const handleRetryDiff = useCallback(() => {
    if (!selectedPath) return;
    void workspaceGitStore
      .getState()
      .refreshStatus({ silent: true, invalidateDiffs: true });
  }, [selectedPath]);

  if (!workspace) {
    return (
      <Empty data-testid="workspace-changes-no-workspace">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FolderOpen className="size-4" />
          </EmptyMedia>
          <EmptyTitle className="text-ui-control font-medium text-foreground">
            {t("sidePane.noWorkspaceTitle")}
          </EmptyTitle>
          <EmptyDescription className="text-ui-sm text-muted-foreground">
            {t("sidePane.noWorkspaceDescription")}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  if (loading && !status) {
    return (
      <div
        data-testid="workspace-changes-loading"
        className="flex min-h-0 flex-1 items-center justify-center gap-2 text-ui-sm text-muted-foreground"
      >
        <Spinner className="size-4" />
        <span>{t("git.loadingStatus")}</span>
      </div>
    );
  }

  if (error && !status) {
    return (
      <Empty data-testid="workspace-changes-error">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <AlertCircle className="size-4 text-destructive" />
          </EmptyMedia>
          <EmptyTitle className="text-ui-control font-medium text-foreground">
            {t("git.statusErrorTitle")}
          </EmptyTitle>
          <EmptyDescription className="text-ui-sm text-muted-foreground">
            {error}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleManualRefresh}
            className="gap-1.5"
          >
            <RefreshCw className="size-3.5" />
            <span>{t("files.retry")}</span>
          </Button>
        </EmptyContent>
      </Empty>
    );
  }

  if (status && !status.summary.available) {
    const reason = status.summary.reason;
    const isGitUnavailable = reason === "git_unavailable";
    const isNotRepo = reason === "not_repository";
    return (
      <Empty
        data-testid={`workspace-changes-unavailable-${reason ?? "unknown"}`}
      >
        <EmptyHeader>
          <EmptyMedia variant="icon">
            {isGitUnavailable ? (
              <Terminal className="size-4" />
            ) : isNotRepo ? (
              <FolderGit2 className="size-4" />
            ) : (
              <FolderOpen className="size-4" />
            )}
          </EmptyMedia>
          <EmptyTitle className="text-ui-control font-medium text-foreground">
            {isGitUnavailable
              ? t("git.gitUnavailableTitle")
              : isNotRepo
                ? t("git.notRepositoryTitle")
                : t("git.workspaceUnavailableTitle")}
          </EmptyTitle>
          <EmptyDescription className="text-ui-sm text-muted-foreground">
            {isGitUnavailable
              ? t("git.gitUnavailableDescription")
              : isNotRepo
                ? t("git.notRepositoryDescription", { name: workspace.name })
                : t("git.workspaceUnavailableDescription")}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleManualRefresh}
            className="gap-1.5"
          >
            <RefreshCw className="size-3.5" />
            <span>{t("git.refresh")}</span>
          </Button>
        </EmptyContent>
      </Empty>
    );
  }

  const totalChangeCount = unstagedEntries.length + stagedEntries.length;
  const isStagedSource = activeSource === "staged";
  const batchDisabled =
    writeLeaseBusy || mutating || visibleEntries.length === 0;
  const batchLabel = isStagedSource ? t("git.unstageAll") : t("git.stageAll");
  const batchTooltip = writeLeaseBusy
    ? t("git.writeLeaseBlockedTooltip")
    : batchLabel;
  const commitDisabled = writeLeaseBusy || mutating || totalChangeCount === 0;
  const commitTooltip = writeLeaseBusy
    ? t("git.writeLeaseBlockedTooltip")
    : totalChangeCount === 0
      ? t("git.composerPillCommitCleanTooltip")
      : t("git.commitChangesAction");
  const displayedMutationError = mutationWriteLeaseBlocked
    ? t("git.writeLeaseBlockedDescription")
    : mutationError;

  const listSection = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {/* Top bar: Unstaged / Staged source switcher, batch action, and manual refresh */}
      <div className="flex shrink-0 items-center justify-between gap-1.5 border-b border-border-subtle px-2.5 py-2">
        <ToggleGroup
          value={[activeSource]}
          onValueChange={handleSourceChange}
          spacing={0}
          className="rounded-lg border border-border-subtle bg-surface p-0.5"
        >
          <ToggleGroupItem
            value="unstaged"
            data-testid="git-source-unstaged"
            className={cn(
              "h-6 gap-1.5 rounded-md px-2 text-ui-sm font-medium text-muted-foreground transition-colors hover:text-foreground",
              activeSource === "unstaged" && "bg-selected text-foreground",
            )}
          >
            <span>{t("git.sourceUnstaged")}</span>
            <span className="font-mono text-ui-xs tabular-nums text-subtle-foreground">
              {unstagedEntries.length}
            </span>
          </ToggleGroupItem>
          <ToggleGroupItem
            value="staged"
            data-testid="git-source-staged"
            className={cn(
              "h-6 gap-1.5 rounded-md px-2 text-ui-sm font-medium text-muted-foreground transition-colors hover:text-foreground",
              activeSource === "staged" && "bg-selected text-foreground",
            )}
          >
            <span>{t("git.sourceStaged")}</span>
            <span className="font-mono text-ui-xs tabular-nums text-subtle-foreground">
              {stagedEntries.length}
            </span>
          </ToggleGroupItem>
        </ToggleGroup>

        <div className="flex shrink-0 items-center gap-1">
          {visibleEntries.length > 0 && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-testid="git-batch-stage-action"
                    disabled={batchDisabled}
                    onClick={handleBatchStageAction}
                    className="gap-1 px-2 text-ui-xs"
                  />
                }
              >
                {isStagedSource ? (
                  <Minus className="size-3" />
                ) : (
                  <Plus className="size-3" />
                )}
                <span>{batchLabel}</span>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <span className="text-ui-sm">{batchTooltip}</span>
              </TooltipContent>
            </Tooltip>
          )}

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="git-changes-commit-trigger"
                  disabled={commitDisabled}
                  onClick={() => gitWorkflowStore.getState().openCommitDialog()}
                  className="gap-1 px-2 text-ui-xs"
                />
              }
            >
              <GitCommitHorizontal className="size-3" />
              <span>{t("git.commitActionShort")}</span>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-ui-sm">{commitTooltip}</span>
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="git-changes-refresh"
                  aria-label={t("git.refresh")}
                  disabled={refreshing}
                  onClick={handleManualRefresh}
                  className="shrink-0 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                />
              }
            >
              <RefreshCw
                className={cn("size-3.5", refreshing && "animate-spin")}
              />
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-ui-sm">{t("git.refresh")}</span>
            </TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Active write-lease read-only notice */}
      {writeLeaseBusy && (
        <div
          data-testid="git-write-lease-banner"
          className="shrink-0 border-b border-border-subtle px-2.5 py-2"
        >
          <Alert className="flex items-start gap-2 rounded-lg border border-warning bg-warning-surface py-2 text-warning-surface-foreground">
            <Lock className="mt-0.5 size-3.5 shrink-0 text-warning" />
            <div className="flex min-w-0 flex-col gap-0.5">
              <AlertTitle className="text-ui-sm font-semibold text-warning-surface-foreground">
                {t("git.writeLeaseBusyTitle")}
              </AlertTitle>
              <AlertDescription className="text-ui-xs text-warning-surface-foreground">
                {t("git.writeLeaseBlockedDescription")}
              </AlertDescription>
            </div>
          </Alert>
        </div>
      )}

      {/* Dismissible mutation error banner */}
      {displayedMutationError && !writeLeaseBusy && (
        <div
          data-testid="git-mutation-error-banner"
          className="shrink-0 border-b border-border-subtle px-2.5 py-2"
        >
          <Alert
            variant="destructive"
            className="flex items-start justify-between gap-2 rounded-lg border border-destructive bg-destructive-surface py-2 text-destructive-surface-foreground"
          >
            <div className="flex min-w-0 items-start gap-2">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <AlertDescription className="text-ui-xs text-destructive-surface-foreground">
                {displayedMutationError}
              </AlertDescription>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("errors.dismiss")}
              onClick={() =>
                workspaceGitStore.getState().dismissMutationError()
              }
              className="shrink-0 text-destructive-surface-foreground hover:bg-surface-hover"
            >
              <X className="size-3" />
            </Button>
          </Alert>
        </div>
      )}

      {/* Change rows or empty state */}
      {totalChangeCount === 0 ? (
        <Empty data-testid="workspace-changes-clean">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <CheckCircle2 className="size-4 text-success" />
            </EmptyMedia>
            <EmptyTitle className="text-ui-control font-medium text-foreground">
              {t("git.cleanTreeTitle")}
            </EmptyTitle>
            <EmptyDescription className="text-ui-sm text-muted-foreground">
              {status?.summary.currentBranch
                ? t("git.cleanTreeDescriptionBranch", {
                    branch: status.summary.currentBranch,
                  })
                : t("git.cleanTreeDescription")}
            </EmptyDescription>
          </EmptyHeader>
          {status?.summary.currentBranch && (
            <EmptyContent>
              <div className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-2 py-1 font-mono text-ui-xs text-muted-foreground">
                <GitBranch className="size-3 shrink-0" />
                <span>{status.summary.currentBranch}</span>
              </div>
            </EmptyContent>
          )}
        </Empty>
      ) : visibleEntries.length === 0 ? (
        <Empty data-testid={`workspace-changes-empty-${activeSource}`}>
          <EmptyHeader>
            <EmptyTitle className="text-ui-control font-medium text-foreground">
              {isStagedSource
                ? t("git.noStagedTitle")
                : t("git.noUnstagedTitle")}
            </EmptyTitle>
            <EmptyDescription className="text-ui-sm text-muted-foreground">
              {isStagedSource
                ? t("git.noStagedDescription", {
                    count: unstagedEntries.length,
                  })
                : t("git.noUnstagedDescription", {
                    count: stagedEntries.length,
                  })}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                void workspaceGitStore
                  .getState()
                  .setActiveSource(isStagedSource ? "unstaged" : "staged")
              }
            >
              {isStagedSource
                ? t("git.switchToUnstaged")
                : t("git.switchToStaged")}
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <GitChangeList
          scope={activeSource}
          entries={visibleEntries}
          selectedPath={selectedPath}
          writeLeaseBusy={writeLeaseBusy}
          mutating={mutating}
          onSelectEntry={handleSelectEntry}
          onToggleStageEntry={handleToggleStageEntry}
          onRevealInTree={handleRevealInTree}
          onRevealInFileManager={handleRevealInFileManager}
          onCopyRelativePath={handleCopyRelativePath}
          onCopyAbsolutePath={handleCopyAbsolutePath}
        />
      )}
    </div>
  );

  const diffSection = (
    <GitDiffViewerPane
      entry={selectedEntry}
      scope={activeSource}
      diff={activeDiff}
      loading={diffLoading}
      error={diffError}
      diffStyle={diffStyle}
      wrapLines={wrapLines}
      writeLeaseBusy={writeLeaseBusy}
      mutating={mutating}
      onDiffStyleChange={(next) =>
        workspaceGitStore.getState().setDiffStyle(next)
      }
      onToggleWrapLines={() => workspaceGitStore.getState().toggleWrapLines()}
      onToggleStageEntry={handleToggleStageEntry}
      onOpenExternal={handleOpenExternal}
      onRevealInFileManager={handleRevealInFileManager}
      onRetryDiff={handleRetryDiff}
      onCloseDiff={
        !isWideLayout && selectedEntry
          ? () => void workspaceGitStore.getState().selectChange(null)
          : undefined
      }
    />
  );

  return (
    <div
      ref={containerRef}
      data-testid="workspace-changes-pane"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {isWideLayout && totalChangeCount > 0 ? (
        <ResizablePanelGroup
          key="changes-horizontal"
          orientation="horizontal"
          className="min-h-0 min-w-0 flex-1"
        >
          <ResizablePanel
            id="changes-list"
            defaultSize="38%"
            minSize={200}
            maxSize="60%"
            className="flex min-h-0 min-w-0"
          >
            {listSection}
          </ResizablePanel>
          <ResizableHandle className="w-px bg-border-subtle hover:bg-border-hover focus-visible:ring-1 focus-visible:ring-ring" />
          <ResizablePanel
            id="changes-diff"
            defaultSize="62%"
            minSize={260}
            className="flex min-h-0 min-w-0"
          >
            {diffSection}
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : !isWideLayout && selectedEntry ? (
        <ResizablePanelGroup
          key="changes-vertical"
          orientation="vertical"
          className="min-h-0 min-w-0 flex-1"
        >
          <ResizablePanel
            id="changes-list-stack"
            defaultSize="40%"
            minSize={130}
            className="flex min-h-0 min-w-0"
          >
            {listSection}
          </ResizablePanel>
          <ResizableHandle className="h-px bg-border-subtle hover:bg-border-hover focus-visible:ring-1 focus-visible:ring-ring" />
          <ResizablePanel
            id="changes-diff-stack"
            defaultSize="60%"
            minSize={170}
            className="flex min-h-0 min-w-0"
          >
            {diffSection}
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        listSection
      )}
    </div>
  );
}
