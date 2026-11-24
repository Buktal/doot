/**
 * Re-exports Rust-generated Agent Runtime contracts for the desktop UI.
 * Frontend code never hand-writes runtime DTOs; regenerate via `bun run build:contracts`.
 */
export type {
  ActiveTurnSummary,
  Interaction,
  InteractionOption,
  InteractionReply,
  InteractionRequest,
  PendingInteractionKind,
  PendingInteractionSummary,
  ProviderAuthStatus,
  ProviderCapabilities,
  ProviderCommand,
  ProviderDescription,
  ProviderEvent,
  ProviderSettings,
  ProviderStatus,
  Question,
  QuestionAnswer,
  ReconciledTurn,
  RuntimeExitSummary,
  StreamMessage,
  Thread,
  ThreadChange,
  ThreadEvent,
  ThreadSnapshot,
  Turn,
  TurnStatus,
  Workspace,
} from "@doot/contracts";

// Payload mirrored from core/src/model.rs::CreateThread for agent_create_thread IPC calls.
export interface CreateThreadInput {
  workspace: string;
  provider: import("@doot/contracts").ProviderSettings;
}
