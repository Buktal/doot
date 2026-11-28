/**
 * Renders the Settings -> About & Diagnostics section using ZCode-style grouped panels.
 * Displays a copyable version control, packaging kind, release notes and GitHub feedback entries,
 * auto-check updates switch, manual update check status & retry, Linux `.deb` download guidance,
 * and local log access.
 */
import {
  ArrowDownToLine,
  Bug,
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  Info,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { DEFAULT_RELEASES_PAGE_URL } from "@/agent/runtimeConstants";
import { type HostInfo, isDesktopHost, openExternalUrl } from "@/agent/shell";
import type { DesktopUpdateState } from "@/agent/types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { openBugReport } from "@/features/shell/bugReportAction";
import { useShellStore } from "@/features/shell/shellStore";
import { VersionCopyButton } from "@/features/shell/VersionCopyButton";
import {
  formatDownloadProgressSummary,
  formatPackagingKindLabel,
  formatReleaseDate,
  resolveExternalDownloadUrl,
  resolveTargetUpdateVersion,
  UpdaterErrorBanner,
  useUpdaterStore,
} from "@/features/updater";

export interface AboutSettingsSectionViewProps {
  hostInfo: HostInfo;
  autoCheckUpdates: boolean;
  updateState: DesktopUpdateState;
  actionPending: boolean;
  desktopHost: boolean;
  diagnosticActionsSlot?: ReactNode;
  onToggleAutoCheckUpdates: (enabled: boolean) => void;
  onCheckForUpdates: () => void;
  onOpenUpdateDialog: () => void;
  onOpenExternalUrl: (url: string) => void;
  onReportBug: () => void;
  onReportUpdateError: () => void;
  onOpenLogDir: () => void;
}

// Renders actionable status badges for `available`, `downloading`, and `downloaded` update states.
function AboutActionableUpdateStatus({
  updateState,
  targetVersion,
  onOpenUpdateDialog,
  onOpenExternalUrl,
}: {
  updateState: DesktopUpdateState;
  targetVersion: string;
  onOpenUpdateDialog: () => void;
  onOpenExternalUrl: (url: string) => void;
}) {
  const { t } = useTranslation();
  const { detailLabel } = formatDownloadProgressSummary(
    updateState.downloadProgress,
  );
  const externalDownloadUrl = resolveExternalDownloadUrl(updateState);

  if (updateState.status === "available") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Badge
          variant="secondary"
          className="border border-success bg-success-surface text-ui-xs font-medium text-success-surface-foreground"
        >
          <ArrowDownToLine className="mr-1 size-3 shrink-0" />
          {t("updater.statusAvailable", { version: targetVersion })}
        </Badge>
        {updateState.inAppUpdateSupported ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={onOpenUpdateDialog}
            className="text-ui-xs"
          >
            {t("updater.viewUpdateAction")}
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => onOpenExternalUrl(externalDownloadUrl)}
            className="text-ui-xs"
          >
            <ExternalLink data-icon="inline-start" />
            {t("updater.manualDownloadAction")}
          </Button>
        )}
      </div>
    );
  }

  if (updateState.status === "downloading") {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 text-ui-sm text-info-surface-foreground">
          <Spinner className="size-3.5" />
          <span className="tabular-nums">
            {detailLabel
              ? t("updater.statusDownloadingProgress", {
                  version: targetVersion,
                  progress: detailLabel,
                })
              : t("updater.statusDownloading", { version: targetVersion })}
          </span>
        </span>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={onOpenUpdateDialog}
          className="text-ui-xs"
        >
          {t("updater.viewProgressAction")}
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Badge
        variant="secondary"
        className="border border-success bg-success-surface text-ui-xs font-medium text-success-surface-foreground"
      >
        {t("updater.statusDownloaded", { version: targetVersion })}
      </Badge>
      <Button
        type="button"
        size="xs"
        onClick={onOpenUpdateDialog}
        className="bg-primary text-ui-xs text-primary-foreground hover:bg-primary-hover"
      >
        <RotateCcw data-icon="inline-start" />
        {t("updater.restartAndInstallAction")}
      </Button>
    </div>
  );
}

