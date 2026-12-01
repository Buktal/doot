/**
 * Bottom composer footer for ThreadView: renders archived read-only notice, storage-quota read-only gate,
 * or the single-shell prompt composer with draft truncation warnings, send errors, and Send/Stop action controls.
 */

import type {
  PermissionMode,
  ProviderCapabilities,
  Thread,
} from "@pamu/contracts";
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  ArrowUp,
  HardDrive,
  RotateCcw,
  Square,
  X,
} from "lucide-react";
import { type RefObject, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  AttachmentStrip,
  type ComposerAttachmentItem,
  ComposerDropOverlay,
  ComposerEditor,
  type ComposerEditorChange,
  type ComposerEditorHandle,
  type ComposerRichDraftPayload,
  ComposerToolbar,
  type LocalSlashCommandAction,
  type ProviderAttachmentWarning,
  SlashCommandNode,
  SlashCommandPlugin,
} from "@/features/composer";
import { ThreadExportMenu } from "@/features/storage/ThreadExportMenu";
import type { TranslationKey } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { ThreadComposerMode } from "./threadActivityModel";

const THREAD_COMPOSER_EXTRA_NODES = [SlashCommandNode] as const;

interface ThreadComposerAreaProps {
  thread: Thread;
  workspacePath: string | null;
  providerLabel: string;
  providerCapabilities?: ProviderCapabilities | null;
  /** Pre-derived mutually exclusive composer presentation mode from `deriveThreadActivity`. */
  composerMode?: ThreadComposerMode;
  isArchived: boolean;
  isInstanceDeleted?: boolean;
  isRestoringArchive: boolean;
  quotaReadOnly: boolean;
  hiddenByInteraction?: boolean;
  activeTurnRunning: boolean;
  isStopping: boolean;
  exitSettling: boolean;
  isSubmitting: boolean;
  permissionModeUpdating: boolean;
  executionSettingsUpdating?: boolean;
  sendDisabled: boolean;
  draft: string;
  richDraft?: ComposerRichDraftPayload | null;
  draftTruncated: boolean;
  sendError: string | null;
  attachments?: readonly ComposerAttachmentItem[];
  attachmentError?: TranslationKey | null;
  providerWarnings?: readonly ProviderAttachmentWarning[];
  isDragOver?: boolean;
  dropZoneRef?: RefObject<HTMLDivElement | null>;
  canRestoreArchived: boolean;
  composerEditorRef?: RefObject<ComposerEditorHandle | null>;
  onRestoreArchived: () => void;
  onOpenArchiveSettings: () => void;
  onOpenProviderSettings?: () => void;
  onPermissionModeChange: (nextMode: PermissionMode) => void;
  onExecutionSettingsChange?: (next: {
    modelId: string | null;
    reasoningEffort: string | null;
  }) => void;
  onDraftChange: (change: ComposerEditorChange) => void;
  onComposerPasteFiles?: (event: ClipboardEvent) => void;
  onDropNonWorkspaceFiles?: (files: FileList) => void;
  allowEmptySubmit?: boolean;
  onPickAttachments?: () => void;
  onRemoveAttachment?: (id: string) => void;
  onRetryAttachment?: (id: string) => void;
  onDismissAttachmentError?: () => void;
  onDismissDraftTruncated: () => void;
  onDismissSendError: () => void;
  onInterrupt: () => void;
  onSend: () => void;
}

const EMPTY_ATTACHMENTS: readonly ComposerAttachmentItem[] = [];
const EMPTY_WARNINGS: readonly ProviderAttachmentWarning[] = [];
const NOOP = () => {};

