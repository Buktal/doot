/**
 * Shell-mounted Pull Request creation and existing-PR continuation dialog.
 * Automatically runs `preparePullRequest` on open, locks dismissal while submitting,
 * hands off seamlessly to `GitPushDialog` when unpushed, and exports pure `GitPullRequestDialogBody`.
 */
import type {
  CommandFailureCode,
  CreatePullRequestResult,
  PreparePullRequestResult,
} from "@pamu/contracts";
import { AlertCircle, GitPullRequest, RefreshCw } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { Dialog, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { gitWorkflowStore } from "@/features/git";
import { useLayoutStore, useNoticeStore } from "@/state";
import {
  GitPullRequestBranchGuards,
  GitPullRequestCreateForm,
  GitPullRequestExistingCard,
  GitPullRequestSuccessCard,
  GitPullRequestUnavailableSection,
} from "./GitPullRequestDialogSections";
import { evaluatePullRequestCreateGuard } from "./pullRequestModel";
import { pullRequestStore, usePullRequestStore } from "./pullRequestStore";

export interface GitPullRequestDialogBodyProps {
  preparing: boolean;
  prepareResult: PreparePullRequestResult | null;
  prepareError: string | null;
  prepareErrorId: string | null;
  baseBranch: string;
  title: string;
  body: string;
  draft: boolean;
  creating: boolean;
  createResult: CreatePullRequestResult | null;
  createError: string | null;
  createErrorCode: CommandFailureCode | null;
  createErrorId: string | null;
  onBaseBranchChange: (baseBranch: string) => void;
  onTitleChange: (title: string) => void;
  onBodyChange: (body: string) => void;
  onDraftChange: (draft: boolean) => void;
  onRecheck: () => void;
  onPushBranchFirst: () => void;
  onSubmit: () => void;
  onViewStatus: () => void;
  onOpenInBrowser: (url: string) => void;
  onClose: () => void;
}

// Renders pre-flight loading and prepare-error banners before a prepare payload arrives.
function GitPullRequestPrepareBanners({
  preparing,
  prepareResult,
  prepareError,
  prepareErrorId,
  onRecheck,
}: {
  preparing: boolean;
  prepareResult: PreparePullRequestResult | null;
  prepareError: string | null;
  prepareErrorId: string | null;
  onRecheck: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      {preparing && !prepareResult && (
        <div
          data-testid="pr-preparing-loading"
          className="flex items-center justify-center gap-2 rounded-xl border border-border-subtle bg-panel py-8 text-ui-sm text-muted-foreground"
        >
          <Spinner className="size-4" />
          <span>{t("pullRequests.preparingMessage")}</span>
        </div>
      )}

      {prepareError && !prepareResult && (
        <StatusAlert
          tone="destructive"
          data-testid="pr-prepare-error"
          icon={<AlertCircle />}
          title={t("pullRequests.prepareErrorTitle")}
          description={
            prepareErrorId
              ? `${prepareError} (${prepareErrorId})`
              : prepareError
          }
          className="rounded-xl py-2.5"
          action={
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="pr-recheck-action"
              onClick={onRecheck}
            >
              <RefreshCw />
              <span>{t("pullRequests.recheckAction")}</span>
            </Button>
          }
        />
      )}
    </>
  );
}

// Pure dialog body shared between the shell-mounted PR modal and static-markup tests.
export function GitPullRequestDialogBody(props: GitPullRequestDialogBodyProps) {
  const { t } = useTranslation();
  const {
    preparing,
    prepareResult,
    prepareError,
    prepareErrorId,
    baseBranch,
    title,
    body,
    draft,
    creating,
    createResult,
    createError,
    createErrorCode,
    createErrorId,
    onBaseBranchChange,
    onTitleChange,
    onBodyChange,
    onDraftChange,
    onRecheck,
    onPushBranchFirst,
    onSubmit,
    onViewStatus,
    onOpenInBrowser,
    onClose,
  } = props;
  const guard = useMemo(
    () =>
      evaluatePullRequestCreateGuard({
        prepare: prepareResult,
        baseBranch,
        title,
        preparing,
        creating,
      }),
    [baseBranch, creating, prepareResult, preparing, title],
  );

  const existingPr = prepareResult?.existingPullRequest ?? null;
  const showUnavailable =
    !createResult &&
    !existingPr &&
    prepareResult !== null &&
    prepareResult.unavailableReason !== null;
  const showCreateForm =
    !createResult &&
    !existingPr &&
    prepareResult !== null &&
    prepareResult.unavailableReason === null;

  const submitLabel = creating
    ? t("pullRequests.creatingAction")
    : draft
      ? t("pullRequests.createDraftAction")
      : createError
        ? t("pullRequests.createRetryAction")
        : t("pullRequests.createAction");

  return (
    <>
      <DialogHeader className="gap-1.5 px-6 pt-5 pb-4">
        <AppDialogTitle className="flex items-center gap-2 text-ui-lg font-medium">
          <GitPullRequest className="size-4 text-muted-foreground" />
          <span>{t("pullRequests.dialogTitle")}</span>
        </AppDialogTitle>
        <AppDialogDescription>
          {t("pullRequests.dialogDescription")}
        </AppDialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-3.5 px-6 pb-6">
        <GitPullRequestPrepareBanners
          preparing={preparing}
          prepareResult={prepareResult}
          prepareError={prepareError}
          prepareErrorId={prepareErrorId}
          onRecheck={onRecheck}
        />

        {createResult && (
          <GitPullRequestSuccessCard
            result={createResult}
            onViewStatus={onViewStatus}
            onOpenInBrowser={onOpenInBrowser}
          />
        )}

        {!createResult && existingPr && (
          <GitPullRequestExistingCard
            pullRequest={existingPr}
            onViewStatus={onViewStatus}
            onOpenInBrowser={onOpenInBrowser}
          />
        )}

        {showUnavailable && prepareResult && (
          <GitPullRequestUnavailableSection
            prepare={prepareResult}
            onRecheck={onRecheck}
            onOpenInBrowser={onOpenInBrowser}
          />
        )}

        {showCreateForm && prepareResult && (
          <>
            <GitPullRequestBranchGuards
              prepare={prepareResult}
              baseBranch={baseBranch}
              disabled={creating || preparing}
              onPushBranchFirst={onPushBranchFirst}
            />
            <GitPullRequestCreateForm
              prepare={prepareResult}
              baseBranch={baseBranch}
              title={title}
              body={body}
              draft={draft}
              disabled={creating || preparing}
              createError={createError}
              createErrorCode={createErrorCode}
              createErrorId={createErrorId}
              onBaseBranchChange={onBaseBranchChange}
              onTitleChange={onTitleChange}
              onBodyChange={onBodyChange}
              onDraftChange={onDraftChange}
              onRecheck={onRecheck}
            />
          </>
        )}

        <DialogFooter className="mx-0 mb-0 flex-row items-center justify-end gap-2 border-0 bg-transparent p-0 pt-1">
          <Button
            type="button"
            variant="secondary"
            disabled={creating}
            onClick={onClose}
          >
            {showCreateForm
              ? t("pullRequests.cancelAction")
              : t("pullRequests.closeAction")}
          </Button>
          {showCreateForm && (
            <Button
              type="button"
              data-testid="pr-create-submit"
              disabled={!guard.canSubmit}
              onClick={onSubmit}
            >
              {creating ? <Spinner /> : <GitPullRequest />}
              <span>{submitLabel}</span>
            </Button>
          )}
        </DialogFooter>
      </div>
    </>
  );
}

// Shell-mounted controlled Pull Request dialog locked while submitting.
export function GitPullRequestDialog() {
  const { t } = useTranslation();
  const open = usePullRequestStore((state) => state.dialogOpen);
  const preparing = usePullRequestStore((state) => state.preparing);
  const prepareResult = usePullRequestStore((state) => state.prepareResult);
  const prepareError = usePullRequestStore((state) => state.prepareError);
  const prepareErrorId = usePullRequestStore((state) => state.prepareErrorId);
  const baseBranch = usePullRequestStore((state) => state.baseBranch);
  const title = usePullRequestStore((state) => state.title);
  const body = usePullRequestStore((state) => state.body);
  const draft = usePullRequestStore((state) => state.draft);
  const creating = usePullRequestStore((state) => state.creating);
  const createResult = usePullRequestStore((state) => state.createResult);
  const createError = usePullRequestStore((state) => state.createError);
  const createErrorCode = usePullRequestStore((state) => state.createErrorCode);
  const createErrorId = usePullRequestStore((state) => state.createErrorId);

  // Opens an external PR or compare URL through the validated host opener.
  const handleOpenInBrowser = (url: string) => {
    void openExternalUrl(url).catch(() => {
      useNoticeStore
        .getState()
        .setErrorMessage(t("pullRequests.openExternalUrlFailed"));
    });
  };

  // Closes the PR modal and opens the Changes pane with the PR status & checks popover.
  const handleViewStatus = () => {
    useLayoutStore.getState().openSidePaneTab("changes");
    pullRequestStore.getState().openStatusPopover();
  };

  // Closes the PR modal and hands off directly to `GitPushDialog` to push first.
  const handlePushBranchFirst = () => {
    pullRequestStore.getState().closePullRequestDialog();
    void gitWorkflowStore.getState().openPushDialog();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !creating) {
          pullRequestStore.getState().closePullRequestDialog();
        }
      }}
    >
      <AppDialogContent
        data-testid="git-pull-request-dialog"
        showCloseButton={!creating}
        className="max-w-lg gap-0 overflow-hidden p-0"
      >
        <GitPullRequestDialogBody
          preparing={preparing}
          prepareResult={prepareResult}
          prepareError={prepareError}
          prepareErrorId={prepareErrorId}
          baseBranch={baseBranch}
          title={title}
          body={body}
          draft={draft}
          creating={creating}
          createResult={createResult}
          createError={createError}
          createErrorCode={createErrorCode}
          createErrorId={createErrorId}
          onBaseBranchChange={(value) =>
            pullRequestStore.getState().setBaseBranch(value)
          }
          onTitleChange={(value) => pullRequestStore.getState().setTitle(value)}
          onBodyChange={(value) => pullRequestStore.getState().setBody(value)}
          onDraftChange={(value) => pullRequestStore.getState().setDraft(value)}
          onRecheck={() =>
            void pullRequestStore.getState().recheckPreparePullRequest()
          }
          onPushBranchFirst={handlePushBranchFirst}
          onSubmit={() =>
            void pullRequestStore.getState().submitCreatePullRequest()
          }
          onViewStatus={handleViewStatus}
          onOpenInBrowser={handleOpenInBrowser}
          onClose={() => pullRequestStore.getState().closePullRequestDialog()}
        />
      </AppDialogContent>
    </Dialog>
  );
}
