/**
 * Thin React adapter over `threadActivityModel.ts` and `turnSubmission.ts`:
 * owns per-thread action busy flags, derives single-source `activity` gates, and wires
 * turn submission, failed-turn retry, recovery continuation, interruption, execution settings,
 * permission mode updates, archive restoration, and pure Escape-to-stop gating.
 */

import type {
  PermissionMode,
  Thread,
  Turn,
  TurnAttachmentMeta,
} from "@pamu/contracts";
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  interruptTurn,
  setThreadExecutionSettings,
  setThreadPermissionMode,
} from "@/agent/client";
import { hasCommandFailureCode } from "@/agent/errors";
import { threadProjectionStore } from "@/agent/projection";
import type { ComposerEditorHandle } from "@/features/composer";
import { extractErrorMessage } from "@/i18n";
import { useDraftStore } from "@/state";
import type { ThreadRecoveryBannerModel } from "./submission/recoveryModel";
import {
  deriveThreadActivity,
  type ThreadActivityState,
} from "./submission/threadActivityModel";
import {
  readComposerSubmissionSnapshot,
  submitComposerTurn,
  submitRecoveryContinuation,
  submitRetryTurn,
} from "./submission/turnSubmission";
import { threadSubmitRegistry } from "./submission/turnSubmitGuard";

export interface EscapeStopContext {
  defaultPrevented: boolean;
  isComposing: boolean;
  blockingModalOpen: boolean;
  searchOpen: boolean;
  hasPendingInteraction: boolean;
  hasInterruptibleTurn: boolean;
  composedPath?: readonly EventTarget[];
}

// Detects whether a runtime error indicates the target turn already reached a terminal state.
export function isTurnNotActiveError(error: unknown): boolean {
  return hasCommandFailureCode(error, "turn_not_active");
}

