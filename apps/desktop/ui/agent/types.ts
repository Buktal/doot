// 前端领域契约的唯一入口：类型经 agent-runtime/bindings 的 barrel 从 provider-api 与 Runtime 两份生成物导入（ts-rs，事实来源为 Rust），
// 本文件只补充 Tauri 通道的流封装与前端的视图别名。
import type {
  InteractionRequest,
  ThreadChange,
  ThreadSnapshot,
} from "@contracts";

export type {
  Interaction,
  InteractionOption,
  InteractionReply,
  InteractionRequest,
  ProviderCapabilities,
  ProviderDescription,
  ProviderSettings,
  ProviderStatus,
  Question,
  QuestionAnswer,
  Thread,
  ThreadChange,
  ThreadEvent,
  ThreadSnapshot,
  Turn,
  TurnStatus,
} from "@contracts";

// Tauri 通道的流封装：先快照后增量，Rust 侧 ipc.rs 产出。
export type ThreadStream =
  | { type: "snapshot"; snapshot: ThreadSnapshot }
  | { type: "event"; seq: number; change: ThreadChange };

// 视图别名：按 kind 拆分生成的 InteractionRequest 交叉类型。
export type ApprovalRequest = Extract<InteractionRequest, { kind: "approval" }>;
export type QuestionRequest = Extract<InteractionRequest, { kind: "question" }>;
