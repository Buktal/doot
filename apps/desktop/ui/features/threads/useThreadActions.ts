/**
 * Thread turn-execution actions (idempotent send, retry latch, recovery confirmation,
 * turn interruption, archive restore) and pure Escape-to-stop / turn-not-active guards.
 */

import type {
  PermissionMode,
  Thread,
  Turn,
  TurnAttachmentMeta,
  TurnInput,
  WorkspaceReference,
} from "@doot/contracts";
import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  interruptTurn,
  RUNTIME_ERROR_TURN_NOT_ACTIVE,
  sendTurn,
  setThreadExecutionSettings,
  setThreadPermissionMode,
} from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import {
  type ComposerEditorHandle,
  validateReferencesBeforeSubmit,
} from "@/features/composer";
import { useShellStore } from "@/features/shell/shellStore";
import { extractErrorMessage } from "@/lib/utils";
import type { ThreadRecoveryBannerModel } from "./recoveryModel";
import {
  dispatchIdempotentTurn,
  threadSubmitRegistry,
} from "./turnSubmitGuard";

export interface EscapeStopContext {
  defaultPrevented: boolean;
  isComposing: boolean;
  blockingModalOpen: boolean;
  searchOpen: boolean;
  hasPendingInteraction: boolean;
  hasInterruptibleTurn: boolean;
  composedPath?: readonly EventTarget[];
}

// Detects whether a runtime error string indicates the target turn already reached a terminal state.
export function isTurnNotActiveError(message: string | null): boolean {
  return message?.includes(RUNTIME_ERROR_TURN_NOT_ACTIVE) ?? false;
}

// Checks whether a keyboard event path originates inside a modal dialog or the docked interaction card.
function isInsideProtectedOverlay(
  composedPath: readonly EventTarget[] | undefined,
): boolean {
  if (!composedPath) return false;
  return composedPath.some((target) => {
    if (!target || typeof target !== "object") return false;
    const candidate = target as {
      dataset?: { slot?: string; interactionDock?: string };
      getAttribute?: (name: string) => string | null;
    };
    return (
      candidate.dataset?.slot === "dialog-content" ||
      candidate.dataset?.slot === "popover-content" ||
      candidate.dataset?.interactionDock === "true" ||
      candidate.getAttribute?.("role") === "dialog"
    );
  });
}

// Pure Escape-to-stop gate mirroring ZCode escapeStop.ts so dialogs, search, IME, and interaction cards never misfire stop.
export function shouldEscapeTriggerStop(context: EscapeStopContext): boolean {
  if (
    context.defaultPrevented ||
    context.isComposing ||
    context.blockingModalOpen ||
    context.searchOpen ||
    context.hasPendingInteraction ||
    !context.hasInterruptibleTurn
  ) {
    return false;
  }
  return !isInsideProtectedOverlay(context.composedPath);
}

interface UseThreadActionsParams {
  threadId: string;
  projectedThreadId: string;
  workspacePath: string | null;
  instanceId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  activeTurn: Turn | null;
  latestTurnId: string | null;
  isArchived: boolean;
  quotaReadOnly: boolean;
  workspaceMissing: boolean;
  exitSettling: boolean;
  attachmentsCanSubmit: boolean;
  readReadyAttachments: () => TurnAttachmentMeta[];
  onClearSubmittedAttachments: () => void;
  pendingRecovery: ThreadRecoveryBannerModel | null;
  composerEditorRef?: RefObject<ComposerEditorHandle | null>;
  dismissRecoveryTurn: (turnId: string) => void;
  onRestoreThread?: (threadId: string) => Promise<Thread | null>;
}

