/**
 * ZCode-style host-mounted Local Commit dialog with manual multiline commit message,
 * dynamic `stagedOnly` vs `includeUnstaged` scope calculation, identity/conflict/write-lease warnings,
 * IME-safe `Mod+Enter` submit, and T3Code draft preservation across commit failures.
 * Exports a pure `GitCommitDialogBody` for direct static-markup tests alongside the modal wrapper.
 */
import type {
  GitOperationInProgress,
  GitStatusSnapshot,
  HostPlatform,
} from "@pamu/contracts";
import {
  AlertCircle,
  AlertTriangle,
  GitCommitHorizontal,
  Lock,
} from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useMemo,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { FormField, FormFieldLabel } from "@/components/FormField";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import type { TranslationKey } from "@/lib/i18n";
import { isModEnterSubmit } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { useSettingsStore } from "@/state";
import { GitBranchSwitcher } from "./GitBranchSwitcher";
import {
  computeCommitScopeSummary,
  evaluateCommitSubmitGuard,
  hasGitIdentity,
} from "./gitWorkflowModel";
import { gitWorkflowStore, useGitWorkflowStore } from "./gitWorkflowStore";
import { useWorkspaceGitStore } from "./workspaceGitStore";
import { useWriteLeaseBusy } from "./writeLeaseStore";

export interface GitCommitDialogBodyProps {
  status: GitStatusSnapshot | null;
  platform: HostPlatform;
  includeUnstaged: boolean;
  message: string;
  writeLeaseBusy: boolean;
  mutationPending: boolean;
  errorKey: TranslationKey | null;
  errorDetail: string | null;
  branchSwitcherSlot?: ReactNode;
  onMessageChange: (message: string) => void;
  onIncludeUnstagedChange: (includeUnstaged: boolean) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

// Renders precondition warning alerts shared across commit workflows (write lease, identity, conflicts, Git op).
export function GitCommitPreconditionAlerts({
  writeLeaseBusy,
  missingIdentity,
  hasConflicts,
  operationInProgress,
}: {
  writeLeaseBusy: boolean;
  missingIdentity: boolean;
  hasConflicts: boolean;
  operationInProgress: GitOperationInProgress | null;
}) {
  const { t } = useTranslation();

  return (
    <>
      {writeLeaseBusy && (
        <StatusAlert
          tone="warning"
          icon={<Lock />}
          description={t("git.errorWriteLeaseBusy")}
          className="rounded-xl py-2.5"
        />
      )}

      {missingIdentity && (
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          description={t("git.commitIdentityMissing")}
          className="rounded-xl py-2.5"
        />
      )}

      {hasConflicts && (
        <StatusAlert
          tone="destructive"
          icon={<AlertCircle />}
          description={t("git.errorConflictsPresent")}
          className="rounded-xl py-2.5"
        />
      )}

      {operationInProgress !== null && (
        <StatusAlert
          tone="warning"
          icon={<AlertTriangle />}
          description={t("git.errorOperationInProgress")}
          className="rounded-xl py-2.5"
        />
      )}
    </>
  );
}

// Pure dialog body shared between the portal modal and static-markup tests across locales.
export function GitCommitDialogBody({
  status,
  platform,
  includeUnstaged,
  message,
  writeLeaseBusy,
  mutationPending,
  errorKey,
  errorDetail,
  branchSwitcherSlot,
  onMessageChange,
  onIncludeUnstagedChange,
  onSubmit,
  onCancel,
}: GitCommitDialogBodyProps) {
  const { t } = useTranslation();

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
  const shortcutHint = platform === "macos" ? "⌘+Enter" : "Ctrl+Enter";
  const localizedError = errorKey ? t(errorKey) : errorDetail;

  // Submits the local commit while preserving the draft on failure.
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!guard.canSubmit) return;
    onSubmit();
  };

  // Supports IME-safe Mod+Enter submission inside the multiline commit textarea.
  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isModEnterSubmit(event.nativeEvent, platform) && guard.canSubmit) {
      event.preventDefault();
      onSubmit();
    }
  };

  return (
    <>
      <DialogHeader className="gap-1.5 px-6 pt-5 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
          <AppDialogTitle className="flex items-center gap-2 text-ui-lg font-medium">
            <GitCommitHorizontal className="size-4 text-muted-foreground" />
            <span>{t("git.commitDialogTitle")}</span>
          </AppDialogTitle>
          {branchSwitcherSlot}
        </div>
        <AppDialogDescription>
          {t("git.commitDialogDescription")}
        </AppDialogDescription>
      </DialogHeader>

      <form onSubmit={handleSubmit} className="flex flex-col gap-4 px-6 pb-6">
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

        <GitCommitPreconditionAlerts
          writeLeaseBusy={writeLeaseBusy}
          missingIdentity={summary !== null && !hasGitIdentity(summary)}
          hasConflicts={(summary?.conflictedCount ?? 0) > 0}
          operationInProgress={summary?.operationInProgress ?? null}
        />

        <FormField>
          <FormFieldLabel
            htmlFor="git-local-commit-message"
            className="text-ui-sm"
          >
            {t("git.commitMessageLabel")}
          </FormFieldLabel>
          <Textarea
            id="git-local-commit-message"
            data-testid="git-commit-message-input"
            autoFocus
            value={message}
            disabled={mutationPending}
            placeholder={t("git.commitMessagePlaceholder")}
            onKeyDown={handleTextareaKeyDown}
            onChange={(event) => onMessageChange(event.target.value)}
            className="field-sizing-fixed min-h-28 rounded-lg border-input-border bg-input text-ui-control text-foreground placeholder:text-subtle-foreground"
          />
        </FormField>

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
                onIncludeUnstagedChange(Boolean(checked))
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
          <StatusAlert
            tone="destructive"
            data-testid="git-commit-error"
            icon={<AlertCircle />}
            description={
              <span className="whitespace-pre-wrap break-words">
                {localizedError}
              </span>
            }
            className="rounded-xl py-2.5"
          />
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
              onClick={onCancel}
            >
              {t("deleteThreadDialog.cancel")}
            </Button>
            <Button
              type="submit"
              data-testid="git-commit-submit"
              disabled={!guard.canSubmit}
            >
              {mutationPending && <Spinner />}
              <span>{t("git.commitConfirmAction")}</span>
            </Button>
          </div>
        </DialogFooter>
      </form>
    </>
  );
}

