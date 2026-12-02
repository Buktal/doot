/**
 * ZCode-aligned Home composer top-bar Worktree controls:
 * - `HomeWorktreeToggle`: h-7 right-aligned checkbox pill visible only on available local Git repos.
 * - `HomeWorktreePicker`: in-place replacement for `GitBranchSwitcher` when Worktree mode is active,
 *   switching cleanly between New Worktree (HEAD/local/remote start ref + optional custom branch)
 *   and Reuse Existing managed Worktree without shifting top-bar geometry.
 */

import type {
  ManagedWorktreeInfo,
  WorktreeStartRefsResult,
} from "@pamu/contracts";
import { Check, ChevronDown, FolderGit2, GitBranch, Plus } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { listManagedWorktrees, listWorktreeStartRefs } from "@/agent/client";
import { Button } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import {
  filterReusableWorktrees,
  formatWorktreeDisplayLabel,
  type HomeWorktreeSelection,
  MAX_WORKTREE_BRANCH_NAME_CHARS,
  validateWorktreeCustomBranchName,
} from "./worktreeCreationModel";

const MAX_LISTED_REFS = 30;

export interface HomeWorktreeToggleProps {
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
  className?: string;
}

// Renders the h-7 right-aligned Worktree toggle pill matching ZCode's home composer header.
export function HomeWorktreeToggle({
  checked,
  disabled = false,
  onCheckedChange,
  className,
}: HomeWorktreeToggleProps) {
  const { t } = useTranslation();
  return (
    <label
      htmlFor="home-worktree-toggle-checkbox"
      title={t("worktreeFlow.toggleTooltip")}
      className={cn(
        "inline-flex h-7 shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-md px-2 text-ui-control text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground",
        checked && "text-foreground",
        disabled && "cursor-not-allowed opacity-50 hover:bg-transparent",
        className,
      )}
    >
      <Checkbox
        id="home-worktree-toggle-checkbox"
        data-testid="home-worktree-toggle"
        checked={checked}
        disabled={disabled}
        onCheckedChange={(value) => onCheckedChange(Boolean(value))}
      />
      <span>{t("worktreeFlow.toggleLabel")}</span>
    </label>
  );
}

export interface HomeWorktreePickerPanelProps {
  selection: Extract<HomeWorktreeSelection, { enabled: true }>;
  currentBranchLabel: string;
  startRefs: WorktreeStartRefsResult | null;
  reusableWorktrees: readonly ManagedWorktreeInfo[];
  loading: boolean;
  onChangeSelection: (
    next: Extract<HomeWorktreeSelection, { enabled: true }>,
  ) => void;
  onClose: () => void;
}