// Coordinates idempotent turn send, failed-turn retry latching, recovery resume, interruption, and archive restore.
export function useThreadActions({
  threadId,
  projectedThreadId,
  workspacePath,
  instanceId,
  permissionMode,
  modelId,
  reasoningEffort,
  activeTurn,
  latestTurnId,
  isArchived,
  quotaReadOnly,
  workspaceMissing,
  exitSettling,
  attachmentsCanSubmit,
  readReadyAttachments,
  onClearSubmittedAttachments,
  pendingRecovery,
  composerEditorRef,
  dismissRecoveryTurn,
  onRestoreThread,
}: UseThreadActionsParams) {
  const { t } = useTranslation();
  const setThreadDraft = useShellStore((state) => state.setThreadDraft);
  const setThreadSendError = useShellStore((state) => state.setThreadSendError);
  const setProviderExecutionDefaults = useShellStore(
    (state) => state.setProviderExecutionDefaults,
  );

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isConfirmingRecovery, setIsConfirmingRecovery] = useState(false);
  const [isInterrupting, setIsInterrupting] = useState(false);
  const [isRestoringArchive, setIsRestoringArchive] = useState(false);
  const [isUpdatingPermissionMode, setIsUpdatingPermissionMode] =
    useState(false);
  const [isUpdatingExecutionSettings, setIsUpdatingExecutionSettings] =
    useState(false);
  const [retriedFailedTurnId, setRetriedFailedTurnId] = useState<string | null>(
    null,
  );
  const retriedFailedTurnIdRef = useRef<string | null>(null);
  const interruptInFlightRef = useRef<string | null>(null);

  const submitGuard = threadSubmitRegistry.get(threadId);
  const activeTurnRunning = activeTurn !== null;

  // Clears the retry latch once the thread advances past that failed turn or switches threads.
  useEffect(() => {
    if (
      retriedFailedTurnIdRef.current !== null &&
      latestTurnId !== retriedFailedTurnIdRef.current
    ) {
      retriedFailedTurnIdRef.current = null;
      setRetriedFailedTurnId(null);
    }
  }, [latestTurnId]);

  // Re-attaches the live history tail before sending a turn so new turns stream visibly even from an anchored older window.
  const sendTurnOnLatestTail = useCallback(
    async (params: {
      threadId: string;
      turnId: string;
      prompt: string;
      input?: TurnInput;
    }) => {
      if (
        threadProjectionStore.getState().projections[params.threadId]
          ?.hasNewerHistory
      ) {
        await threadProjectionStore
          .getState()
          .jumpToLatestHistory(params.threadId);
      }
      await sendTurn(params);
    },
    [],
  );

  // Interrupts the active turn once per turnId, settling cleanly if the turn already finished.
  const handleInterrupt = useCallback(async () => {
    if (!activeTurn || activeTurn.status === "stopping") return;
    if (interruptInFlightRef.current === activeTurn.id) return;

    interruptInFlightRef.current = activeTurn.id;
    setIsInterrupting(true);
    setThreadSendError(threadId, null);
    try {
      await interruptTurn({ threadId, turnId: activeTurn.id });
    } catch (error) {
      const message = extractErrorMessage(error);
      if (isTurnNotActiveError(message)) {
        void threadProjectionStore.getState().syncActiveThreadSnapshot();
      } else {
        setThreadSendError(
          threadId,
          message || t("errors.interruptTurnFailed"),
        );
      }
    } finally {
      if (interruptInFlightRef.current === activeTurn.id) {
        interruptInFlightRef.current = null;
      }
      setIsInterrupting(false);
    }
  }, [activeTurn, setThreadSendError, t, threadId]);

  // Restores an archived thread in place so the user can resume sending turns immediately.
  const handleRestoreArchived = useCallback(async () => {
    if (!onRestoreThread || isRestoringArchive) return;
    setIsRestoringArchive(true);
    try {
      await onRestoreThread(projectedThreadId);
    } finally {
      setIsRestoringArchive(false);
    }
  }, [isRestoringArchive, onRestoreThread, projectedThreadId]);

  // Updates only this thread's persisted permission mode without touching other threads or provider defaults.
  const handleChangePermissionMode = useCallback(
    async (nextMode: PermissionMode) => {
      if (isArchived || exitSettling || isUpdatingPermissionMode) return;
      if (nextMode === permissionMode) return;
      setIsUpdatingPermissionMode(true);
      setThreadSendError(threadId, null);
      try {
        await setThreadPermissionMode({
          threadId: projectedThreadId,
          permissionMode: nextMode,
        });
      } catch (error) {
        setThreadSendError(
          threadId,
          extractErrorMessage(error) || t("permission.updateFailed"),
        );
      } finally {
        setIsUpdatingPermissionMode(false);
      }
    },
    [
      exitSettling,
      isArchived,
      isUpdatingPermissionMode,
      permissionMode,
      projectedThreadId,
      setThreadSendError,
      t,
      threadId,
    ],
  );

  // Updates only this thread's model & reasoning effort (apply_on_next_turn, permitted even mid-turn).
  const handleChangeExecutionSettings = useCallback(
    async (next: {
      modelId: string | null;
      reasoningEffort: string | null;
    }) => {
      if (isArchived || exitSettling || isUpdatingExecutionSettings) return;
      if (
        next.modelId === modelId &&
        next.reasoningEffort === reasoningEffort
      ) {
        return;
      }
      setIsUpdatingExecutionSettings(true);
      setThreadSendError(threadId, null);
      try {
        await setThreadExecutionSettings({
          threadId: projectedThreadId,
          modelId: next.modelId,
          reasoningEffort: next.reasoningEffort,
        });
      } catch (error) {
        setThreadSendError(
          threadId,
          extractErrorMessage(error) || t("composer.modelPickerUpdateFailed"),
        );
      } finally {
        setIsUpdatingExecutionSettings(false);
      }
    },
    [
      exitSettling,
      isArchived,
      isUpdatingExecutionSettings,
      modelId,
      projectedThreadId,
      reasoningEffort,
      setThreadSendError,
      t,
      threadId,
    ],
  );

  // Explicitly resumes an interrupted thread only after the user confirms via the recovery card.
  const handleConfirmRecovery = useCallback(async () => {
    if (
      !pendingRecovery ||
      isArchived ||
      quotaReadOnly ||
      workspaceMissing ||
      activeTurnRunning ||
      isConfirmingRecovery ||
      exitSettling
    ) {
      return;
    }
    setIsConfirmingRecovery(true);
    setThreadSendError(threadId, null);
    try {
      await sendTurnOnLatestTail({
        threadId,
        turnId: crypto.randomUUID(),
        prompt: pendingRecovery.resumePrompt,
      });
      void setProviderExecutionDefaults(instanceId, {
        lastPermissionMode: permissionMode,
        lastModelId: modelId,
        lastReasoningEffort: reasoningEffort,
      });
      dismissRecoveryTurn(pendingRecovery.turnId);
    } catch (error) {
      setThreadSendError(
        threadId,
        extractErrorMessage(error) || t("errors.sendTurnFailed"),
      );
    } finally {
      setIsConfirmingRecovery(false);
    }
  }, [
    activeTurnRunning,
    dismissRecoveryTurn,
    exitSettling,
    instanceId,
    isArchived,
    isConfirmingRecovery,
    modelId,
    pendingRecovery,
    permissionMode,
    quotaReadOnly,
    reasoningEffort,
    sendTurnOnLatestTail,
    setProviderExecutionDefaults,
    setThreadSendError,
    t,
    threadId,
    workspaceMissing,
  ]);

  // Retries the latest failed turn by submitting its original prompt as a new appended turn under the same idempotent guard.
  const handleRetryTurn = useCallback(
    async (failedTurnId: string, failedPrompt: string) => {
      if (
        isArchived ||
        quotaReadOnly ||
        workspaceMissing ||
        activeTurnRunning ||
        isConfirmingRecovery ||
        exitSettling ||
        retriedFailedTurnIdRef.current === failedTurnId
      ) {
        return;
      }
      await dispatchIdempotentTurn({
        guard: submitGuard,
        threadId,
        readDraft: () => failedPrompt,
        send: sendTurnOnLatestTail,
        onSubmittingChange: setIsSubmitting,
        onBeforeSend: () => setThreadSendError(threadId, null),
        onSuccess: () => {
          // Latch the retried turnId BEFORE unlocking submitGuard so rapid clicks before turnAdded cannot fire a duplicate turn.
          retriedFailedTurnIdRef.current = failedTurnId;
          setRetriedFailedTurnId(failedTurnId);
          void setProviderExecutionDefaults(instanceId, {
            lastPermissionMode: permissionMode,
            lastModelId: modelId,
            lastReasoningEffort: reasoningEffort,
          });
          if (pendingRecovery) dismissRecoveryTurn(pendingRecovery.turnId);
        },
        onFailure: (message) => setThreadSendError(threadId, message),
        fallbackError: t("errors.sendTurnFailed"),
      });
    },
    [
      activeTurnRunning,
      dismissRecoveryTurn,
      exitSettling,
      instanceId,
      isArchived,
      isConfirmingRecovery,
      modelId,
      pendingRecovery,
      permissionMode,
      quotaReadOnly,
      reasoningEffort,
      sendTurnOnLatestTail,
      setProviderExecutionDefaults,
      setThreadSendError,
      submitGuard,
      t,
      threadId,
      workspaceMissing,
    ],
  );

  // Validates structured `@` workspace references and ready attachments before dispatching one idempotent turn.
  const handleSend = useCallback(async () => {
    if (
      isArchived ||
      quotaReadOnly ||
      workspaceMissing ||
      activeTurnRunning ||
      exitSettling ||
      !attachmentsCanSubmit
    ) {
      return;
    }

    const attachments = readReadyAttachments();
    const liveSnapshot = composerEditorRef?.current?.getSnapshot();
    const rawPrompt =
      liveSnapshot?.text ??
      useShellStore.getState().threadDrafts[threadId] ??
      "";
    const structuredReferences: WorkspaceReference[] =
      liveSnapshot?.references ??
      useShellStore.getState().threadRichDrafts[threadId]?.references ??
      [];

    if (
      rawPrompt.trim().length === 0 &&
      structuredReferences.length === 0 &&
      attachments.length === 0
    ) {
      return;
    }

    let validatedReferences: WorkspaceReference[] = [];
    if (structuredReferences.length > 0) {
      setIsSubmitting(true);
      try {
        const result = await validateReferencesBeforeSubmit({
          workspacePath,
          references: structuredReferences,
          applyValidations: (validations) =>
            composerEditorRef?.current?.applyReferenceValidations(
              validations,
            ) ?? 0,
        });
        if (!result.ok) {
          setThreadSendError(
            threadId,
            t("composer.invalidReferencesBlocked", {
              count: result.invalidCount,
            }),
          );
          return;
        }
        validatedReferences = result.references;
      } catch (error) {
        setThreadSendError(
          threadId,
          extractErrorMessage(error) || t("errors.sendTurnFailed"),
        );
        return;
      } finally {
        setIsSubmitting(false);
      }
    }

    await dispatchIdempotentTurn({
      guard: submitGuard,
      threadId,
      readDraft: () => rawPrompt,
      allowEmptyPrompt:
        attachments.length > 0 || validatedReferences.length > 0,
      send: (params) =>
        sendTurnOnLatestTail({
          ...params,
          input: {
            prompt: params.prompt,
            attachments,
            references: validatedReferences,
            permissionMode,
            modelId,
            reasoningEffort,
          },
        }),
      onSubmittingChange: setIsSubmitting,
      onBeforeSend: () => setThreadSendError(threadId, null),
      onSuccess: () => {
        setThreadDraft(threadId, "", null);
        composerEditorRef?.current?.clear();
        if (attachments.length > 0) {
          onClearSubmittedAttachments();
        }
        void setProviderExecutionDefaults(instanceId, {
          lastPermissionMode: permissionMode,
          lastModelId: modelId,
          lastReasoningEffort: reasoningEffort,
        });
        if (pendingRecovery) dismissRecoveryTurn(pendingRecovery.turnId);
      },
      onFailure: (message) => setThreadSendError(threadId, message),
      fallbackError: t("errors.sendTurnFailed"),
    });
  }, [
    activeTurnRunning,
    attachmentsCanSubmit,
    composerEditorRef,
    dismissRecoveryTurn,
    exitSettling,
    instanceId,
    isArchived,
    modelId,
    onClearSubmittedAttachments,
    pendingRecovery,
    permissionMode,
    quotaReadOnly,
    readReadyAttachments,
    reasoningEffort,
    sendTurnOnLatestTail,
    setProviderExecutionDefaults,
    setThreadDraft,
    setThreadSendError,
    submitGuard,
    t,
    threadId,
    workspaceMissing,
    workspacePath,
  ]);

  return {
    submitGuard,
    isSubmitting,
    isConfirmingRecovery,
    isInterrupting,
    isRestoringArchive,
    isUpdatingPermissionMode,
    isUpdatingExecutionSettings,
    retriedFailedTurnId,
    handleInterrupt,
    handleRestoreArchived,
    handleChangePermissionMode,
    handleChangeExecutionSettings,
    handleConfirmRecovery,
    handleRetryTurn,
    handleSend,
  };
}
