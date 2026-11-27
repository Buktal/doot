/**
 * ZCode-style 2-step host-mounted dialog for resolving branch switch overwrite conflicts.
 * Step 1 (`blocked`) lists affected local files with status and `+N / -M` stats;
 * Step 2 (`commit`) collects a manual commit message (IME-safe `Mod+Enter`, draft preserved on error)
 * to commit current changes (`includeUnstaged: true`) and automatically retry the branch switch.
 */
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  GitBranch,
  Lock,
} from "lucide-react";
import type { FormEvent, KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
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
import { WorkspaceFileIcon } from "@/features/workspace-pane/files/WorkspaceFileIcon";
import { isModEnterSubmit } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { getGitChangeBadgeMeta, splitChangePath } from "./gitModel";
import { gitWorkflowStore, useGitWorkflowStore } from "./gitWorkflowStore";

export interface GitBranchSwitchAssistDialogProps {
  writeLeaseBusy: boolean;
}

// Renders the 2-step blocked-branch-switch assistant (`blocked` -> `commit` + automatic retry).
export function GitBranchSwitchAssistDialog({
  writeLeaseBusy,
}: GitBranchSwitchAssistDialogProps) {
  const { t } = useTranslation();
  const platform = useShellStore((state) => state.hostInfo.platform);
  const step = useGitWorkflowStore((state) => state.switchAssistStep);
  const context = useGitWorkflowStore((state) => state.switchAssistContext);
  const commitDraft = useGitWorkflowStore(
    (state) => state.switchAssistCommitDraft,
  );
  const errorKey = useGitWorkflowStore((state) => state.switchAssistErrorKey);
  const errorDetail = useGitWorkflowStore((state) => state.switchAssistError);
  const mutationPending = useGitWorkflowStore((state) => state.mutationPending);

  const open = step !== null && context !== null;
  const effectiveWriteLeaseBusy = Boolean(
    writeLeaseBusy || context?.writeLeaseBusy,
  );
  const currentBranchDisplay = context?.detachedHead
    ? t("git.detachedHeadLabel", {
        shortOid: context.headOid?.slice(0, 7) ?? "",
      })
    : context?.currentBranch || t("git.branchFallbackLabel");

  const canCommitAndSwitch =
    Boolean(context) &&
    !mutationPending &&
    !effectiveWriteLeaseBusy &&
    !context?.missingIdentity &&
    !context?.hasConflicts &&
    context?.operationInProgress === null &&
    commitDraft.trim().length > 0;

  const shortcutHint = platform === "macos" ? "⌘+Enter" : "Ctrl+Enter";

  // Submits the Step 2 manual commit and triggers the automatic branch switch retry.
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canCommitAndSwitch) return;
    void gitWorkflowStore
      .getState()
      .submitSwitchAssistCommit({ writeLeaseBusy: effectiveWriteLeaseBusy });
  };

  // Supports IME-safe Mod+Enter submission directly from the commit message textarea.
  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isModEnterSubmit(event.nativeEvent, platform) && canCommitAndSwitch) {
      event.preventDefault();
      void gitWorkflowStore
        .getState()
        .submitSwitchAssistCommit({ writeLeaseBusy: effectiveWriteLeaseBusy });
    }
  };

  const localizedError = errorKey
    ? t(errorKey, { branch: context?.targetBranch ?? "" })
    : errorDetail;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !mutationPending) {
          gitWorkflowStore.getState().closeSwitchAssistDialog();
        }
      }}
    >
      {step === "blocked" && context && (
        <DialogContent
          data-testid="git-switch-assist-blocked-dialog"
          className="max-w-lg gap-0 overflow-hidden rounded-2xl border border-border bg-popover p-0 text-popover-foreground ring-0"
        >
          <DialogHeader className="gap-1.5 px-6 pt-5 pb-4">
            <DialogTitle className="text-ui-lg font-medium text-foreground">
              {t("git.switchAssistBlockedTitle")}
            </DialogTitle>
            <DialogDescription className="text-ui-sm text-muted-foreground">
              {context.overwriteKind ===
              "untracked_changes_would_be_overwritten"
                ? t("git.switchAssistBlockedUntrackedDescription", {
                    branch: context.targetBranch,
                  })
                : t("git.switchAssistBlockedTrackedDescription", {
                    branch: context.targetBranch,
                  })}
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-4 px-6 pb-6">
            <Alert className="flex items-start gap-2.5 rounded-xl border border-warning bg-warning-surface py-2.5 text-warning-surface-foreground">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
              <AlertDescription className="text-ui-sm text-warning-surface-foreground">
                {t("git.switchAssistBlockedHelper")}
              </AlertDescription>
            </Alert>

            {effectiveWriteLeaseBusy && (
              <Alert className="flex items-start gap-2.5 rounded-xl border border-warning bg-warning-surface py-2.5 text-warning-surface-foreground">
                <Lock className="mt-0.5 size-4 shrink-0 text-warning" />
                <AlertDescription className="text-ui-sm text-warning-surface-foreground">
                  {t("git.errorWriteLeaseBusy")}
                </AlertDescription>
              </Alert>
            )}

            {context.missingIdentity && (
              <Alert className="flex items-start gap-2.5 rounded-xl border border-warning bg-warning-surface py-2.5 text-warning-surface-foreground">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
                <AlertDescription className="text-ui-sm text-warning-surface-foreground">
                  {t("git.commitIdentityMissing")}
                </AlertDescription>
              </Alert>
            )}

            <div className="overflow-hidden rounded-xl border border-border-subtle bg-panel">
              <div className="flex items-center justify-between border-b border-border-subtle px-3.5 py-2">
                <span className="text-ui-sm font-medium text-foreground">
                  {t("git.switchAssistAffectedFilesLabel")}
                </span>
                <span className="font-mono text-ui-xs tabular-nums text-muted-foreground">
                  {t("git.fileCountLabel", {
                    count: context.affectedFiles.length,
                  })}
                </span>
              </div>

              <div className="flex max-h-52 flex-col gap-0.5 overflow-y-auto p-1.5">
                {context.affectedFiles.map((file) => {
                  const displayPath = file.workspaceRelativePath ?? file.path;
                  const { fileName, parentDir } = splitChangePath(displayPath);
                  const badge = getGitChangeBadgeMeta(file.kind);
                  return (
                    <div
                      key={file.path}
                      className="flex items-center justify-between gap-2 rounded-lg bg-surface px-2.5 py-1.5"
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
                        {file.isBinary ? (
                          <span className="text-subtle-foreground">
                            {t("git.binaryShort")}
                          </span>
                        ) : (
                          <>
                            <span className="text-git-added">
                              +{file.additions}
                            </span>
                            <span className="text-git-deleted">
                              -{file.deletions}
                            </span>
                          </>
                        )}
                        <span
                          className={cn(
                            "w-3.5 text-center font-semibold",
                            badge.colorClass,
                          )}
                        >
                          {badge.letter}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <DialogFooter className="mx-0 mb-0 border-0 bg-transparent p-0 pt-2">
              <Button
                type="button"
                variant="secondary"
                disabled={mutationPending}
                onClick={() =>
                  gitWorkflowStore.getState().closeSwitchAssistDialog()
                }
              >
                {t("deleteThreadDialog.cancel")}
              </Button>
              <Button
                type="button"
                data-testid="git-switch-assist-proceed"
                disabled={mutationPending || effectiveWriteLeaseBusy}
                onClick={() =>
                  gitWorkflowStore.getState().proceedSwitchAssistToCommit()
                }
              >
                {t("git.switchAssistProceedCommit")}
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      )}

      {step === "commit" && context && (
        <DialogContent
          data-testid="git-switch-assist-commit-dialog"
          className="max-w-lg gap-0 overflow-hidden rounded-2xl border border-border bg-popover p-0 text-popover-foreground ring-0"
        >
          <DialogHeader className="gap-1.5 px-6 pt-5 pb-4">
            <DialogTitle className="text-ui-lg font-medium text-foreground">
              {t("git.switchAssistCommitTitle")}
            </DialogTitle>
            <DialogDescription className="text-ui-sm text-muted-foreground">
              {t("git.switchAssistCommitDescription", {
                branch: context.targetBranch,
              })}
            </DialogDescription>
          </DialogHeader>

          <form
            onSubmit={handleSubmit}
            className="flex flex-col gap-4 px-6 pb-6"
          >
            {/* Branch transition and commit summary card */}
            <div className="divide-y divide-border-subtle overflow-hidden rounded-xl border border-border-subtle bg-panel">
              <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-ui-sm">
                <span className="text-muted-foreground">
                  {t("git.switchAssistRouteLabel")}
                </span>
                <div className="flex min-w-0 items-center gap-1.5 font-mono text-ui-sm text-foreground">
                  <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="max-w-32 truncate">
                    {currentBranchDisplay}
                  </span>
                  <ArrowRight className="size-3.5 shrink-0 text-subtle-foreground" />
                  <span className="max-w-32 truncate font-medium">
                    {context.targetBranch}
                  </span>
                </div>
              </div>
              <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-ui-sm">
                <span className="text-muted-foreground">
                  {t("git.commitScopeSummaryLabel")}
                </span>
                <div className="flex items-center gap-2 font-mono text-ui-xs tabular-nums">
                  <span className="text-muted-foreground">
                    {t("git.fileCountLabel", {
                      count: context.totalCommitFileCount,
                    })}
                  </span>
                  <span className="text-git-added">
                    +{context.totalCommitAdditions}
                  </span>
                  <span className="text-git-deleted">
                    -{context.totalCommitDeletions}
                  </span>
                </div>
              </div>
            </div>

            {effectiveWriteLeaseBusy && (
              <Alert className="flex items-start gap-2.5 rounded-xl border border-warning bg-warning-surface py-2.5 text-warning-surface-foreground">
                <Lock className="mt-0.5 size-4 shrink-0 text-warning" />
                <AlertDescription className="text-ui-sm text-warning-surface-foreground">
                  {t("git.errorWriteLeaseBusy")}
                </AlertDescription>
              </Alert>
            )}

            {context.missingIdentity && (
              <Alert className="flex items-start gap-2.5 rounded-xl border border-warning bg-warning-surface py-2.5 text-warning-surface-foreground">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
                <AlertDescription className="text-ui-sm text-warning-surface-foreground">
                  {t("git.commitIdentityMissing")}
                </AlertDescription>
              </Alert>
            )}

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="git-switch-assist-commit-message"
                className="text-ui-sm font-medium text-foreground"
              >
                {t("git.commitMessageLabel")}
              </label>
              <Textarea
                id="git-switch-assist-commit-message"
                data-testid="git-switch-assist-commit-input"
                autoFocus
                value={commitDraft}
                disabled={mutationPending}
                placeholder={t("git.commitMessagePlaceholder")}
                onKeyDown={handleTextareaKeyDown}
                onChange={(event) =>
                  gitWorkflowStore
                    .getState()
                    .setSwitchAssistCommitMessage(event.target.value)
                }
                className="field-sizing-fixed min-h-28 rounded-lg border-input-border bg-input text-ui-control text-foreground placeholder:text-subtle-foreground"
              />
              <p className="m-0 text-ui-xs text-muted-foreground">
                {t("git.switchAssistCommitHelper", { shortcut: shortcutHint })}
              </p>
            </div>

            {localizedError && (
              <Alert
                variant="destructive"
                data-testid="git-switch-assist-error"
                className="flex items-start gap-2 rounded-xl border border-destructive bg-destructive-surface py-2.5 text-destructive-surface-foreground"
              >
                <AlertCircle className="mt-0.5 size-4 shrink-0" />
                <AlertDescription className="text-ui-sm whitespace-pre-wrap break-words text-destructive-surface-foreground">
                  {localizedError}
                </AlertDescription>
              </Alert>
            )}

            <DialogFooter className="mx-0 mb-0 flex-row items-center justify-between border-0 bg-transparent p-0 pt-2">
              <Button
                type="button"
                variant="ghost"
                disabled={mutationPending}
                onClick={() =>
                  gitWorkflowStore.getState().backSwitchAssistToBlocked()
                }
                className="gap-1.5"
              >
                <ArrowLeft className="size-3.5" />
                <span>{t("git.switchAssistBack")}</span>
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={mutationPending}
                  onClick={() =>
                    gitWorkflowStore.getState().closeSwitchAssistDialog()
                  }
                >
                  {t("deleteThreadDialog.cancel")}
                </Button>
                <Button
                  type="submit"
                  data-testid="git-switch-assist-commit-submit"
                  disabled={!canCommitAndSwitch}
                  className="gap-1.5"
                >
                  {mutationPending && <Spinner className="size-3.5" />}
                  <span>{t("git.switchAssistCommitAndSwitch")}</span>
                </Button>
              </div>
            </DialogFooter>
          </form>
        </DialogContent>
      )}

      {step === "retry-switch" && context && (
        <DialogContent
          data-testid="git-switch-assist-retry-dialog"
          className="max-w-lg gap-0 overflow-hidden rounded-2xl border border-border bg-popover p-0 text-popover-foreground ring-0"
        >
          <DialogHeader className="gap-1.5 px-6 pt-5 pb-4">
            <DialogTitle className="text-ui-lg font-medium text-foreground">
              {t("git.switchAssistRetryTitle")}
            </DialogTitle>
            <DialogDescription className="text-ui-sm text-muted-foreground">
              {t("git.switchAssistCommitSucceededNotice", {
                branch: context.targetBranch,
              })}
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-4 px-6 pb-6">
            <Alert className="flex items-start gap-2.5 rounded-xl border border-success bg-success-surface py-2.5 text-success-surface-foreground">
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
              <AlertDescription className="text-ui-sm text-success-surface-foreground">
                {t("git.switchAssistCommitSucceededNotice", {
                  branch: context.targetBranch,
                })}
              </AlertDescription>
            </Alert>

            <div className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-panel px-3.5 py-2.5 text-ui-sm">
              <span className="text-muted-foreground">
                {t("git.switchAssistRouteLabel")}
              </span>
              <div className="flex min-w-0 items-center gap-1.5 font-mono text-ui-sm text-foreground">
                <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="max-w-32 truncate">
                  {currentBranchDisplay}
                </span>
                <ArrowRight className="size-3.5 shrink-0 text-subtle-foreground" />
                <span className="max-w-32 truncate font-medium">
                  {context.targetBranch}
                </span>
              </div>
            </div>

            {effectiveWriteLeaseBusy && (
              <Alert className="flex items-start gap-2.5 rounded-xl border border-warning bg-warning-surface py-2.5 text-warning-surface-foreground">
                <Lock className="mt-0.5 size-4 shrink-0 text-warning" />
                <AlertDescription className="text-ui-sm text-warning-surface-foreground">
                  {t("git.errorWriteLeaseBusy")}
                </AlertDescription>
              </Alert>
            )}

            {localizedError && (
              <Alert
                variant="destructive"
                data-testid="git-switch-assist-error"
                className="flex items-start gap-2 rounded-xl border border-destructive bg-destructive-surface py-2.5 text-destructive-surface-foreground"
              >
                <AlertCircle className="mt-0.5 size-4 shrink-0" />
                <AlertDescription className="text-ui-sm whitespace-pre-wrap break-words text-destructive-surface-foreground">
                  {localizedError}
                </AlertDescription>
              </Alert>
            )}

            <DialogFooter className="mx-0 mb-0 border-0 bg-transparent p-0 pt-2">
              <Button
                type="button"
                variant="secondary"
                disabled={mutationPending}
                onClick={() =>
                  gitWorkflowStore.getState().closeSwitchAssistDialog()
                }
              >
                {t("deleteThreadDialog.cancel")}
              </Button>
              <Button
                type="button"
                data-testid="git-switch-assist-retry-switch"
                disabled={mutationPending || effectiveWriteLeaseBusy}
                onClick={() =>
                  void gitWorkflowStore.getState().retrySwitchAssistBranch({
                    writeLeaseBusy: effectiveWriteLeaseBusy,
                  })
                }
                className="gap-1.5"
              >
                {mutationPending && <Spinner className="size-3.5" />}
                <span>{t("git.switchAssistRetryAction")}</span>
              </Button>
            </DialogFooter>
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}
