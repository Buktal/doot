/**
 * Shared updater failure banner displaying localized context, scrubbed error summary,
 * traceable Doot Error ID, and an optional retry action across Settings -> About and UpdateStatusDialog.
 */
import { AlertCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { DesktopUpdateState } from "@/agent/types";
import { Button } from "@/components/ui/button";
import { getUpdateErrorContextKey } from "./updaterFormat";

// Returns whether the updater state carries a visible error banner payload.
export function hasUpdaterError(state: DesktopUpdateState): boolean {
  return (
    state.status === "error" ||
    state.errorId !== null ||
    state.errorContext !== null
  );
}

// Renders recoverable updater failure details including traceable Doot Error ID and optional retry CTA.
export function UpdaterErrorBanner({
  state,
  testId,
  retryDisabled = false,
  onRetry,
}: {
  state: DesktopUpdateState;
  testId: string;
  retryDisabled?: boolean;
  onRetry?: () => void;
}) {
  const { t } = useTranslation();
  if (!hasUpdaterError(state)) return null;

  return (
    <div
      data-testid={testId}
      role="alert"
      className="flex items-start justify-between gap-3 rounded-xl border border-destructive bg-destructive-surface px-3.5 py-2.5 text-destructive-surface-foreground"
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
      {onRetry && state.canRetry && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={retryDisabled}
          onClick={onRetry}
          className="shrink-0 text-ui-xs"
        >
          {t("updater.retryCheckAction")}
        </Button>
      )}
    </div>
  );
}
