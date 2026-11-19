// 手写 barrel：@doot/contracts 包的唯一解析入口，合并两份 ts-rs 生成物。
// 共享契约类型以 provider-api 的生成物为准（Runtime 生成物会内联同名依赖，勿从中取用），
// 线程投影类型来自 Runtime；两侧生成物均由 CI 与 Rust 定义比对。
// 目录名沿用 ts-rs 默认输出目录 bindings/：跨 crate 依赖生成假设该布局，属工具链必需作用域。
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
