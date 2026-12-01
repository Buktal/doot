/**
 * External interface for the `features/threads` module.
 * Exposes the main `ThreadView` stage, shared idempotent turn submission guard (used by HomeView),
 * and one unified `clearThreadUiState(threadId)` cleanup seam for workspace archive/delete flows.
 */
import { useQuestionDraftStore } from "./interactions/questionDraftStore";
import { threadViewMemory } from "./threadViewMemory";
import {
  dispatchIdempotentTurn,
  TurnSubmitGuard,
  threadSubmitRegistry,
} from "./turnSubmitGuard";

export type { PrimedThreadSearch } from "@/state";
export { ThreadView } from "./ThreadView";
export { dispatchIdempotentTurn, TurnSubmitGuard, threadSubmitRegistry };

// Purges all renderer-local UI state owned by features/threads (scroll/disclosure memory, question drafts, submit guard).
export function clearThreadUiState(threadId: string): void {
  threadViewMemory.clearThread(threadId);
  useQuestionDraftStore.getState().clearThreadDrafts(threadId);
  threadSubmitRegistry.clear(threadId);
}