// Renders the inline status summary and contextual CTA for the current updater lifecycle state.
function AboutUpdateStatusSummary({
  updateState,
  desktopHost,
  onOpenUpdateDialog,
  onOpenExternalUrl,
}: {
  updateState: DesktopUpdateState;
  desktopHost: boolean;
  onOpenUpdateDialog: () => void;
  onOpenExternalUrl: (url: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const targetVersion =
    resolveTargetUpdateVersion(updateState) ?? updateState.currentVersion;
  const checkedAtLabel = formatReleaseDate(
    updateState.checkedAt,
    i18n.language,
  );

  if (
    updateState.status === "available" ||
    updateState.status === "downloading" ||
    updateState.status === "downloaded"
  ) {
    return (
      <AboutActionableUpdateStatus
        updateState={updateState}
        targetVersion={targetVersion}
        onOpenUpdateDialog={onOpenUpdateDialog}
        onOpenExternalUrl={onOpenExternalUrl}
      />
    );
  }
  if (updateState.status === "checking") {
    return (
      <span className="inline-flex items-center gap-1.5 text-ui-sm text-muted-foreground">
        <Spinner className="size-3.5" />
        <span>{t("updater.statusChecking")}</span>
      </span>
    );
  }
  if (updateState.status === "up-to-date") {
    return (
      <span className="inline-flex items-center gap-1.5 text-ui-sm text-success-surface-foreground">
        <CheckCircle2 className="size-3.5 shrink-0 text-success" />
        <span>
          {checkedAtLabel
            ? t("updater.statusUpToDateCheckedAt", { time: checkedAtLabel })
            : t("updater.statusUpToDate")}
        </span>
      </span>
    );
  }
  if (
    updateState.status === "preparing" ||
    updateState.status === "installing"
  ) {
    return (
      <span className="inline-flex items-center gap-1.5 text-ui-sm text-info-surface-foreground">
        <Spinner className="size-3.5" />
        <span>
          {updateState.status === "preparing"
            ? t("updater.statusPreparing")
            : t("updater.statusInstalling")}
        </span>
      </span>
    );
  }
  if (updateState.status === "disabled") {
    return (
      <span className="text-ui-sm text-muted-foreground">
        {desktopHost
          ? t("updater.statusDisabledDesktop")
          : t("updater.statusDisabledPreview")}
      </span>
    );
  }
  if (updateState.status === "error") return null;

  return (
    <span className="text-ui-sm text-muted-foreground">
      {t("updater.statusIdle")}
    </span>
  );
}

// Renders Linux `.deb` manual package guidance when in-app self-update is unsupported.
function AboutManualPackageGuidance({
  packagingLabel,
  downloadUrl,
  onOpenExternalUrl,
}: {
  packagingLabel: string;
  downloadUrl: string;
  onOpenExternalUrl: (url: string) => void;
}) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="about-deb-manual-guidance"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-info bg-info-surface px-3.5 py-2.5 text-info-surface-foreground"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Info className="mt-0.5 size-4 shrink-0" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-ui-control font-medium">
            {t("updater.manualUpdateTitle", { packaging: packagingLabel })}
          </span>
          <span className="text-ui-sm">
            {t("updater.manualUpdateDescription")}
          </span>
        </div>
      </div>
      <Button
        type="button"
        variant="outline"
        size="xs"
        onClick={() => onOpenExternalUrl(downloadUrl)}
        className="shrink-0 text-ui-xs"
      >
        <ExternalLink data-icon="inline-start" />
        {t("updater.manualDownloadAction")}
      </Button>
    </div>
  );
}

// Renders the manual update check / retry button inside the version header row.
function AboutCheckUpdatesButton({
  status,
  checkBusy,
  onCheckForUpdates,
}: {
  status: DesktopUpdateState["status"];
  checkBusy: boolean;
  onCheckForUpdates: () => void;
}) {
  const { t } = useTranslation();
  const isChecking = status === "checking";

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-testid="about-check-updates-button"
      disabled={checkBusy || status === "disabled"}
      onClick={onCheckForUpdates}
      className="text-ui-control"
    >
      {isChecking ? (
        <Spinner data-icon="inline-start" />
      ) : (
        <RefreshCw data-icon="inline-start" />
      )}
      <span>
        {isChecking
          ? t("updater.checkingAction")
          : status === "error"
            ? t("updater.retryCheckAction")
            : t("updater.checkAction")}
      </span>
    </Button>
  );
}

