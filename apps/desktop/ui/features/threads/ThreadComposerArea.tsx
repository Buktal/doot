/**
 * Bottom composer footer for ThreadView: renders archived read-only notice, storage-quota read-only gate,
 * or the single-shell prompt composer with draft truncation warnings, send errors, and Send/Stop action controls.
 */
import {
  Archive,
  ArrowRight,
  ArrowUp,
  HardDrive,
  Paperclip,
  RotateCcw,
  Square,
  X,
} from "lucide-react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { PermissionMode, Thread } from "@/agent/types";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  AttachmentStrip,
  type ComposerAttachmentItem,
  ComposerDropOverlay,
  PermissionModeSelector,
  type ProviderAttachmentWarning,
} from "@/features/composer";
import { ThreadExportMenu } from "@/features/storage/ThreadExportMenu";

interface ThreadComposerAreaProps {
  thread: Thread;
  providerLabel: string;
  isArchived: boolean;
  isRestoringArchive: boolean;
  quotaReadOnly: boolean;
  activeTurnRunning: boolean;
  isStopping: boolean;
  exitSettling: boolean;
  isSubmitting: boolean;
  permissionModeUpdating: boolean;
  sendDisabled: boolean;
  draft: string;
  draftTruncated: boolean;
  sendError: string | null;
  attachments: readonly ComposerAttachmentItem[];
  attachmentError: string | null;
  providerWarnings: readonly ProviderAttachmentWarning[];
  isDragOver: boolean;
  dropZoneRef: RefObject<HTMLDivElement | null>;
  canRestoreArchived: boolean;
  onRestoreArchived: () => void;
  onOpenArchiveSettings: () => void;
  onPermissionModeChange: (nextMode: PermissionMode) => void;
  onDraftChange: (nextDraft: string) => void;
  onComposerKeyDown: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onComposerPaste: (event: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  onPickAttachments: () => void;
  onRemoveAttachment: (id: string) => void;
  onRetryAttachment: (id: string) => void;
  onDismissAttachmentError: () => void;
  onDismissDraftTruncated: () => void;
  onDismissSendError: () => void;
  onInterrupt: () => void;
  onSend: () => void;
}

// Renders the active thread's bottom footer in archived read-only, quota read-only, or interactive composer mode.
export function ThreadComposerArea({
  thread,
  providerLabel,
  isArchived,
  isRestoringArchive,
  quotaReadOnly,
  activeTurnRunning,
  isStopping,
  exitSettling,
  isSubmitting,
  permissionModeUpdating,
  sendDisabled,
  draft,
  draftTruncated,
  sendError,
  attachments,
  attachmentError,
  providerWarnings,
  isDragOver,
  dropZoneRef,
  canRestoreArchived,
  onRestoreArchived,
  onOpenArchiveSettings,
  onPermissionModeChange,
  onDraftChange,
  onComposerKeyDown,
  onComposerPaste,
  onPickAttachments,
  onRemoveAttachment,
  onRetryAttachment,
  onDismissAttachmentError,
  onDismissDraftTruncated,
  onDismissSendError,
  onInterrupt,
  onSend,
}: ThreadComposerAreaProps) {
  const { t } = useTranslation();
  const stopActionLabel = isStopping
    ? t("thread.stoppingLabel")
    : t("thread.stopLabel");

  return (
    <div className="shrink-0 px-6 pb-5">
      {isArchived ? (
        <div
          data-testid="archived-composer-readonly"
          className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-border-subtle bg-panel px-4 py-3"
        >
          <div className="flex min-w-0 items-center gap-2 text-ui-control text-muted-foreground">
            <Archive className="size-4 shrink-0 text-subtle-foreground" />
            <span>{t("archive.composerReadOnlyNotice")}</span>
          </div>
          {canRestoreArchived && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={isRestoringArchive}
              onClick={onRestoreArchived}
              className="shrink-0 gap-1.5 text-ui-control"
            >
              {isRestoringArchive ? (
                <Spinner className="size-3.5" />
              ) : (
                <RotateCcw className="size-3.5" />
              )}
              <span>{t("archive.restoreToContinue")}</span>
            </Button>
          )}
        </div>
      ) : quotaReadOnly && !activeTurnRunning ? (
        <div
          data-testid="quota-composer-readonly"
          className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-destructive bg-destructive-surface px-4 py-3 text-destructive-surface-foreground"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <HardDrive className="mt-0.5 size-4 shrink-0 text-destructive" />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-ui-control font-semibold">
                {t("storage.composerReadOnlyTitle")}
              </span>
              <span className="text-ui-sm">
                {t("storage.composerReadOnlyDescription")}
              </span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <ThreadExportMenu
              thread={thread}
              label={t("export.exportCurrentSession")}
              buttonVariant="outline"
              testId="quota-composer-export"
            />
            <Button
              type="button"
              data-testid="quota-composer-cleanup"
              size="sm"
              variant="secondary"
              onClick={onOpenArchiveSettings}
              className="shrink-0 gap-1.5 text-ui-control"
            >
              <span>{t("storage.goToCleanupAction")}</span>
              <ArrowRight className="size-3.5" />
            </Button>
          </div>
        </div>
      ) : (
        <div
          ref={dropZoneRef}
          className="relative mx-auto flex w-full max-w-3xl flex-col rounded-2xl border border-border bg-panel shadow-composer-soft transition-colors focus-within:border-border-hover"
        >
          <ComposerDropOverlay visible={isDragOver} />

          <AttachmentStrip
            items={attachments}
            scopeError={attachmentError}
            providerWarnings={providerWarnings}
            providerLabel={providerLabel}
            onRemove={onRemoveAttachment}
            onRetry={onRetryAttachment}
            onDismissError={onDismissAttachmentError}
          />

          {draftTruncated && (
            <div
              data-testid="draft-truncated-notice"
              className="flex items-start justify-between gap-2 border-b border-border-subtle bg-warning-surface px-4 py-2 text-ui-xs text-warning-surface-foreground"
            >
              <span className="min-w-0 whitespace-pre-wrap break-words">
                {t("thread.draftTruncatedNotice")}
              </span>
              <button
                type="button"
                aria-label={t("errors.dismiss")}
                onClick={onDismissDraftTruncated}
                className="shrink-0 rounded-sm p-0.5 text-warning-surface-foreground hover:bg-surface-hover"
              >
                <X className="size-3" />
              </button>
            </div>
          )}

          {sendError && (
            <div className="flex items-start justify-between gap-2 border-b border-border-subtle px-4 py-2 text-ui-xs text-destructive">
              <span className="min-w-0 whitespace-pre-wrap break-words">
                {sendError}
              </span>
              <button
                type="button"
                aria-label={t("errors.dismiss")}
                onClick={onDismissSendError}
                className="shrink-0 rounded-sm p-0.5 text-destructive hover:bg-surface-hover"
              >
                <X className="size-3" />
              </button>
            </div>
          )}

          <textarea
            rows={2}
            value={draft}
            onChange={(event) => onDraftChange(event.target.value)}
            onKeyDown={onComposerKeyDown}
            onPaste={onComposerPaste}
            placeholder={t("thread.composerPlaceholder", {
              provider: providerLabel,
            })}
            aria-label={t("home.composerLabel")}
            className="w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-ui-reading text-foreground placeholder:text-subtle-foreground focus:outline-none"
          />

          <div className="flex items-center justify-between gap-2 px-3 pb-2.5">
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="thread-add-attachment-button"
                aria-label={t("attachments.addAction")}
                title={t("attachments.addAction")}
                disabled={activeTurnRunning || exitSettling || quotaReadOnly}
                onClick={onPickAttachments}
                className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
              >
                <Paperclip className="size-4" />
              </button>
              <PermissionModeSelector
                value={thread.permissionMode}
                disabled={
                  activeTurnRunning || exitSettling || permissionModeUpdating
                }
                onChange={onPermissionModeChange}
              />
            </div>

            <div className="flex items-center gap-2">
              <span className="text-ui-xs text-muted-foreground">
                {providerLabel}
              </span>
              {activeTurnRunning ? (
                <Button
                  type="button"
                  size="icon-sm"
                  aria-label={stopActionLabel}
                  title={stopActionLabel}
                  disabled={isStopping || exitSettling}
                  onClick={onInterrupt}
                  className="size-7 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
                >
                  {isStopping ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <Square className="size-2.5 fill-current" />
                  )}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="icon-sm"
                  aria-label={t("thread.sendLabel")}
                  disabled={sendDisabled}
                  onClick={onSend}
                  className="size-7 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
                >
                  {isSubmitting ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <ArrowUp />
                  )}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
