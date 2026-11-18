# 桌面 Agent Runtime 接入调研

## T3Code

源码基线为提交 `6ef2c05410b43a06eea6493a0dc66c1c92f5592f`

### 从桌面到会话

```text
Electron Main ──启动与监管──> Node Server 子进程
Electron Renderer ──鉴权 WebSocket RPC──> Node Server
    → ThreadMessageIntake / Orchestrator V2 → EffectWorker
    → ProviderSessionManager → ProviderAdapterV2 → Agent
```

1. **Electron 桌面壳。** 本机启动配置用 `ELECTRON_RUN_AS_NODE=1` 运行打包的后端入口，通过额外的文件描述符传启动参数。Preload 暴露 `desktopBridge`，其中包含本地环境引导信息。会话请求由共享的 `client-runtime` 发往 Server 的 `/ws`，升级连接时验证会话。Web、桌面和移动端共用这道 RPC 接口。 [启动配置][t3-desktop] · [进程启动][t3-spawn] · [Preload][t3-preload] · [WebSocket 客户端][t3-client] · [Server 鉴权][t3-ws-auth] · [架构概览][t3-overview]
2. **Server 接收并调度。** `dispatchCommand` 把命令交给会话入口。编排在事务内提交事件、投影、命令回执和待执行副作用。事务提交后，`EffectWorker` 启动相应的 Agent 工作。回执确认命令已提交，运行结果由订阅报告。 [RPC 入口][t3-ws-command] · [事务与发布][t3-sink] · [运行调度][t3-worker]
3. **按实例选 Adapter。** `ProviderSessionManager` 使用 `modelSelection.instanceId` 从 Registry 取 Adapter，再打开或复用会话。可用能力、打开会话、恢复原生线程、发送、取消、处理审批和事件流由统一接口承载。Driver 表示接入实现，Instance 表示具体配置和账号。 [Adapter 注册][t3-drivers] · [实例选择][t3-session-manager] · [Adapter 接口][t3-adapter] · [实例约束][t3-providers]
4. **事件回到客户端。** Adapter 归一化原生消息、工具调用和运行状态。Server 消费事件并更新持久化投影。订阅可以从快照的序号开始接收后续事件，也可按游标补读保留的历史。 [事件消费][t3-ingest] · [快照和增量订阅][t3-ws-subscribe] · [持久化与保留策略][t3-overview]

### 三条接入路径

| Agent     | 实际桥接                                                                                                                                                                                                       | 协议差异处理位置                                                                                                                                                                                                                                                                               |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex     | `CodexDriver` 创建 `CodexAdapterV2`。Server 启动 `codex app-server`，由 `effect-codex-app-server` 通过 stdio 收发帧。Adapter 发 `thread/start`、`thread/resume`、`turn/start`，处理流式 delta 和原生审批请求。 | Adapter 负责把原生 thread/turn 与 T3 工作对应。同实例的线程可以共享 app-server，事件按标识路由。 [Driver][t3-codex-driver] · [启动][t3-codex-process] · [命令参数][t3-codex-argv] · [增量][t3-codex-delta] · [审批][t3-codex-permission]                                                       |
| Claude    | `ClaudeDriver` 创建 `ClaudeAdapterV2`。Server 调用 `@anthropic-ai/claude-agent-sdk` 的 `query`，由 SDK 运行 Claude CLI，T3 注入进程启动函数。                                                                  | Adapter 消费 SDK 异步消息流，使用 `canUseTool` 处理权限，并配合 SDK 的恢复及中断能力。 [Driver][t3-claude-driver] · [SDK 启动][t3-claude-query] · [SDK 消息流][t3-claude-stream] · [工具审批][t3-claude-permission]                                                                            |
| ACP Agent | ACP Registry 把 Agent 的启动配置交给共享 `makeAcpAdapterV2`。`AcpSessionRuntime` 启动子进程，通过 `effect-acp` 协商协议、收发请求和通知。Grok 和 Antigravity 也复用共享 Adapter，并提供各自的配置与行为。      | Adapter 统一处理会话、消息和工具更新，原样保留审批选项供回复使用。Registry 接法仍可包含兼容处理，例如该版本为 Devin 启用客户端终端。 [Registry 装配][t3-acp-registry] · [子进程][t3-acp-spawn] · [协议握手][t3-acp-init] · [事件与审批][t3-acp-events] · [新增 Provider 指南][t3-add-provider] |