// Renders the popover body allowing users to configure New Worktree or select an existing managed Worktree.
export function HomeWorktreePickerPanel({
  selection,
  currentBranchLabel,
  startRefs,
  reusableWorktrees,
  loading,
  onChangeSelection,
  onClose,
}: HomeWorktreePickerPanelProps) {
  const { t } = useTranslation();

  const headRefLabel = startRefs?.head
    ? (startRefs.head.branch ??
      t("worktreeFlow.detachedHeadRef", { oid: startRefs.head.shortOid }))
    : currentBranchLabel;

  const branchValidation =
    selection.mode === "new"
      ? validateWorktreeCustomBranchName(selection.branchName)
      : { ok: true as const, branchName: null };

  const branchErrorText = !branchValidation.ok
    ? branchValidation.reason === "reserved"
      ? t("worktreeFlow.customBranchReserved")
      : branchValidation.reason === "too_long"
        ? t("worktreeFlow.customBranchTooLong")
        : t("worktreeFlow.customBranchInvalidChars")
    : null;

  return (
    <div className="flex flex-col">
      <div className="grid grid-cols-2 gap-1 border-b border-border-subtle p-1.5">
        <button
          type="button"
          data-testid="worktree-mode-new"
          aria-pressed={selection.mode === "new"}
          onClick={() => {
            if (selection.mode !== "new") {
              onChangeSelection({
                enabled: true,
                mode: "new",
                startRef: null,
                branchName: "",
              });
            }
          }}
          className={cn(
            "flex h-7 cursor-pointer items-center justify-center rounded-md px-2 text-ui-xs font-medium transition-colors",
            selection.mode === "new"
              ? "bg-selected text-foreground"
              : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
          )}
        >
          {t("worktreeFlow.modeNew")}
        </button>

        <button
          type="button"
          data-testid="worktree-mode-existing"
          aria-pressed={selection.mode === "existing"}
          onClick={() => {
            if (selection.mode !== "existing") {
              onChangeSelection({
                enabled: true,
                mode: "existing",
                worktreePath: reusableWorktrees[0]?.path ?? null,
              });
            }
          }}
          className={cn(
            "flex h-7 cursor-pointer items-center justify-center rounded-md px-2 text-ui-xs font-medium transition-colors",
            selection.mode === "existing"
              ? "bg-selected text-foreground"
              : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
          )}
        >
          {reusableWorktrees.length > 0
            ? t("worktreeFlow.modeExistingCount", {
                count: reusableWorktrees.length,
              })
            : t("worktreeFlow.modeExisting")}
        </button>
      </div>

      {loading ? (
        <div className="flex items-center justify-center gap-2 px-3 py-6 text-ui-sm text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>{t("worktreeFlow.loadingOptions")}</span>
        </div>
      ) : selection.mode === "new" ? (
        <NewWorktreeSection
          selection={selection}
          headRefLabel={headRefLabel}
          startRefs={startRefs}
          branchErrorText={branchErrorText}
          onChangeSelection={onChangeSelection}
          onClose={onClose}
        />
      ) : (
        <ExistingWorktreeSection
          selection={selection}
          reusableWorktrees={reusableWorktrees}
          onChangeSelection={onChangeSelection}
          onClose={onClose}
        />
      )}
    </div>
  );
}

// Renders the start-ref list, optional custom branch input, and explanatory note for New Worktree mode.
function NewWorktreeSection({
  selection,
  headRefLabel,
  startRefs,
  branchErrorText,
  onChangeSelection,
  onClose,
}: {
  selection: Extract<HomeWorktreeSelection, { enabled: true; mode: "new" }>;
  headRefLabel: string;
  startRefs: WorktreeStartRefsResult | null;
  branchErrorText: string | null;
  onChangeSelection: (
    next: Extract<HomeWorktreeSelection, { enabled: true }>,
  ) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const localBranches = (startRefs?.localBranches ?? []).slice(
    0,
    MAX_LISTED_REFS,
  );
  const remoteBranches = (startRefs?.remoteBranches ?? []).slice(
    0,
    MAX_LISTED_REFS,
  );

  return (
    <div className="flex flex-col">
      <div className="max-h-56 overflow-y-auto p-1.5">
        <div className="px-2 py-1 text-ui-xs font-medium text-subtle-foreground">
          {t("worktreeFlow.startRefHeading")}
        </div>
        <StartRefOptionRow
          label={t("worktreeFlow.currentHeadOption", { ref: headRefLabel })}
          selected={selection.startRef === null}
          onSelect={() => {
            onChangeSelection({ ...selection, startRef: null });
            onClose();
          }}
        />

        {localBranches.length > 0 && (
          <>
            <div className="mt-1.5 border-t border-border-subtle px-2 pt-2 pb-1 text-ui-xs font-medium text-subtle-foreground">
              {t("worktreeFlow.localBranchesHeading")}
            </div>
            {localBranches.map((branch) => (
              <StartRefOptionRow
                key={`local:${branch}`}
                label={branch}
                mono
                selected={selection.startRef === branch}
                onSelect={() => {
                  onChangeSelection({ ...selection, startRef: branch });
                  onClose();
                }}
              />
            ))}
          </>
        )}

        {remoteBranches.length > 0 && (
          <>
            <div className="mt-1.5 border-t border-border-subtle px-2 pt-2 pb-1 text-ui-xs font-medium text-subtle-foreground">
              {t("worktreeFlow.remoteBranchesHeading")}
            </div>
            {remoteBranches.map((branch) => (
              <StartRefOptionRow
                key={`remote:${branch}`}
                label={branch}
                mono
                selected={selection.startRef === branch}
                onSelect={() => {
                  onChangeSelection({ ...selection, startRef: branch });
                  onClose();
                }}
              />
            ))}
          </>
        )}
      </div>

      <div className="flex flex-col gap-1.5 border-t border-border-subtle px-3 py-2.5">
        <label
          htmlFor="worktree-custom-branch-input"
          className="text-ui-xs font-medium text-muted-foreground"
        >
          {t("worktreeFlow.customBranchLabel")}
        </label>
        <input
          id="worktree-custom-branch-input"
          data-testid="worktree-custom-branch-input"
          type="text"
          value={selection.branchName}
          maxLength={MAX_WORKTREE_BRANCH_NAME_CHARS + 16}
          placeholder={t("worktreeFlow.customBranchPlaceholder")}
          aria-invalid={branchErrorText !== null}
          onChange={(event) =>
            onChangeSelection({
              ...selection,
              branchName: event.target.value,
            })
          }
          className={cn(
            "h-7 w-full min-w-0 rounded-md border bg-input px-2 font-mono text-ui-xs text-foreground placeholder:text-subtle-foreground focus-visible:outline-none focus-visible:ring-1",
            branchErrorText
              ? "border-destructive focus-visible:ring-destructive"
              : "border-input-border focus-visible:border-ring focus-visible:ring-ring",
          )}
        />
        {branchErrorText && (
          <span
            data-testid="worktree-custom-branch-error"
            className="text-ui-xs text-destructive"
          >
            {branchErrorText}
          </span>
        )}
        <p className="text-ui-xs leading-relaxed text-subtle-foreground">
          {t("worktreeFlow.newWorktreeNote")}
        </p>
      </div>
    </div>
  );
}

// Renders one selectable start-ref option inside the New Worktree list.
function StartRefOptionRow({
  label,
  mono = false,
  selected,
  onSelect,
}: {
  label: string;
  mono?: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-ui-control transition-colors hover:bg-surface-hover",
        selected ? "bg-selected text-foreground" : "text-popover-foreground",
      )}
    >
      <span
        title={label}
        className={cn("min-w-0 truncate", mono && "font-mono text-ui-sm")}
      >
        {label}
      </span>
      {selected && <Check className="size-3.5 shrink-0 text-foreground" />}
    </button>
  );
}

