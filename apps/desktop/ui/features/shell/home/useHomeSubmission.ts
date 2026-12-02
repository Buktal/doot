/**
 * Thin React hook wiring HomeView first-turn submission onto the shared headless
 * `submitComposerTurn` pipeline and `workspaceCommands` lifecycle module.
 */

import type { PermissionMode, Workspace } from "@pamu/contracts";
import { type MutableRefObject, type RefObject, useCallback } from "react";
import { useTranslation } from "react-i18next";
import {
  type ComposerEditorHandle,
  type ComposerRichDraftPayload,
  HOME_ATTACHMENT_SCOPE,
  toTurnAttachmentMetas,
  useComposerAttachmentStore,
} from "@/features/composer";
import {
  handoffFailedHomeSubmission,
  readComposerSubmissionSnapshot,
  submitComposerTurn,
  type TurnSubmitGuard,
} from "@/features/threads";
import {
  createWorkspaceThread,
  openWorkspaceWithPicker,
  refreshWorkspaces,
} from "@/features/workspaces";
import { useDraftStore } from "@/state";

export interface UseHomeSubmissionParams {
  busy: boolean;
  quotaReadOnly: boolean;
  canSubmitAttachments: boolean;
  activeWorkspace: Workspace | null;
  hostActionsAvailable: boolean;
  needsSetup: boolean;
  hasDraft: boolean;
  draft: string;
  richDraft: ComposerRichDraftPayload | null;
  instanceId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  submitGuardRef: MutableRefObject<TurnSubmitGuard>;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  clearSubmittedAttachments: () => void;
  setDraft: (draft: string) => void;
  setRichDraft: (richDraft: ComposerRichDraftPayload | null) => void;
  setComposerError: (error: string | null) => void;
  setNoticeVisible: (visible: boolean) => void;
  setIsSubmitting: (submitting: boolean) => void;
}

// Returns the async submit handler creating a bound thread and dispatching its optional first turn.
export function useHomeSubmission(params: UseHomeSubmissionParams) {
  const { t } = useTranslation();

  return useCallback(async () => {
    const {
      busy,
      quotaReadOnly,
      canSubmitAttachments,
      activeWorkspace,
      hostActionsAvailable,
      needsSetup,
      hasDraft,
      draft,
      richDraft,
      instanceId,
      permissionMode,
      modelId,
      reasoningEffort,
      submitGuardRef,
      composerEditorRef,
      clearSubmittedAttachments,
      setDraft,
      setRichDraft,
      setComposerError,
      setNoticeVisible,
      setIsSubmitting,
    } = params;

    if (busy || quotaReadOnly || !canSubmitAttachments) return;
    if (!activeWorkspace) {
      setNoticeVisible(true);
      if (hostActionsAvailable) {
        await openWorkspaceWithPicker();
      }
      return;
    }
    if (!activeWorkspace.available || (needsSetup && hasDraft)) {
      setNoticeVisible(true);
      return;
    }

    if (!hasDraft) {
      const created = await createWorkspaceThread({
        workspace: activeWorkspace,
        instanceId,
        permissionMode,
        modelId,
        reasoningEffort,
      });
      if (created) setNoticeVisible(false);
      return;
    }

    setComposerError(null);
    await submitComposerTurn({
      canSubmit: true,
      guard: submitGuardRef.current,
      workspacePath: activeWorkspace.path,
      workspaceId: activeWorkspace.id,
      worktreePath: null,
      execution: {
        instanceId,
        permissionMode,
        modelId,
        reasoningEffort,
      },
      readSnapshot: () =>
        readComposerSubmissionSnapshot({
          editorHandle: composerEditorRef.current,
          fallbackText: draft,
          fallbackRichDraft: richDraft,
        }),
      readReadyAttachments: () =>
        toTurnAttachmentMetas(
          useComposerAttachmentStore.getState().scopes[HOME_ATTACHMENT_SCOPE] ??
            [],
        ),
      applyReferenceValidations: (validations) =>
        composerEditorRef.current?.applyReferenceValidations(validations) ?? 0,
      resolveTargetThreadId: async () => {
        const created = await createWorkspaceThread({
          workspace: activeWorkspace,
          instanceId,
          permissionMode,
          modelId,
          reasoningEffort,
        });
        return created?.id ?? null;
      },
      onSubmittingChange: setIsSubmitting,
      onBeforeSend: (threadId) => {
        // Creating the thread already navigates out of HomeView; clear Home's local draft immediately so returning
        // to Home while the first turn is in flight never shows a stale prompt (failures hand off to ThreadView).
        setDraft("");
        setRichDraft(null);
        setComposerError(null);
        composerEditorRef.current?.clear();
        setNoticeVisible(false);
        useDraftStore.getState().setThreadSendError(threadId, null);
      },
      onSuccess: (_threadId, hasAttachments) => {
        if (hasAttachments) {
          clearSubmittedAttachments();
        }
      },
      onInvalidReferences: (invalidCount) => {
        setComposerError(
          t("composer.invalidReferencesBlocked", { count: invalidCount }),
        );
      },
      onFailure: (message, ctx) => {
        if (ctx.threadId && ctx.submission) {
          handoffFailedHomeSubmission({
            threadId: ctx.threadId,
            submission: ctx.submission,
            richDraft: ctx.richDraft,
            hasAttachments: ctx.hasAttachments,
            errorMessage: message,
          });
        } else {
          setComposerError(message);
        }
      },
      onAfterSuccess: async () => {
        await refreshWorkspaces();
      },
      fallbackError: t("errors.sendTurnFailed"),
    });
  }, [params, t]);
}