// Renders the version header row, manual update check button, error banner, and Linux `.deb` notice.
function AboutVersionAndUpdateRow({
  hostInfo,
  updateState,
  actionPending,
  desktopHost,
  onCheckForUpdates,
  onOpenUpdateDialog,
  onOpenExternalUrl,
  onReportUpdateError,
}: Pick<
  AboutSettingsSectionViewProps,
  | "hostInfo"
  | "updateState"
  | "actionPending"
  | "desktopHost"
  | "onCheckForUpdates"
  | "onOpenUpdateDialog"
  | "onOpenExternalUrl"
  | "onReportUpdateError"
>) {
  const { t } = useTranslation();
  const displayVersion = updateState.currentVersion || hostInfo.version;
  const packagingLabel = formatPackagingKindLabel(updateState.packagingKind, t);
  const checkBusy =
    actionPending ||
    updateState.status === "checking" ||
    updateState.status === "downloading" ||
    updateState.status === "preparing" ||
    updateState.status === "installing";
  const showManualPackageGuidance =
    !updateState.inAppUpdateSupported &&
    (updateState.packagingKind === "deb" ||
      updateState.availableVersion !== null);

  return (
    <div className="flex flex-col gap-3 px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ui-base font-medium text-foreground">
              {t("settings.versionLabel")}
            </span>
            <VersionCopyButton
              version={displayVersion}
              testId="about-settings-copy-version-button"
            />
            <Badge variant="secondary" className="text-ui-xs font-normal">
              {packagingLabel}
            </Badge>
          </div>
          <AboutUpdateStatusSummary
            updateState={updateState}
            desktopHost={desktopHost}
            onOpenUpdateDialog={onOpenUpdateDialog}
            onOpenExternalUrl={onOpenExternalUrl}
          />
        </div>

        <AboutCheckUpdatesButton
          status={updateState.status}
          checkBusy={checkBusy}
          onCheckForUpdates={onCheckForUpdates}
        />
      </div>

      <UpdaterErrorBanner
        state={updateState}
        testId="about-update-error"
        retryDisabled={checkBusy}
        onRetry={
          updateState.status === "available" ||
          updateState.status === "downloaded"
            ? onOpenUpdateDialog
            : onCheckForUpdates
        }
        onReportIssue={onReportUpdateError}
      />

      {showManualPackageGuidance && (
        <AboutManualPackageGuidance
          packagingLabel={packagingLabel}
          downloadUrl={resolveExternalDownloadUrl(updateState)}
          onOpenExternalUrl={onOpenExternalUrl}
        />
      )}
    </div>
  );
}

// Renders Release Notes, GitHub Feedback, and Auto-Check Updates rows inside the About panel.
function AboutLinksAndPreferencesRows({
  autoCheckUpdates,
  onOpenExternalUrl,
  onReportBug,
  onToggleAutoCheckUpdates,
}: Pick<
  AboutSettingsSectionViewProps,
  | "autoCheckUpdates"
  | "onOpenExternalUrl"
  | "onReportBug"
  | "onToggleAutoCheckUpdates"
>) {
  const { t } = useTranslation();

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-ui-base font-medium text-foreground">
            {t("settings.releaseNotesLabel")}
          </span>
          <span className="text-ui-sm text-muted-foreground">
            {t("settings.releaseNotesSummary")}
          </span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onOpenExternalUrl(DEFAULT_RELEASES_PAGE_URL)}
          className="shrink-0 text-ui-control"
        >
          <ExternalLink data-icon="inline-start" />
          {t("settings.viewReleasesAction")}
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-ui-base font-medium text-foreground">
            {t("settings.feedbackLabel")}
          </span>
          <span className="text-ui-sm text-muted-foreground">
            {t("settings.feedbackSummary")}
          </span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="about-report-bug-button"
          onClick={onReportBug}
          className="shrink-0 text-ui-control"
        >
          <Bug data-icon="inline-start" />
          {t("settings.reportBugAction")}
        </Button>
      </div>

      <div className="flex items-center justify-between gap-4 px-5 py-4">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-ui-base font-medium text-foreground">
            {t("settings.autoCheckUpdatesLabel")}
          </span>
          <span className="text-ui-sm text-muted-foreground">
            {t("settings.autoCheckUpdatesHint")}
          </span>
        </div>
        <Switch
          data-testid="about-auto-check-updates-switch"
          aria-label={t("settings.autoCheckUpdatesLabel")}
          checked={autoCheckUpdates}
          onCheckedChange={(checked) => onToggleAutoCheckUpdates(checked)}
        />
      </div>
    </>
  );
}

