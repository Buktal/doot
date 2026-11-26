/**
 * Thread turn-execution actions (idempotent send, retry latch, recovery confirmation,
 * turn interruption, archive restore) and pure Escape-to-stop / turn-not-active guards.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  interruptTurn,
  RUNTIME_ERROR_TURN_NOT_ACTIVE,
  sendTurn,
  setThreadPermissionMode,
} from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import type {
  PermissionMode,
  Thread,
  Turn,
  TurnAttachmentMeta,
  TurnInput,
} from "@/agent/types";
import { useShellStore } from "@/features/shell/shellStore";
import { isImeComposing } from "@/lib/shortcuts";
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
  providerId: string;
  permissionMode: PermissionMode;
  modelId?: string | null;
  reasoningEffort?: string | null;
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
  dismissRecoveryTurn: (turnId: string) => void;
  onRestoreThread?: (threadId: string) => Promise<Thread | null>;
}

// Coordinates idempotent turn send, failed-turn retry latching, recovery resume, interruption, and archive restore.
export function useThreadActions({
  threadId,
  projectedThreadId,
  providerId,
  permissionMode,
  modelId = null,
  reasoningEffort = null,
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
  dismissRecoveryTurn,
  onRestoreThread,
}: UseThreadActionsParams) {
  const { t } = useTranslation();
  const setThreadDraft = useShellStore((state) => state.setThreadDraft);
  const setThreadSendError = useShellStore((state) => state.setThreadSendError);
  const setProviderDefaultPermissionMode = useShellStore(
    (state) => state.setProviderDefaultPermissionMode,
  );

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isConfirmingRecovery, setIsConfirmingRecovery] = useState(false);
  const [isInterrupting, setIsInterrupting] = useState(false);
  const [isRestoringArchive, setIsRestoringArchive] = useState(false);
  const [isUpdatingPermissionMode, setIsUpdatingPermissionMode] =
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
      void setProviderDefaultPermissionMode(providerId, permissionMode);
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
    isArchived,
    isConfirmingRecovery,
    pendingRecovery,
    permissionMode,
    providerId,
    quotaReadOnly,
    sendTurnOnLatestTail,
    setProviderDefaultPermissionMode,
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
          void setProviderDefaultPermissionMode(providerId, permissionMode);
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
      isArchived,
      isConfirmingRecovery,
      pendingRecovery,
      permissionMode,
      providerId,
      quotaReadOnly,
      sendTurnOnLatestTail,
      setProviderDefaultPermissionMode,
      setThreadSendError,
      submitGuard,
      t,
      threadId,
      workspaceMissing,
    ],
  );

  // Dispatches one idempotent turn reading live draft and ready staged attachments, clearing both before unlocking.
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
    await dispatchIdempotentTurn({
      guard: submitGuard,
      threadId,
      readDraft: () => useShellStore.getState().threadDrafts[threadId] ?? "",
      allowEmptyPrompt: attachments.length > 0,
      send: (params) =>
        sendTurnOnLatestTail({
          ...params,
          input:
            attachments.length > 0
              ? {
                  prompt: params.prompt,
                  attachments,
                  references: [],
                  permissionMode,
                  modelId,
                  reasoningEffort,
                }
              : undefined,
        }),
      onSubmittingChange: setIsSubmitting,
      onBeforeSend: () => setThreadSendError(threadId, null),
      onSuccess: () => {
        setThreadDraft(threadId, "");
        if (attachments.length > 0) {
          onClearSubmittedAttachments();
        }
        void setProviderDefaultPermissionMode(providerId, permissionMode);
        if (pendingRecovery) dismissRecoveryTurn(pendingRecovery.turnId);
      },
      onFailure: (message) => setThreadSendError(threadId, message),
      fallbackError: t("errors.sendTurnFailed"),
    });
  }, [
    activeTurnRunning,
    attachmentsCanSubmit,
    dismissRecoveryTurn,
    exitSettling,
    isArchived,
    modelId,
    onClearSubmittedAttachments,
    pendingRecovery,
    permissionMode,
    providerId,
    quotaReadOnly,
    readReadyAttachments,
    reasoningEffort,
    sendTurnOnLatestTail,
    setProviderDefaultPermissionMode,
    setThreadDraft,
    setThreadSendError,
    submitGuard,
    t,
    threadId,
    workspaceMissing,
  ]);

  // Submits on Enter while yielding cleanly to Shift+Enter newlines and CJK IME composition.
  const handleComposerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (isImeComposing(event.nativeEvent)) return;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        void handleSend();
      }
    },
    [handleSend],
  );

  return {
    submitGuard,
    isSubmitting,
    isConfirmingRecovery,
    isInterrupting,
    isRestoringArchive,
    isUpdatingPermissionMode,
    retriedFailedTurnId,
    handleInterrupt,
    handleRestoreArchived,
    handleChangePermissionMode,
    handleConfirmRecovery,
    handleRetryTurn,
    handleSend,
    handleComposerKeyDown,
  };
}
