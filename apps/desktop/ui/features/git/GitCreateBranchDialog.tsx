/**
 * Host-mounted dialog for creating a new local Git branch from current HEAD and switching to it.
 * Validates non-empty branch names and surfaces localized backend errors without losing user input.
 * Exports a pure `GitCreateBranchDialogBody` for direct static-markup tests alongside the modal wrapper.
 */
import { AlertCircle, GitBranch, Lock } from "lucide-react";
import type { FormEvent } from "react";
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
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import type { TranslationKey } from "@/lib/i18n";
import { gitWorkflowStore, useGitWorkflowStore } from "./gitWorkflowStore";
import { useWriteLeaseBusy } from "./writeLeaseStore";

export interface GitCreateBranchDialogBodyProps {
  branchName: string;
  writeLeaseBusy: boolean;
  mutationPending: boolean;
  errorKey: TranslationKey | null;
  errorDetail: string | null;
  onBranchNameChange: (name: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

// Pure dialog body shared between the portal modal and static-markup tests across locales.
export function GitCreateBranchDialogBody({
  branchName,
  writeLeaseBusy,
  mutationPending,
  errorKey,
  errorDetail,
  onBranchNameChange,
  onSubmit,
  onCancel,
}: GitCreateBranchDialogBodyProps) {
  const { t } = useTranslation();
  const canSubmit =
    !mutationPending && !writeLeaseBusy && branchName.trim().length > 0;
  const localizedError = errorKey
    ? t(errorKey, { branch: branchName.trim() })
    : errorDetail;

  // Handles form submission for creating and switching to the new local branch.
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    onSubmit();
  };

  return (
    <>
      <DialogHeader className="gap-1.5 px-6 pt-5 pb-4">
        <DialogTitle className="flex items-center gap-2 text-ui-lg font-medium text-foreground">
          <GitBranch className="size-4 text-muted-foreground" />
          <span>{t("git.createBranchDialogTitle")}</span>
        </DialogTitle>
        <DialogDescription className="text-ui-sm text-muted-foreground">
          {t("git.createBranchDialogDescription")}
        </DialogDescription>
      </DialogHeader>

      <form onSubmit={handleSubmit} className="flex flex-col gap-4 px-6 pb-6">
        {writeLeaseBusy && (
          <Alert className="flex items-start gap-2 rounded-xl border border-warning bg-warning-surface py-2.5 text-warning-surface-foreground">
            <Lock className="mt-0.5 size-4 shrink-0 text-warning" />
            <AlertDescription className="text-ui-sm text-warning-surface-foreground">
              {t("git.errorWriteLeaseBusy")}
            </AlertDescription>
          </Alert>
        )}

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="git-create-branch-name"
            className="text-ui-sm font-medium text-foreground"
          >
            {t("git.createBranchNameLabel")}
          </label>
          <Input
            id="git-create-branch-name"
            data-testid="git-create-branch-input"
            autoFocus
            value={branchName}
            disabled={mutationPending}
            placeholder={t("git.createBranchNamePlaceholder")}
            onChange={(event) => onBranchNameChange(event.target.value)}
            className="h-9 rounded-lg border-input-border bg-input font-mono text-ui-control text-foreground placeholder:text-subtle-foreground"
          />
          <p className="m-0 text-ui-xs text-muted-foreground">
            {t("git.createBranchNameHelper")}
          </p>
        </div>

        {localizedError && (
          <Alert
            variant="destructive"
            data-testid="git-create-branch-error"
            className="flex items-start gap-2 rounded-xl border border-destructive bg-destructive-surface py-2.5 text-destructive-surface-foreground"
          >
            <AlertCircle className="mt-0.5 size-4 shrink-0" />
            <AlertDescription className="text-ui-sm text-destructive-surface-foreground">
              {localizedError}
            </AlertDescription>
          </Alert>
        )}

        <DialogFooter className="mx-0 mb-0 border-0 bg-transparent p-0 pt-2">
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
            data-testid="git-create-branch-submit"
            disabled={!canSubmit}
            className="gap-1.5"
          >
            {mutationPending && <Spinner className="size-3.5" />}
            <span>{t("git.createBranchConfirm")}</span>
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}

// Renders the shared Create Branch dialog managed by `GitWorkflowHost`.
export function GitCreateBranchDialog() {
  const open = useGitWorkflowStore((state) => state.createBranchOpen);
  const branchName = useGitWorkflowStore((state) => state.createBranchName);
  const errorKey = useGitWorkflowStore((state) => state.createBranchErrorKey);
  const errorDetail = useGitWorkflowStore(
    (state) => state.createBranchErrorDetail,
  );
  const mutationPending = useGitWorkflowStore((state) => state.mutationPending);
  const writeLeaseBusy = useWriteLeaseBusy();

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !mutationPending) {
          gitWorkflowStore.getState().closeCreateBranchDialog();
        }
      }}
    >
      <DialogContent
        data-testid="git-create-branch-dialog"
        className="max-w-md gap-0 overflow-hidden rounded-2xl border border-border bg-popover p-0 text-popover-foreground ring-0"
      >
        <GitCreateBranchDialogBody
          branchName={branchName}
          writeLeaseBusy={writeLeaseBusy}
          mutationPending={mutationPending}
          errorKey={errorKey}
          errorDetail={errorDetail}
          onBranchNameChange={(name) =>
            gitWorkflowStore.getState().setCreateBranchName(name)
          }
          onSubmit={() => void gitWorkflowStore.getState().submitCreateBranch()}
          onCancel={() => gitWorkflowStore.getState().closeCreateBranchDialog()}
        />
      </DialogContent>
    </Dialog>
  );
}
