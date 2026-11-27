/**
 * ZCode-style host-mounted Local Commit dialog with manual multiline commit message,
 * dynamic `stagedOnly` vs `includeUnstaged` scope calculation, identity/conflict/write-lease warnings,
 * IME-safe `Mod+Enter` submit, and T3Code draft preservation across commit failures.
 */
import {
  AlertCircle,
  AlertTriangle,
  GitBranch,
  GitCommitHorizontal,
  Lock,
} from "lucide-react";
import { type FormEvent, type KeyboardEvent, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { useShellStore } from "@/features/shell/shellStore";
import { isImeComposing } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import {
  computeCommitScopeSummary,
  evaluateCommitSubmitGuard,
  hasGitIdentity,
  resolveGitBranchLabel,
} from "./gitWorkflowModel";
import { gitWorkflowStore, useGitWorkflowStore } from "./gitWorkflowStore";
import { useWorkspaceGitStore } from "./workspaceGitStore";

export interface GitCommitDialogProps {
  writeLeaseBusy: boolean;
}

// Renders the shared local Git Commit dialog managed by `GitWorkflowHost`.
export function GitCommitDialog({ writeLeaseBusy }: GitCommitDialogProps) {
  const { t } = useTranslation();
  const platform = useShellStore((state) => state.hostInfo.platform);
  const status = useWorkspaceGitStore((state) => state.status);

  const open = useGitWorkflowStore((state) => state.commitDialogOpen);
  const includeUnstaged = useGitWorkflowStore(
    (state) => state.commitIncludeUnstaged,
  );
  const message = useGitWorkflowStore((state) => state.commitMessageDraft);
  const errorKey = useGitWorkflowStore((state) => state.commitErrorKey);
  const errorDetail = useGitWorkflowStore((state) => state.commitError);
  const mutationPending = useGitWorkflowStore((state) => state.mutationPending);

  const headInfo = useMemo(
    () => resolveGitBranchLabel(status?.summary ?? null),
    [status?.summary],
  );
  const scope = useMemo(
    () => computeCommitScopeSummary(status, includeUnstaged),
    [includeUnstaged, status],
  );
  const guard = useMemo(
    () =>
      evaluateCommitSubmitGuard({
        status,
        includeUnstaged,
        message,
        writeLeaseBusy,
        pending: mutationPending,
      }),
    [includeUnstaged, message, mutationPending, status, writeLeaseBusy],
  );

  const summary = status?.summary ?? null;
  const missingIdentity = summary !== null && !hasGitIdentity(summary);
  const hasConflicts = (summary?.conflictedCount ?? 0) > 0;
  const operationInProgress = summary?.operationInProgress ?? null;
  const effectiveWriteLeaseBusy = Boolean(
    writeLeaseBusy || summary?.writeLeaseBusy,
  );

  const branchDisplay = headInfo.isDetached
    ? t("git.detachedHeadLabel", { shortOid: headInfo.shortOid ?? "" })
    : headInfo.label || t("git.branchFallbackLabel");
  const shortcutHint = platform === "macos" ? "⌘+Enter" : "Ctrl+Enter";

  // Submits the local commit while preserving the draft on failure.
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!guard.canSubmit) return;
    void gitWorkflowStore
      .getState()
      .submitCommit({ writeLeaseBusy: effectiveWriteLeaseBusy });
  };

  // Supports IME-safe Mod+Enter submission inside the multiline commit textarea.
  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    const modPressed =
      platform === "macos"
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
    if (modPressed && event.key === "Enter" && guard.canSubmit) {
      event.preventDefault();
      void gitWorkflowStore
        .getState()
        .submitCommit({ writeLeaseBusy: effectiveWriteLeaseBusy });
    }
  };

  const localizedError = errorKey ? t(errorKey) : errorDetail;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !mutationPending) {
          gitWorkflowStore.getState().closeCommitDialog();
        }
      }}
    >
      <DialogContent
        data-testid="git-commit-dialog"
        className="max-w-lg gap-0 overflow-hidden rounded-2xl border border-border bg-popover p-0 text-popover-foreground ring-0"
      >
        <DialogHeader className="gap-1.5 px-6 pt-5 pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <DialogTitle className="flex items-center gap-2 text-ui-lg font-medium text-foreground">
              <GitCommitHorizontal className="size-4 text-muted-foreground" />
              <span>{t("git.commitDialogTitle")}</span>
            </DialogTitle>
            <Badge
              variant="secondary"
              className="h-6 max-w-48 gap-1.5 rounded-md border border-border-subtle bg-surface px-2 font-mono text-ui-xs font-normal text-muted-foreground"
            >
              <GitBranch className="size-3 shrink-0" />
              <span className="truncate">{branchDisplay}</span>
            </Badge>
          </div>
          <DialogDescription className="text-ui-sm text-muted-foreground">
            {t("git.commitDialogDescription")}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4 px-6 pb-6">
          {/* Dynamic scope summary bar */}
          <div className="flex items-center justify-between gap-3 rounded-xl border border-border-subtle bg-panel px-3.5 py-2.5">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-ui-sm font-medium text-foreground">
                {includeUnstaged
                  ? t("git.commitScopeAllLabel")
                  : t("git.commitScopeStagedOnlyLabel")}
              </span>
              <span className="text-ui-xs text-muted-foreground">
                {t("git.commitScopeCountsBreakdown", {
                  staged: scope.stagedCount,
                  unstaged: scope.unstagedCount,
                })}
              </span>
            </div>
            <div
              data-testid="git-commit-scope-stats"
              className="flex shrink-0 items-center gap-2 font-mono text-ui-xs tabular-nums"
            >
              <span className="text-muted-foreground">
                {t("git.fileCountLabel", { count: scope.fileCount })}
              </span>
              <span className="text-git-added">+{scope.totalAdditions}</span>
              <span className="text-git-deleted">-{scope.totalDeletions}</span>
            </div>
          </div>

          {/* Precondition warning alerts */}
          {effectiveWriteLeaseBusy && (
            <Alert className="flex items-start gap-2.5 rounded-xl border border-warning bg-warning-surface py-2.5 text-warning-surface-foreground">
              <Lock className="mt-0.5 size-4 shrink-0 text-warning" />
              <AlertDescription className="text-ui-sm text-warning-surface-foreground">
                {t("git.errorWriteLeaseBusy")}
              </AlertDescription>
            </Alert>
          )}

          {missingIdentity && (
            <Alert className="flex items-start gap-2.5 rounded-xl border border-warning bg-warning-surface py-2.5 text-warning-surface-foreground">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
              <AlertDescription className="text-ui-sm text-warning-surface-foreground">
                {t("git.commitIdentityMissing")}
              </AlertDescription>
            </Alert>
          )}

          {hasConflicts && (
            <Alert
              variant="destructive"
              className="flex items-start gap-2.5 rounded-xl border border-destructive bg-destructive-surface py-2.5 text-destructive-surface-foreground"
            >
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <AlertDescription className="text-ui-sm text-destructive-surface-foreground">
                {t("git.errorConflictsPresent")}
              </AlertDescription>
            </Alert>
          )}

          {operationInProgress !== null && (
            <Alert className="flex items-start gap-2.5 rounded-xl border border-warning bg-warning-surface py-2.5 text-warning-surface-foreground">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
              <AlertDescription className="text-ui-sm text-warning-surface-foreground">
                {t("git.errorOperationInProgress")}
              </AlertDescription>
            </Alert>
          )}

          {/* Manual multiline commit message */}
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="git-local-commit-message"
              className="text-ui-sm font-medium text-foreground"
            >
              {t("git.commitMessageLabel")}
            </label>
            <Textarea
              id="git-local-commit-message"
              data-testid="git-commit-message-input"
              autoFocus
              value={message}
              disabled={mutationPending}
              placeholder={t("git.commitMessagePlaceholder")}
              onKeyDown={handleTextareaKeyDown}
              onChange={(event) =>
                gitWorkflowStore.getState().setCommitMessage(event.target.value)
              }
              className="field-sizing-fixed min-h-28 rounded-lg border-input-border bg-input text-ui-control text-foreground placeholder:text-subtle-foreground"
            />
          </div>

          {/* Include unstaged changes checkbox */}
          <label
            htmlFor="git-commit-include-unstaged"
            className={cn(
              "flex items-center justify-between gap-3 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-ui-control transition-colors",
              mutationPending || !scope.hasUnstaged
                ? "cursor-default text-muted-foreground"
                : "cursor-pointer text-foreground hover:bg-surface-hover",
            )}
          >
            <span className="flex min-w-0 items-center gap-2.5">
              <Checkbox
                id="git-commit-include-unstaged"
                data-testid="git-commit-include-unstaged"
                checked={includeUnstaged}
                disabled={mutationPending || !scope.hasUnstaged}
                onCheckedChange={(checked) =>
                  gitWorkflowStore
                    .getState()
                    .setCommitIncludeUnstaged(Boolean(checked))
                }
              />
              <span className="truncate font-medium">
                {t("git.commitIncludeUnstaged")}
              </span>
            </span>
            <span className="shrink-0 font-mono text-ui-xs tabular-nums text-muted-foreground">
              {t("git.commitUnstagedBadge", { count: scope.unstagedCount })}
            </span>
          </label>

          {scope.fileCount === 0 && (
            <p className="m-0 text-ui-xs text-muted-foreground">
              {t("git.commitNoChangesInScope")}
            </p>
          )}

          {localizedError && (
            <Alert
              variant="destructive"
              data-testid="git-commit-error"
              className="flex items-start gap-2 rounded-xl border border-destructive bg-destructive-surface py-2.5 text-destructive-surface-foreground"
            >
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <AlertDescription className="text-ui-sm whitespace-pre-wrap break-words text-destructive-surface-foreground">
                {localizedError}
              </AlertDescription>
            </Alert>
          )}

          <DialogFooter className="mx-0 mb-0 flex-row items-center justify-between border-0 bg-transparent p-0 pt-2">
            <span className="font-mono text-ui-xs text-subtle-foreground">
              {t("git.commitShortcutHint", { shortcut: shortcutHint })}
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                disabled={mutationPending}
                onClick={() =>
                  gitWorkflowStore
                    .getState()
                    .closeCommitDialog({ clearDraft: true })
                }
              >
                {t("deleteThreadDialog.cancel")}
              </Button>
              <Button
                type="submit"
                data-testid="git-commit-submit"
                disabled={!guard.canSubmit}
                className="gap-1.5"
              >
                {mutationPending && <Spinner className="size-3.5" />}
                <span>{t("git.commitConfirmAction")}</span>
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
