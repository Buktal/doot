/**
 * Pre-export Diagnostic Bundle preview and confirmation modal dialog.
 * Displays offline privacy guarantees, excluded stores, manifest file sizes, 10 MiB truncation notices,
 * and tabbed redacted excerpts before delegating atomic `.zip` export to the desktop host.
 */
import {
  AlertCircle,
  AlertTriangle,
  Bug,
  CheckCircle2,
  Download,
  FileArchive,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { DIAGNOSTIC_BUNDLE_MAX_BYTES } from "@/agent/runtimeConstants";
import {
  exportDiagnosticBundle,
  openExternalUrl,
  previewDiagnosticBundle,
} from "@/agent/shell";
import type { DiagnosticBundlePreview } from "@/agent/types";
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
import { Spinner } from "@/components/ui/spinner";
import { useShellStore } from "@/features/shell/shellStore";
import { formatStorageBytes } from "@/features/storage/storageUtils";
import { useUpdaterStore } from "@/features/updater";
import { buildBugReportUrl } from "@/lib/feedbackLinks";
import { cn } from "@/lib/utils";
import {
  countTotalRedactions,
  createDiagnosticBundleController,
  createInitialDiagnosticBundleState,
  type DiagnosticBundleDialogState,
  formatDiagnosticTimeRange,
} from "./diagnosticBundleModel";

export interface DiagnosticBundleDialogViewProps {
  open: boolean;
  state: DiagnosticBundleDialogState;
  onOpenChange: (open: boolean) => void;
  onRefresh: () => void;
  onSelectExcerpt: (path: string) => void;
  onConfirmExport: () => void;
}

// Renders offline privacy guarantees, excluded local stores, and redaction replacement totals.
function DiagnosticBundlePrivacyCard({
  preview,
}: {
  preview: DiagnosticBundlePreview;
}) {
  const { t } = useTranslation();
  const totalRedactions = countTotalRedactions(preview);

  return (
    <section
      aria-label={t("diagnostics.privacyTitle")}
      className="flex flex-col gap-2.5 rounded-xl border border-border-subtle bg-panel p-4"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-foreground">
          <ShieldCheck className="size-4 shrink-0 text-success" />
          <h2 className="text-ui-control font-semibold">
            {t("diagnostics.privacyTitle")}
          </h2>
        </div>
        <Badge
          variant="secondary"
          className="rounded-full bg-surface text-ui-xs font-normal text-muted-foreground"
        >
          {t("diagnostics.offlineOnlyBadge")}
        </Badge>
      </div>

      <ul className="flex flex-col gap-1 text-ui-sm text-muted-foreground">
        <li>{t("diagnostics.guaranteeSecrets")}</li>
        <li>{t("diagnostics.guaranteePaths")}</li>
        <li>
          {t("diagnostics.guaranteeExcludedStores", {
            stores: preview.excludedStores.join(", "),
          })}
        </li>
      </ul>

      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        <Badge
          variant="secondary"
          className="bg-surface font-mono text-ui-xs tabular-nums text-foreground"
        >
          {t("diagnostics.redactionTotalBadge", { count: totalRedactions })}
        </Badge>
        <span className="text-ui-xs text-subtle-foreground">
          {t("diagnostics.redactionBreakdown", {
            secrets:
              preview.redactionSummary.secretReplacements +
              preview.redactionSummary.sensitiveFieldReplacements,
            home: preview.redactionSummary.homePathReplacements,
            workspaces: preview.redactionSummary.workspacePathReplacements,
          })}
        </span>
      </div>
    </section>
  );
}

// Renders archive size vs. 10 MiB budget, included event range, and overflow truncation notice.
function DiagnosticBundleBudgetCard({
  preview,
  locale,
}: {
  preview: DiagnosticBundlePreview;
  locale: string;
}) {
  const { t } = useTranslation();
  const formattedRange = formatDiagnosticTimeRange(
    preview.includedTimeRange,
    locale,
  );

  return (
    <section className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-panel p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ui-control font-medium text-foreground">
          {t("diagnostics.summaryHeading")}
        </span>
        <span className="font-mono text-ui-sm tabular-nums text-foreground">
          {t("diagnostics.sizeVsLimit", {
            compressed: formatStorageBytes(preview.totalCompressedBytes),
            limit: formatStorageBytes(
              preview.maxBytes || DIAGNOSTIC_BUNDLE_MAX_BYTES,
            ),
          })}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-ui-xs text-muted-foreground">
        <span>
          {t("diagnostics.eventsIncluded", {
            included: preview.includedEvents,
            priority: preview.includedErrorWarnEvents,
          })}
        </span>
        {formattedRange && (
          <span className="font-mono tabular-nums">
            {t("diagnostics.timeRangeLabel", { range: formattedRange })}
          </span>
        )}
      </div>

      {preview.truncated && (
        <div
          data-testid="diagnostic-bundle-truncated-notice"
          role="status"
          className="mt-1 flex items-start gap-2.5 rounded-lg border border-warning bg-warning-surface px-3 py-2.5 text-warning-surface-foreground"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-ui-control font-semibold">
              {t("diagnostics.truncatedTitle")}
            </span>
            <span className="text-ui-sm">
              {t("diagnostics.truncatedDescription", {
                omitted: preview.omittedEvents,
                priority: preview.includedErrorWarnEvents,
                limit: formatStorageBytes(preview.maxBytes),
              })}
            </span>
          </div>
        </div>
      )}
    </section>
  );
}

// Renders the whitelisted archive file manifest and tabbed redacted file excerpts.
function DiagnosticBundleManifestAndExcerpts({
  preview,
  activeExcerptPath,
  onSelectExcerpt,
}: {
  preview: DiagnosticBundlePreview;
  activeExcerptPath: string | null;
  onSelectExcerpt: (path: string) => void;
}) {
  const { t } = useTranslation();
  const activeExcerpt =
    preview.excerpts.find((item) => item.path === activeExcerptPath) ??
    preview.excerpts[0] ??
    null;

  return (
    <>
      <section className="flex flex-col overflow-hidden rounded-xl border border-border-subtle bg-panel">
        <div className="flex items-center justify-between border-b border-border-subtle px-4 py-2.5">
          <span className="text-ui-control font-medium text-foreground">
            {t("diagnostics.manifestFilesTitle")}
          </span>
          <span className="font-mono text-ui-xs tabular-nums text-muted-foreground">
            {t("diagnostics.fileCount", { count: preview.files.length })}
          </span>
        </div>
        <div className="divide-y divide-border-subtle">
          {preview.files.map((file) => (
            <div
              key={file.path}
              className="flex items-center justify-between gap-3 px-4 py-2"
            >
              <span className="min-w-0 truncate font-mono text-ui-xs text-foreground">
                {file.path}
              </span>
              <span className="shrink-0 font-mono text-ui-xs tabular-nums text-muted-foreground">
                {formatStorageBytes(file.uncompressedBytes)} →{" "}
                {formatStorageBytes(file.compressedBytes)}
              </span>
            </div>
          ))}
        </div>
      </section>

      {preview.excerpts.length > 0 && activeExcerpt && (
        <section className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-panel p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-ui-control font-medium text-foreground">
              {t("diagnostics.excerptPreviewTitle")}
            </span>
            {activeExcerpt.truncated && (
              <span className="text-ui-xs text-subtle-foreground">
                {t("diagnostics.excerptTruncatedHint", {
                  total: formatStorageBytes(activeExcerpt.totalBytes),
                })}
              </span>
            )}
          </div>

          <div
            role="tablist"
            aria-label={t("diagnostics.excerptTabsLabel")}
            className="flex flex-wrap gap-1"
          >
            {preview.excerpts.map((excerpt) => {
              const selected = excerpt.path === activeExcerpt.path;
              return (
                <button
                  key={excerpt.path}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => onSelectExcerpt(excerpt.path)}
                  className={cn(
                    "rounded-md border px-2.5 py-1 font-mono text-ui-xs transition-colors",
                    selected
                      ? "border-border bg-selected font-medium text-foreground"
                      : "border-transparent bg-surface text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                  )}
                >
                  {excerpt.path}
                </button>
              );
            })}
          </div>

          <pre
            data-testid="diagnostic-bundle-excerpt"
            className="max-h-48 overflow-auto rounded-lg border border-border-subtle bg-background p-3 font-mono text-ui-xs leading-relaxed text-foreground whitespace-pre-wrap break-all"
          >
            {activeExcerpt.content}
          </pre>
        </section>
      )}
    </>
  );
}

// Renders saved, cancelled, or error status feedback after invoking offline `.zip` export.
function DiagnosticBundleExportFeedback({
  exportPhase,
  onReportIssue,
}: {
  exportPhase: DiagnosticBundleDialogState["exportPhase"];
  onReportIssue?: () => void;
}) {
  const { t } = useTranslation();

  if (exportPhase.kind === "saved") {
    const handleReportIssue = () => {
      if (onReportIssue) {
        onReportIssue();
        return;
      }
      const { hostInfo } = useShellStore.getState();
      const updateState = useUpdaterStore.getState().state;
      const href = buildBugReportUrl({
        version: updateState.currentVersion || hostInfo.version,
        platform: hostInfo.platform,
        packagingKind: updateState.packagingKind,
        area: "Auto-Updater & Diagnostics",
      });
      void openExternalUrl(href);
    };

    return (
      <div
        data-testid="diagnostic-bundle-export-saved"
        role="status"
        className="flex flex-col gap-2.5 rounded-xl border border-success bg-success-surface px-3.5 py-2.5 text-success-surface-foreground"
      >
        <div className="flex items-start gap-2.5">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-ui-control font-semibold">
              {t("diagnostics.exportSavedTitle")}
            </span>
            <span className="break-all font-mono text-ui-xs">
              {exportPhase.result.filePath
                ? t("diagnostics.exportSavedDetail", {
                    path: exportPhase.result.filePath,
                    size: formatStorageBytes(exportPhase.result.bytesWritten),
                  })
                : t("diagnostics.exportSavedGeneric", {
                    size: formatStorageBytes(exportPhase.result.bytesWritten),
                  })}
            </span>
            <span className="pt-0.5 text-ui-sm">
              {t("diagnostics.exportSavedAttachHint")}
            </span>
          </div>
        </div>
        <div className="flex justify-end">
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="diagnostic-bundle-report-issue-button"
            onClick={handleReportIssue}
            className="text-ui-xs"
          >
            <Bug data-icon="inline-start" />
            {t("diagnostics.reportIssueOnGitHub")}
          </Button>
        </div>
      </div>
    );
  }
  if (exportPhase.kind === "cancelled") {
    return (
      <div
        data-testid="diagnostic-bundle-export-cancelled"
        role="status"
        className="rounded-xl border border-border-subtle bg-surface px-3.5 py-2 text-ui-sm text-muted-foreground"
      >
        {t("diagnostics.exportCancelledNotice")}
      </div>
    );
  }
  if (exportPhase.kind === "error") {
    return (
      <div
        data-testid="diagnostic-bundle-export-error"
        role="alert"
        className="flex items-start gap-2.5 rounded-xl border border-destructive bg-destructive-surface px-3.5 py-2.5 text-destructive-surface-foreground"
      >
        <AlertCircle className="mt-0.5 size-4 shrink-0" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-ui-control font-semibold">
            {t("diagnostics.exportFailedTitle")}
          </span>
          <span className="break-words text-ui-sm">
            {exportPhase.message || t("diagnostics.exportFailedFallback")}
          </span>
        </div>
      </div>
    );
  }
  return null;
}

// Pure presentational body for the Diagnostic Bundle preview modal so unit tests can verify SSR markup directly.
export function DiagnosticBundleDialogBody({
  state,
  onRefresh,
  onSelectExcerpt,
  onReportIssue,
}: {
  state: DiagnosticBundleDialogState;
  onRefresh: () => void;
  onSelectExcerpt: (path: string) => void;
  onReportIssue?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { loading, preview, loadError, activeExcerptPath, exportPhase } = state;

  if (loading && !preview) {
    return (
      <div
        data-testid="diagnostic-bundle-loading"
        className="flex min-h-48 flex-col items-center justify-center gap-3 rounded-xl border border-border-subtle bg-panel px-6 py-10 text-muted-foreground"
      >
        <Spinner className="size-5" />
        <span className="text-ui-control">
          {t("diagnostics.loadingPreview")}
        </span>
      </div>
    );
  }

  if (loadError) {
    return (
      <div
        data-testid="diagnostic-bundle-load-error"
        role="alert"
        className="flex flex-col gap-3 rounded-xl border border-destructive bg-destructive-surface p-4 text-destructive-surface-foreground"
      >
        <div className="flex items-start gap-2.5">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-ui-control font-semibold">
              {t("diagnostics.previewFailedTitle")}
            </span>
            <span className="break-words text-ui-sm">
              {loadError || t("diagnostics.previewFailedFallback")}
            </span>
          </div>
        </div>
        <div className="flex justify-end">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onRefresh}
            className="text-ui-control"
          >
            <RefreshCw data-icon="inline-start" />
            {t("diagnostics.retryPreview")}
          </Button>
        </div>
      </div>
    );
  }

  if (!preview) {
    return null;
  }

  return (
    <div className="flex min-h-0 flex-col gap-3.5 overflow-y-auto pr-0.5">
      <DiagnosticBundlePrivacyCard preview={preview} />
      <DiagnosticBundleBudgetCard preview={preview} locale={i18n.language} />
      <DiagnosticBundleManifestAndExcerpts
        preview={preview}
        activeExcerptPath={activeExcerptPath}
        onSelectExcerpt={onSelectExcerpt}
      />
      <DiagnosticBundleExportFeedback
        exportPhase={exportPhase}
        onReportIssue={onReportIssue}
      />
    </div>
  );
}

// Top-level dialog connected to `useShellStore.diagnosticBundleOpen` and host diagnostic bundle IPC.
export function DiagnosticBundleDialog() {
  const { t } = useTranslation();
  const open = useShellStore((state) => state.diagnosticBundleOpen);
  const setDiagnosticBundleOpen = useShellStore(
    (state) => state.setDiagnosticBundleOpen,
  );
  const hostInfo = useShellStore((state) => state.hostInfo);
  const updateState = useUpdaterStore((state) => state.state);
  const [dialogState, setDialogState] = useState<DiagnosticBundleDialogState>(
    createInitialDiagnosticBundleState,
  );

  const controller = useMemo(
    () =>
      createDiagnosticBundleController(
        {
          loadPreview: previewDiagnosticBundle,
          exportBundle: exportDiagnosticBundle,
        },
        setDialogState,
      ),
    [],
  );

  useEffect(() => {
    if (open) {
      void controller.loadPreview();
    } else {
      controller.reset();
    }
  }, [open, controller]);

  const exporting = dialogState.exportPhase.kind === "exporting";

  return (
    <Dialog open={open} onOpenChange={setDiagnosticBundleOpen}>
      <DialogContent className="flex max-h-[85vh] flex-col rounded-2xl sm:max-w-2xl">
        <DialogHeader className="shrink-0">
          <div className="flex items-center justify-between gap-3 pr-6">
            <div className="flex items-center gap-2">
              <FileArchive className="size-5 shrink-0 text-foreground" />
              <DialogTitle className="text-ui-xl font-semibold text-foreground">
                {t("diagnostics.dialogTitle")}
              </DialogTitle>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("diagnostics.refreshPreview")}
              disabled={dialogState.loading || exporting}
              onClick={() => void controller.loadPreview()}
              className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            >
              <RefreshCw
                className={cn(dialogState.loading && "animate-spin")}
              />
            </Button>
          </div>
          <DialogDescription className="text-ui-sm text-muted-foreground">
            {t("diagnostics.dialogDescription")}
          </DialogDescription>
        </DialogHeader>

        <DiagnosticBundleDialogBody
          state={dialogState}
          onRefresh={() => void controller.loadPreview()}
          onSelectExcerpt={(path) => controller.selectExcerpt(path)}
          onReportIssue={() =>
            void openExternalUrl(
              buildBugReportUrl({
                version: updateState.currentVersion || hostInfo.version,
                platform: hostInfo.platform,
                packagingKind: updateState.packagingKind,
                area: "Auto-Updater & Diagnostics",
              }),
            )
          }
        />

        <DialogFooter className="shrink-0 gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            disabled={exporting}
            onClick={() => setDiagnosticBundleOpen(false)}
            className="text-ui-control"
          >
            {t("diagnostics.close")}
          </Button>
          <Button
            type="button"
            disabled={dialogState.loading || !dialogState.preview || exporting}
            onClick={() => void controller.confirmExport()}
            className="bg-primary text-ui-control text-primary-foreground hover:bg-primary-hover"
          >
            {exporting ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <Download data-icon="inline-start" />
            )}
            {exporting
              ? t("diagnostics.savingAction")
              : t("diagnostics.saveBundleAction")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
