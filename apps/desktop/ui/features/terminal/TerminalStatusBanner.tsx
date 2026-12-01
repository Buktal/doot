/**
 * Presentational status banners and empty/creation states for the integrated terminal drawer:
 * inline notices (capacity caps, write-too-large, retryable create errors), resync banner,
 * empty-workspace / creating / start-failure views, and exited / error session footers.
 */

import type { TerminalSessionInfo } from "@pamu/contracts";
import {
  AlertCircle,
  FolderOpen,
  Plus,
  RotateCw,
  SquareTerminal,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import {
  formatExitedBannerText,
  formatTerminalNoticeText,
} from "./terminalStatusStyle";
import type { TerminalInlineNotice } from "./terminalStore";

// Renders the header inline notice bar (capacity caps, write-size limit, or retryable create failure).
export function TerminalInlineNoticeBanner({
  notice,
  onRetryCreate,
  onDismiss,
}: {
  notice: TerminalInlineNotice;
  onRetryCreate?: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const isErrorTone =
    notice.kind === "error" || notice.kind === "writeTooLarge";

  return (
    <div
      data-testid="terminal-inline-notice"
      role="status"
      className={cn(
        "flex shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3 py-1.5 text-ui-sm",
        isErrorTone
          ? "bg-destructive-surface text-destructive-surface-foreground"
          : "bg-warning-surface text-warning-surface-foreground",
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <AlertCircle className="size-3.5 shrink-0" />
        <span className="truncate">{formatTerminalNoticeText(notice, t)}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {notice.retryable && onRetryCreate && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="terminal-notice-retry"
            onClick={onRetryCreate}
            className="gap-1"
          >
            <RotateCw className="size-3" />
            <span>{t("terminal.retryStart")}</span>
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t("terminal.dismissNotice")}
          onClick={onDismiss}
          className="shrink-0 hover:bg-surface-hover"
        >
          <X className="size-3" />
        </Button>
      </div>
    </div>
  );
}

// Renders the high-throughput backpressure resync banner while re-attaching from snapshot.
export function TerminalReconnectingBanner() {
  const { t } = useTranslation();
  return (
    <div
      data-testid="terminal-reconnecting-banner"
      role="status"
      className="flex shrink-0 items-center gap-2 border-b border-border-subtle bg-info-surface px-3 py-1.5 text-ui-sm text-info-surface-foreground"
    >
      <Spinner className="size-3" />
      <span>{t("terminal.reconnectingBanner")}</span>
    </div>
  );
}

// Renders empty-workspace, initial-creating, start-failure retry, or blank-workspace launch states.
export function TerminalEmptyBody({
  hasWorkspace,
  creating,
  creationError,
  onCreateTab,
}: {
  hasWorkspace: boolean;
  creating: boolean;
  creationError: string | null;
  onCreateTab: () => void;
}) {
  const { t } = useTranslation();

  if (!hasWorkspace) {
    return (
      <div
        data-testid="terminal-empty-workspace"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
      >
        <div className="flex size-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-muted-foreground">
          <FolderOpen className="size-4" />
        </div>
        <p className="text-ui-control font-medium text-foreground">
          {t("terminal.noWorkspaceTitle")}
        </p>
        <p className="max-w-80 text-ui-sm text-muted-foreground">
          {t("terminal.noWorkspaceDescription")}
        </p>
      </div>
    );
  }

  if (creating) {
    return (
      <div
        data-testid="terminal-creating-state"
        className="flex min-h-0 flex-1 items-center justify-center gap-2 text-ui-control text-muted-foreground"
      >
        <Spinner className="size-4" />
        <span>{t("terminal.creatingSession")}</span>
      </div>
    );
  }

  if (creationError) {
    return (
      <div
        data-testid="terminal-creation-error"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center"
      >
        <div className="flex size-9 items-center justify-center rounded-lg border border-destructive bg-destructive-surface text-destructive-surface-foreground">
          <AlertCircle className="size-4" />
        </div>
        <p className="text-ui-control font-medium text-foreground">
          {t("terminal.startFailedTitle")}
        </p>
        <p className="max-w-96 text-ui-sm text-muted-foreground">
          {creationError}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="terminal-retry-start"
          onClick={onCreateTab}
          className="mt-1 gap-1.5"
        >
          <RotateCw className="size-3.5" />
          <span>{t("terminal.retryStart")}</span>
        </Button>
      </div>
    );
  }

  return (
    <div
      data-testid="terminal-workspace-no-tabs"
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center"
    >
      <div className="flex size-9 items-center justify-center rounded-lg border border-border-subtle bg-surface text-muted-foreground">
        <SquareTerminal className="size-4" />
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="terminal-launch-first"
        onClick={onCreateTab}
        className="gap-1.5"
      >
        <Plus className="size-3.5" />
        <span>{t("terminal.newTab")}</span>
      </Button>
    </div>
  );
}

// Renders exited-session and session-error footer banners below the active terminal viewport.
export function TerminalSessionFooter({
  session,
  sessionError,
  onRestart,
  onClear,
  onClose,
}: {
  session: TerminalSessionInfo;
  sessionError: string | null;
  onRestart: () => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      {session.status === "exited" && (
        <div
          data-testid="terminal-exited-banner"
          className="flex shrink-0 items-center justify-between gap-3 border-t border-border-subtle bg-panel px-3 py-1.5 text-ui-sm"
        >
          <span className="min-w-0 truncate text-muted-foreground">
            {formatExitedBannerText(session, t)}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="terminal-exited-restart"
              onClick={onRestart}
              className="gap-1"
            >
              <RotateCw className="size-3" />
              <span>{t("terminal.restart")}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="terminal-exited-clear"
              onClick={onClear}
            >
              {t("terminal.clear")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="terminal-exited-close"
              onClick={onClose}
            >
              {t("terminal.close")}
            </Button>
          </div>
        </div>
      )}

      {sessionError && (
        <div
          data-testid="terminal-session-error-banner"
          className="flex shrink-0 items-center justify-between gap-3 border-t border-border-subtle bg-destructive-surface px-3 py-1.5 text-ui-sm text-destructive-surface-foreground"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="size-3.5 shrink-0" />
            <span className="truncate">{sessionError}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="terminal-error-retry"
              onClick={onRestart}
              className="gap-1"
            >
              <RotateCw className="size-3" />
              <span>{t("terminal.retryStart")}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="terminal-error-close"
              onClick={onClose}
            >
              {t("terminal.close")}
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
