/**
 * Top source-switcher toolbar and status/error banners for `WorkspaceChangesPane`.
 */

import type { GitDiffScope } from "@pamu/contracts";
import {
  AlertCircle,
  GitCommitHorizontal,
  Lock,
  Minus,
  Plus,
  RefreshCw,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export interface WorkspaceChangesToolbarProps {
  activeSource: GitDiffScope;
  unstagedCount: number;
  stagedCount: number;
  visibleCount: number;
  totalChangeCount: number;
  writeLeaseBusy: boolean;
  mutating: boolean;
  refreshing: boolean;
  displayedMutationError: string | null;
  onSourceChange: (nextValues: string[]) => void;
  onBatchStageAction: () => void;
  onOpenCommitDialog: () => void;
  onManualRefresh: () => void;
  onDismissMutationError: () => void;
}

// Renders the unstaged/staged toggle bar, batch stage/commit/refresh actions, and status alerts.
export function WorkspaceChangesToolbar({
  activeSource,
  unstagedCount,
  stagedCount,
  visibleCount,
  totalChangeCount,
  writeLeaseBusy,
  mutating,
  refreshing,
  displayedMutationError,
  onSourceChange,
  onBatchStageAction,
  onOpenCommitDialog,
  onManualRefresh,
  onDismissMutationError,
}: WorkspaceChangesToolbarProps) {
  const { t } = useTranslation();
  const isStagedSource = activeSource === "staged";
  const batchDisabled = writeLeaseBusy || mutating || visibleCount === 0;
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

  return (
    <>
      <div className="flex shrink-0 items-center justify-between gap-1.5 border-b border-border-subtle px-2.5 py-2">
        <ToggleGroup
          value={[activeSource]}
          onValueChange={onSourceChange}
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
              {unstagedCount}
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
              {stagedCount}
            </span>
          </ToggleGroupItem>
        </ToggleGroup>

        <div className="flex shrink-0 items-center gap-1">
          {visibleCount > 0 && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-testid="git-batch-stage-action"
                    disabled={batchDisabled}
                    onClick={onBatchStageAction}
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
                  onClick={onOpenCommitDialog}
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
                  onClick={onManualRefresh}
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
              onClick={onDismissMutationError}
              className="shrink-0 text-destructive-surface-foreground hover:bg-surface-hover"
            >
              <X className="size-3" />
            </Button>
          </Alert>
        </div>
      )}
    </>
  );
}
