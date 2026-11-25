// Hand-written barrel: the single resolution entry of the @doot/contracts package, merging the
// two ts-rs generated files. Shared contract types come from the provider-api output (the
// runtime output inlines same-named dependencies, so never import from it), and thread
// projection types come from the runtime; CI compares both outputs against the Rust
// definitions. The directory keeps ts-rs's default output name bindings/: cross-crate
// generated dependencies assume that layout, making it a toolchain-mandated scope.
export type {
  ExecutionPlan,
  FailureCategory,
  FailureDetail,
  Interaction,
  InteractionOption,
  InteractionReply,
  InteractionRequest,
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
  ToolCallStatus,
  ToolKind,
  TurnStatus,
} from "../provider-api/bindings/contracts";

export type {
  ActiveTurnSummary,
  ArchivedThreadSort,
  ArchivedThreadsQuery,
  BatchDeleteThreadsResult,
  BatchThreadDeletePreview,
  DeleteThreadResult,
  ExportedThreadContent,
  PendingInteractionKind,
  PendingInteractionSummary,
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
  ThreadSnapshot,
  Turn,
  TurnItem,
  TurnItemDeltaField,
  TurnItemDetail,
  Workspace,
} from "./contracts";
