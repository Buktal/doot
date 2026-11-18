// 手写 barrel：@contracts 的唯一解析入口，合并两份 ts-rs 生成物。
// 共享契约类型以 provider-api 的生成物为准（Runtime 生成物会内联同名依赖，勿从中取用），
// 线程投影类型来自 Runtime；两侧生成物均由 CI 与 Rust 定义比对。
export type {
  Interaction,
  InteractionOption,
  InteractionReply,
  InteractionRequest,
  ProviderCapabilities,
  ProviderCommand,
  ProviderDescription,
  ProviderEvent,
  ProviderSettings,
  ProviderStatus,
  Question,
  QuestionAnswer,
  TurnStatus,
} from "../provider-api/bindings/contracts";

export type { Thread, ThreadChange, ThreadEvent, ThreadSnapshot, Turn } from "./contracts";
