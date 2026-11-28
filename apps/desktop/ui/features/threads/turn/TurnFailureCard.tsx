/**
 * Calm ZCode-style inline turn failure card with modal raw-detail inspection,
 * structured diagnostic clipboard copy (including Doot Error ID), and latest-turn retry action.
 */
import {
  AlertCircle,
  AlertTriangle,
  Bug,
  Check,
  Copy,
  FileText,
  RotateCcw,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import type { FailureCategory, FailureDetail } from "@/agent/types";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useShellStore } from "@/features/shell/shellStore";
import { useUpdaterStore } from "@/features/updater";
import { buildBugReportUrl } from "@/lib/feedbackLinks";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { cn } from "@/lib/utils";
import type { SearchTargetHighlight } from "../timeline/timelineModel";
import { formatFailureDiagnosticsText } from "./turnFailureModel";

/** Localized category labels indexed exhaustively by FailureCategory. */
const FAILURE_CATEGORY_KEYS: Record<FailureCategory, string> = {
  auth: "thread.failureCategoryAuth",
  rate_limit: "thread.failureCategoryRateLimit",
  network: "thread.failureCategoryNetwork",
  provider: "thread.failureCategoryProvider",
  process: "thread.failureCategoryProcess",
  internal: "thread.failureCategoryInternal",
  unknown: "thread.failureCategoryUnknown",
};

interface CopyDiagnosticsButtonProps {
  copied: boolean;
  onClick: () => void;
  testId?: string;
}

// Shared copy-diagnostics button reused by both the inline failure card and detail modal.
function CopyDiagnosticsButton({
  copied,
  onClick,
  testId,
}: CopyDiagnosticsButtonProps) {
  const { t } = useTranslation();
  return (
    <Button
      type="button"
      variant="secondary"
      size="xs"
      data-testid={testId}
      onClick={onClick}
      className="gap-1.5 text-ui-xs"
    >
      {copied ? (
        <Check className="size-3 text-success" />
      ) : (
        <Copy className="size-3" />
      )}
      <span>
        {copied
          ? t("thread.failureDiagnosticsCopied")
          : t("thread.failureCopyDiagnostics")}
      </span>
    </Button>
  );
}

interface TurnFailureCardProps {
  detail: FailureDetail;
  canRetry: boolean;
  retryDisabled: boolean;
  onRetry: () => void;
  onReportIssue?: () => void;
  targetId?: string;
  searchHighlight?: SearchTargetHighlight;
}

