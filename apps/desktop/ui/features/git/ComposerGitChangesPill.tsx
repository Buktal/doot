/**
 * ZCode-style composer-dock Git changes summary pill and popover (`zcode-thread-changes-popover-dark.png`).
 * Automatically hidden for non-Git directories and unavailable `git` CLI; clicking opens a quick file list
 * jumping directly into the Changes side pane diff, an inline local branch switcher, and the Commit dialog.
 */
import {
  ChevronRight,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useShellStore } from "@/features/shell/shellStore";
import { WorkspaceFileIcon } from "@/features/workspace-pane/files/WorkspaceFileIcon";
import { cn } from "@/lib/utils";
import { GitBranchListPanel } from "./GitBranchListPanel";
import { splitChangePath } from "./gitModel";
import {
  buildCombinedChangedFiles,
  isGitWorkflowAvailable,
  resolveGitBranchLabel,
} from "./gitWorkflowModel";
import { gitWorkflowStore, useGitWorkflowStore } from "./gitWorkflowStore";
import { useWorkspaceGitStore, workspaceGitStore } from "./workspaceGitStore";

type PillPopoverView = "summary" | "branches";

export interface ComposerGitChangesPillProps {
  writeLeaseBusy: boolean;
}

// Renders the compact composer-dock changes summary pill and its ZCode-style popover.
export function ComposerGitChangesPill({
  writeLeaseBusy,
}: ComposerGitChangesPillProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<PillPopoverView>("summary");

  const status = useWorkspaceGitStore((state) => state.status);
  const createBranchOpen = useGitWorkflowStore(
    (state) => state.createBranchOpen,
  );
  const switchAssistStep = useGitWorkflowStore(
    (state) => state.switchAssistStep,
  );
  const commitDialogOpen = useGitWorkflowStore(
    (state) => state.commitDialogOpen,
  );

  const visible = isGitWorkflowAvailable(status);
  const combinedFiles = useMemo(
    () => buildCombinedChangedFiles(status),
    [status],
  );
  const headInfo = useMemo(
    () => resolveGitBranchLabel(status?.summary ?? null),
    [status?.summary],
  );

  // Resets the popover view back to the summary panel whenever it closes.
  useEffect(() => {
    if (!open) {
      setView("summary");
    }
  }, [open]);

  // Closes the popover whenever a host-mounted Git workflow dialog opens.
  useEffect(() => {
    if (createBranchOpen || switchAssistStep !== null || commitDialogOpen) {
      setOpen(false);
    }
  }, [commitDialogOpen, createBranchOpen, switchAssistStep]);

  if (!visible) {
    return null;
  }

  const fileCount = combinedFiles.length;
  const totalAdditions = status?.summary.totalAdditions ?? 0;
  const totalDeletions = status?.summary.totalDeletions ?? 0;
  const isDirty = fileCount > 0;
  const branchDisplay = headInfo.isDetached
    ? t("git.detachedHeadLabel", { shortOid: headInfo.shortOid ?? "" })
    : headInfo.label || t("git.branchFallbackLabel");
  const commitDisabled = !isDirty || writeLeaseBusy;
  const commitDisabledTooltip = writeLeaseBusy
    ? t("git.writeLeaseBlockedTooltip")
    : t("git.composerPillCommitCleanTooltip");

  // Opens the right side pane on the Changes tab and selects the clicked file's diff.
  const handleOpenFileDiff = (
    path: string,
    preferredScope: "unstaged" | "staged",
  ) => {
    setOpen(false);
    void workspaceGitStore.getState().openChangeInPane(path, preferredScope);
  };

  // Opens the right side pane on the Changes tab without overriding the active selection.
  const handleViewAllChanges = () => {
    setOpen(false);
    useShellStore.getState().openSidePaneTab("changes");
  };

  // Switches the popover to the searchable local branch picker view and fetches fresh branches.
  const handleOpenBranchView = () => {
    setView("branches");
    void gitWorkflowStore.getState().loadBranches({ force: true });
  };

  // Closes the popover and opens the host-mounted local Commit dialog.
  const handleOpenCommitDialog = () => {
    if (commitDisabled) return;
    setOpen(false);
    gitWorkflowStore.getState().openCommitDialog();
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-testid="composer-git-changes-pill"
            aria-label={
              isDirty
                ? t("git.composerPillDirtyAria", {
                    count: fileCount,
                    additions: totalAdditions,
                    deletions: totalDeletions,
                  })
                : t("git.composerPillCleanAria", { branch: branchDisplay })
            }
            className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-full border border-border bg-panel px-2.5 text-ui-control text-foreground transition-colors hover:border-border-hover hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        }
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
          </>
        ) : (
          <>
            <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="max-w-36 truncate font-mono text-ui-sm text-muted-foreground">
              {branchDisplay}
            </span>
          </>
        )}
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="center"
        sideOffset={8}
        data-testid="composer-git-changes-popover"
        className="w-80 max-w-[calc(100vw-2rem)] gap-0 rounded-xl border border-border bg-popover p-0 text-ui-control text-popover-foreground shadow-composer-soft ring-0"
      >
        {view === "branches" ? (
          <GitBranchListPanel
            writeLeaseBusy={writeLeaseBusy}
            onBack={() => setView("summary")}
            onSelectComplete={() => setOpen(false)}
          />
        ) : (
          <div className="flex flex-col p-1">
            {/* Quick changed files list */}
            {isDirty ? (
              <div className="flex max-h-52 flex-col gap-0.5 overflow-y-auto">
                {combinedFiles.map((entry) => {
                  const displayPath = entry.workspaceRelativePath ?? entry.path;
                  const { fileName, parentDir } = splitChangePath(displayPath);
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      data-testid={`composer-git-file-${entry.path}`}
                      onClick={() =>
                        handleOpenFileDiff(entry.path, entry.preferredScope)
                      }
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
                            <span className="text-git-added">
                              +{entry.additions}
                            </span>
                            <span className="text-git-deleted">
                              -{entry.deletions}
                            </span>
                          </>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="px-2.5 py-2 text-ui-sm text-muted-foreground">
                {t("git.cleanTreeTitle")}
              </div>
            )}

            <Separator className="my-1 bg-border-subtle" />

            {/* Action 1: View all changes in side pane */}
            <button
              type="button"
              data-testid="composer-git-view-all-changes"
              onClick={handleViewAllChanges}
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-control text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="flex min-w-0 items-center gap-2">
                <FileDiff className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{t("git.viewAllChanges")}</span>
              </span>
              <span className="shrink-0 font-mono text-ui-xs tabular-nums text-muted-foreground">
                {fileCount}
              </span>
            </button>

            {/* Action 2: Switch local branch */}
            <button
              type="button"
              data-testid="composer-git-open-branches"
              onClick={handleOpenBranchView}
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-control text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="flex min-w-0 items-center gap-2">
                <GitBranch className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate font-mono">{branchDisplay}</span>
              </span>
              <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground" />
            </button>

            {/* Action 3: Commit local changes */}
            {commitDisabled ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="block w-full">
                      <button
                        type="button"
                        disabled
                        data-testid="composer-git-commit-action"
                        className={cn(
                          "flex w-full cursor-not-allowed items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-control text-subtle-foreground",
                        )}
                      >
                        <GitCommitHorizontal className="size-4 shrink-0" />
                        <span className="truncate">
                          {t("git.commitChangesAction")}
                        </span>
                      </button>
                    </span>
                  }
                />
                <TooltipContent side="right">
                  <span className="text-ui-sm">{commitDisabledTooltip}</span>
                </TooltipContent>
              </Tooltip>
            ) : (
              <button
                type="button"
                data-testid="composer-git-commit-action"
                onClick={handleOpenCommitDialog}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-ui-control text-foreground transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <GitCommitHorizontal className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate">{t("git.commitChangesAction")}</span>
              </button>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