// Renders the list of reusable managed worktrees or a guided empty state for Reuse Existing mode.
function ExistingWorktreeSection({
  selection,
  reusableWorktrees,
  onChangeSelection,
  onClose,
}: {
  selection: Extract<
    HomeWorktreeSelection,
    { enabled: true; mode: "existing" }
  >;
  reusableWorktrees: readonly ManagedWorktreeInfo[];
  onChangeSelection: (
    next: Extract<HomeWorktreeSelection, { enabled: true }>,
  ) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();

  if (reusableWorktrees.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2.5 px-4 py-6 text-center">
        <FolderGit2 className="size-5 text-subtle-foreground" />
        <p className="text-ui-sm text-muted-foreground">
          {t("worktreeFlow.existingEmptyTitle")}
        </p>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() =>
            onChangeSelection({
              enabled: true,
              mode: "new",
              startRef: null,
              branchName: "",
            })
          }
          className="gap-1.5"
        >
          <Plus />
          <span>{t("worktreeFlow.existingEmptyAction")}</span>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <div className="max-h-60 overflow-y-auto p-1.5">
        <div className="px-2 py-1 text-ui-xs font-medium text-subtle-foreground">
          {t("worktreeFlow.existingWorktreesHeading")}
        </div>
        {reusableWorktrees.map((item) => {
          const selected = selection.worktreePath === item.path;
          const shortLabel =
            formatWorktreeDisplayLabel(item.path) ?? item.repoName;
          return (
            <button
              key={item.path}
              type="button"
              onClick={() => {
                onChangeSelection({
                  enabled: true,
                  mode: "existing",
                  worktreePath: item.path,
                });
                onClose();
              }}
              className={cn(
                "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-surface-hover",
                selected
                  ? "bg-selected text-foreground"
                  : "text-popover-foreground",
              )}
            >
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <GitBranch className="size-3 shrink-0 text-subtle-foreground" />
                  <span
                    title={item.branch ?? shortLabel}
                    className="truncate font-mono text-ui-sm font-medium"
                  >
                    {item.branch ?? shortLabel}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-ui-xs text-muted-foreground">
                  <span className="truncate font-mono">{shortLabel}</span>
                  {item.dirty?.isDirty && (
                    <span className="shrink-0 font-mono text-git-modified">
                      {t("worktreeFlow.existingDirtyBadge", {
                        count: item.dirty.totalCount,
                      })}
                    </span>
                  )}
                </div>
              </div>
              {selected && (
                <Check className="size-3.5 shrink-0 text-foreground" />
              )}
            </button>
          );
        })}
      </div>

      <div className="border-t border-border-subtle px-3 py-2">
        <p className="text-ui-xs leading-relaxed text-subtle-foreground">
          {t("worktreeFlow.existingWorktreeNote")}
        </p>
      </div>
    </div>
  );
}

