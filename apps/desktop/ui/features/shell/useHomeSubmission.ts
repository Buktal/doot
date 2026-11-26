/**
 * Hook encapsulating Home composer thread creation and first-turn submission:
 * pre-submit `@` reference validation, idempotent dispatch, failure handoff to ThreadView,
 * and post-submit provider execution default persistence.
 */
import { type MutableRefObject, type RefObject, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { sendTurn } from "@/agent/client";
import type {
  PermissionMode,
  Thread,
  Workspace,
  WorkspaceReference,
} from "@/agent/types";
import {
  type ComposerEditorHandle,
  type ComposerRichDraftPayload,
  HOME_ATTACHMENT_SCOPE,
  handoffFailedHomeSubmission,
  toTurnAttachmentMetas,
  useComposerAttachmentStore,
  validateReferencesBeforeSubmit,
} from "@/features/composer";
import type { CoreProviderId } from "@/features/providers/providerCatalog";
import {
  dispatchIdempotentTurn,
  type TurnSubmitGuard,
} from "@/features/threads";
import { extractErrorMessage } from "@/lib/utils";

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
  providerId: CoreProviderId;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  submitGuardRef: MutableRefObject<TurnSubmitGuard>;
  composerEditorRef: RefObject<ComposerEditorHandle | null>;
  openWorkspaceWithPicker: () => Promise<unknown>;
  createWorkspaceThread: (params: {
    workspace: Workspace;
    providerId: CoreProviderId;
    permissionMode: PermissionMode;
    modelId: string | null;
    reasoningEffort: string | null;
  }) => Promise<Thread | null>;
  refreshWorkspaces: () => Promise<unknown>;
  setProviderExecutionDefaults: (
    provider: string,
    defaults: {
      lastPermissionMode?: PermissionMode | null;
      lastModelId?: string | null;
      lastReasoningEffort?: string | null;
    },
  ) => Promise<boolean>;
  setThreadSendError: (threadId: string, error: string | null) => void;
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
      providerId,
      permissionMode,
      modelId,
      reasoningEffort,
      submitGuardRef,
      composerEditorRef,
      openWorkspaceWithPicker,
      createWorkspaceThread,
      refreshWorkspaces,
      setProviderExecutionDefaults,
      setThreadSendError,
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
        providerId,
        permissionMode,
        modelId,
        reasoningEffort,
      });
      if (created) setNoticeVisible(false);
      return;
    }

    const liveSnapshot = composerEditorRef.current?.getSnapshot();
    const promptToSend = liveSnapshot?.text ?? draft;
    const rawReferences: WorkspaceReference[] =
      liveSnapshot?.references ?? richDraft?.references ?? [];
    const richDraftSnapshot: ComposerRichDraftPayload | null = liveSnapshot
      ? {
          editorStateJson: liveSnapshot.editorStateJson,
          references: liveSnapshot.references,
        }
      : richDraft;
    const attachmentsToSend = toTurnAttachmentMetas(
      useComposerAttachmentStore.getState().scopes[HOME_ATTACHMENT_SCOPE] ?? [],
    );

    setIsSubmitting(true);
    setComposerError(null);
    try {
      let validatedReferences: WorkspaceReference[] = [];
      if (rawReferences.length > 0) {
        const validation = await validateReferencesBeforeSubmit({
          workspacePath: activeWorkspace.path,
          references: rawReferences,
          applyValidations: (validations) =>
            composerEditorRef.current?.applyReferenceValidations(validations) ??
            0,
        });
        if (!validation.ok) {
          setComposerError(
            t("composer.invalidReferencesBlocked", {
              count: validation.invalidCount,
            }),
          );
          return;
        }
        validatedReferences = validation.references;
      }

      const created = await createWorkspaceThread({
        workspace: activeWorkspace,
        providerId,
        permissionMode,
        modelId,
        reasoningEffort,
      });
      if (!created) return;

      const sent = await dispatchIdempotentTurn({
        guard: submitGuardRef.current,
        threadId: created.id,
        readDraft: () => promptToSend,
        allowEmptyPrompt:
          attachmentsToSend.length > 0 || validatedReferences.length > 0,
        send: (sendParams) =>
          sendTurn({
            ...sendParams,
            input: {
              prompt: sendParams.prompt,
              attachments: attachmentsToSend,
              references: validatedReferences,
              permissionMode,
              modelId,
              reasoningEffort,
            },
          }),
        onSubmittingChange: () => {},
        onBeforeSend: () => {
          setDraft("");
          setRichDraft(null);
          setComposerError(null);
          composerEditorRef.current?.clear();
          setNoticeVisible(false);
          setThreadSendError(created.id, null);
        },
        onSuccess: () => {
          if (attachmentsToSend.length > 0) {
            clearSubmittedAttachments();
          }
          // Persist the provider's execution defaults only after a turn submits successfully.
          void setProviderExecutionDefaults(providerId, {
            lastPermissionMode: permissionMode,
            lastModelId: modelId,
            lastReasoningEffort: reasoningEffort,
          });
        },
        onFailure: (message, submission) => {
          // Hand off failed prompt, Lexical rich draft, staged attachments, and original turnId to ThreadView.
          handoffFailedHomeSubmission({
            threadId: created.id,
            submission,
            richDraft: richDraftSnapshot,
            hasAttachments: attachmentsToSend.length > 0,
            errorMessage: message,
          });
        },
        fallbackError: t("errors.sendTurnFailed"),
      });
      if (sent) {
        await refreshWorkspaces();
      }
    } catch (error) {
      setComposerError(
        extractErrorMessage(error) || t("errors.sendTurnFailed"),
      );
    } finally {
      setIsSubmitting(false);
    }
  }, [params, t]);
}