// Renders the shared local Git Commit dialog managed by `GitWorkflowHost`.
export function GitCommitDialog() {
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const status = useWorkspaceGitStore((state) => state.status);
  const writeLeaseBusy = useWriteLeaseBusy();

  const open = useGitWorkflowStore((state) => state.commitDialogOpen);
  const includeUnstaged = useGitWorkflowStore(
    (state) => state.commitIncludeUnstaged,
  );
  const message = useGitWorkflowStore((state) => state.commitMessageDraft);
  const errorKey = useGitWorkflowStore((state) => state.commitErrorKey);
  const errorDetail = useGitWorkflowStore((state) => state.commitError);
  const mutationPending = useGitWorkflowStore((state) => state.mutationPending);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !mutationPending) {
          gitWorkflowStore.getState().closeCommitDialog();
        }
      }}
    >
      <AppDialogContent
        data-testid="git-commit-dialog"
        className="max-w-lg gap-0 overflow-hidden p-0"
      >
        <GitCommitDialogBody
          status={status}
          platform={platform}
          includeUnstaged={includeUnstaged}
          message={message}
          writeLeaseBusy={writeLeaseBusy}
          mutationPending={mutationPending}
          errorKey={errorKey}
          errorDetail={errorDetail}
          branchSwitcherSlot={<GitBranchSwitcher variant="dialog" />}
          onMessageChange={(next) =>
            gitWorkflowStore.getState().setCommitMessage(next)
          }
          onIncludeUnstagedChange={(next) =>
            gitWorkflowStore.getState().setCommitIncludeUnstaged(next)
          }
          onSubmit={() => void gitWorkflowStore.getState().submitCommit()}
          onCancel={() =>
            gitWorkflowStore.getState().closeCommitDialog({ clearDraft: true })
          }
        />
      </AppDialogContent>
    </Dialog>
  );
}
