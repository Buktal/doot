/**
 * Re-exports Rust-generated Agent Runtime contracts for the desktop UI.
 * Frontend code never hand-writes runtime DTOs; regenerate via `bun run build:contracts`.
 */
export type {
  ActiveTurnSummary,
  ArchivedThreadSort,
  ArchivedThreadsQuery,
  BatchDeleteThreadsResult,
  BatchThreadDeletePreview,
  DeleteThreadResult,
  ExecutionPlan,
  ExportedThreadContent,
  FailureCategory,
  FailureDetail,
  HistoryPageDirection,
  Interaction,
  InteractionOption,
  InteractionReply,
  InteractionRequest,
  PendingInteractionKind,
  PendingInteractionSummary,
  PermissionMode,
  PlanStep,
  PlanStepStatus,
  ProviderAuthStatus,
  ProviderCapabilities,
  ProviderCommand,
  ProviderDescription,
  ProviderEvent,
  ProviderFailure,
  ProviderSettings,
  ProviderStatus,
  Question,
  QuestionAnswer,
  ReconciledTurn,
  RuntimeExitSummary,
  StorageQuotaLevel,
  StorageQuotaStatus,
  StreamMessage,
  Thread,
  ThreadChange,
  ThreadDeletePreview,
  ThreadEvent,
  ThreadExportFormat,
  ThreadExportResult,
  ThreadHistoryPage,
  ThreadSearchHit,
  ThreadSearchMatchKind,
  ThreadSearchMode,
  ThreadSearchQuery,
  ThreadSearchResponse,
  ThreadSnapshot,
  ToolCallStatus,
  ToolKind,
  Turn,
  TurnAttachmentDelivery,
  TurnAttachmentMeta,
  TurnAttachmentSource,
  TurnInput,
  TurnItem,
  TurnItemDeltaField,
  TurnItemDetail,
  TurnQueueSummary,
  TurnStatus,
  Workspace,
  WorkspaceReference,
  WorkspaceReferenceKind,
} from "@doot/contracts";

// Payload mirrored from core/src/model.rs::CreateThread for agent_create_thread IPC calls.
export interface CreateThreadInput {
  workspace: string;
  provider: import("@doot/contracts").ProviderSettings;
  permissionMode?: import("@doot/contracts").PermissionMode | null;
  modelId?: string | null;
  reasoningEffort?: string | null;
}