// Stateless Settings -> About view organized into ZCode-style grouped panels.
export function AboutSettingsSectionView(props: AboutSettingsSectionViewProps) {
  const {
    hostInfo,
    autoCheckUpdates,
    diagnosticActionsSlot,
    onToggleAutoCheckUpdates,
    onOpenExternalUrl,
    onReportBug,
    onOpenLogDir,
  } = props;
  const { t } = useTranslation();

  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1.5">
          <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
            {t("settings.aboutTitle")}
          </h1>
          <p className="text-ui-sm text-muted-foreground">
            {t("settings.aboutDescription")}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {diagnosticActionsSlot}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!hostInfo.logDir}
            onClick={onOpenLogDir}
            className="text-ui-control"
          >
            <FolderOpen data-icon="inline-start" />
            {t("settings.openLogDir")}
          </Button>
        </div>
      </div>

      <div className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel">
        <AboutVersionAndUpdateRow
          hostInfo={props.hostInfo}
          updateState={props.updateState}
          actionPending={props.actionPending}
          desktopHost={props.desktopHost}
          onCheckForUpdates={props.onCheckForUpdates}
          onOpenUpdateDialog={props.onOpenUpdateDialog}
          onOpenExternalUrl={props.onOpenExternalUrl}
          onReportUpdateError={props.onReportUpdateError}
        />

        <AboutLinksAndPreferencesRows
          autoCheckUpdates={autoCheckUpdates}
          onOpenExternalUrl={onOpenExternalUrl}
          onReportBug={onReportBug}
          onToggleAutoCheckUpdates={onToggleAutoCheckUpdates}
        />
      </div>

      <div className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel">
        <div className="flex flex-col gap-1 px-5 py-4">
          <span className="text-ui-base font-medium text-foreground">
            {t("settings.logDirLabel")}
          </span>
          <span
            title={hostInfo.logDir ?? undefined}
            className="truncate font-mono text-ui-sm text-muted-foreground"
          >
            {hostInfo.logDir ?? t("settings.logDirUnavailable")}
          </span>
        </div>
      </div>
    </>
  );
}

// Store-connected Settings -> About section mounted inside SettingsView.
export function AboutSettingsSection({
  diagnosticActionsSlot,
}: {
  diagnosticActionsSlot?: ReactNode;
}) {
  const hostInfo = useShellStore((state) => state.hostInfo);
  const autoCheckUpdates = useShellStore(
    (state) => state.settings.autoCheckUpdates,
  );
  const setAutoCheckUpdates = useShellStore(
    (state) => state.setAutoCheckUpdates,
  );
  const openLogDir = useShellStore((state) => state.openLogDir);
  const updateState = useUpdaterStore((state) => state.state);
  const actionPending = useUpdaterStore((state) => state.actionPending);
  const checkForUpdates = useUpdaterStore((state) => state.checkForUpdates);
  const setDialogOpen = useUpdaterStore((state) => state.setDialogOpen);

  return (
    <AboutSettingsSectionView
      hostInfo={hostInfo}
      autoCheckUpdates={autoCheckUpdates}
      updateState={updateState}
      actionPending={actionPending}
      desktopHost={isDesktopHost()}
      diagnosticActionsSlot={diagnosticActionsSlot}
      onToggleAutoCheckUpdates={(enabled) => void setAutoCheckUpdates(enabled)}
      onCheckForUpdates={() => void checkForUpdates()}
      onOpenUpdateDialog={() => setDialogOpen(true)}
      onOpenExternalUrl={(url) => void openExternalUrl(url)}
      onReportBug={() => openBugReport()}
      onReportUpdateError={() =>
        openBugReport({
          area: "Auto-Updater & Diagnostics",
          errorId: updateState.errorId,
        })
      }
      onOpenLogDir={() => void openLogDir()}
    />
  );
}
