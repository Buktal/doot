/**
 * Main-stage progress and 3-way failure recovery view rendered while a new managed Worktree is
 * being created from HomeView (modeled on ZCode's `ManagedWorktreeCreationView`).
 * Shows the user's first prompt bubble, live creation phase & collapsible Git output, cancel action,
 * and on failure/cancellation offers Retry, Continue in main workspace, and Discard & restore draft.
 */

import {
  AlertTriangle,
  ChevronRight,
  FolderGit2,
  RotateCcw,
  X,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import type { PendingWorktreeCreationState } from "./worktreeCreationModel";

export interface WorktreeCreationStageProps {
  creation: PendingWorktreeCreationState;
  busyAction: boolean;
  onCancel: () => void;
  onRetry: () => void;
  onContinueMain: () => void;
  onDiscardDraft: () => void;
}

// Renders the centered Worktree creation progress card and 3-way failure recovery stage.
export function WorktreeCreationStage({
  creation,
  busyAction,
  onCancel,
  onRetry,
  onContinueMain,
  onDiscardDraft,
}: WorktreeCreationStageProps) {
  const { t } = useTranslation();
  const isTerminalFailure =
    creation.phase === "failed" || creation.phase === "cancelled";
  const [outputExpanded, setOutputExpanded] = useState(isTerminalFailure);
  const hasOutput = creation.output.trim().length > 0;

  const title =
    creation.phase === "failed"
      ? t("worktreeFlow.creationFailedTitle")
      : creation.phase === "cancelled"
        ? t("worktreeFlow.creationCancelledTitle")
        : creation.phase === "starting_session"
          ? t("worktreeFlow.creationStartingSessionTitle")
          : t("worktreeFlow.creationCreatingTitle");

  const displayBranch = creation.resolvedBranchName ?? creation.branchName;

  return (
    <div
      data-testid="worktree-creation-stage"
      data-phase={creation.phase}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto"
    >
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-6 py-8">
        {creation.promptText.trim().length > 0 && (
          <div className="flex justify-end">
            <div className="max-w-xl rounded-2xl bg-message-user px-4 py-2.5 text-ui-reading whitespace-pre-wrap break-words text-message-user-foreground">
              {creation.promptText}
            </div>
          </div>
        )}

        <div className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-panel p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              {isTerminalFailure ? (
                <AlertTriangle className="size-4 shrink-0 text-destructive" />
              ) : creation.phase === "starting_session" ? (
                <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <Spinner className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="text-ui-base font-medium text-foreground">
                {title}
              </span>
            </div>

            {creation.phase === "creating" && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="worktree-creation-cancel"
                disabled={creation.cancelling || busyAction}
                onClick={onCancel}
                className="gap-1.5"
              >
                {creation.cancelling ? (
                  <Spinner className="size-3" />
                ) : (
                  <X className="size-3" />
                )}
                <span>
                  {creation.cancelling
                    ? t("worktreeFlow.creationCancellingAction")
                    : t("worktreeFlow.creationCancelAction")}
                </span>
              </Button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 text-ui-xs text-muted-foreground">
            <span className="rounded-md border border-border-subtle bg-surface px-2 py-0.5 font-mono">
              {creation.workspace.name}
            </span>
            {creation.startRef && (
              <span className="rounded-md border border-border-subtle bg-surface px-2 py-0.5 font-mono">
                {t("worktreeFlow.creationStartRefMeta", {
                  ref: creation.startRef,
                })}
              </span>
            )}
            {displayBranch && (
              <span className="rounded-md border border-border-subtle bg-surface px-2 py-0.5 font-mono">
                {t("worktreeFlow.creationBranchMeta", {
                  branch: displayBranch,
                })}
              </span>
            )}
          </div>

          {hasOutput && (
            <div className="flex flex-col gap-1.5">
              <button
                type="button"
                aria-expanded={outputExpanded}
                onClick={() => setOutputExpanded((prev) => !prev)}
                className="inline-flex w-fit cursor-pointer items-center gap-1 rounded-md text-ui-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                <ChevronRight
                  className={cn(
                    "size-3.5 transition-transform",
                    outputExpanded && "rotate-90",
                  )}
                />
                <span>
                  {outputExpanded
                    ? t("worktreeFlow.creationHideOutput")
                    : t("worktreeFlow.creationShowOutput")}
                </span>
              </button>
              {outputExpanded && (
                <pre className="max-h-56 overflow-auto rounded-lg border border-border-subtle bg-surface px-3 py-2 font-mono text-ui-xs whitespace-pre-wrap break-all text-foreground">
                  {creation.output}
                </pre>
              )}
            </div>
          )}

          {isTerminalFailure && (
            <div className="flex flex-col gap-3 border-t border-border-subtle pt-3">
              {creation.errorMessage && (
                <div className="flex flex-col gap-1 rounded-lg border border-destructive bg-destructive-surface px-3 py-2 text-ui-sm text-destructive-surface-foreground">
                  <span>{creation.errorMessage}</span>
                  {creation.errorId && (
                    <span className="font-mono text-ui-xs">
                      {t("worktreeFlow.creationErrorIdLabel", {
                        errorId: creation.errorId,
                      })}
                    </span>
                  )}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  data-testid="worktree-creation-retry"
                  disabled={busyAction}
                  onClick={onRetry}
                  className="gap-1.5"
                >
                  <RotateCcw />
                  <span>{t("worktreeFlow.creationRetryAction")}</span>
                </Button>

                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="worktree-creation-continue-main"
                  disabled={busyAction}
                  onClick={onContinueMain}
                >
                  {t("worktreeFlow.creationContinueMainAction")}
                </Button>

                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="worktree-creation-discard"
                  disabled={busyAction}
                  onClick={onDiscardDraft}
                >
                  {t("worktreeFlow.creationDiscardDraftAction")}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