// Checks whether a keyboard event path originates inside a non-modal popover or the docked interaction card.
function isInsideProtectedOverlay(
  composedPath: readonly EventTarget[] | undefined,
): boolean {
  if (!composedPath) return false;
  return composedPath.some((target) => {
    if (!target || typeof target !== "object") return false;
    const candidate = target as {
      dataset?: { slot?: string; interactionDock?: string };
    };
    return (
      candidate.dataset?.slot === "popover-content" ||
      candidate.dataset?.interactionDock === "true"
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
  workspaceId?: string | null;
  worktreePath?: string | null;
  instanceId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  activeTurn: Turn | null;
  latestTurnId: string | null;
  isArchived: boolean;
  isInstanceDeleted: boolean;
  hasPendingInteraction: boolean;
  quotaReadOnly: boolean;
  workspaceMissing: boolean;
  worktreeMissing?: boolean;
  exitSettling: boolean;
  hasSubmitContent: boolean;
  attachmentsCanSubmit: boolean;
  readReadyAttachments: () => TurnAttachmentMeta[];
  onClearSubmittedAttachments: () => void;
  pendingRecovery: ThreadRecoveryBannerModel | null;
  composerEditorRef?: RefObject<ComposerEditorHandle | null>;
  dismissRecoveryTurn: (turnId: string) => void;
  onRestoreThread?: (threadId: string) => Promise<Thread | null>;
}

// Coordinates single-source thread activity derivation and turn/thread action handlers.
export function useThreadActions({
  threadId,
  projectedThreadId,
  workspacePath,
  workspaceId = null,
  worktreePath = null,
  instanceId,
  permissionMode,
  modelId,
  reasoningEffort,
  activeTurn,
  latestTurnId,
  isArchived,
  isInstanceDeleted,
  hasPendingInteraction,
  quotaReadOnly,
  workspaceMissing,
  worktreeMissing = false,
  exitSettling,
  hasSubmitContent,
  attachmentsCanSubmit,
  readReadyAttachments,
  onClearSubmittedAttachments,
  pendingRecovery,
  composerEditorRef,
  dismissRecoveryTurn,
  onRestoreThread,
}: UseThreadActionsParams) {
  const { t } = useTranslation();
  const setThreadDraft = useDraftStore((state) => state.setThreadDraft);
  const setThreadSendError = useDraftStore((state) => state.setThreadSendError);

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
  const execution = useMemo(
    () => ({ instanceId, permissionMode, modelId, reasoningEffort }),
    [instanceId, modelId, permissionMode, reasoningEffort],
  );

  const activity: ThreadActivityState = useMemo(
    () =>
      deriveThreadActivity({
        isArchived,
        isInstanceDeleted,
        activeTurn,
        hasPendingInteraction,
        hasPendingRecovery: pendingRecovery !== null,
        quotaReadOnly,
        workspaceMissing,
        worktreeMissing,
        exitSettling,
        isSubmitting,
        isConfirmingRecovery,
        isInterrupting,
        latestTurnId,
        retriedFailedTurnId,
        hasSubmitContent,
        attachmentsCanSubmit,
      }),
    [
      activeTurn,
      attachmentsCanSubmit,
      exitSettling,
      hasPendingInteraction,
      hasSubmitContent,
      isArchived,
      isConfirmingRecovery,
      isInstanceDeleted,
      isInterrupting,
      isSubmitting,
      latestTurnId,
      pendingRecovery,
      quotaReadOnly,
      retriedFailedTurnId,
      workspaceMissing,
      worktreeMissing,
    ],
  );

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

  // Interrupts the active turn once per turnId, settling cleanly if the turn already finished.
  const handleInterrupt = useCallback(async () => {
    if (!activeTurn || !activity.canInterrupt) return;
    if (interruptInFlightRef.current === activeTurn.id) return;

    interruptInFlightRef.current = activeTurn.id;
    setIsInterrupting(true);
    setThreadSendError(threadId, null);
    try {
      await interruptTurn({ threadId, turnId: activeTurn.id });
    } catch (error) {
      if (isTurnNotActiveError(error)) {
        void threadProjectionStore.getState().syncActiveThreadSnapshot();
      } else {
        setThreadSendError(
          threadId,
          extractErrorMessage(error) || t("errors.interruptTurnFailed"),
        );
      }
    } finally {
      if (interruptInFlightRef.current === activeTurn.id) {
        interruptInFlightRef.current = null;
      }
      setIsInterrupting(false);
    }
  }, [activeTurn, activity.canInterrupt, setThreadSendError, t, threadId]);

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
    await submitRecoveryContinuation({
      canConfirm: activity.canConfirmRecovery,
      guard: submitGuard,
      threadId,
      pendingRecovery,
      execution,
      onConfirmingChange: setIsConfirmingRecovery,
      onBeforeSend: () => setThreadSendError(threadId, null),
      onDismissRecovery: dismissRecoveryTurn,
      onFailure: (message) => setThreadSendError(threadId, message),
      fallbackError: t("errors.sendTurnFailed"),
    });
  }, [
    activity.canConfirmRecovery,
    dismissRecoveryTurn,
    execution,
    pendingRecovery,
    setThreadSendError,
    submitGuard,
    t,
    threadId,
  ]);

  // Retries the latest failed turn via the headless retry pipeline under the same idempotent guard.
  const handleRetryTurn = useCallback(
    async (failedTurnId: string, failedPrompt: string) => {
      await submitRetryTurn({
        canRetry:
          activity.canRetryLatestFailedTurn &&
          retriedFailedTurnIdRef.current !== failedTurnId,
        guard: submitGuard,
        threadId,
        failedTurnId,
        failedPrompt,
        execution,
        pendingRecoveryTurnId: pendingRecovery?.turnId ?? null,
        onSubmittingChange: setIsSubmitting,
        onBeforeSend: () => setThreadSendError(threadId, null),
        onLatchRetriedTurn: (latchedId) => {
          retriedFailedTurnIdRef.current = latchedId;
          setRetriedFailedTurnId(latchedId);
        },
        onDismissRecovery: dismissRecoveryTurn,
        onFailure: (message) => setThreadSendError(threadId, message),
        fallbackError: t("errors.sendTurnFailed"),
      });
    },
    [
      activity.canRetryLatestFailedTurn,
      dismissRecoveryTurn,
      execution,
      pendingRecovery,
      setThreadSendError,
      submitGuard,
      t,
      threadId,
    ],
  );

  // Validates structured `@` workspace references and ready attachments via the shared headless submission pipeline.
  const handleSend = useCallback(async () => {
    await submitComposerTurn({
      canSubmit: activity.canAcceptTurnSubmission,
      guard: submitGuard,
      workspacePath,
      workspaceId,
      worktreePath,
      execution,
      readSnapshot: () => {
        const drafts = useDraftStore.getState();
        return readComposerSubmissionSnapshot({
          editorHandle: composerEditorRef?.current,
          fallbackText: drafts.threadDrafts[threadId] ?? "",
          fallbackRichDraft: drafts.threadRichDrafts[threadId] ?? null,
        });
      },
      readReadyAttachments,
      applyReferenceValidations: (validations) =>
        composerEditorRef?.current?.applyReferenceValidations(validations) ?? 0,
      resolveTargetThreadId: async () => threadId,
      onSubmittingChange: setIsSubmitting,
      onBeforeSend: () => setThreadSendError(threadId, null),
      onSuccess: (_sentThreadId, hasAttachments) => {
        setThreadDraft(threadId, "", null);
        composerEditorRef?.current?.clear();
        if (hasAttachments) {
          onClearSubmittedAttachments();
        }
        if (pendingRecovery) {
          dismissRecoveryTurn(pendingRecovery.turnId);
        }
      },
      onInvalidReferences: (invalidCount) => {
        setThreadSendError(
          threadId,
          t("composer.invalidReferencesBlocked", { count: invalidCount }),
        );
      },
      onFailure: (message) => setThreadSendError(threadId, message),
      fallbackError: t("errors.sendTurnFailed"),
    });
  }, [
    activity.canAcceptTurnSubmission,
    composerEditorRef,
    dismissRecoveryTurn,
    execution,
    onClearSubmittedAttachments,
    pendingRecovery,
    readReadyAttachments,
    setThreadDraft,
    setThreadSendError,
    submitGuard,
    t,
    threadId,
    workspaceId,
    workspacePath,
    worktreePath,
  ]);

  return {
    activity,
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
