/**
 * ZCode-style desktop update modal dialog presenting version metadata, sanitized Markdown release notes,
 * streaming download progress, retryable error details with Pamu Error ID, Linux `.deb` fallback links,
 * and safe-exit confirmation when active Agent turns or pending approvals are present.
 */

import type { DesktopUpdateState } from "@pamu/contracts";
import {
  AlertTriangle,
  CalendarDays,
  Download,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  Save,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { BrandBadge } from "@/components/BrandMark";
import { MarkdownContent } from "@/components/markdown/MarkdownContent";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import { openBugReport } from "@/features/shell/bugReportAction";
import { ExitPendingWorkSummary } from "@/features/shell/ExitPendingWorkSummary";
import type { TranslationKey } from "@/lib/i18n";
import { UpdaterErrorBanner } from "./UpdaterErrorBanner";
import {
  extractUpdateDialogReleaseNotes,
  formatDownloadProgressSummary,
  formatPackagingKindLabel,
  formatReleaseDate,
  isUpdateDialogLocked,
  resolveExternalDownloadUrl,
  resolveTargetUpdateVersion,
} from "./updaterFormat";
import {
  type PendingUpdateInstallConfirmation,
  useUpdaterStore,
} from "./updaterStore";

export interface UpdateStatusDialogBodyProps {
  state: DesktopUpdateState;
  actionPending: boolean;
  savingUnsaved?: boolean;
  pendingInstallConfirmation: PendingUpdateInstallConfirmation | null;
  onClose: () => void;
  onCheckForUpdates: () => void;
  onDownloadUpdate: () => void;
  onRequestInstall: () => void;
  onConfirmInstall: () => void;
  onSaveAllAndConfirmInstall?: () => void;
  onDiscardAndConfirmInstall?: () => void;
  onCancelConfirmation: () => void;
  onReturnToEditing?: () => void;
  onOpenExternalUrl: (url: string) => void;
  onReportUpdateError: () => void;
}

// Resolves the dialog title and description i18n keys for the current updater phase or confirmation step.
function resolveDialogCopyKeys(
  state: DesktopUpdateState,
  pendingInstallConfirmation: PendingUpdateInstallConfirmation | null,
): { titleKey: TranslationKey; descriptionKey: TranslationKey } {
  if (pendingInstallConfirmation) {
    const hasUnsaved =
      pendingInstallConfirmation.unsavedFiles > 0 ||
      pendingInstallConfirmation.summary.unsavedFiles.length > 0;
    const hasActiveWork =
      pendingInstallConfirmation.activeTurns > 0 ||
      pendingInstallConfirmation.pendingApprovals > 0 ||
      pendingInstallConfirmation.summary.activeTurns.length > 0 ||
      pendingInstallConfirmation.summary.pendingInteractions.length > 0;
    if (hasUnsaved && !hasActiveWork) {
      return {
        titleKey: "updater.unsavedDialogTitleOnly",
        descriptionKey: "updater.unsavedDialogDescriptionOnly",
      };
    }
    if (hasUnsaved && hasActiveWork) {
      return {
        titleKey: "updater.unsavedDialogTitleWithWork",
        descriptionKey: "updater.unsavedDialogDescriptionWithWork",
      };
    }
    return {
      titleKey: "updater.dialogTitleConfirmExit",
      descriptionKey: "updater.dialogDescriptionConfirmExit",
    };
  }
  switch (state.status) {
    case "downloading":
      return {
        titleKey: "updater.dialogTitleDownloading",
        descriptionKey: "updater.dialogDescriptionDownloading",
      };
    case "downloaded":
      return {
        titleKey: "updater.dialogTitleDownloaded",
        descriptionKey: "updater.dialogDescriptionDownloaded",
      };
    case "preparing":
      return {
        titleKey: "updater.dialogTitlePreparing",
        descriptionKey: "updater.dialogDescriptionPreparing",
      };
    case "installing":
      return {
        titleKey: "updater.dialogTitleInstalling",
        descriptionKey: "updater.dialogDescriptionInstalling",
      };
    case "error":
      return {
        titleKey: "updater.dialogTitleError",
        descriptionKey: "updater.errorFallbackMessage",
      };
    case "available":
      return {
        titleKey: "updater.dialogTitleAvailable",
        descriptionKey: "updater.dialogDescriptionAvailable",
      };
    default:
      return {
        titleKey: "updater.dialogTitleIdle",
        descriptionKey: "updater.statusUpToDate",
      };
  }
}

// Renders active turns, pending approvals/questions, and unsaved editor files blocking immediate update restart.
function UpdateDialogExitConfirmSection({
  confirmation,
}: {
  confirmation: PendingUpdateInstallConfirmation;
}) {
  const { t } = useTranslation();
  const activeTurns = confirmation.summary.activeTurns;
  const pendingInteractions = confirmation.summary.pendingInteractions;
  const unsavedFiles = confirmation.summary.unsavedFiles;
  const hasDetailedItems =
    activeTurns.length > 0 ||
    pendingInteractions.length > 0 ||
    unsavedFiles.length > 0;

  return (
    <div
      data-testid="update-dialog-exit-confirm"
      className="flex max-h-60 flex-col gap-3 overflow-y-auto py-1"
    >
      {!hasDetailedItems && (
        <div className="flex items-start gap-2.5 rounded-xl border border-warning bg-warning-surface px-3.5 py-2.5 text-ui-sm text-warning-surface-foreground">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
          <span>
            {confirmation.unsavedFiles > 0
              ? t("updater.unsavedConfirmSummary", {
                  turns: confirmation.activeTurns,
                  approvals: confirmation.pendingApprovals,
                  unsaved: confirmation.unsavedFiles,
                })
              : t("updater.confirmActiveSummary", {
                  turns: confirmation.activeTurns,
                  approvals: confirmation.pendingApprovals,
                })}
          </span>
        </div>
      )}
      <ExitPendingWorkSummary
        activeTurns={activeTurns}
        pendingInteractions={pendingInteractions}
        unsavedFiles={unsavedFiles}
      />
    </div>
  );
}

// Renders the primary action button inside the non-confirmation update dialog footer.
function UpdateDialogPrimaryAction({
  state,
  actionPending,
  onCheckForUpdates,
  onDownloadUpdate,
  onRequestInstall,
  onOpenExternalUrl,
}: Pick<
  UpdateStatusDialogBodyProps,
  | "state"
  | "actionPending"
  | "onCheckForUpdates"
  | "onDownloadUpdate"
  | "onRequestInstall"
  | "onOpenExternalUrl"
>) {
  const { t } = useTranslation();
  const externalUrl = resolveExternalDownloadUrl(state);
  const isManualOnly =
    !state.inAppUpdateSupported && state.availableVersion !== null;

  if (isManualOnly) {
    return (
      <Button
        type="button"
        onClick={() => onOpenExternalUrl(externalUrl)}
        className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
      >
        <ExternalLink data-icon="inline-start" />
        <span>{t("updater.manualDownloadAction")}</span>
      </Button>
    );
  }
  if (state.status === "downloaded") {
    return (
      <Button
        type="button"
        disabled={actionPending}
        onClick={onRequestInstall}
        className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
      >
        {actionPending ? (
          <Spinner className="size-3.5" />
        ) : (
          <RotateCcw data-icon="inline-start" />
        )}
        <span>
          {state.errorContext === "install" && state.canRetry
            ? t("updater.retryInstallAction")
            : t("updater.restartAndInstallAction")}
        </span>
      </Button>
    );
  }
  if (state.status === "available") {
    const isRetry =
      state.canRetry &&
      (state.errorContext === "download" || state.errorContext === "verify");
    return (
      <Button
        type="button"
        disabled={actionPending}
        onClick={onDownloadUpdate}
        className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
      >
        {actionPending ? (
          <Spinner className="size-3.5" />
        ) : (
          <Download data-icon="inline-start" />
        )}
        <span>
          {isRetry
            ? t("updater.retryDownloadAction")
            : t("updater.downloadAction")}
        </span>
      </Button>
    );
  }
  if (
    state.status === "error" ||
    state.status === "idle" ||
    state.status === "up-to-date"
  ) {
    return (
      <Button
        type="button"
        disabled={actionPending}
        onClick={onCheckForUpdates}
        className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
      >
        {actionPending ? (
          <Spinner className="size-3.5" />
        ) : (
          <RefreshCw data-icon="inline-start" />
        )}
        <span>
          {state.status === "error"
            ? t("updater.retryCheckAction")
            : t("updater.checkAction")}
        </span>
      </Button>
    );
  }
  return null;
}

// Renders the action footer appropriate for the current update phase or safe-exit confirmation step.
function UpdateDialogFooter(props: UpdateStatusDialogBodyProps) {
  const {
    state,
    actionPending,
    savingUnsaved = false,
    pendingInstallConfirmation,
    onClose,
    onConfirmInstall,
    onSaveAllAndConfirmInstall,
    onDiscardAndConfirmInstall,
    onCancelConfirmation,
    onReturnToEditing,
  } = props;
  const { t } = useTranslation();
  const locked = isUpdateDialogLocked(state.status);

  if (pendingInstallConfirmation) {
    const hasUnsaved =
      pendingInstallConfirmation.unsavedFiles > 0 ||
      pendingInstallConfirmation.summary.unsavedFiles.length > 0;

    if (hasUnsaved) {
      return (
        <DialogFooter className="flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            data-testid="update-unsaved-return-button"
            disabled={actionPending}
            onClick={onReturnToEditing ?? onCancelConfirmation}
            className="text-ui-control"
          >
            {t("updater.unsavedReturnAction")}
          </Button>
          <Button
            type="button"
            variant="outline"
            data-testid="update-unsaved-discard-button"
            disabled={actionPending}
            onClick={onDiscardAndConfirmInstall ?? onConfirmInstall}
            className="border-destructive bg-destructive-surface text-ui-control text-destructive-surface-foreground hover:bg-surface-hover"
          >
            {t("updater.unsavedDiscardAndRestartAction")}
          </Button>
          <Button
            type="button"
            data-testid="update-unsaved-save-button"
            disabled={actionPending}
            onClick={onSaveAllAndConfirmInstall ?? onConfirmInstall}
            className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
          >
            {savingUnsaved ? (
              <>
                <Spinner className="size-3.5" />
                <span>{t("updater.unsavedSavingAction")}</span>
              </>
            ) : actionPending ? (
              <>
                <Spinner className="size-3.5" />
                <span>{t("updater.unsavedSaveAndRestartAction")}</span>
              </>
            ) : (
              <>
                <Save data-icon="inline-start" />
                <span>{t("updater.unsavedSaveAndRestartAction")}</span>
              </>
            )}
          </Button>
        </DialogFooter>
      );
    }

    return (
      <DialogFooter className="gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={actionPending}
          onClick={onCancelConfirmation}
          className="text-ui-control"
        >
          {t("updater.confirmBackAction")}
        </Button>
        <Button
          type="button"
          disabled={actionPending}
          onClick={onConfirmInstall}
          className="bg-destructive text-ui-control text-destructive-foreground hover:bg-destructive-hover"
        >
          {actionPending ? (
            <Spinner className="size-3.5" />
          ) : (
            <RotateCcw data-icon="inline-start" />
          )}
          <span>{t("updater.confirmRestartAction")}</span>
        </Button>
      </DialogFooter>
    );
  }

  return (
    <DialogFooter className="gap-2">
      <Button
        type="button"
        variant="outline"
        disabled={locked}
        onClick={onClose}
        className="text-ui-control"
      >
        {state.status === "downloading"
          ? t("updater.backgroundDownloadAction")
          : t("updater.laterAction")}
      </Button>
      <UpdateDialogPrimaryAction
        state={props.state}
        actionPending={props.actionPending}
        onCheckForUpdates={props.onCheckForUpdates}
        onDownloadUpdate={props.onDownloadUpdate}
        onRequestInstall={props.onRequestInstall}
        onOpenExternalUrl={props.onOpenExternalUrl}
      />
    </DialogFooter>
  );
}

// Renders the update dialog header with version transition, packaging badge, and localized release date.
function UpdateDialogHeaderSection({
  state,
  pendingInstallConfirmation,
  packagingLabel,
}: {
  state: DesktopUpdateState;
  pendingInstallConfirmation: PendingUpdateInstallConfirmation | null;
  packagingLabel: string;
}) {
  const { t, i18n } = useTranslation();
  const targetVersion = resolveTargetUpdateVersion(state);
  const locked = isUpdateDialogLocked(state.status);
  const confirmingExit = pendingInstallConfirmation !== null;
  const { titleKey, descriptionKey } = resolveDialogCopyKeys(
    state,
    pendingInstallConfirmation,
  );
  const releaseDateLabel = formatReleaseDate(state.releaseDate, i18n.language);

  return (
    <DialogHeader>
      <div className="flex items-start gap-3">
        {confirmingExit ? (
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-warning bg-warning-surface text-warning">
            <AlertTriangle className="size-4" />
          </div>
        ) : locked ? (
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-info bg-info-surface text-info">
            <Spinner className="size-4" />
          </div>
        ) : (
          <BrandBadge className="mt-0.5 shrink-0" />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <DialogTitle className="text-ui-xl font-semibold text-foreground">
            {t(titleKey, { version: targetVersion ?? state.currentVersion })}
          </DialogTitle>
          <div className="flex flex-wrap items-center gap-2">
            {targetVersion && (
              <Badge
                variant="secondary"
                className="font-mono text-ui-xs tabular-nums"
              >
                {t("updater.versionTransition", {
                  current: state.currentVersion,
                  target: targetVersion,
                })}
              </Badge>
            )}
            <Badge variant="outline" className="text-ui-xs font-normal">
              {packagingLabel}
            </Badge>
            {releaseDateLabel && (
              <span className="inline-flex items-center gap-1 text-ui-xs text-muted-foreground">
                <CalendarDays className="size-3 shrink-0" />
                <span>{releaseDateLabel}</span>
              </span>
            )}
          </div>
        </div>
      </div>
      <DialogDescription className="text-ui-sm text-muted-foreground">
        {t(descriptionKey)}
      </DialogDescription>
    </DialogHeader>
  );
}

// Renders main body content (error banner, manual `.deb` notice, streaming progress bar, or release notes).
function UpdateDialogMainContent({
  state,
  packagingLabel,
  onReportUpdateError,
}: {
  state: DesktopUpdateState;
  packagingLabel: string;
  onReportUpdateError: () => void;
}) {
  const { t } = useTranslation();
  const { percent, detailLabel } = formatDownloadProgressSummary(
    state.downloadProgress,
  );
  const isManualOnly =
    !state.inAppUpdateSupported && state.availableVersion !== null;

  return (
    <div className="flex flex-col gap-3">
      <UpdaterErrorBanner
        state={state}
        testId="update-dialog-error"
        onReportIssue={onReportUpdateError}
      />

      {isManualOnly && (
        <div
          data-testid="update-dialog-manual-download"
          className="flex flex-col gap-1 rounded-xl border border-info bg-info-surface px-3.5 py-3 text-info-surface-foreground"
        >
          <span className="text-ui-control font-medium">
            {t("updater.manualUpdateTitle", { packaging: packagingLabel })}
          </span>
          <span className="text-ui-sm">
            {t("updater.manualUpdateDescription")}
          </span>
        </div>
      )}

      {state.status === "downloading" ? (
        <section
          data-testid="update-dialog-progress"
          aria-live="polite"
          className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-card px-4 py-3"
        >
          <div className="flex items-center justify-between gap-3">
            <span className="text-ui-control font-medium text-card-foreground">
              {t("updater.downloadProgressLabel")}
            </span>
            {detailLabel && (
              <span className="font-mono text-ui-sm tabular-nums text-muted-foreground">
                {detailLabel}
              </span>
            )}
          </div>
          <Progress value={percent} className="w-full" />
        </section>
      ) : (
        <section className="flex flex-col gap-1.5">
          <span className="text-ui-xs font-medium text-muted-foreground">
            {t("updater.releaseNotesHeading")}
          </span>
          <div className="max-h-56 overflow-y-auto rounded-xl border border-border-subtle bg-card px-4 py-3">
            {(() => {
              const dialogNotes = extractUpdateDialogReleaseNotes(
                state.releaseNotes,
              );
              return dialogNotes.length > 0 ? (
                <MarkdownContent content={dialogNotes} className="text-ui-sm" />
              ) : (
                <p className="text-ui-sm text-muted-foreground">
                  {t("updater.releaseNotesEmpty")}
                </p>
              );
            })()}
          </div>
        </section>
      )}
    </div>
  );
}

// Pure dialog content tree shared between the mounted portal dialog and static-markup tests.
export function UpdateStatusDialogBody(props: UpdateStatusDialogBodyProps) {
  const { state, pendingInstallConfirmation } = props;
  const { t } = useTranslation();
  const locked = isUpdateDialogLocked(state.status);
  const packagingLabel = formatPackagingKindLabel(state.packagingKind, t);

  return (
    <>
      <UpdateDialogHeaderSection
        state={state}
        pendingInstallConfirmation={pendingInstallConfirmation}
        packagingLabel={packagingLabel}
      />

      {pendingInstallConfirmation ? (
        <UpdateDialogExitConfirmSection
          confirmation={pendingInstallConfirmation}
        />
      ) : locked ? (
        <div
          data-testid="update-dialog-settling"
          className="flex items-center gap-2.5 rounded-xl border border-border-subtle bg-card px-4 py-3 text-ui-sm text-card-foreground"
        >
          <Spinner className="size-4 shrink-0" />
          <span>
            {state.status === "preparing"
              ? t("updater.statusPreparing")
              : t("updater.statusInstalling")}
          </span>
        </div>
      ) : (
        <UpdateDialogMainContent
          state={state}
          packagingLabel={packagingLabel}
          onReportUpdateError={props.onReportUpdateError}
        />
      )}

      <UpdateDialogFooter {...props} />
    </>
  );
}

// Store-connected desktop update modal mounted at the root shell level.
export function UpdateStatusDialog() {
  const state = useUpdaterStore((store) => store.state);
  const open = useUpdaterStore((store) => store.dialogOpen);
  const actionPending = useUpdaterStore((store) => store.actionPending);
  const savingUnsaved = useUpdaterStore((store) => store.savingUnsaved);
  const pendingInstallConfirmation = useUpdaterStore(
    (store) => store.pendingInstallConfirmation,
  );
  const setDialogOpen = useUpdaterStore((store) => store.setDialogOpen);
  const checkForUpdates = useUpdaterStore((store) => store.checkForUpdates);
  const downloadUpdate = useUpdaterStore((store) => store.downloadUpdate);
  const installUpdateAndRestart = useUpdaterStore(
    (store) => store.installUpdateAndRestart,
  );
  const saveAllAndInstallUpdate = useUpdaterStore(
    (store) => store.saveAllAndInstallUpdate,
  );
  const discardUnsavedAndInstallUpdate = useUpdaterStore(
    (store) => store.discardUnsavedAndInstallUpdate,
  );
  const clearPendingInstallConfirmation = useUpdaterStore(
    (store) => store.clearPendingInstallConfirmation,
  );
  const returnToEditing = useUpdaterStore((store) => store.returnToEditing);

  const locked = isUpdateDialogLocked(state.status) || savingUnsaved;

  return (
    <Dialog open={open} onOpenChange={setDialogOpen}>
      <DialogContent
        showCloseButton={!locked}
        className="rounded-2xl sm:max-w-lg"
      >
        <UpdateStatusDialogBody
          state={state}
          actionPending={actionPending}
          savingUnsaved={savingUnsaved}
          pendingInstallConfirmation={pendingInstallConfirmation}
          onClose={() => setDialogOpen(false)}
          onCheckForUpdates={() => void checkForUpdates()}
          onDownloadUpdate={() => void downloadUpdate()}
          onRequestInstall={() => void installUpdateAndRestart(false)}
          onConfirmInstall={() => void installUpdateAndRestart(true)}
          onSaveAllAndConfirmInstall={() => void saveAllAndInstallUpdate()}
          onDiscardAndConfirmInstall={() =>
            void discardUnsavedAndInstallUpdate()
          }
          onCancelConfirmation={clearPendingInstallConfirmation}
          onReturnToEditing={returnToEditing}
          onOpenExternalUrl={(url) => void openExternalUrl(url)}
          onReportUpdateError={() =>
            openBugReport({
              area: "Auto-Updater & Diagnostics",
              errorId: state.errorId,
            })
          }
        />
      </DialogContent>
    </Dialog>
  );
}
