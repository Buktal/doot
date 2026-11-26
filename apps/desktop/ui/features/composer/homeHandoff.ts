/**
 * Home -> Thread first-turn failure handoff helper.
 * Preserves the original idempotent `turnId`, Lexical rich draft, structured `@` workspace
 * references, staged attachments, and error message so retrying in ThreadView never duplicates work.
 */
import { useShellStore } from "@/features/shell/shellStore";
import {
  type PreparedSubmission,
  threadSubmitRegistry,
} from "@/features/threads/turnSubmitGuard";
import {
  HOME_ATTACHMENT_SCOPE,
  useComposerAttachmentStore,
} from "./attachments/composerAttachmentStore";
import type { ComposerRichDraftPayload } from "./editor/ComposerEditor";

export interface HandoffFailedHomeSubmissionParams {
  threadId: string;
  submission: PreparedSubmission;
  richDraft: ComposerRichDraftPayload | null;
  hasAttachments: boolean;
  errorMessage: string;
}

// Transfers a failed HomeView first-turn submission to the newly created thread's stores for idempotent retry.
export function handoffFailedHomeSubmission({
  threadId,
  submission,
  richDraft,
  hasAttachments,
  errorMessage,
}: HandoffFailedHomeSubmissionParams): void {
  if (hasAttachments) {
    useComposerAttachmentStore
      .getState()
      .handoffScope(HOME_ATTACHMENT_SCOPE, threadId);
  }
  threadSubmitRegistry.seedPending(
    threadId,
    submission.prompt,
    submission.turnId,
  );
  const shell = useShellStore.getState();
  shell.setThreadDraft(threadId, submission.prompt, richDraft);
  shell.setThreadSendError(threadId, errorMessage);
}
