/**
 * Top source-switcher toolbar, compact Commit / Push / PR delivery actions,
 * and status/error banners for `WorkspaceChangesPane`.
 */

import type { GitDiffScope, PullRequestSnapshot } from "@pamu/contracts";
import {
  AlertCircle,
  CloudUpload,
  GitCommitHorizontal,
  GitPullRequest,
  Lock,
  Minus,
  Plus,
  RefreshCw,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  type NavigateToLinkedThreadOptions,
  PullRequestStatusPopover,
} from "@/features/pull-requests";
import { cn } from "@/lib/utils";

export interface WorkspaceChangesToolbarProps {
  activeSource: GitDiffScope;
  unstagedCount: number;
  stagedCount: number;
  visibleCount: number;
  totalChangeCount: number;
  aheadCount: number;
  hasUpstream: boolean;
  hasRemotes: boolean;
  detachedHead: boolean;
  branchPullRequest: PullRequestSnapshot | null;
  writeLeaseBusy: boolean;
  mutating: boolean;
  refreshing: boolean;
  displayedMutationError: string | null;
  onSourceChange: (nextValues: string[]) => void;
  onBatchStageAction: () => void;
  onOpenCommitDialog: () => void;
  onOpenPushDialog: () => void;
  onOpenCreatePullRequest: () => void;
  requestWorkspaceSwitch?: NavigateToLinkedThreadOptions["requestWorkspaceSwitch"];
  onManualRefresh: () => void;
  onDismissMutationError: () => void;
}

// Renders compact Push (with ahead count badge) and PR (Create PR or `#number` status popover) toolbar controls.
function ChangesDeliveryActions({
  aheadCount,
  hasUpstream,
  hasRemotes,
  detachedHead,
  branchPullRequest,
  writeLeaseBusy,
  mutating,
  onOpenPushDialog,
  onOpenCreatePullRequest,
  requestWorkspaceSwitch,
}: {
  aheadCount: number;
  hasUpstream: boolean;
  hasRemotes: boolean;
  detachedHead: boolean;
  branchPullRequest: PullRequestSnapshot | null;
  writeLeaseBusy: boolean;
  mutating: boolean;
  onOpenPushDialog: () => void;
  onOpenCreatePullRequest: () => void;
  requestWorkspaceSwitch?: NavigateToLinkedThreadOptions["requestWorkspaceSwitch"];
}) {
  const { t } = useTranslation();

  const pushDisabled =
    writeLeaseBusy ||
    mutating ||
    detachedHead ||
    !hasRemotes ||
    (hasUpstream && aheadCount === 0);
  const pushTooltip = writeLeaseBusy
    ? t("git.writeLeaseBlockedTooltip")
    : detachedHead
      ? t("git.detachedHeadRemoteActionTooltip")
      : !hasRemotes
        ? t("git.noRemoteConfiguredTooltip")
        : hasUpstream && aheadCount === 0
          ? t("git.pushUpToDateMessage")
          : t("pullRequests.pushTriggerTooltip");

  const createPrDisabled =
    writeLeaseBusy || mutating || detachedHead || !hasRemotes;
  const createPrTooltip = writeLeaseBusy
    ? t("git.writeLeaseBlockedTooltip")
    : detachedHead
      ? t("git.detachedHeadRemoteActionTooltip")
      : !hasRemotes
        ? t("git.noRemoteConfiguredTooltip")
        : t("git.createPullRequestAction");

  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="git-changes-push-trigger"
              disabled={pushDisabled}
              onClick={onOpenPushDialog}
              className="gap-1"
            />
          }
        >
          <CloudUpload />
          <span>{t("pullRequests.pushTriggerShort")}</span>
          {aheadCount > 0 && (
            <span
              data-testid="git-changes-push-ahead-badge"
              className="font-mono text-ui-xs tabular-nums text-muted-foreground"
            >
              {t("git.composerPillAheadBadge", { count: aheadCount })}
            </span>
          )}
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <span className="text-ui-sm">{pushTooltip}</span>
        </TooltipContent>
      </Tooltip>

      {branchPullRequest ? (
        <PullRequestStatusPopover
          pullRequest={branchPullRequest}
          requestWorkspaceSwitch={requestWorkspaceSwitch}
        />
      ) : (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="git-changes-create-pr-trigger"
                disabled={createPrDisabled}
                onClick={onOpenCreatePullRequest}
              />
            }
          >
            <GitPullRequest />
            <span>{t("pullRequests.createTriggerShort")}</span>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span className="text-ui-sm">{createPrTooltip}</span>
          </TooltipContent>
        </Tooltip>
      )}
    </>
  );
}

// Renders the unstaged/staged toggle bar, batch stage/commit/push/PR/refresh actions, and status alerts.
export function WorkspaceChangesToolbar({
  activeSource,
  unstagedCount,
  stagedCount,
  visibleCount,
  totalChangeCount,
  aheadCount,
  hasUpstream,
  hasRemotes,
  detachedHead,
  branchPullRequest,
  writeLeaseBusy,
  mutating,
  refreshing,
  displayedMutationError,
  onSourceChange,
  onBatchStageAction,
  onOpenCommitDialog,
  onOpenPushDialog,
  onOpenCreatePullRequest,
  requestWorkspaceSwitch,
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
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border-subtle px-2.5 py-2">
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

        <div className="flex shrink-0 flex-wrap items-center gap-1">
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
                  />
                }
              >
                {isStagedSource ? <Minus /> : <Plus />}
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
                />
              }
            >
              <GitCommitHorizontal />
              <span>{t("git.commitActionShort")}</span>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <span className="text-ui-sm">{commitTooltip}</span>
            </TooltipContent>
          </Tooltip>

          <ChangesDeliveryActions
            aheadCount={aheadCount}
            hasUpstream={hasUpstream}
            hasRemotes={hasRemotes}
            detachedHead={detachedHead}
            branchPullRequest={branchPullRequest}
            writeLeaseBusy={writeLeaseBusy}
            mutating={mutating}
            onOpenPushDialog={onOpenPushDialog}
            onOpenCreatePullRequest={onOpenCreatePullRequest}
            requestWorkspaceSwitch={requestWorkspaceSwitch}
          />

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
                  className="shrink-0 text-muted-foreground"
                />
              }
            >
              <RefreshCw className={cn(refreshing && "animate-spin")} />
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
          <StatusAlert
            tone="warning"
            icon={<Lock />}
            title={t("git.writeLeaseBusyTitle")}
            description={t("git.writeLeaseBlockedDescription")}
          />
        </div>
      )}

      {displayedMutationError && !writeLeaseBusy && (
        <div
          data-testid="git-mutation-error-banner"
          className="shrink-0 border-b border-border-subtle px-2.5 py-2"
        >
          <StatusAlert
            tone="destructive"
            density="compact"
            icon={<AlertCircle />}
            description={displayedMutationError}
            action={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("errors.dismiss")}
                onClick={onDismissMutationError}
                className="text-destructive-surface-foreground"
              >
                <X />
              </Button>
            }
          />
        </div>
      )}
    </>
  );
}
