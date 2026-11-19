# Agent Runtime 的 Provider 接入设计

## 当前实现

`core/` 子系统提供统一的 `ProviderAdapter` 契约（`provider-api` crate），编排核心 crate 持有线程、轮次与 SQLite。装配 crate（`doot-adapters`）的 catalog 集中四个原生适配器的选择与十七家大厂与主流 agent 的 ACP 启动声明；Tauri 宿主只提供资源路径并把装配结果交给 Runtime。Runtime 根据线程保存的 Provider 和连接配置打开会话，适配器处理各自的连接和协议，并将原生事件转换为统一事件。轮次骨架（文本累积与对账、待决交互登记、TurnStarted 单次语义、终态唯一规则）由 `adapters/support` 工作包的 `TurnDriver` 与终态规则函数提供，事件顺序契约写在 `provider-api` 契约 crate。DTO 与线协议的 TS 契约由 ts-rs 分别从 `provider-api` 与 Runtime 的类型生成两份 `contracts.ts`，经 `core/bindings`（`@doot/contracts` 包，目录名为 ts-rs 默认输出目录）的手写 barrel 合并，前端经 workspace 包消费，Claude 桥接经 tsconfig 包名键回退到源码，CI 校验两份生成物与 Rust 定义一致。

前端调用面规划为 `apps/desktop/ui/agent/` 唯一入口（[桌面 UI 层架构](ui-layer.md)），Rust 侧命令与订阅已落地于 `apps/desktop/src-tauri/src/ipc.rs`：providers、probe、threads、create_thread、snapshot、send、interrupt、respond、subscribe/unsubscribe 共用同一套入口，类型经 `@doot/contracts` 消费。SQLite 按线程保存 Provider、可执行文件路径、可选服务 URL、原生会话引用与轮次记录，重启时未结束的轮次结算为 interrupted，供后续恢复。订阅提供带序号的快照和增量事件。UI 层现为清空重建的过渡外壳，demo 界面代码已移除。

## Provider 接入设计

T3 Code 的 `ProviderDriver` 创建带配置的实例。`ProviderAdapterV2` 定义会话命令和事件契约，`ProviderSessionManager` 按实例选择适配器并订阅事件。Doot 沿用协议转换与会话编排的职责边界，计划让本地 MCP 复用 Runtime 的命令。 [Driver 与适配器装配][t3-provider] · [会话契约][t3-adapter] · [适配器选择][t3-session]

| Provider     | 接入方式                                                                                                                                 | 需覆盖的原生行为                                                                                                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Claude Code  | 按需启动 TypeScript SDK 桥接进程。由系统 Node 运行 SDK，调用 `query()` 时把用户的 `claude` 传给 `pathToClaudeCodeExecutable`。           | SDK 流式输入输出、`canUseTool`、会话读取和分叉、恢复到消息边界、模型和权限更新、后台任务和 MCP。 [官方 SDK][claude-sdk] · [T3 Code 的 SDK 读写与启动][t3-claude]                           |
| Codex        | Rust 通过 stdio 连接 `codex app-server`，按版本能力协商 JSON-RPC。                                                                       | 初始化、同实例的多线程复用、`thread/start`、`thread/resume`、轮次中途追加与取消、审批反向请求、原生历史操作。 [App Server 协议][codex-app-server] · [T3 Code 的协议启动][t3-codex]         |
| OpenCode     | Rust 启动 `opencode serve` 或连接实例配置的 Server URL。按安装版本或服务器报告的版本选用 1.x、2.x 协议模块，共用 HTTP / SSE 和进程监管。 | 按工作区定位会话、按会话和消息路由事件、问答与审批、断线后读取快照、版本允许的分叉与回滚。 [1.x 服务协议][opencode-v1] · [2.x 迁移说明][opencode-v2] · [T3 Code 的版本分流][t3-opencode]   |
| Pi           | Rust 通过 stdio 连接 `pi --mode rpc`，注入内嵌于 crate 的审批扩展（连接前物化到临时目录，经 `--extension` 传入）。                       | 原生会话文件绑定、`prompt` 和 `steer`、取消、恢复和分叉、扩展界面请求。Provider 实例声明 Pi 实际具备的权限与扩展能力。 [Pi RPC][pi-rpc] · [T3 Code 的能力声明][t3-pi]                      |
| ACP 广度轨道 | `AcpAdapter` 经 `agent-client-protocol` crate 连接各家 `--acp` 入口，每家仅一条 bin 与参数的目录声明。                                   | 会话建立与恢复（resume 优先、load 退回）、流式文本、权限请求映射为审批交互、取消、进程监管与死后重连。工具调用等其余 update 暂不映射。 [ACP 协议][acp] · [Kettu 目录化参照][kettu-catalog] |

