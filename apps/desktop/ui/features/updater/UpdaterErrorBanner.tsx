/**
 * Shared updater failure banner displaying localized context, scrubbed error summary,
 * traceable Doot Error ID, optional retry action, and a privacy-safe GitHub issue report link
 * across Settings -> About and UpdateStatusDialog.
 */
import { AlertCircle, Bug } from "lucide-react";
import { useTranslation } from "react-i18next";
import { type HostPlatform, openExternalUrl } from "@/agent/shell";
import type { DesktopUpdateState } from "@/agent/types";
import { Button } from "@/components/ui/button";
import { useShellStore } from "@/features/shell/shellStore";
import { buildBugReportUrl } from "@/lib/feedbackLinks";
import { getUpdateErrorContextKey } from "./updaterFormat";

// Returns whether the updater state carries a visible error banner payload.
export function hasUpdaterError(state: DesktopUpdateState): boolean {
  return (
    state.status === "error" ||
    state.errorId !== null ||
    state.errorContext !== null
  );
}

// Renders recoverable updater failure details including traceable Doot Error ID, report-issue link, and optional retry CTA.
export function UpdaterErrorBanner({
  state,
  testId,
  platform,
  retryDisabled = false,
  onRetry,
  onReportIssue,
}: {
  state: DesktopUpdateState;
  testId: string;
  platform?: HostPlatform;
  retryDisabled?: boolean;
  onRetry?: () => void;
  onReportIssue?: () => void;
}) {
  const { t } = useTranslation();
  if (!hasUpdaterError(state)) return null;

  const handleReportIssue = () => {
    if (onReportIssue) {
      onReportIssue();
      return;
    }
    const resolvedPlatform =
      platform ?? useShellStore.getState().hostInfo.platform;
    const href = buildBugReportUrl({
      version: state.currentVersion,
      platform: resolvedPlatform,
      packagingKind: state.packagingKind,
      area: "Auto-Updater & Diagnostics",
      errorId: state.errorId,
    });
    void openExternalUrl(href);
  };

  return (
    <div
      data-testid={testId}
      role="alert"
      className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-destructive bg-destructive-surface px-3.5 py-2.5 text-destructive-surface-foreground"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <AlertCircle className="mt-0.5 size-4 shrink-0" />
        <div className="flex min-w-0 flex-col gap-0.5">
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
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid={`${testId}-report-issue`}
          onClick={handleReportIssue}
          className="text-ui-xs"
        >
          <Bug data-icon="inline-start" />
          {t("updater.reportIssueAction")}
        </Button>
        {onRetry && state.canRetry && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={retryDisabled}
            onClick={onRetry}
            className="text-ui-xs"
          >
            {t("updater.retryCheckAction")}
          </Button>
        )}
      </div>
    </div>
  );
}
