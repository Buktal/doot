/**
 * Searchable local branch switcher popover trigger mounted in `TitleBar` and `HomeHeaderControls`.
 * Automatically hides when the active workspace is not an available Git repository or when `git` is unavailable.
 */
import { ChevronDown, GitBranch } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { GitBranchListPanel } from "./GitBranchListPanel";
import {
  countUniqueChangedFiles,
  isGitWorkflowAvailable,
  resolveGitBranchLabel,
} from "./gitWorkflowModel";
import { gitWorkflowStore, useGitWorkflowStore } from "./gitWorkflowStore";
import { useWorkspaceGitStore } from "./workspaceGitStore";

export interface GitBranchSwitcherProps {
  writeLeaseBusy: boolean;
  variant?: "titlebar" | "home";
  className?: string;
}

// Renders a compact branch switcher trigger and searchable local branch popover for an active Git workspace.
export function GitBranchSwitcher({
  writeLeaseBusy,
  variant = "titlebar",
  className,
}: GitBranchSwitcherProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  const status = useWorkspaceGitStore((state) => state.status);
  const mutationPending = useGitWorkflowStore((state) => state.mutationPending);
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
  const headInfo = useMemo(
    () => resolveGitBranchLabel(status?.summary ?? null),
    [status?.summary],
  );
  const dirtyCount = useMemo(() => countUniqueChangedFiles(status), [status]);

  // Refreshes local branches whenever the switcher popover opens so branch metadata stays fresh.
  useEffect(() => {
    if (!open || !visible) return;
    void gitWorkflowStore.getState().loadBranches({ force: true });
  }, [open, visible]);

  // Closes the trigger popover whenever a host-mounted Git workflow dialog opens.
  useEffect(() => {
    if (createBranchOpen || switchAssistStep !== null || commitDialogOpen) {
      setOpen(false);
    }
  }, [commitDialogOpen, createBranchOpen, switchAssistStep]);

  if (!visible) {
    return null;
  }

  const displayLabel = headInfo.isDetached
    ? t("git.detachedHeadLabel", { shortOid: headInfo.shortOid ?? "" })
    : headInfo.label || t("git.branchFallbackLabel");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-testid={`git-branch-switcher-${variant}`}
            disabled={mutationPending}
            title={displayLabel}
            aria-label={t("git.branchSwitcherAria", { branch: displayLabel })}
            className={cn(
              "inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60",
              variant === "titlebar"
                ? "h-6 max-w-44 border border-border-subtle bg-surface px-2 text-ui-xs text-muted-foreground hover:border-border-hover hover:bg-surface-hover hover:text-foreground"
                : "h-7 max-w-48 px-2 text-ui-control text-muted-foreground hover:bg-surface-hover hover:text-foreground",
              className,
            )}
          />
        }
      >
        <GitBranch className="size-3 shrink-0 text-subtle-foreground" />
        <span className="min-w-0 truncate font-mono">{displayLabel}</span>
        {dirtyCount > 0 && (
          <span
            data-testid={`git-branch-dirty-count-${variant}`}
            className="inline-flex shrink-0 items-center gap-1 font-mono text-ui-xs tabular-nums text-git-modified"
          >
            <span className="size-1.5 rounded-full bg-git-modified" />
            <span>{dirtyCount}</span>
          </span>
        )}
        {mutationPending ? (
          <Spinner className="size-3 shrink-0" />
        ) : (
          <ChevronDown className="size-3 shrink-0 text-subtle-foreground" />
        )}
      </PopoverTrigger>

      <PopoverContent
        side="bottom"
        align={variant === "titlebar" ? "end" : "start"}
        sideOffset={6}
        data-testid="git-branch-switcher-popover"
        className="w-76 max-w-[calc(100vw-2rem)] gap-0 rounded-xl border border-border bg-popover p-0 text-ui-control text-popover-foreground shadow-composer-soft ring-0"
      >
        <GitBranchListPanel
          writeLeaseBusy={writeLeaseBusy}
          onSelectComplete={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}
