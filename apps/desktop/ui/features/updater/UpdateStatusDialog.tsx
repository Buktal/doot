/**
 * ZCode-style desktop update modal dialog presenting version metadata, sanitized Markdown release notes,
 * streaming download progress, retryable error details with Doot Error ID, Linux `.deb` fallback links,
 * and safe-exit confirmation when active Agent turns or pending approvals are present.
 */
import { cva } from "class-variance-authority";
import {
  AlertCircle,
  AlertTriangle,
  CalendarDays,
  Download,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import type { DesktopUpdateState, TurnStatus } from "@/agent/types";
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
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import { providerDisplayLabel } from "@/features/workspaces/workspaceUtils";
import {
  formatDownloadProgressSummary,
  formatPackagingKindLabel,
  formatReleaseDate,
  getUpdateErrorContextKey,
  isUpdateDialogLocked,
  resolveExternalDownloadUrl,
  resolveTargetUpdateVersion,
} from "./updaterFormat";
import {
  type PendingUpdateInstallConfirmation,
  useUpdaterStore,
} from "./updaterStore";

const confirmStatusPillVariants = cva(
  "h-5 rounded-md border px-1.5 text-ui-xs font-normal",
  {
    variants: {
      tone: {
        active:
          "border-border-subtle bg-info-surface text-info-surface-foreground",
        stopping:
          "border-border-subtle bg-warning-surface text-warning-surface-foreground",
        pending:
          "border-warning bg-warning-surface text-warning-surface-foreground",
      },
    },
  },
);

export interface UpdateStatusDialogBodyProps {
  state: DesktopUpdateState;
  actionPending: boolean;
  pendingInstallConfirmation: PendingUpdateInstallConfirmation | null;
  onClose: () => void;
  onCheckForUpdates: () => void;
  onDownloadUpdate: () => void;
  onRequestInstall: () => void;
  onConfirmInstall: () => void;
  onCancelConfirmation: () => void;
  onOpenExternalUrl: (url: string) => void;
}

// Maps active turn statuses to localized exit-confirmation badge keys.
function confirmTurnStatusKey(status: TurnStatus): string {
  if (status === "queued") return "thread.statusQueued";
  if (status === "starting") return "thread.statusStarting";
  if (status === "stopping") return "thread.statusStopping";
  return "thread.statusRunning";
}

// Resolves the dialog title and description i18n keys for the current updater phase or confirmation step.
function resolveDialogCopyKeys(
  state: DesktopUpdateState,
  confirmingExit: boolean,
): { titleKey: string; descriptionKey: string } {
  if (confirmingExit) {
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

// Renders active turns and pending approval/question requests blocking immediate update restart.
function UpdateDialogExitConfirmSection({
  confirmation,
}: {
  confirmation: PendingUpdateInstallConfirmation;
}) {
  const { t } = useTranslation();
  const activeTurns = confirmation.summary.activeTurns;
  const pendingInteractions = confirmation.summary.pendingInteractions;
  const hasDetailedItems =
    activeTurns.length > 0 || pendingInteractions.length > 0;

  return (
    <div
      data-testid="update-dialog-exit-confirm"
      className="flex max-h-60 flex-col gap-3 overflow-y-auto py-1"
    >
      {!hasDetailedItems && (
        <div className="flex items-start gap-2.5 rounded-xl border border-warning bg-warning-surface px-3.5 py-2.5 text-ui-sm text-warning-surface-foreground">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
          <span>
            {t("updater.confirmActiveSummary", {
              turns: confirmation.activeTurns,
              approvals: confirmation.pendingApprovals,
            })}
          </span>
        </div>
      )}

      {activeTurns.length > 0 && (
        <section className="flex flex-col gap-1.5">
          <span className="text-ui-xs font-medium text-muted-foreground">
            {t("exit.activeTurnsHeading", { count: activeTurns.length })}
          </span>
          <div className="flex flex-col gap-1.5">
            {activeTurns.map((turn) => (
              <div
                key={turn.turnId}
                className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate text-ui-control font-medium text-card-foreground">
                    {turn.threadTitle ?? t("thread.untitled")}
                  </span>
                  <span className="text-ui-xs text-muted-foreground">
                    {providerDisplayLabel(turn.provider)}
                  </span>
                </div>
                <Badge
                  variant="secondary"
                  className={confirmStatusPillVariants({
                    tone: turn.status === "stopping" ? "stopping" : "active",
                  })}
                >
                  {t(confirmTurnStatusKey(turn.status))}
                </Badge>
              </div>
            ))}
          </div>
        </section>
      )}

      {activeTurns.length > 0 && pendingInteractions.length > 0 && (
        <Separator />
      )}

      {pendingInteractions.length > 0 && (
        <section className="flex flex-col gap-1.5">
          <div className="flex items-center gap-1.5">
            <ShieldAlert className="size-3.5 text-warning" />
            <span className="text-ui-xs font-medium text-muted-foreground">
              {t("exit.pendingInteractionsHeading", {
                count: pendingInteractions.length,
              })}
            </span>
          </div>
          <div className="flex flex-col gap-1.5">
            {pendingInteractions.map((item) => (
              <div
                key={item.requestId}
                className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-card px-3 py-2"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate text-ui-control font-medium text-card-foreground">
                    {item.summary || t("exit.pendingInteractionFallback")}
                  </span>
                  <span className="truncate text-ui-xs text-muted-foreground">
                    {item.threadTitle ?? t("thread.untitled")}
                  </span>
                </div>
                <Badge
                  variant="secondary"
                  className={confirmStatusPillVariants({ tone: "pending" })}
                >
                  {item.kind === "question"
                    ? t("exit.kindQuestion")
                    : t("exit.kindApproval")}
                </Badge>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

// Renders recoverable updater failure details including traceable Doot Error ID.
function UpdateDialogErrorBanner({ state }: { state: DesktopUpdateState }) {
  const { t } = useTranslation();
  const hasError =
    state.status === "error" ||
    state.errorId !== null ||
    state.errorContext !== null;
  if (!hasError) return null;

  return (
    <div
      data-testid="update-dialog-error"
      role="alert"
      className="flex items-start gap-2.5 rounded-xl border border-destructive bg-destructive-surface px-3.5 py-3 text-destructive-surface-foreground"
    >
      <AlertCircle className="mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="text-ui-control font-semibold">
          {t(getUpdateErrorContextKey(state.errorContext))}
        </span>
        <span className="break-words text-ui-sm">
          {state.message ?? t("updater.errorFallbackMessage")}
        </span>
        {state.errorId && (
          <span className="font-mono text-ui-xs tabular-nums">
            {t("updater.errorIdLabel")}: {state.errorId}
          </span>
        )}
      </div>
    </div>
  );
}

// Renders the action footer appropriate for the current update phase or safe-exit confirmation step.
function UpdateDialogFooter({
  state,
  actionPending,
  pendingInstallConfirmation,
  onClose,
  onCheckForUpdates,
  onDownloadUpdate,
  onRequestInstall,
  onConfirmInstall,
  onCancelConfirmation,
  onOpenExternalUrl,
}: UpdateStatusDialogBodyProps) {
  const { t } = useTranslation();
  const locked = isUpdateDialogLocked(state.status);
  const externalUrl = resolveExternalDownloadUrl(state);
  const isManualOnly =
    !state.inAppUpdateSupported && state.availableVersion !== null;

  if (pendingInstallConfirmation) {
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

      {isManualOnly ? (
        <Button
          type="button"
          onClick={() => onOpenExternalUrl(externalUrl)}
          className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
        >
          <ExternalLink data-icon="inline-start" />
          <span>{t("updater.manualDownloadAction")}</span>
        </Button>
      ) : state.status === "downloaded" ? (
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
      ) : state.status === "available" ? (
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
            {state.canRetry &&
            (state.errorContext === "download" ||
              state.errorContext === "verify")
              ? t("updater.retryDownloadAction")
              : t("updater.downloadAction")}
          </span>
        </Button>
      ) : state.status === "error" ? (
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
          <span>{t("updater.retryCheckAction")}</span>
        </Button>
      ) : state.status === "idle" || state.status === "up-to-date" ? (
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
          <span>{t("updater.checkAction")}</span>
        </Button>
      ) : null}
    </DialogFooter>
  );
}

// Pure dialog content tree shared between the mounted portal dialog and static-markup tests.
export function UpdateStatusDialogBody(props: UpdateStatusDialogBodyProps) {
  const { state, pendingInstallConfirmation } = props;
  const { t, i18n } = useTranslation();

  const targetVersion = resolveTargetUpdateVersion(state);
  const locked = isUpdateDialogLocked(state.status);
  const { titleKey, descriptionKey } = resolveDialogCopyKeys(
    state,
    pendingInstallConfirmation !== null,
  );
  const title = t(titleKey, {
    version: targetVersion ?? state.currentVersion,
  });
  const description = t(descriptionKey);
  const releaseDateLabel = formatReleaseDate(state.releaseDate, i18n.language);
  const packagingLabel = formatPackagingKindLabel(state.packagingKind, t);
  const { percent, detailLabel } = formatDownloadProgressSummary(
    state.downloadProgress,
  );
  const isManualOnly =
    !state.inAppUpdateSupported && state.availableVersion !== null;

  return (
    <>
      <DialogHeader>
        <div className="flex items-start gap-3">
          {pendingInstallConfirmation ? (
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
              {title}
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
          {description}
        </DialogDescription>
      </DialogHeader>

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
        <div className="flex flex-col gap-3">
          <UpdateDialogErrorBanner state={state} />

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

          {state.status === "downloading" && (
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
          )}

          {state.status !== "downloading" && (
            <section className="flex flex-col gap-1.5">
              <span className="text-ui-xs font-medium text-muted-foreground">
                {t("updater.releaseNotesHeading")}
              </span>
              <div className="max-h-56 overflow-y-auto rounded-xl border border-border-subtle bg-card px-4 py-3">
                {state.releaseNotes && state.releaseNotes.trim().length > 0 ? (
                  <MarkdownContent
                    content={state.releaseNotes}
                    className="text-ui-sm"
                  />
                ) : (
                  <p className="text-ui-sm text-muted-foreground">
                    {t("updater.releaseNotesEmpty")}
                  </p>
                )}
              </div>
            </section>
          )}
        </div>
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
  const pendingInstallConfirmation = useUpdaterStore(
    (store) => store.pendingInstallConfirmation,
  );
  const setDialogOpen = useUpdaterStore((store) => store.setDialogOpen);
  const checkForUpdates = useUpdaterStore((store) => store.checkForUpdates);
  const downloadUpdate = useUpdaterStore((store) => store.downloadUpdate);
  const installUpdateAndRestart = useUpdaterStore(
    (store) => store.installUpdateAndRestart,
  );
  const clearPendingInstallConfirmation = useUpdaterStore(
    (store) => store.clearPendingInstallConfirmation,
  );

  const locked = isUpdateDialogLocked(state.status);

  return (
    <Dialog open={open} onOpenChange={setDialogOpen}>
      <DialogContent
        showCloseButton={!locked}
        className="rounded-2xl sm:max-w-lg"
      >
        <UpdateStatusDialogBody
          state={state}
          actionPending={actionPending}
          pendingInstallConfirmation={pendingInstallConfirmation}
          onClose={() => setDialogOpen(false)}
          onCheckForUpdates={() => void checkForUpdates()}
          onDownloadUpdate={() => void downloadUpdate()}
          onRequestInstall={() => void installUpdateAndRestart(false)}
          onConfirmInstall={() => void installUpdateAndRestart(true)}
          onCancelConfirmation={clearPendingInstallConfirmation}
          onOpenExternalUrl={(url) => void openExternalUrl(url)}
        />
      </DialogContent>
    </Dialog>
  );
}
