/**
 * ZCode-style composer-dock Git changes and remote delivery summary pill (`zcode-thread-changes-popover-dark.png`).
 * Visible whenever the active Git execution root has uncommitted changes, outgoing unpushed commits (`aheadCount > 0`),
 * or a linked open/draft Pull Request. Clicking opens quick file diffs, inline local branch switching,
 * and context-aware Commit, Push/Publish, and Create/View PR actions with clear disabled tooltips.
 */
import type { GitStatusSnapshot, PullRequestSnapshot } from "@pamu/contracts";
import {
  ChevronRight,
  CloudUpload,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
} from "lucide-react";
import {
  type ComponentProps,
  type ReactNode,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { AppPopoverContent } from "@/components/Overlays";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useLayoutStore } from "@/state";
import { GitBranchListPanel } from "./GitBranchListPanel";
import { splitChangePath } from "./gitModel";
import {
  dispatchOpenPullRequestDialog,
  isOpenPullRequest,
  shouldShowComposerGitPill,
} from "./workflow/gitPushModel";
import {
  buildCombinedChangedFiles,
  type CombinedGitChangeEntry,
  resolveGitBranchLabel,
} from "./workflow/gitWorkflowModel";
import {
  gitWorkflowStore,
  useGitWorkflowStore,
} from "./workflow/gitWorkflowStore";
import { useWorkspaceGitStore, workspaceGitStore } from "./workspaceGitStore";
import { useWriteLeaseBusy } from "./writeLeaseStore";

type PillPopoverView = "summary" | "branches";

export interface ComposerGitChangesPopoverBodyProps {
  status: GitStatusSnapshot;
  activeBranchPullRequest: PullRequestSnapshot | null;
  writeLeaseBusy: boolean;
  onOpenFileDiff: (path: string, preferredScope: "unstaged" | "staged") => void;
  onViewAllChanges: () => void;
  onOpenBranchView: () => void;
  onOpenCommitDialog: () => void;
  onOpenPushDialog: () => void;
  onOpenPullRequest: () => void;
}