Codex、OpenCode 和 Pi 可直接使用其进程协议。Claude SDK 桥接保留 SDK 的公共接口，包括会话读取、`forkSession`、`interrupt` 和审批回调。桥接进程只做 SDK 调用和双向消息转发，Rust 保持对线程状态、交互请求和持久化的所有权。桥接资源包含 JavaScript 及运行依赖，系统 Node 仅在 Claude 实例启用时需要。打包时排除 SDK 的原生 CLI 可选依赖。SDK 的 `/core` 入口省略了部分会话辅助函数，使用 SDK 提供的历史读取和分叉时采用完整入口。 [SDK 安装与入口][claude-sdk] · [T3 Code 的依赖配置][t3-claude-deps]

Rust 与 Claude 桥接进程用 stdio 上的 NDJSON 交换请求、回执和事件。审批回调携带请求 ID，在等待 Rust 答复期间继续接收取消等控制消息。桥接退出时，Rust 通过同一事件入口结算挂起的请求。Claude 实例的探测同时报告 Node 和 CLI 的可用性。

T3 Code 锁定的 Claude SDK `0.3.321` 主包解包大小约 4.94 MiB，平台 CLI 通过独立的可选包分发。Doot 的安装包增量以构建产物为准。 [SDK npm 元数据][claude-npm]

Claude 的公开 headless CLI 提供流式 JSON、恢复与 MCP 权限工具。用 Rust 直连可省去 Node 依赖，需要重新验证审批、中途更新、后台任务唤醒和历史操作。SDK 桥接方案将这些交互交给公开 SDK。ACP 轨道经同一 `ProviderAdapter` 接口接入大厂 agent（ADR 0002），四个 Provider 以专用协议访问各自的原生能力。 [Claude headless][claude-headless] · [T3 Code 的接入方式][t3-provider]

## 适配器接口

| 操作         | 调用契约                                                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 探测         | 解析实例的可执行文件、读取版本，报告可用性、认证状态和可探测的能力。认证状态无法确认时返回未知。后台探测只执行可验证的只读操作。                         |
| 读取目录     | 按实例和工作区查询模型、模型选项、可用的权限模式、命令和技能。需要启动会话的查询由显式刷新触发。                                                         |
| 打开或恢复   | 用实例、工作目录和可选的原生会话引用打开连接，提供有序事件流。新会话的原生标识在 Provider 分配后写入绑定。进程共享、空闲回收和原生连接选择由适配器管理。 |
| 发送轮次命令 | 统一提交消息、取消、回复交互请求。追加消息、切换模型、压缩或停止后台任务通过显式能力启用。Runtime 持久化接收命令，Provider 事件报告轮次开始和终态。      |
| 操作原生历史 | 读取快照、分叉和回滚由适配器提供。目标绑定必须包含原生引用与所属实例。文件恢复由独立的工作区操作管理。                                                   |

能力随可执行文件或服务版本、模型及实例配置变化。Runtime 区分原生支持、编排层可提供的替代行为和不可用。权限模式以 Provider 真正执行的约束为准。审批选项 ID 原样往返，以轮次、连接代次和原生请求 ID 校验回复，避免重连后提交给旧连接。 [能力定义][t3-capabilities] · [审批约束][t3-provider]

## 进程、会话和事件

- **发现与启动。** 优先使用显式可执行文件路径，其次使用宿主 `PATH`。Windows 识别原生 `.exe` 与 npm 等启动器，解析到可验证的入口再传独立参数。缺失或版本不兼容时返回可诊断的状态。跳过可能自动安装的版本管理器启动路径。 [Windows Claude 入口解析][t3-claude-exe] · [T3 Code 的 OpenCode 在线探测][t3-opencode-probe]
- **实例配置。** 适配器为进程或请求设置实际工作目录，按实例选择配置和认证上下文。两个实例可以共用同一可执行文件。凭据由对应 Provider 管理，Doot 保存配置位置和可用性状态。 [T3 Code 的实例约束][t3-provider]
- **原生绑定。** SQLite 按线程保存 Provider、连接配置（可执行文件路径与服务 URL）、工作区、原生会话引用和轮次记录。进程结束后可凭绑定恢复历史。按实际协议在适配器内分配和复用进程，同一线程的重叠提交由 Runtime 排队或显式追加。跨 Provider 切换可依据能力生成可移植上下文。 [会话调度][t3-session] · [上下文能力][t3-capabilities]
- **事件转换。** 转换文本、推理、工具调用和输出、文件变更、计划、使用量、子 Agent、后台任务和交互请求。用原生标识归属事件并去重。适配器提供可回溯的失败原因和终态，包括中断、进程退出、需要登录及额度限制。轮次结束后仍可能收到其子 Agent 或后台任务事件。 [事件协议][t3-events] · [晚到事件约束][t3-provider]
- **交互与恢复。** 用户回复只送往当前挂起的同一原生请求。结束连接时结算未完成的交互请求。重连后读取原生快照，按能力恢复会话及原生正在执行的工作。上游确认不明时，先核对原生状态，再决定是否执行新的轮次。 [交互与重连能力][t3-capabilities]
- **提交与订阅。** 以命令 ID 判重，提交线程状态和事件后派发 Provider 副作用。订阅读取带序号的快照，再消费之后的事件。前端断开和 Provider 进程退出分别处理。 [事务提交与副作用][t3-outbox] · [快照与增量验证][t3-replay]
- **资源回收。** Doot 监管自己启动的进程树、分开消费 stdout 与 stderr，优先发协议取消或关闭并等待终态。外部 OpenCode Server 的生命周期归服务所有者。后台任务存活时保留其所需连接。 [Provider 进程约束][t3-process]