## ZCode

源码基线为 v3.18.2 对应提交 `fec975905a2abd4c07e35c40d51fa097a2258ec9`

### 桌面调用链

```text
Electron Renderer → @zcode/client 服务代理 → MessagePort RPC → 窗口 Local Host
  → IZCodeAgentService → ZCodeAgentProcessManager → stdio NDJSON
  → zcode app-server --stdio → V4 Gateway → 自研 Agent Core → 模型 API
```

- Electron Main 用 `utilityProcess.fork()` 启动每个窗口的 Local Host，把 `MessageChannelMain` 两端分别交给 Host 和该窗口。Preload 转交原生端口，Renderer 与 Host 随后直接通过 `ChannelClient` / `ChannelServer` 通信。同一窗口内的工作区共用 Host，Renderer 重载通常重新挂接已有 Host。 [窗口生命周期](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/desktop/src/main/desktopWindowLifecycle.ts#L140) · [启动与端口分发](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/desktop/src/main/desktopHostProcess.ts#L277) · [Preload 转交](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/desktop/src/preload/index.ts#L1028) · [客户端连接](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/client/src/messageport.ts#L25) · [Host RPC](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/desktop/src/host/index.ts#L2776)
- Host 装配 `createLocalServices()`，由 `ZCodeAgentProcessManager` 选择和启动 `zcode app-server --stdio`，用 `ZCodeProtocolClient` 管理子进程连接。工作区身份与物理进程分配独立。本地无项目工作区可共用一个聊天 CLI，项目工作区独立，插件管理和 MCP 状态探测分别使用专用进程管理器。 [Host 装配](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/desktop/src/host/index.ts#L4066) · [命令选择](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/services/src/zcode-agent/zcodeAgentProcessManager.ts#L468) · [子进程和 stdio](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/services/src/zcode-agent/zcodeAgentProcessManager.ts#L1275) · [共享分配](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/services/src/node.ts#L2421) · [专用进程管理器](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/services/src/zcode-agent/zcodeAgentService.ts#L1401)
- `packages/server` 为 Web/远端提供 Host 服务入口，HTTP 入口暴露 WebSocket RPC，远端 stdio 入口暴露 `SocketProtocol` 上的服务 RPC。Agent 的 stdio 是另一段连接，承载换行分隔的 JSON-RPC。当前桌面远端连接和逻辑工作区 scope 由窗口 Host 内的 registry 管理。集成文档中“另建 Desktop Remote Host 进程”的描述早于当前实现。 [Web 入口](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/server/src/entry-http.ts#L23) · [远端服务 stdio](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/server/src/stdio.ts#L63) · [CLI NDJSON](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/apps/zcode-cli/packages/bootstrap/src/zcode-protocol-entrypoint.ts#L422) · [当前 Host registry](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/desktop/src/host/index.ts#L2310) · [当前边界](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/docs/agents/runtime-boundaries.md#L7) · [旧描述](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/docs/zcode-agent-app-integration.md#L24)

### 命令、事件和数据所有权

- 桌面会话的 V4 transport 调用 `IZCodeAgentService.sendConversationCommandV4()`，Host 发 `v4/command`，CLI 的 `CommandInbox` 以 `sessionId` / `commandId` 判重并按会话串行准入。ACK 表示命令裁决，生成进度和终态从 `v4/conversation/frame` 回传。桌面使用 continuous 订阅，手机挂接同一 Host 的对应 scope，通过 replayable 订阅恢复。带附件的兼容 task facade 仍会调用 `session/send`，两种命令沿用同一 CLI。 [UI transport](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/v4/agentConversationTransport.ts#L475) · [Host 发命令](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/services/src/zcode-agent/zcodeAgentService.ts#L7106) · [CLI 准入](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/command-inbox.ts#L174) · [CLI 发布](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/apps/zcode-cli/packages/bootstrap/src/zcode-protocol/v4-bridge.ts#L1819) · [订阅语义](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/docs/web-remote-control/task-realtime-sync.md#L11) · [附件兼容](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts#L434)
- CLI 持有 turn、被接受的输入队列、工具交互和会话事实，使用独立 SQLite store 持久化会话和消息等记录，默认 `~/.zcode/cli/db/db.sqlite`。Host 持有设置、`tasks-index.sqlite` 中的项目和 pin/archive/group 等组织态，并负责进程及请求路由。Renderer 持有草稿与 pending 乐观态，展示 CLI 投影。 [运行时权属](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/docs/agents/runtime-boundaries.md#L47) · [CLI 初始化存储](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/apps/zcode-cli/packages/bootstrap/src/zcode-protocol-entrypoint.ts#L162) · [SQLite 默认配置](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/apps/zcode-cli/packages/contracts/src/config/index.ts#L303) · [Host 装配索引](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/services/src/node.ts#L1505) · [组织态归属](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/docs/v4-refactor/14-sessions-index.md#L35) · [UI 投影](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/ui/src/v4/conversationProjectionStore.ts#L9)

### Agent 与模型接入

- 该提交的启用列表只有 ZCode Agent，内部运行时 ID 为 `glm`。历史 `claude`、`opencode`、`gemini`、`codex` 值反序列化时归一为 `glm`。旧接口还声明 `switchAgent`，实际挂载的 adapter 以 `unsupported` 拒绝该操作。Claude 原生会话走历史导入，`@agentclientprotocol/sdk` 出现在服务依赖声明中，所追踪的桌面执行链使用自有协议。 [运行时策略](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/shared/src/zcode-agent-policy.ts#L5) · [旧接口](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/services/src/session/zcodeTaskService.ts#L573) · [实际 adapter](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/services/src/zcode-agent/zcodeTaskServiceAdapter.ts#L2746) · [Claude 历史导入](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/services/src/session/claude-native/claudeNativeSessionImportService.ts#L42) · [依赖声明](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/services/package.json#L20) · [退役说明](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/docs/zcode-agent-app-integration.md#L5)
- 模型目录和选择由 provider registry 管理。CLI 内的 AI SDK adapter 选择 OpenAI Responses、Anthropic Messages 或 OpenAI-compatible API，自研 Core 调用模型、处理流式输出并执行工具。`@zcode/client` 是 App 服务的 RPC 客户端。 [CLI 接入模型目录](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/apps/zcode-cli/packages/bootstrap/src/zcode-protocol-entrypoint.ts#L345) · [模型 API adapter](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/apps/zcode-cli/packages/adapters/src/model/model-execution.ts#L332) · [Core 请求](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/apps/zcode-cli/packages/core/src/runtime/methods/turn-model-step.ts#L258) · [Core 执行工具](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/apps/zcode-cli/packages/core/src/runtime/methods/turn-model-step.ts#L879) · [RPC 客户端](https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/client/src/messageport.ts#L35)

[t3-desktop]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/desktop/src/backend/DesktopBackendConfiguration.ts#L557-L581
[t3-spawn]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/desktop/src/backend/DesktopBackendManager.ts#L448-L500
[t3-preload]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/desktop/src/preload.ts#L150-L156
[t3-client]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/client-runtime/src/rpc/session.ts#L240-L273
[t3-ws-auth]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/ws.ts#L3609-L3635
[t3-overview]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/internals/overview.md
[t3-ws-command]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/ws.ts#L1989-L2023
[t3-sink]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/EventSink.ts#L835-L863
[t3-worker]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/EffectWorker.ts#L113-L125
[t3-drivers]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/builtInDrivers.ts#L33-L45
[t3-session-manager]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderSessionManager.ts#L3022-L3058
[t3-adapter]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-core/src/server/ProviderAdapter.ts#L698-L827
[t3-providers]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/internals/providers.md
[t3-ingest]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderSessionManager.ts#L2859-L2899
[t3-ws-subscribe]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/ws.ts#L990-L1060
[t3-codex-driver]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/Drivers/CodexDriver.ts#L241
[t3-codex-process]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L1770-L1812
[t3-codex-argv]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/codexLaunchArgs.ts#L13-L18
[t3-codex-delta]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L4833-L4845
[t3-codex-permission]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L5857
[t3-claude-driver]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/Drivers/ClaudeDriver.ts#L176
[t3-claude-query]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L1600-L1609
[t3-claude-stream]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L1694-L1698
[t3-claude-permission]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L12398
[t3-acp-registry]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-acp-registry/src/server/adapter.ts#L351-L367
[t3-acp-spawn]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-acp/src/server/AcpSessionRuntime.ts#L1471-L1488
[t3-acp-init]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-acp/src/server/AcpSessionRuntime.ts#L2119-L2136
[t3-acp-events]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-acp/src/server/adapter.ts#L6819-L6874
[t3-add-provider]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/internals/adding-a-provider.md