// Renders the active thread's bottom footer in archived read-only, quota read-only, or interactive composer mode.
export function ThreadComposerArea({
  thread,
  workspacePath,
  providerLabel,
  providerCapabilities = null,
  composerMode,
  isArchived,
  isInstanceDeleted = false,
  isRestoringArchive,
  quotaReadOnly,
  hiddenByInteraction = false,
  activeTurnRunning,
  isStopping,
  exitSettling,
  isSubmitting,
  permissionModeUpdating,
  executionSettingsUpdating = false,
  sendDisabled,
  draft,
  richDraft = null,
  draftTruncated,
  sendError,
  attachments = EMPTY_ATTACHMENTS,
  attachmentError = null,
  providerWarnings = EMPTY_WARNINGS,
  isDragOver = false,
  dropZoneRef,
  canRestoreArchived,
  composerEditorRef,
  onRestoreArchived,
  onOpenArchiveSettings,
  onOpenProviderSettings,
  onPermissionModeChange,
  onExecutionSettingsChange,
  onDraftChange,
  onComposerPasteFiles,
  onDropNonWorkspaceFiles,
  allowEmptySubmit = false,
  onPickAttachments = NOOP,
  onRemoveAttachment = NOOP,
  onRetryAttachment = NOOP,
  onDismissAttachmentError = NOOP,
  onDismissDraftTruncated,
  onDismissSendError,
  onInterrupt,
  onSend,
}: ThreadComposerAreaProps) {
  const { t } = useTranslation();
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [permissionMenuOpen, setPermissionMenuOpen] = useState(false);
  const [slashPopoverOpen, setSlashPopoverOpen] = useState(false);
  const stopActionLabel = isStopping
    ? t("thread.stoppingLabel")
    : t("thread.stopLabel");

  // Routes zero-side-effect local `/` commands to their corresponding composer popovers.
  const handleExecuteLocalSlashCommand = useCallback(
    (action: LocalSlashCommandAction) => {
      if (action === "model") {
        setModelPickerOpen(true);
      } else if (action === "mode") {
        if (!activeTurnRunning && !exitSettling && !permissionModeUpdating) {
          setPermissionMenuOpen(true);
        }
      }
    },
    [activeTurnRunning, exitSettling, permissionModeUpdating],
  );

  const resolvedComposerMode: ThreadComposerMode =
    composerMode ??
    (hiddenByInteraction
      ? "hidden_by_interaction"
      : isArchived
        ? "archived"
        : isInstanceDeleted
          ? "instance_deleted"
          : quotaReadOnly && !activeTurnRunning
            ? "quota_readonly"
            : "interactive");
  const isHiddenByInteraction =
    resolvedComposerMode === "hidden_by_interaction";

  return (
    <div
      data-testid="thread-composer-area"
      aria-hidden={isHiddenByInteraction || undefined}
      className={cn("shrink-0 px-6 pb-5", isHiddenByInteraction && "hidden")}
    >
      {resolvedComposerMode === "archived" ? (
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
      ) : resolvedComposerMode === "instance_deleted" ? (
        <div
          data-testid="deleted-instance-composer-readonly"
          className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-3 rounded-2xl border border-warning bg-warning-surface px-4 py-3 text-warning-surface-foreground"
        >
          <div className="flex min-w-0 items-center gap-2 text-ui-control">
            <AlertTriangle className="size-4 shrink-0 text-warning" />
            <span>
              {t("thread.instanceDeletedComposerNotice", {
                instance: providerLabel,
              })}
            </span>
          </div>
          {onOpenProviderSettings && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onOpenProviderSettings}
              className="shrink-0 border-warning bg-card text-ui-xs text-foreground hover:bg-surface-hover"
            >
              {t("home.manageProviders")}
            </Button>
          )}
        </div>
      ) : resolvedComposerMode === "quota_readonly" ? (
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

          <ComposerEditor
            ref={composerEditorRef}
            editorKey={thread.id}
            workspacePath={workspacePath}
            value={draft}
            richDraft={richDraft}
            placeholder={t("thread.composerPlaceholder", {
              provider: providerLabel,
            })}
            ariaLabel={t("home.composerLabel")}
            disabled={exitSettling}
            allowEmptySubmit={allowEmptySubmit}
            minRows={2}
            extraNodes={THREAD_COMPOSER_EXTRA_NODES}
            extraPopoverOpen={slashPopoverOpen}
            extraPlugins={
              <SlashCommandPlugin
                providerSettings={thread.provider}
                workspacePath={workspacePath}
                disabled={exitSettling}
                onOpenChange={setSlashPopoverOpen}
                onExecuteLocalCommand={handleExecuteLocalSlashCommand}
              />
            }
            onChange={onDraftChange}
            onSubmit={onSend}
            onPasteFiles={onComposerPasteFiles}
            onDropNonWorkspaceFiles={onDropNonWorkspaceFiles}
          />

          <ComposerToolbar
            providerSettings={thread.provider}
            providerCapabilities={providerCapabilities}
            providerLabel={providerLabel}
            workspacePath={workspacePath}
            workspaceAvailable={Boolean(workspacePath?.trim())}
            permissionMode={thread.permissionMode}
            modelId={thread.modelId}
            reasoningEffort={thread.reasoningEffort}
            plusDisabled={activeTurnRunning || exitSettling || quotaReadOnly}
            permissionDisabled={
              activeTurnRunning || exitSettling || permissionModeUpdating
            }
            modelDisabled={exitSettling || executionSettingsUpdating}
            shortcutsEnabled={!hiddenByInteraction && !isArchived}
            permissionMenuOpen={permissionMenuOpen}
            onPermissionMenuOpenChange={setPermissionMenuOpen}
            modelPickerOpen={modelPickerOpen}
            onModelPickerOpenChange={setModelPickerOpen}
            onPickAttachments={onPickAttachments}
            onInsertMention={() =>
              composerEditorRef?.current?.insertMentionTrigger()
            }
            onInsertSlash={() =>
              composerEditorRef?.current?.insertSlashTrigger()
            }
            onPermissionModeChange={onPermissionModeChange}
            onExecutionSettingsChange={(next) =>
              onExecutionSettingsChange?.(next)
            }
            onOpenProviderSettings={onOpenProviderSettings}
            submitControl={
              activeTurnRunning ? (
                <Button
                  type="button"
                  size="icon-sm"
                  aria-label={stopActionLabel}
                  title={stopActionLabel}
                  disabled={isStopping || exitSettling}
                  onClick={onInterrupt}
                  className="size-7 shrink-0 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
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
                  className="size-7 shrink-0 rounded-full bg-primary text-primary-foreground hover:bg-primary-hover"
                >
                  {isSubmitting ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <ArrowUp />
                  )}
                </Button>
              )
            }
          />
        </div>
      )}
    </div>
  );
}