// Renders a turn-level failure banner inline, keeping full raw details inside a modal dialog to avoid scroll jumps.
export function TurnFailureCard({
  detail,
  canRetry,
  retryDisabled,
  onRetry,
  onReportIssue,
  targetId,
  searchHighlight = "none",
}: TurnFailureCardProps) {
  const { t } = useTranslation();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [copied, copyText] = useCopyFeedback();

  const categoryName = t(FAILURE_CATEGORY_KEYS[detail.category]);
  const summaryText = detail.summary || t("thread.turnFailedFallback");
  // Offer the details modal whenever redacted raw details exist or summary itself is long/multi-line.
  const modalDetailText =
    detail.rawDetail ??
    (summaryText.includes("\n") || summaryText.length > 200
      ? summaryText
      : null);

  // Copies complete structured failure diagnostics including category, summary, Doot Error ID, and raw details.
  const handleCopyDiagnostics = () => {
    const payload = formatFailureDiagnosticsText(detail, {
      heading: t("thread.failureDiagnosticsHeading"),
      categoryLabel: t("thread.failureDiagnosticsCategory"),
      categoryName,
      codeLabel: t("thread.failureDiagnosticsCode"),
      errorIdLabel: t("thread.failureErrorIdLabel"),
      summaryLabel: t("thread.failureDiagnosticsSummary"),
      detailLabel: t("thread.failureDiagnosticsDetail"),
      truncatedNotice: t("thread.failureDetailTruncatedNotice"),
    });
    void copyText(payload);
  };

  // Opens a privacy-safe prefilled GitHub bug report carrying only version, environment, area, and Doot Error ID.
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
      area: "Thread & Turn Execution",
      errorId: detail.errorId,
    });
    void openExternalUrl(href);
  };

  return (
    <div
      data-testid="turn-failure-card"
      data-search-target-id={targetId}
      data-failure-category={detail.category}
      className={cn(
        "flex flex-col gap-2.5 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-foreground",
        searchHighlight === "active" && "ring-1 ring-ring",
        searchHighlight === "match" && "ring-1 ring-border-hover",
      )}
    >
      <div className="flex items-start gap-2.5">
        <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center rounded-md bg-destructive-surface px-1.5 py-0.5 text-ui-xs font-medium text-destructive-surface-foreground">
              {categoryName}
            </span>
            {detail.code && (
              <span className="font-mono text-ui-xs text-muted-foreground">
                {detail.code}
              </span>
            )}
          </div>
          <p className="m-0 text-ui-control whitespace-pre-wrap break-words text-foreground">
            {summaryText}
          </p>
          <div className="flex flex-wrap items-center gap-1.5 text-ui-xs text-muted-foreground">
            <span>{t("thread.failureErrorIdLabel")}</span>
            <code
              data-testid="turn-failure-error-id"
              className="rounded-sm bg-markdown-inline-code px-1.5 py-0.5 font-mono text-ui-xs tabular-nums text-foreground"
            >
              {detail.errorId}
            </code>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 pl-6">
        {modalDetailText && (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            data-testid="turn-failure-details-button"
            onClick={() => setDetailsOpen(true)}
            className="gap-1.5 text-ui-xs"
          >
            <FileText className="size-3" />
            <span>{t("thread.failureViewDetails")}</span>
          </Button>
        )}

        <CopyDiagnosticsButton
          copied={copied}
          onClick={handleCopyDiagnostics}
          testId="turn-failure-copy-button"
        />

        <Button
          type="button"
          variant="secondary"
          size="xs"
          data-testid="turn-failure-report-issue-button"
          onClick={handleReportIssue}
          className="gap-1.5 text-ui-xs"
        >
          <Bug className="size-3" />
          <span>{t("thread.failureReportIssue")}</span>
        </Button>

        {canRetry && (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            data-testid="turn-failure-retry-button"
            disabled={retryDisabled}
            onClick={onRetry}
            className="gap-1.5 text-ui-xs"
          >
            <RotateCcw className="size-3" />
            <span>{t("thread.failureRetryAction")}</span>
          </Button>
        )}
      </div>

      {modalDetailText && (
        <Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
          <DialogContent
            data-testid="turn-failure-modal"
            className="max-w-2xl rounded-2xl border border-border bg-popover p-5 text-popover-foreground ring-0"
          >
            <DialogHeader className="gap-1.5">
              <DialogTitle className="text-ui-lg font-semibold text-foreground">
                {t("thread.failureModalTitle")}
              </DialogTitle>
              <DialogDescription className="text-ui-sm text-muted-foreground">
                {t("thread.failureModalDescription")}
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface px-3 py-2 text-ui-xs text-muted-foreground">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">
                  {categoryName}
                </span>
                <span>{t("thread.failureErrorIdLabel")}</span>
                <code className="font-mono tabular-nums text-foreground">
                  {detail.errorId}
                </code>
              </div>
              <CopyDiagnosticsButton
                copied={copied}
                onClick={handleCopyDiagnostics}
              />
            </div>

            {detail.rawDetailTruncated && (
              <div className="flex items-center gap-1.5 rounded-lg border border-border-subtle bg-warning-surface px-3 py-1.5 text-ui-xs text-warning-surface-foreground">
                <AlertTriangle className="size-3.5 shrink-0 text-warning" />
                <span>{t("thread.failureDetailTruncatedNotice")}</span>
              </div>
            )}

            <pre className="doot-code-body m-0 max-h-[55vh] overflow-auto rounded-xl border border-border-subtle bg-panel p-3 font-mono whitespace-pre-wrap break-words text-foreground">
              {modalDetailText}
            </pre>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