## 实现顺序与验收

第 1–3 步已落地：四个原生适配器与 ACP 适配器均已实现，各协议工作包自带回放（`core/adapters/*/tests/round_trip.rs`）；`core/testing` 的 `protocol_round_trip` 与 `crash_scenarios` 以真实 Runtime 驱动适配器，覆盖探测、创建线程、双段交互、中断、轮次中与审批中的进程崩溃及重启恢复（`crash_scenarios` 现由 ACP 与 Pi 调用）。第 4 步按能力表逐项验收与发布验收尚未执行。

1. **用 Claude 打通首个 Provider。** 接上 Runtime 命令与订阅、外部 CLI 探测、SDK 桥接、SQLite 会话绑定，验证创建线程、流式输出、审批和问答、取消与重启恢复。SDK 回调应能在流持续输出时往返，取消发生在上游注册轮次前也应收敛到终态。
2. **接入 Codex 和 Pi。** 用两个 stdio 协议实现同一接口，分别增加多线程路由和基于会话文件的恢复。分别验证 Codex 的审批请求与 Pi 的扩展界面请求，原生选项及失败状态原样映射。
3. **接入 OpenCode 两代协议。** 覆盖本机环回服务的按需启动与指定 URL 的连接。在发送消息之前订阅 SSE，断线用原生状态和历史快照对账。分别验证 1.x 和 2.x 的权限、消息归属、恢复及后台工作能力。
4. **按能力表验收。** 依次覆盖模型和命令目录、附件、计划、压缩、分叉、回滚、切换 Provider、子 Agent、MCP、后台完成及故障状态。切换 Provider 时验证历史绑定和可移植上下文，回滚时分别校验原生对话和工作区文件。

在同一 Runtime 入口回放原生协议记录，验证持久化结果、事件顺序和前端可观察状态。T3 Code 的 Claude 记录位于 SDK 边界，适合回放桥接层行为。Codex 回放 stdio 帧，OpenCode 回放 HTTP 和 SSE，Pi 回放 RPC。CI 使用脱敏记录与本地测试进程，用户已安装的 CLI 可用于单独验证版本和真实会话。 [T3 Code 的回放格式与场景][t3-replay]

发布验收核对安装包的资源清单和体积增量。四个 Provider 的 CLI 与 Node 由宿主提供。使用缺少 CLI 的宿主验证探测和启动返回明确状态，同时检查版本管理器跳过自动安装。

[t3-adapter]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-core/src/server/ProviderAdapter.ts#L698-L827
[t3-provider]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/internals/adding-a-provider.md#L8-L102
[claude-sdk]: https://code.claude.com/docs/en/agent-sdk/typescript#installation
[claude-npm]: https://registry.npmjs.org/@anthropic-ai%2Fclaude-agent-sdk/0.3.321
[claude-headless]: https://code.claude.com/docs/en/headless
[t3-claude]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L1582-L2002
[t3-claude-deps]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/pnpm-workspace.yaml#L147-L155
[t3-claude-exe]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/Drivers/ClaudeExecutable.ts#L10-L73
[codex-app-server]: https://learn.chatgpt.com/docs/app-server
[t3-codex]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L1770-L1812
[opencode-v1]: https://opencode.ai/v1/docs/server/
[opencode-v2]: https://opencode.ai/docs/migrate-v1/
[t3-opencode]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/driver.ts#L152-L194
[t3-opencode-probe]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/driver.ts#L298-L319
[pi-rpc]: https://docs.pi.dev/latest/rpc
[acp]: https://agentclientprotocol.com/
[kettu-catalog]: https://github.com/kettuAI/kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/catalog.ts#L307-L361
[t3-pi]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L105-L204
[t3-capabilities]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/orchestration-v2/provider-capability-system.md#L5-L248
[t3-session]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderSessionManager.ts#L3022-L3058
[t3-events]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-core/src/server/ProviderAdapter.ts#L73-L208
[t3-outbox]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/EventSink.ts#L835-L863
[t3-process]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/internals/providers.md#L12-L57
[t3-replay]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/orchestration-v2/testing-strategy.md#L107-L218
