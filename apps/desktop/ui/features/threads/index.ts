/**
 * External interface for the `features/threads` module.
 * Exposes `ThreadView`, single-source thread activity derivation, the headless turn submission
 * pipeline, and unified thread UI cleanup registered into `draftStore`.
 */
import { registerThreadEphemeralCleaner } from "@/state";
import { useQuestionDraftStore } from "./interactions/questionDraftStore";
import { threadViewMemory } from "./threadViewMemory";
import {
  dispatchIdempotentTurn,
  TurnSubmitGuard,
  threadSubmitRegistry,
} from "./turnSubmitGuard";

export type { PrimedThreadSearch } from "@/state";
export { ThreadView } from "./ThreadView";
export {
  deriveThreadActivity,
  type ThreadActivityInput,
  type ThreadActivityPhase,
  type ThreadActivityState,
  type ThreadComposerMode,
} from "./threadActivityModel";
export {
  type ComposerSubmissionSnapshot,
  ensureLatestHistoryTail,
  type HandoffFailedHomeSubmissionParams,
  handoffFailedHomeSubmission,
  persistTurnExecutionDefaults,
  readComposerSubmissionSnapshot,
  type SubmitComposerTurnParams,
  type SubmitComposerTurnResult,
  type SubmitRecoveryContinuationParams,
  type SubmitRetryTurnParams,
  submitComposerTurn,
  submitRecoveryContinuation,
  submitRetryTurn,
  type TurnExecutionSettings,
  type TurnSubmissionTransport,
} from "./turnSubmission";
export { dispatchIdempotentTurn, TurnSubmitGuard, threadSubmitRegistry };

// Purges all renderer-local UI state owned by features/threads (scroll/disclosure memory, question drafts, submit guard).
export function clearThreadUiState(threadId: string): void {
  threadViewMemory.clearThread(threadId);
  useQuestionDraftStore.getState().clearThreadDrafts(threadId);
  threadSubmitRegistry.clear(threadId);
}

registerThreadEphemeralCleaner("thread-ui-state", clearThreadUiState);
