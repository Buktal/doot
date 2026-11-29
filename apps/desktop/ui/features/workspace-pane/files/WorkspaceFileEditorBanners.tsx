/**
 * Inline semantic status banners for the workspace file editor pane:
 * - Capacity & dirty-buffer budget notice (`16 tabs` all-dirty / `16 MiB` budget exceeded)
 * - Over-2 MiB read-only info banner with explicit external-app open CTA (`2 MiB < size <= 8 MiB`)
 * - Recoverable save failure banner displaying sanitized copy, traceable Doot Error ID, and Retry CTA
 */

import { WORKSPACE_EDIT_MAX_BYTES } from "@doot/contracts";
import {
  AlertCircle,
  AlertTriangle,
  ExternalLink,
  Info,
  RotateCw,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { FileEditorNotice, FileSaveErrorInfo } from "./fileEditorModel";
import { formatFileByteSize } from "./filePreviewModel";

export interface WorkspaceFileLimitNoticeBannerProps {
  notice: FileEditorNotice;
  onDismiss: () => void;
}

export interface WorkspaceFileOverEditLimitBannerProps {
  byteLength: number;
  onOpenExternal: () => void;
}

export interface WorkspaceFileSaveErrorBannerProps {
  error: FileSaveErrorInfo;
  saving: boolean;
  onRetry: () => void;
  onDismiss: () => void;
}

// Renders a semantic warning banner when the 16-tab all-dirty or 16 MiB dirty-buffer cap is reached.
export function WorkspaceFileLimitNoticeBanner({
  notice,
  onDismiss,
}: WorkspaceFileLimitNoticeBannerProps) {
  const { t } = useTranslation();
  const message = notice.params
    ? t(notice.messageKey, notice.params)
    : t(notice.messageKey);

  return (
    <div
      data-testid="workspace-files-limit-notice"
      className="shrink-0 border-b border-border-subtle px-3 py-2"
    >
      <Alert className="flex items-center justify-between gap-2 rounded-lg border border-warning bg-warning-surface py-2 text-warning-surface-foreground">
        <div className="flex min-w-0 items-center gap-2">
          <AlertTriangle className="size-4 shrink-0 text-warning" />
          <AlertDescription className="text-ui-xs text-warning-surface-foreground">
            {message}
          </AlertDescription>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t("files.dismissBanner")}
          onClick={onDismiss}
          className="shrink-0 text-warning-surface-foreground hover:bg-surface-hover"
        >
          <X className="size-3.5" />
        </Button>
      </Alert>
    </div>
  );
}

// Renders a semantic info banner for read-only previews exceeding the 2 MiB edit cap with an external-open CTA.
export function WorkspaceFileOverEditLimitBanner({
  byteLength,
  onOpenExternal,
}: WorkspaceFileOverEditLimitBannerProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="workspace-file-over-edit-limit-banner"
      className="shrink-0 border-b border-border-subtle px-3 py-2"
    >
      <Alert className="flex items-center justify-between gap-3 rounded-lg border border-info bg-info-surface py-2 text-info-surface-foreground">
        <div className="flex min-w-0 items-start gap-2">
          <Info className="mt-0.5 size-4 shrink-0 text-info" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <AlertTitle className="text-ui-sm font-medium text-info-surface-foreground">
              {t("files.overEditLimitBannerTitle")}
            </AlertTitle>
            <AlertDescription className="text-ui-xs text-info-surface-foreground">
              {t("files.overEditLimitBannerDescription", {
                size: formatFileByteSize(byteLength),
                limit: formatFileByteSize(WORKSPACE_EDIT_MAX_BYTES),
              })}
            </AlertDescription>
          </div>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="workspace-file-over-edit-limit-open-external"
          onClick={onOpenExternal}
          className="shrink-0 gap-1 border-info bg-card text-ui-xs text-foreground hover:bg-surface-hover"
        >
          <ExternalLink className="size-3" />
          <span>{t("files.openExternal")}</span>
        </Button>
      </Alert>
    </div>
  );
}

// Renders a recoverable save failure banner with sanitized detail, traceable Doot Error ID, and Retry button.
export function WorkspaceFileSaveErrorBanner({
  error,
  saving,
  onRetry,
  onDismiss,
}: WorkspaceFileSaveErrorBannerProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="workspace-file-save-error-banner"
      className="shrink-0 border-b border-border-subtle px-3 py-2"
    >
      <Alert
        variant="destructive"
        className="flex flex-wrap items-start justify-between gap-2.5 rounded-lg border border-destructive bg-destructive-surface py-2 text-destructive-surface-foreground"
      >
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <AlertTitle className="text-ui-sm font-medium text-destructive-surface-foreground">
              {t("files.saveErrorTitle")}
            </AlertTitle>
            <AlertDescription className="break-words text-ui-xs text-destructive-surface-foreground">
              {error.message}
            </AlertDescription>
            {error.errorId && (
              <span
                data-testid="workspace-file-save-error-id"
                className="font-mono text-ui-xs tabular-nums text-destructive-surface-foreground"
              >
                {t("files.saveErrorIdLabel")}: {error.errorId}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="workspace-file-save-retry-button"
            disabled={saving}
            onClick={onRetry}
            className="gap-1 border-destructive bg-card text-ui-xs text-foreground hover:bg-surface-hover"
          >
            <RotateCw className="size-3" />
            <span>{t("files.saveRetryAction")}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("files.dismissBanner")}
            onClick={onDismiss}
            className="text-destructive-surface-foreground hover:bg-surface-hover"
          >
            <X className="size-3.5" />
          </Button>
        </div>
      </Alert>
    </div>
  );
}
