/**
 * Empty, error, unavailable, clean-tree, and empty-scope states for `WorkspaceChangesPane`.
 */

import type { GitDiffScope, GitUnavailableReason } from "@pamu/contracts";
import {
  AlertCircle,
  CheckCircle2,
  FolderGit2,
  FolderOpen,
  GitBranch,
  RefreshCw,
  Terminal,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";

// Renders the empty state when no active workspace is selected.
export function ChangesNoWorkspaceState() {
  const { t } = useTranslation();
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

// Renders the initial loading indicator while fetching Git status.
export function ChangesLoadingState() {
  const { t } = useTranslation();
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

// Renders the recoverable error state when initial Git status lookup fails.
export function ChangesErrorState({
  error,
  onRetry,
}: {
  error: string;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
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
          onClick={onRetry}
          className="gap-1.5"
        >
          <RefreshCw className="size-3.5" />
          <span>{t("files.retry")}</span>
        </Button>
      </EmptyContent>
    </Empty>
  );
}

// Renders the structured unavailable state for plain directories, missing `git`, or missing folders.
export function ChangesUnavailableState({
  reason,
  workspaceName,
  onRefresh,
}: {
  reason: GitUnavailableReason | null;
  workspaceName: string;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const isGitUnavailable = reason === "git_unavailable";
  const isNotRepo = reason === "not_repository";
  return (
    <Empty data-testid={`workspace-changes-unavailable-${reason ?? "unknown"}`}>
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
              ? t("git.notRepositoryDescription", { name: workspaceName })
              : t("git.workspaceUnavailableDescription")}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRefresh}
          className="gap-1.5"
        >
          <RefreshCw className="size-3.5" />
          <span>{t("git.refresh")}</span>
        </Button>
      </EmptyContent>
    </Empty>
  );
}

// Renders the clean working tree empty state with optional current branch pill.
export function ChangesCleanTreeState({
  currentBranch,
}: {
  currentBranch: string | null;
}) {
  const { t } = useTranslation();
  return (
    <Empty data-testid="workspace-changes-clean">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <CheckCircle2 className="size-4 text-success" />
        </EmptyMedia>
        <EmptyTitle className="text-ui-control font-medium text-foreground">
          {t("git.cleanTreeTitle")}
        </EmptyTitle>
        <EmptyDescription className="text-ui-sm text-muted-foreground">
          {currentBranch
            ? t("git.cleanTreeDescriptionBranch", { branch: currentBranch })
            : t("git.cleanTreeDescription")}
        </EmptyDescription>
      </EmptyHeader>
      {currentBranch && (
        <EmptyContent>
          <div className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-surface px-2 py-1 font-mono text-ui-xs text-muted-foreground">
            <GitBranch className="size-3 shrink-0" />
            <span>{currentBranch}</span>
          </div>
        </EmptyContent>
      )}
    </Empty>
  );
}

// Renders the empty-scope prompt inviting the user to switch between staged and unstaged lists.
export function ChangesEmptyScopeState({
  activeSource,
  unstagedCount,
  stagedCount,
  onSwitchSource,
}: {
  activeSource: GitDiffScope;
  unstagedCount: number;
  stagedCount: number;
  onSwitchSource: (next: GitDiffScope) => void;
}) {
  const { t } = useTranslation();
  const isStagedSource = activeSource === "staged";
  return (
    <Empty data-testid={`workspace-changes-empty-${activeSource}`}>
      <EmptyHeader>
        <EmptyTitle className="text-ui-control font-medium text-foreground">
          {isStagedSource ? t("git.noStagedTitle") : t("git.noUnstagedTitle")}
        </EmptyTitle>
        <EmptyDescription className="text-ui-sm text-muted-foreground">
          {isStagedSource
            ? t("git.noStagedDescription", { count: unstagedCount })
            : t("git.noUnstagedDescription", { count: stagedCount })}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onSwitchSource(isStagedSource ? "unstaged" : "staged")}
        >
          {isStagedSource ? t("git.switchToUnstaged") : t("git.switchToStaged")}
        </Button>
      </EmptyContent>
    </Empty>
  );
}