// Renders one popover action row, wrapping disabled actions with a descriptive tooltip when provided.
function ComposerGitActionRow({
  testId,
  icon,
  label,
  trailing,
  disabled = false,
  disabledTooltip,
  onClick,
}: {
  testId: string;
  icon: ReactNode;
  label: string;
  trailing?: ReactNode;
  disabled?: boolean;
  disabledTooltip?: string | null;
  onClick: () => void;
}) {
  if (disabled) {
    const disabledButton = (
      <button
        type="button"
        disabled
        data-testid={testId}
        className={cn(
          "flex w-full cursor-not-allowed items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-control text-subtle-foreground",
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 [&_svg]:size-4">{icon}</span>
          <span className="truncate">{label}</span>
        </span>
        {trailing}
      </button>
    );
    if (!disabledTooltip) return disabledButton;
    return (
      <Tooltip>
        <TooltipTrigger
          render={<span className="block w-full">{disabledButton}</span>}
        />
        <TooltipContent side="right">
          <span className="text-ui-sm">{disabledTooltip}</span>
        </TooltipContent>
      </Tooltip>
    );
  }

  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-control text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 text-muted-foreground [&_svg]:size-4">
          {icon}
        </span>
        <span className="truncate">{label}</span>
      </span>
      {trailing}
    </button>
  );
}

// Renders the top popover summary: changed files when dirty, outgoing commits when clean-ahead, or open PR info.
function ComposerGitFilesSummary({
  combinedFiles,
  aheadCount,
  openPr,
  onOpenFileDiff,
}: {
  combinedFiles: readonly CombinedGitChangeEntry[];
  aheadCount: number;
  openPr: PullRequestSnapshot | null;
  onOpenFileDiff: (path: string, preferredScope: "unstaged" | "staged") => void;
}) {
  const { t } = useTranslation();

  if (combinedFiles.length > 0) {
    return (
      <div className="flex max-h-52 flex-col gap-0.5 overflow-y-auto">
        {combinedFiles.map((entry) => {
          const displayPath = entry.workspaceRelativePath ?? entry.path;
          const { fileName, parentDir } = splitChangePath(displayPath);
          return (
            <button
              key={entry.path}
              type="button"
              data-testid={`composer-git-file-${entry.path}`}
              onClick={() => onOpenFileDiff(entry.path, entry.preferredScope)}
              className="flex w-full min-w-0 cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <WorkspaceFileIcon
                  name={fileName}
                  kind="file"
                  className="size-4 shrink-0"
                />
                <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                  <span className="truncate text-ui-control font-medium text-foreground">
                    {fileName}
                  </span>
                  {parentDir && (
                    <span className="min-w-0 truncate text-ui-xs text-muted-foreground">
                      {parentDir}
                    </span>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5 font-mono text-ui-xs tabular-nums">
                {entry.isBinary ? (
                  <span className="text-subtle-foreground">
                    {t("git.binaryShort")}
                  </span>
                ) : (
                  <>
                    <span className="text-git-added">+{entry.additions}</span>
                    <span className="text-git-deleted">-{entry.deletions}</span>
                  </>
                )}
              </div>
            </button>
          );
        })}
      </div>
    );
  }

  if (aheadCount > 0) {
    return (
      <div
        data-testid="composer-git-ahead-summary"
        className="flex items-center gap-2 px-2.5 py-2 text-ui-sm text-muted-foreground"
      >
        <CloudUpload className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate">
          {t("git.composerPillAheadSummary", { count: aheadCount })}
        </span>
      </div>
    );
  }

  if (openPr) {
    return (
      <div
        data-testid="composer-git-pr-summary"
        className="flex items-center gap-2 px-2.5 py-2 text-ui-sm text-muted-foreground"
      >
        <GitPullRequest className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate">
          {t("git.composerPillPrBadge", { number: openPr.number })} ·{" "}
          {openPr.title}
        </span>
      </div>
    );
  }

  return (
    <div className="px-2.5 py-2 text-ui-sm text-muted-foreground">
      {t("git.cleanTreeTitle")}
    </div>
  );
}

// Derives disabled states and localized tooltip keys for Commit, Push, and PR popover actions.
function derivePopoverActionGuards(params: {
  isDirty: boolean;
  aheadCount: number;
  hasUpstream: boolean;
  hasRemotes: boolean;
  isDetached: boolean;
  hasOpenPr: boolean;
  writeLeaseBusy: boolean;
}): {
  commitDisabled: boolean;
  commitTooltipKey:
    | "git.writeLeaseBlockedTooltip"
    | "git.composerPillCommitCleanTooltip";
  pushDisabled: boolean;
  pushTooltipKey:
    | "git.writeLeaseBlockedTooltip"
    | "git.detachedHeadRemoteActionTooltip"
    | "git.noRemoteConfiguredTooltip"
    | "git.pushUpToDateMessage"
    | null;
  prDisabled: boolean;
  prTooltipKey:
    | "git.detachedHeadRemoteActionTooltip"
    | "git.noRemoteConfiguredTooltip"
    | "git.writeLeaseBlockedTooltip"
    | null;
} {
  const {
    isDirty,
    aheadCount,
    hasUpstream,
    hasRemotes,
    isDetached,
    hasOpenPr,
    writeLeaseBusy,
  } = params;
  return {
    commitDisabled: !isDirty || writeLeaseBusy,
    commitTooltipKey: writeLeaseBusy
      ? "git.writeLeaseBlockedTooltip"
      : "git.composerPillCommitCleanTooltip",
    pushDisabled:
      writeLeaseBusy ||
      isDetached ||
      !hasRemotes ||
      (hasUpstream && aheadCount === 0),
    pushTooltipKey: writeLeaseBusy
      ? "git.writeLeaseBlockedTooltip"
      : isDetached
        ? "git.detachedHeadRemoteActionTooltip"
        : !hasRemotes
          ? "git.noRemoteConfiguredTooltip"
          : hasUpstream && aheadCount === 0
            ? "git.pushUpToDateMessage"
            : null,
    prDisabled: isDetached || !hasRemotes || (writeLeaseBusy && !hasOpenPr),
    prTooltipKey: isDetached
      ? "git.detachedHeadRemoteActionTooltip"
      : !hasRemotes
        ? "git.noRemoteConfiguredTooltip"
        : writeLeaseBusy && !hasOpenPr
          ? "git.writeLeaseBlockedTooltip"
          : null,
  };
}

// Pure popover body shared between `ComposerGitChangesPill` and static-markup tests.
export function ComposerGitChangesPopoverBody({
  status,
  activeBranchPullRequest,
  writeLeaseBusy,
  onOpenFileDiff,
  onViewAllChanges,
  onOpenBranchView,
  onOpenCommitDialog,
  onOpenPushDialog,
  onOpenPullRequest,
}: ComposerGitChangesPopoverBodyProps) {
  const { t } = useTranslation();
  const combinedFiles = useMemo(
    () => buildCombinedChangedFiles(status),
    [status],
  );
  const headInfo = useMemo(
    () => resolveGitBranchLabel(status.summary),
    [status.summary],
  );

  const fileCount = combinedFiles.length;
  const isDirty = fileCount > 0;
  const aheadCount = status.summary.aheadCount;
  const hasUpstream = Boolean(status.summary.upstreamBranch);
  const openPr = isOpenPullRequest(activeBranchPullRequest)
    ? activeBranchPullRequest
    : null;
  const branchDisplay = headInfo.isDetached
    ? t("git.detachedHeadLabel", { shortOid: headInfo.shortOid ?? "" })
    : headInfo.label || t("git.branchFallbackLabel");

  const guards = derivePopoverActionGuards({
    isDirty,
    aheadCount,
    hasUpstream,
    hasRemotes: status.summary.remotes.length > 0,
    isDetached: headInfo.isDetached,
    hasOpenPr: openPr !== null,
    writeLeaseBusy,
  });

  return (
    <div className="flex flex-col p-1">
      <ComposerGitFilesSummary
        combinedFiles={combinedFiles}
        aheadCount={aheadCount}
        openPr={openPr}
        onOpenFileDiff={onOpenFileDiff}
      />

      <Separator className="my-1 bg-border-subtle" />

      <ComposerGitActionRow
        testId="composer-git-view-all-changes"
        icon={<FileDiff />}
        label={t("git.viewAllChanges")}
        trailing={
          <span className="shrink-0 font-mono text-ui-xs tabular-nums text-muted-foreground">
            {fileCount}
          </span>
        }
        onClick={onViewAllChanges}
      />

      <ComposerGitActionRow
        testId="composer-git-open-branches"
        icon={<GitBranch />}
        label={branchDisplay}
        trailing={
          <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground" />
        }
        onClick={onOpenBranchView}
      />

      {isDirty && (
        <ComposerGitActionRow
          testId="composer-git-commit-action"
          icon={<GitCommitHorizontal />}
          label={t("git.commitChangesAction")}
          disabled={guards.commitDisabled}
          disabledTooltip={t(guards.commitTooltipKey)}
          onClick={onOpenCommitDialog}
        />
      )}

      <ComposerGitActionRow
        testId="composer-git-push-action"
        icon={<CloudUpload />}
        label={
          hasUpstream ? t("git.pushBranchAction") : t("git.publishBranchAction")
        }
        trailing={
          aheadCount > 0 ? (
            <span className="shrink-0 font-mono text-ui-xs tabular-nums text-muted-foreground">
              {t("git.composerPillAheadBadge", { count: aheadCount })}
            </span>
          ) : null
        }
        disabled={guards.pushDisabled}
        disabledTooltip={
          guards.pushTooltipKey ? t(guards.pushTooltipKey) : null
        }
        onClick={onOpenPushDialog}
      />

      <ComposerGitActionRow
        testId="composer-git-pr-action"
        icon={<GitPullRequest />}
        label={
          openPr
            ? t("git.viewPullRequestAction", { number: openPr.number })
            : t("git.createPullRequestAction")
        }
        disabled={guards.prDisabled}
        disabledTooltip={guards.prTooltipKey ? t(guards.prTooltipKey) : null}
        onClick={onOpenPullRequest}
      />
    </div>
  );
}

export interface ComposerGitChangesPillTriggerProps {
  status: GitStatusSnapshot | null;
  activeBranchPullRequest: PullRequestSnapshot | null;
}

// Pure composer-dock trigger button content returning null when hidden (non-Git or clean with 0 ahead & no open PR).
export function ComposerGitChangesPillTrigger({
  status,
  activeBranchPullRequest,
  ...buttonProps
}: ComposerGitChangesPillTriggerProps &
  Omit<ComponentProps<"button">, "children">) {
  const { t } = useTranslation();
  const visible = shouldShowComposerGitPill(status, activeBranchPullRequest);
  const combinedFiles = useMemo(
    () => buildCombinedChangedFiles(status),
    [status],
  );
  const headInfo = useMemo(
    () => resolveGitBranchLabel(status?.summary ?? null),
    [status?.summary],
  );

  if (!visible || !status) {
    return null;
  }

  const fileCount = combinedFiles.length;
  const totalAdditions = status.summary.totalAdditions;
  const totalDeletions = status.summary.totalDeletions;
  const aheadCount = status.summary.aheadCount;
  const isDirty = fileCount > 0;
  const openPr = isOpenPullRequest(activeBranchPullRequest)
    ? activeBranchPullRequest
    : null;
  const branchDisplay = headInfo.isDetached
    ? t("git.detachedHeadLabel", { shortOid: headInfo.shortOid ?? "" })
    : headInfo.label || t("git.branchFallbackLabel");

  const ariaLabel = isDirty
    ? t("git.composerPillDirtyAria", {
        count: fileCount,
        additions: totalAdditions,
        deletions: totalDeletions,
      })
    : aheadCount > 0
      ? t("git.composerPillAheadAria", {
          branch: branchDisplay,
          count: aheadCount,
        })
      : openPr
        ? t("git.composerPillPrAria", {
            branch: branchDisplay,
            number: openPr.number,
          })
        : t("git.composerPillCleanAria", { branch: branchDisplay });

  return (
    <button
      type="button"
      data-testid="composer-git-changes-pill"
      aria-label={ariaLabel}
      className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border border-border bg-panel px-2.5 text-ui-control text-foreground transition-colors hover:border-border-hover hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      {...buttonProps}
    >
      {isDirty ? (
        <>
          <FileDiff className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="font-medium">
            {t("git.composerPillChangedFiles", { count: fileCount })}
          </span>
          <span className="inline-flex items-center gap-1 font-mono text-ui-xs tabular-nums">
            <span className="text-git-added">+{totalAdditions}</span>
            <span className="text-git-deleted">-{totalDeletions}</span>
          </span>
          {aheadCount > 0 && (
            <span className="font-mono text-ui-xs tabular-nums text-muted-foreground">
              {t("git.composerPillAheadBadge", { count: aheadCount })}
            </span>
          )}
          {openPr && (
            <span className="font-mono text-ui-xs tabular-nums text-muted-foreground">
              {t("git.composerPillPrBadge", { number: openPr.number })}
            </span>
          )}
        </>
      ) : aheadCount > 0 ? (
        <>
          <CloudUpload className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="font-medium">
            {t("git.composerPillCommitsToPush", { count: aheadCount })}
          </span>
          {openPr && (
            <span className="font-mono text-ui-xs tabular-nums text-muted-foreground">
              {t("git.composerPillPrBadge", { number: openPr.number })}
            </span>
          )}
        </>
      ) : openPr ? (
        <>
          <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="font-mono text-ui-sm font-medium">
            {t("git.composerPillPrBadge", { number: openPr.number })}
          </span>
          <span className="max-w-32 truncate font-mono text-ui-xs text-muted-foreground">
            {branchDisplay}
          </span>
        </>
      ) : null}
    </button>
  );
}

// Renders the compact composer-dock changes & delivery summary pill and its ZCode-style popover.
export function ComposerGitChangesPill() {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<PillPopoverView>("summary");

  const status = useWorkspaceGitStore((state) => state.status);
  const workspaceId = useWorkspaceGitStore((state) => state.workspaceId);
  const worktreePath = useWorkspaceGitStore((state) => state.worktreePath);
  const writeLeaseBusy = useWriteLeaseBusy();
  const createBranchOpen = useGitWorkflowStore(
    (state) => state.createBranchOpen,
  );
  const switchAssistStep = useGitWorkflowStore(
    (state) => state.switchAssistStep,
  );
  const commitDialogOpen = useGitWorkflowStore(
    (state) => state.commitDialogOpen,
  );
  const pushDialogOpen = useGitWorkflowStore((state) => state.pushDialogOpen);
  const activeBranchPullRequest = useGitWorkflowStore(
    (state) => state.activeBranchPullRequest,
  );

  const visible = shouldShowComposerGitPill(status, activeBranchPullRequest);

  // Resets the popover view back to the summary panel whenever it closes.
  useEffect(() => {
    if (!open) {
      setView("summary");
    }
  }, [open]);

  // Closes the popover whenever a host-mounted Git workflow dialog opens.
  useEffect(() => {
    if (
      createBranchOpen ||
      switchAssistStep !== null ||
      commitDialogOpen ||
      pushDialogOpen
    ) {
      setOpen(false);
    }
  }, [commitDialogOpen, createBranchOpen, pushDialogOpen, switchAssistStep]);

  if (!visible || !status) {
    return null;
  }

  // Opens the right side pane on the Changes tab and selects the clicked file's diff.
  const handleOpenFileDiff = (
    path: string,
    preferredScope: "unstaged" | "staged",
  ) => {
    setOpen(false);
    useLayoutStore.getState().openSidePaneTab("changes");
    void workspaceGitStore.getState().selectChange(path, preferredScope);
  };

  // Opens the right side pane on the Changes tab without overriding the active selection.
  const handleViewAllChanges = () => {
    setOpen(false);
    useLayoutStore.getState().openSidePaneTab("changes");
  };

  // Switches the popover to the searchable local branch picker view and fetches fresh branches.
  const handleOpenBranchView = () => {
    setView("branches");
    void gitWorkflowStore.getState().loadBranches({ force: true });
  };

  // Closes the popover and opens the host-mounted local Commit dialog.
  const handleOpenCommitDialog = () => {
    setOpen(false);
    gitWorkflowStore.getState().openCommitDialog();
  };

  // Closes the popover and opens the host-mounted Push verification dialog.
  const handleOpenPushDialog = () => {
    setOpen(false);
    void gitWorkflowStore.getState().openPushDialog();
  };

  // Closes the popover and dispatches the decoupled PR dialog / status popover open event.
  const handleOpenPullRequest = () => {
    setOpen(false);
    dispatchOpenPullRequestDialog({
      workspaceId,
      worktreePath,
      branchName: status.summary.currentBranch,
      preferStatusPopover: isOpenPullRequest(activeBranchPullRequest),
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <ComposerGitChangesPillTrigger
            status={status}
            activeBranchPullRequest={activeBranchPullRequest}
          />
        }
      />

      <AppPopoverContent
        side="top"
        align="center"
        sideOffset={8}
        data-testid="composer-git-changes-popover"
        className="w-80 max-w-[calc(100vw-2rem)] gap-0 p-0 shadow-composer-soft"
      >
        {view === "branches" ? (
          <GitBranchListPanel
            onBack={() => setView("summary")}
            onSelectComplete={() => setOpen(false)}
          />
        ) : (
          <ComposerGitChangesPopoverBody
            status={status}
            activeBranchPullRequest={activeBranchPullRequest}
            writeLeaseBusy={writeLeaseBusy}
            onOpenFileDiff={handleOpenFileDiff}
            onViewAllChanges={handleViewAllChanges}
            onOpenBranchView={handleOpenBranchView}
            onOpenCommitDialog={handleOpenCommitDialog}
            onOpenPushDialog={handleOpenPushDialog}
            onOpenPullRequest={handleOpenPullRequest}
          />
        )}
      </AppPopoverContent>
    </Popover>
  );
}