export interface HomeWorktreePickerProps {
  workspaceId: string;
  currentBranchLabel: string;
  selection: Extract<HomeWorktreeSelection, { enabled: true }>;
  disabled?: boolean;
  onChangeSelection: (
    next: Extract<HomeWorktreeSelection, { enabled: true }>,
  ) => void;
  className?: string;
}

// Renders the in-place Home composer Worktree selector popover trigger, matching GitBranchSwitcher's h-7 geometry.
export function HomeWorktreePicker({
  workspaceId,
  currentBranchLabel,
  selection,
  disabled = false,
  onChangeSelection,
  className,
}: HomeWorktreePickerProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [startRefs, setStartRefs] = useState<WorktreeStartRefsResult | null>(
    null,
  );
  const [reusableWorktrees, setReusableWorktrees] = useState<
    ManagedWorktreeInfo[]
  >([]);

  // Fetches fresh start refs and reusable managed worktrees whenever opened or switched to existing mode.
  useEffect(() => {
    if (!open && selection.mode !== "existing") return;
    let disposed = false;
    setLoading(true);
    void Promise.all([
      listWorktreeStartRefs(workspaceId).catch(() => null),
      listManagedWorktrees(workspaceId).catch(() => null),
    ]).then(([refsResult, listResult]) => {
      if (disposed) return;
      if (refsResult) setStartRefs(refsResult);
      if (listResult) {
        setReusableWorktrees(filterReusableWorktrees(listResult.worktrees));
      }
      setLoading(false);
    });
    return () => {
      disposed = true;
    };
  }, [open, selection.mode, workspaceId]);

  const triggerLabel = useMemo(() => {
    if (selection.mode === "existing") {
      if (!selection.worktreePath) {
        return t("worktreeFlow.existingSelectPlaceholder");
      }
      const matched = reusableWorktrees.find(
        (item) => item.path === selection.worktreePath,
      );
      return (
        matched?.branch ??
        formatWorktreeDisplayLabel(selection.worktreePath) ??
        t("worktreeFlow.existingSelectPlaceholder")
      );
    }
    return selection.startRef ?? currentBranchLabel;
  }, [currentBranchLabel, reusableWorktrees, selection, t]);

  const branchInvalid =
    selection.mode === "new" &&
    !validateWorktreeCustomBranchName(selection.branchName).ok;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-testid="home-worktree-picker"
            disabled={disabled}
            aria-label={t("worktreeFlow.pickerAria")}
            className={cn(
              "inline-flex h-7 max-w-52 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-ui-control text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60",
              branchInvalid && "text-destructive",
              className,
            )}
          />
        }
      >
        {selection.mode === "existing" ? (
          <FolderGit2 className="size-3.5 shrink-0 text-subtle-foreground" />
        ) : (
          <GitBranch className="size-3.5 shrink-0 text-subtle-foreground" />
        )}
        <span className="min-w-0 truncate font-mono">{triggerLabel}</span>
        <ChevronDown className="size-3 shrink-0 text-subtle-foreground" />
      </PopoverTrigger>

      <AppPopoverContent
        side="bottom"
        align="start"
        sideOffset={6}
        data-testid="home-worktree-picker-popover"
        className="w-80 max-w-[calc(100vw-2rem)] gap-0 p-0 shadow-composer-soft"
      >
        <HomeWorktreePickerPanel
          selection={selection}
          currentBranchLabel={currentBranchLabel}
          startRefs={startRefs}
          reusableWorktrees={reusableWorktrees}
          loading={loading}
          onChangeSelection={onChangeSelection}
          onClose={() => setOpen(false)}
        />
      </AppPopoverContent>
    </Popover>
  );
}
