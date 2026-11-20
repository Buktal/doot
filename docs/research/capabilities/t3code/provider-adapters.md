# T3Code Provider 接入体系与协议适配

T3Code 通过 Driver/Instance/Adapter 三层契约接入多种 agent CLI，并用统一的声明式能力系统让编排层与协议细节解耦。本文覆盖三层契约、能力声明与降级回落、共享 ACP adapter、11 个内置 Driver 的差异、模型目录探测、非会话文本生成与原生历史导入。源码基线 `6ef2c05410b43a06eea6493a0dc66c1c92f5592f`（2026-11-17）。可执行文件安装、更新与账号授权见 provider-lifecycle.md；编排、会话所有权与事件持久化见 orchestration-core.md。

## Driver、Instance、Adapter 三层契约

- **Driver** 是一个集成的工厂。`ProviderDriver` 携带 `driverKind`、`metadata`（显示名、是否允许多实例、是否有默认实例）、实例配置的 Schema codec 与默认值，以及 `create`；`create` 的失败一律转成 unavailable 快照而不是缺陷（`packages/provider-core/src/server/driver.ts:117-128`，metadata 定义 `packages/provider-core/src/server/driver.ts:26-31`）。`driverKind` 是带品牌的 slug（`packages/contracts/src/providerInstance.ts:17`），各 Driver 的 kind 如 `claudeAgent`、`codex`、`acpRegistry`。
- **Instance** 是一份配置与账号生命周期。`ProviderInstance` 提供 `instanceId`、continuation identity、启停状态、托管快照 `snapshot`（含健康检查与维护能力解析）、可选的按目录扫描 `snapshotForCwd` 与目录重扫流 `workspaceRescans`、模型缓存失效 `refreshModels`/`invalidateCaches`、更新后钩子 `afterUpdate`、额度消费 `consumeResetCredit`、编排 Adapter、文本生成，以及可选的授权控制与 ACP 会话管理入口（`packages/provider-core/src/server/driver.ts:41-90`）。运行期按 `instanceId` 装配，同一 Driver 的两个实例不共享可变会话或目录状态。
- **continuation identity** 决定哪些实例共用接续组。Claude 按 `claude:home:<解析后的配置目录>`、Codex 按 `codex:home:<共享 home>` 归组，使多实例可引用同一原生账号；其余 Driver 用默认的 `driver:instance:<instanceId>` 按实例区分（`packages/provider-core/src/server/driver.ts:92-105`；`apps/server/src/provider/Drivers/ClaudeHome.ts:146-154`；`apps/server/src/provider/Drivers/CodexHomeLayout.ts:447-452` 与 `apps/server/src/provider/Drivers/CodexHomeLayout.ts:61`）。
- **Adapter** 是编排可见的会话运行时工厂。`ProviderAdapterV2` 服务只暴露三个方法：读能力、规划选项切换、作用域内 `openSession`（`packages/provider-core/src/server/ProviderAdapter.ts:811-827`）。`openSession` 返回 `ProviderAdapterV2SessionRuntime`：必选 `ensureThread`/`resumeThread`/`startTurn`/`steerTurn`/`interruptTurn`/`respondToRuntimeRequest`/`readThreadSnapshot`/`rollbackThread`/`forkThread`，可选 `resumeTurn`/`compactThread`/`applyModelSelection`/`applyThreadTitle`/`stopTask`/`awaitBackgroundTasks`/`stopSubagent`/`unloadThread`/`injectHistory`/MCP Apps 等按能力选配（`packages/provider-core/src/server/ProviderAdapter.ts:698-809`）。运行会话经统一事件流上报约 18 种领域事件（app/provider session/thread/turn/node/subagent/message/turn item/steer/background work/命令输出增量/提示建议/runtime request/plan/turn 终态；`packages/provider-core/src/server/ProviderAdapter.ts:83-207`），错误收敛为 20 种 tagged error 的 union（`packages/provider-core/src/server/ProviderAdapter.ts:498-520`）。

11 个内置 Driver 在 Server 注册为 `BUILT_IN_DRIVERS`：Codex、Claude、Cursor、Grok、Fx、OpenCode、Antigravity、Kiro、Pi、Muse、AcpRegistry（`apps/server/src/provider/builtInDrivers.ts:33-45`）。其中 8 个声明用量读取器用于聚合（Claude、Codex、Grok、Pi、OpenCode、Muse、Antigravity、Cursor；`apps/server/src/provider/builtInDrivers.ts:57-69`）。`ProviderRegistry` 持有全部实例快照：合并发布、按实例落盘状态缓存、启动时用缓存预热、刷新 PATH 后重建缺 CLI 的实例、目录级快照按 `cwd` 键维护并设每 Provider 上限 16 个（`apps/server/src/provider/ProviderRegistry.ts:58-129`、`154`、`513-532`、`596-607`、`704-722`、`1084-1237`）。

## 能力声明系统与降级回落

每个 Adapter 用 `OrchestrationV2ProviderCapabilities` 声明 12 组能力，编排与客户端只读能力、不读 `driverKind`（`packages/contracts/src/orchestrationV2.ts:400-417`）：

| 能力组        | 关键字段                                                                                           | 位置                                                           |
| ------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| sessions      | 单会话多线程、会话内换模型/换运行模式、审批是否可跨重启存活                                        | `packages/contracts/src/orchestrationV2.ts:274-281`            |
| threads       | 建空线程、读快照、回滚、分叉（从轮次/子 Agent/源运行中）、原生线程 ID                              | `packages/contracts/src/orchestrationV2.ts:283-294`            |
| turns         | 原生轮次 ID、开始/终态事件、打断、活动引导（打断工具/带附件/压缩中）、中断重启引导、排队、终态质量 | `packages/contracts/src/orchestrationV2.ts:296-313`            |
| streaming     | 文本/推理/工具输出/计划文本增量与消息完成事件                                                      | `packages/contracts/src/orchestrationV2.ts:315-322`            |
| tools         | 工具项 ID、开始/完成/输出事件、MCP 工具、动态工具回调                                              | `packages/contracts/src/orchestrationV2.ts:324-332`            |
| approvals     | 命令/读文件/改文件/patch 审批、原生请求 ID、live-only、可来自子 Agent                              | `packages/contracts/src/orchestrationV2.ts:334-343`            |
| planning      | 计划/待办/提议方案、结构化问题、计划增量带项 ID                                                    | `packages/contracts/src/orchestrationV2.ts:345-352`            |
| subagents     | 支持子 Agent、子线程 ID、生命周期、等待/关闭/分叉                                                  | `packages/contracts/src/orchestrationV2.ts:354-362`            |
| context       | 系统/开发者/合成用户上下文、摘要生成与消费、增量与全量交接                                         | `packages/contracts/src/orchestrationV2.ts:364-374`            |
| checkpointing | 应用文件检查点、嵌套作用域、原生会话回滚/读快照/回滚返回快照                                       | `packages/contracts/src/orchestrationV2.ts:376-383`            |
| identity      | 线程/轮次/项/请求的原生 ID 强度（strong/weak/none）                                                | `packages/contracts/src/orchestrationV2.ts:392-398`            |
| runtimePolicy | 强制方式 `native` 或 `client-boundary`；回放旧事件默认 `client-boundary`                           | `packages/contracts/src/orchestrationV2.ts:386-390`、`412-415` |

能力是按协商结果收敛的产物而非静态表：ACP adapter 每次会话建立后按 agent 的 `initialize` 能力重算读快照、分叉、会话内换模型与 MCP 工具四项（`packages/provider-acp/src/server/adapter.ts:864-900`）。声明了但运行时不具备的能力视为缺陷；未声明的由编排回落。

降级与回落规则：

- **模型目录保留**。ready 快照返回空目录时按 Driver 条款保留旧模型（Pi 依赖清单发现判定认证、AcpRegistry 要求发现完成、Kiro `whoami` 即 ready、Claude 网关缓存互踩一律保留、其余要求完整 listing；`apps/server/src/provider/ProviderRegistry.ts:196-254`）。合并时旧快照的 capability profile 在新条目缺失时回填，`updateRequiredModels` 与自定义模型不参与保留（`apps/server/src/provider/ProviderRegistry.ts:260-290`）。
- **目录快照降级**。workspace 扫描失败或过期时保留旧 models/slashCommands 并标 `modelsPending`/`slashCommandsPending`；无命令发现的 Driver 在健康检查失败后保留旧命令并重试（`apps/server/src/provider/ProviderRegistry.ts:165-194`、`1180-1184`）。
- **协议不支持的显式失败**。无恢复能力的 Driver 发 `/compact` 得到 `ProviderResumeUnsupportedError`，无原生压缩得到 `ProviderCompactionUnsupportedError`，活动引导不支持得 `ProviderAdapterSteerRunUnsupportedError`（`packages/provider-core/src/server/ProviderAdapter.ts:284-303`、`373-383`）。
- **不可回落边界**。原生线程已在别的进程写入时抛 `ProviderAdapterThreadInUseError`，调用方不得另起会话以免分叉对话（`packages/provider-core/src/server/ProviderAdapter.ts:263-279`）。
- **审批 live-only**。全部 Adapter 的审批回调都是 live-only、`pendingRequestsSurviveRestart=false`；重启恢复时的请求投影策略归 orchestration-core。
- **文本生成降级**。不支持的 Driver 注入恒失败的 stub（fx `packages/provider-fx/src/server/driver.ts:47-63`；Kiro `packages/provider-kiro/src/server/driver.ts:43-63`；AcpRegistry 快照固定 `supportsTextGeneration: false`，`packages/provider-acp-registry/src/server/driver.ts:304`）。

## ACP 通用接入：共享 adapter 与 ACP v1/v2

`packages/provider-acp` 是所有 ACP 形态 Driver（Fx、Grok、Kiro、Antigravity、AcpRegistry）共用的 adapter：

- **进程与协议**。`AcpSessionRuntime` 按每个运行会话 spawn 一个 ACP agent 子进程（command/args/env/cwd 可配），initialize 固定请求 `protocolVersion: 2`（`packages/provider-acp/src/server/AcpSessionRuntime.ts:2110-2123`）。恢复方式可选 `load`/`resume` 两种原语；取消语义可选立即中断或等 prompt 落定（`packages/provider-acp/src/server/AcpSessionRuntime.ts:100-180`）。对只广播 `modes` 而无 mode 类 config option 的 ACP v1 agent（如 gemini-cli），模式写入回落 `session/set_mode`，ACP v2 已移除该方法（`packages/provider-acp/src/server/AcpSessionRuntime.ts:2740-2753`）。
- **能力基线与协商**。`AcpProviderCapabilitiesV2` 是保守基线：无会话内换模型、单线程、可回滚（无原生截断——回滚是换新 session 并由下一轮重放保留历史）、不可分叉、原生线程 ID strong、轮次/项/请求 ID weak、强制方式 client-boundary（`packages/provider-acp/src/server/adapter.ts:726-819`，回滚语义注释 `packages/provider-acp/src/server/adapter.ts:802-808`）。协商覆盖见上节。
- **Flavor 契约**。`AcpAdapterV2Flavor` 把 per-agent 差异收敛为一个对象：`makeRuntime`（启动参数与环境）、模型选择写入、策略到会话模式映射、权限处置、原生引导 `steering`、按轮次分叉 `forkFromTurn`、会话压缩 `compactSession`、子 Agent 更新抽取、附件 prompt 构建等约 40 个可选钩子（`packages/provider-acp/src/server/adapter.ts:342-631`）。按轮次分叉以 `session/fork` 的 `_meta` 传递目标轮次的原生 ID，仅当目标之后还有轮次且 flavor 声明支持时才发送（`packages/provider-acp/src/server/adapter.ts:827-853`）；否则只能分当前会话头（`packages/provider-acp/src/server/adapter.ts:9907-9960`）。`rollbackThread` 在无活跃轮次时拆除并替换 runtime、绑定新 session ID、返回空快照（`packages/provider-acp/src/server/adapter.ts:9844-9906`）。
- **MCP 注入**。每个运行会话从 `McpProviderSessions` 领一条带端点与授权头的 T3 MCP 连接，按三通道注入：stdio 服务器 `t3-code`（经自身可执行文件的 `acp-mcp-bridge` 子命令桥接）、ACP 原生 `acpServers`、以及 per-flavor 开关的 HTTP `httpMcpServers`——HTTP 默认关，因为 codex-acp 1.2.0 与 pi-acp 会丢弃注入的 HTTP 服务器（`packages/provider-acp/src/server/adapter.ts:911-973`）。agent 进程环境注入 `T3CODE_THREAD_ID`、`T3_ACP_MCP_ENDPOINT/AUTHORIZATION` 等变量（`packages/provider-acp/src/server/adapter.ts:953-963`）；桥接实现在 `packages/provider-acp/src/server/mcpOverAcpBridge.ts`。
- **加载与恢复**。`session/load` 可用则读快照，`session/resume` 作为回落；加载以历史回放静默为就绪信号（`packages/provider-acp/src/server/adapter.ts:7574-7601`；`packages/provider-acp/src/server/AcpSessionRuntime.ts:113-117`）。

AcpRegistry 把"符合 ACP 规范的任意 agent"变成动态接入：settings 在官方 registry 源与本地命令间选择，registry 源按 `agentId` 从 CDN 的 `registry.json` 解析 npx/uvx 分发与启动参数（`packages/provider-acp-registry/src/settings.ts:5-60`；`packages/provider-acp-registry/src/server/AcpRegistrySupport.ts:51-63`、`286-287`、`446-459`）。探针成功缓存 15 分钟、未完成发现的临时结果 30 秒（`packages/provider-acp-registry/src/server/driver.ts:49-55`）；快照携带 `nativeSessions`（list/load/resume/delete）与 `configurableProviders` 能力位（`packages/provider-acp-registry/src/server/driver.ts:282-337`）；运行会话的实时模型清单与探针目录合并，冷启动占位单模型不覆盖完整探针目录（`packages/provider-acp-registry/src/server/driver.ts:386-440`）。`AcpRegistryRuntimeCoordinator` 用前台启动、后台探针与会话变更锁协调同 agent 的并发访问，URL 授权动作带 10 分钟 TTL（`packages/provider-acp-registry/src/server/AcpRegistryRuntimeCoordinator.ts:42-66`）。adapter 侧仅对 Copilot 做特判 flavor，其余 agent 走通用路径（`packages/provider-acp-registry/src/server/adapter.ts:239-242`、`351-353`）；已知 agent 的协议修正各有一个小模块（`packages/provider-acp-registry/src/server/claudeAcp.ts`、`packages/provider-acp-registry/src/server/copilotAcp.ts`、`packages/provider-acp-registry/src/server/devinAcp.ts`、`packages/provider-acp-registry/src/server/droidAcp.ts`、`packages/provider-acp-registry/src/server/kimiAcp.ts`、`packages/provider-acp-registry/src/server/ompAcp.ts`、`packages/provider-acp-registry/src/server/opencodeAcp.ts`）。

## 11 个内置 Driver 的差异

| Driver      | kind          | 适配路径                    | 强制方式        | 单会话多线程 | 会话内换模型 | 分叉                     | 原生回滚       | 文本生成          |
| ----------- | ------------- | --------------------------- | --------------- | ------------ | ------------ | ------------------------ | -------------- | ----------------- |
| Codex       | `codex`       | app-server JSON-RPC（专属） | native          | 是           | 是           | 是（线程/轮次/子 Agent） | 是（分页历史） | 是                |
| Claude      | `claudeAgent` | Claude Agent SDK（专属）    | native          | 否           | 是           | 是（含轮次）             | 是             | 是                |
| Cursor      | `cursor`      | `@cursor/sdk`（专属）       | native          | 否           | 是           | 否                       | 否             | 是                |
| Grok        | `grok`        | 共享 ACP flavor             | client-boundary | 否           | 是           | 否                       | 否（换会话）   | 是（临时 ACP）    |
| Fx          | `fx`          | 共享 ACP flavor             | client-boundary | 否           | 是           | 否                       | 否（换会话）   | 否                |
| OpenCode    | `opencode`    | 1.x/2.x HTTP（专属双代）    | native          | 2.x 是       | 是           | 是                       | 1.x/2.x 原生   | 是（按代路由）    |
| Antigravity | `antigravity` | 共享 ACP flavor             | client-boundary | 否           | 是           | 否                       | 否（换会话）   | 是（受限 helper） |
| Kiro        | `kiro`        | 共享 ACP flavor             | client-boundary | 否           | 是           | 是（含轮次）             | 否（换会话）   | 否                |
| Pi          | `pi`          | NDJSON RPC（专属）          | client-boundary | 否           | 是           | 是（含子 Agent）         | 是             | 是                |
| Muse        | `muse`        | MSP SDK（专属）             | native          | 否           | 是           | 否                       | 否             | 是                |
| AcpRegistry | `acpRegistry` | 共享 ACP（通用）            | client-boundary | 否           | 按协商       | 按协商                   | 否（换会话）   | 否                |

### Codex（`apps/server/src/provider/Drivers/CodexDriver.ts`）

进程为用户 `codex` 的 app-server，经 workspace 依赖 `effect-codex-app-server` 的 stdio JSON-RPC 客户端驱动，一个 app-server 服务多个线程、线程 ID 进每线程配置而非进程环境（`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts:85-87`、`1530`；`apps/server/package.json:101`）。能力块声明全部五组身份 strong、逐轮审批策略与沙箱、审批可来自子 Agent、支持按轮次/子 Agent 分叉（`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts:261-354`，强制 `native` 在 `apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts:352`）。协议要点：`turn/start` 上生效 effort、恢复轮丢弃钉住的 effort（`apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts:197`）；异步问题以通知到达、以新用户消息作答、无待回复 RPC（`docs/internals/providers.md` 协议陷阱节）；原生 `/goal` 由 Provider 持有并镜像到线程，goal 轮可归入同一 run。快照回滚要求 `historyMode=paginated`，回滚前先恢复未加载线程（`apps/server/src/provider/CodexThreadRevert.ts`）。续接 identity 按 Codex home 归组（`apps/server/src/provider/Drivers/CodexHomeLayout.ts:447-452`）。

### Claude（`apps/server/src/provider/Drivers/ClaudeDriver.ts`）

kind 为 `claudeAgent`（`apps/server/src/provider/Drivers/ClaudeDriver.ts:68`），进程由 `@anthropic-ai/claude-agent-sdk` 接管（`apps/server/package.json:39`；adapter 侧导入 `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:67`）。每个运行会话按线程/权限模式/工作目录持有 SDK `Query` 并复用（`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:1604` 起的 query 启动与复用）。能力块声明原生线程 ID、可分叉（含从运行中源线程的边界）、可回滚、`canUseTool` 审批与结构化问题、SDK 动态工具回调、强制 `native`（`apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts:513-607`，`605`）。配置目录由 `homePath` 覆盖 `CLAUDE_CONFIG_DIR`，默认 `~/.claude`；能力探测按 `binaryPath\0home\0cwd` 缓存 5 分钟（`apps/server/src/provider/Drivers/ClaudeHome.ts:156-165`；`apps/server/src/provider/Drivers/ClaudeDriver.ts:69`）。模型目录整体来自 ModelManifest（见下节），并非原生探测。

### Cursor（`packages/provider-cursor`）

经 `@cursor/sdk` 1.3.1 的 Agent 运行时驱动（`packages/provider-cursor/package.json:48`；`packages/provider-cursor/src/server/driver.ts:67-70` metadata）。能力块是最保守的原生实现之一：无原生回滚/分叉、无任何审批（`approvals` 五项全 false）、无结构化问题，但轮次/线程 ID strong、活动引导可用（会把前台子 Agent 挪到后台）、计划文本有增量、强制 `native`（`packages/provider-cursor/src/server/adapter.ts:82-178`）。会话选项以 `AgentOptions.local` 表达：cwd、autoReview、沙箱开关、`settingSources` 仅 full-access 且无沙箱时含 project 源，MCP 经 `mcpServers` 注入 URL+Authorization（`packages/provider-cursor/src/server/adapter.ts:307-344`、`212-222`）。目录清单读取项目级与用户级 `.cursor/mcp.json`（JSONC + `${workspaceFolder}`/`${env:NAME}` 占位符展开，`packages/provider-cursor/src/server/workspaceMcpServers.ts:83-160`，文件路径 `147-148`）。维护为 manual-only（`packages/provider-cursor/src/server/driver.ts:51-54`）。

### Grok（`packages/provider-grok`）

共享 ACP flavor：spawn `grok agent stdio`，`auto` 模式加 `--permission-mode auto`、full-access 加 `--always-approve`（`packages/provider-grok/src/server/acpSupport.ts:47-56`、`67-68`）。flavor 覆盖：会话内换模型与读快照、子 Agent 有原生线程 ID 与生命周期、MCP 工具开启；活动引导走私有 `_x.ai/interject` 方法（排队即视为送达、不打断运行中的工具），并因此禁用中断重启引导（`packages/provider-grok/src/server/adapter.ts:94-150`，方法名 `133`）。`reasoningEffort` 属于 flavor 自有选项，通用选项循环跳过（`packages/provider-grok/src/server/adapter.ts:403`）。文本生成每次起临时 ACP runtime：`clientInfo` 伪装 `t3-code-git-text`、固定 approval-required 并把全部权限请求回 cancelled，180 秒超时收集 JSON 回复（`packages/provider-grok/src/server/textGeneration.ts:25-60`）。状态探针避免认证副作用（`docs/internals/providers.md`）；更新按安装形态解析为 npm/mise/Homebrew cask/脚本 `grok update`，npm 包 `@xai-official/grok`（`packages/provider-grok/src/server/driver.ts:53`、`44-126`）。

### Fx（`packages/provider-fx`）

最小的共享 ACP flavor：spawn `fx acp`（`packages/provider-fx/src/server/acpSupport.ts:229-237`）。flavor 覆盖：会话内换模型（`default` 是哨兵 slug，解析为 `fx status` 报告的默认模型，未列出时保留会话模型）、mode 写入、权限处置与子 Agent 更新抽取（`packages/provider-fx/src/server/acpSupport.ts:27`、`93-192`；`packages/provider-fx/src/server/adapter.ts:51-74`、`103-150`）。策略映射：supervised 映射 `ask`、无审批/沙箱策略的 auto 才映射 `auto`（自动审查），显式策略不得触发自动写入（`packages/provider-fx/src/server/acpSupport.ts:67-85`）。fx 0.0.13 的取消语义是 `wait-for-prompt`、会话请求 profile 级 MCP（`packages/provider-fx/src/server/acpSupport.ts:57-60`）；旧版把保存的模式在会话报告后仍强制默认值，因此首次模式写入总是发出（`packages/provider-fx/src/server/acpSupport.ts:103-160`）。子 Agent 工具结果被 fx 裁剪到 199 字节，adapter 解析截断的 JSON 前缀并标记省略（`packages/provider-fx/src/server/adapter.ts:103-123`）。文本生成与一键更新均不支持（`packages/provider-fx/src/server/driver.ts:41-63`）；模型与登录状态读 `fx --version` + `fx status --json`（`packages/provider-fx/src/server/status.ts:126-148`、`167-191`）。

### OpenCode（`packages/provider-opencode`）

唯一的双代 Driver：按版本探针的 generation 在 1.x/2.x runtime 间路由，热读用上次成功探针、开会话时等待探针确定协议（`packages/provider-opencode/src/server/driver.ts:143-197`）；原生 goals 在 2.x ≥ 2.2.5 时补进能力（`packages/provider-opencode/src/server/driver.ts:175-183`）。依赖 1.x `@opencode-ai/sdk` 与 2.x `@opencode/client`（`packages/provider-opencode/package.json:52-53`）。1.x：每个运行线程一个 T3 托管的 `opencode serve` 子进程（`packages/provider-opencode/src/server/OpenCodeRuntime.ts:608`），会话经 `session.promptAsync`/`session.abort` 驱动（`packages/provider-opencode/src/server/adapter.ts:1173-1174`、`2787-2788`）；能力块强制 `native`、单线程（`packages/provider-opencode/src/server/adapter.ts:114-207`，`205`）。2.x：每实例一个共享 server，单会话多线程、SSE 流式、`session.execution.*` 表达轮次生命周期、强制 `native`（`packages/provider-opencode/src/server/v2/adapter.ts:128-218`，`130`、`217`；事件 `2724-2726`、`2925`）。MCP 隔离策略由 docs 佐证：1.x 每线程独立 server、2.x 每线程注册 `t3-code-<thread>` 并以权限规则拒绝其他线程的条目（`docs/internals/providers.md` OpenCode 节）。

### Antigravity（`apps/server/src/provider/Drivers/AntigravityDriver.ts`）

共享 ACP flavor + 实例级 profile 隔离：每实例解析独立 profile 目录并回链用户真实 `~/.gemini` 的部分子目录，启动环境剥离环境级 Google 凭据（`apps/server/src/provider/Drivers/AntigravityDriver.ts:163-176`；`docs/internals/providers.md` Antigravity 节）。spawn 由 `buildAntigravityAcpSpawnInput` 组装并经 `withProcess` 与授权会话绑定，会话建立前先按所选 auth method 认证（`apps/server/src/provider/Drivers/AntigravityDriver.ts:274-275`；`apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts:140-153`）。flavor 覆盖：会话内换模型与换运行模式、MCP 工具、子 Agent（无子线程 ID，只有权限提示携带启动信息）、PR 链接指令进会话系统提示、文件读修复（`apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts:56-71`、`97-125`、`147-153`）。健康检查不 spawn agent——PyInstaller 单文件包代价过高，认证与目录仅留在显式 setup 或模型刷新（`apps/server/src/provider/Drivers/AntigravityDriver.ts:388`）。可捕获 workspace 检查点但不可回滚会话，checkpoint 边界据此拒绝 revert（`docs/internals/providers.md` 协议陷阱节）。

### Kiro（`packages/provider-kiro`）

共享 ACP flavor：spawn `kiro-cli acp --agent-engine=v3 --auth-method=cli`（`packages/provider-kiro/src/server/acpSupport.ts:23`、`79-90`）。flavor 覆盖：会话内换模型、按轮次分叉（2.27+ 以 `_meta.kiro.messageId` 命名轮次）、活动引导 `_session/steer`（等运行中工具完成、下一步读取、不带附件）、子 Agent 在父会话内以 `invoke_subagent` 子帧路由、MCP 工具开启（`packages/provider-kiro/src/server/adapter.ts:62-88`）。压缩不经 `/compact` 提示而走 agent 扩展方法，仅当 `initialize` 列出该方法（`packages/provider-kiro/src/server/adapter.ts:96-115`）。模型选项在 `session/new` 之后才广播，故会话内换模型不由 setup 结果推断；Stop 采用"等 prompt 开始再 cancel"的持有策略（flavor 钩子，见 `packages/provider-kiro/src/server/adapter.ts:440-600` flavor 组装区段）。状态探测先 `kiro-cli whoami --format json` 确认登录，再 `chat --list-models --format json` 取目录；未登录时 `--list-models` 会拉起浏览器登录，故两步有先后（`packages/provider-kiro/src/server/status.ts:138`、`232`、`409-411`、`430-439`）。`whoami` 即 ready，目录失败回落内建列表且一律保留旧模型（`apps/server/src/provider/ProviderRegistry.ts:215-219`）。文本生成与一键更新不支持（`packages/provider-kiro/src/server/driver.ts:28-31`、`43-63`）。

### Pi（`packages/provider-pi`）

NDJSON 行分隔 JSON-RPC：每条运行会话一条 `pi --mode rpc` 子进程连接，启动参数可带 `--session <路径>` 恢复或 `--no-session` 临时会话，保留参数白名单拦截用户透传的保留旗标（`packages/provider-pi/src/server/mcpInjection.ts:265-285`，保留集 `15-30`；帧协议 `packages/provider-pi/src/server/rpc.ts:89-125`）。能力块强制 client-boundary：权限由 T3 注入的公共 `tool_call` 阻断 hook + `ctx.ui.confirm` 实现；原生线程 ID strong（`packages/provider-pi/src/server/adapter.ts:105-197`，`106`）。会话以 `new_session`/`switch_session` 注册，`switch_session` 接受文件路径而非显示 UUID；跨目录分叉用 CLI 在目标目录开新进程（`get_entries` 定边界后 `fork`），因为 RPC 切换保留源目录 cwd（`packages/provider-pi/src/server/adapter.ts:2944-3048`、`2885-2944`；`2884` 注释）。回滚在同一机制上把 native ref 绑到新 session 文件（`packages/provider-pi/src/server/adapter.ts:3763` 起的 `rollbackThread`）。MCP 经 T3 注入扩展的 HTTP bridge，MCP 凭据属于本 T3 会话、丢弃继承凭据；Pi 0.99+ 的 `registerMcpServer` 支持延迟暴露工具（`packages/provider-pi/src/server/mcpInjection.ts:296`；`packages/provider-pi/src/server/mcpExtensionSource.ts:394-396`）。

### Muse（`packages/provider-muse`）

专属 MSP 协议 SDK `@muse-code/sdk` 1.4.6：spawn `muse serve`（只读模式加 `--disable-shell --disable-write`，full-access 加 `--disable-sandbox`，默认 `--trust-workspace`），握手请求 `sessionMcp` 能力（`packages/provider-muse/package.json:32`；`packages/provider-muse/src/server/sdk.ts:140-165`）。能力块强制 `native`，会话内换模型、活动引导（无中断重启引导）、审批带原生请求 ID 且可来自子 Agent、四组原生 ID 全 strong、无原生回滚与分叉、无嵌套检查点（`packages/provider-muse/src/server/adapter.ts:110-200`，`111`、`153-161`、`194-199`）。实例环境剥离继承的 `META_API_KEY` 强制走自身登录（`packages/provider-muse/src/server/driver.ts:90-92`）；用量只在 CLI 运行时上报，状态快照无法主动拉取（`packages/provider-muse/src/server/driver.ts:111-118`）；Windows 下按 PATHEXT 解析并以 cmd.exe 运行 `.cmd/.bat` 启动器（`packages/provider-muse/src/server/sdk.ts:112-121`）。

### AcpRegistry（`packages/provider-acp-registry`）

见上节 ACP 通用接入。driver 侧 metadata `ACP Registry`、允许多实例、无默认实例（`packages/provider-acp-registry/src/server/driver.ts:608-611`）；快照固定不支持文本生成、`canInstall: false`（`packages/provider-acp-registry/src/server/driver.ts:304`、`316-324`）。

## 模型目录探测与 ModelManifest

模型元数据有两层事实来源：

- **ModelManifest**（服务端静态目录）。bundled `model-manifest.json` 随包内置保证离线启动，运行时从 T3 仓库 main 分支 raw URL 拉取更新；TTL 1 小时、打开模型选择器时 5 分钟、失败后退避 5 分钟（`apps/server/src/provider/ModelManifest.ts:25-36`）。远端数据须通过目录引用校验（slug 唯一、profile 与 default 引用存在）与 Claude adapter 元数据校验才算有效；`updatedAt` 更旧的副本（含 CDN 陈旧缓存与旧磁盘缓存）一律拒绝，因此发版可以比下一次拉取更早修正模型数据（`apps/server/src/provider/ModelManifest.ts:69-114`、`219`、`253`）。`resolveProviderCatalog` 按 driver 展开模型、能力 profile、默认聊天模型，并对 7 天内发布的 current 模型打 new 徽章（`apps/server/src/provider/ModelManifest.ts:37`、`116-156`）。驱动各 Provider 只经 `ModelCatalog` 端口读取自己的条目，不直接读 manifest（`packages/provider-core/src/server/ModelCatalog.ts:29-38`；装配 `apps/server/src/provider/ModelManifest.ts:285-300`）。`adapter.<driver>.minVersion` 标注需要更新 CLI 才能用的模型，快照把它们放进 `updateRequiredModels` 供选择器提示（`docs/internals/model-manifest.md`；合并排除 `apps/server/src/provider/ProviderRegistry.ts:266-269`）。
- **运行时探测**（每 Driver 各自的动态目录）。探测结果与静态目录经 `classifyCatalogModels`（legacy 标注）、`applyCatalogDefault`（默认模型迁移与别名搬运）、`applyModelCatalog` 合成最终快照（`packages/provider-core/src/server/ModelCatalog.ts:63-126`）。各 Driver 探测来源：Claude 全目录来自 manifest、Codex 用 app-server 模型清单、OpenCode 1.x/2.x 用 HTTP provider/model 列表、Pi 用 `get_available_models`、Kiro 用 `--list-models`、fx 用 `fx status --json` 的默认模型、Grok 用会话 config options、Cursor 用 SDK 目录（`packages/provider-cursor/src/server/CursorSdkCatalog.ts:17-21`）、AcpRegistry 用探针目录加运行会话实时配置（`packages/provider-acp-registry/src/server/driver.ts:386-440`）。

用户打开模型选择器触发的 `refreshModelCatalog` 先按需刷新 manifest，随后至多两轮失效全部最新版本缓存并全量刷新实例，直到探针越过 manifest 时间戳（`apps/server/src/provider/ProviderRegistry.ts:1272-1281`）；显式模型刷新先丢弃 T3 侧模型缓存（`apps/server/src/provider/ProviderRegistry.ts:1244-1270`）。

## 文本生成（非会话调用）

`ProviderTextGeneration` 是六个非会话操作的契约：转录后处理、提交信息、PR 标题与正文、分支名、线程标题、评审指南（`packages/provider-core/src/server/textGeneration.ts:117-141`）。实现共享一个 `Runner` 抽象：请求带 operation/cwd/prompt/outputSchema/modelSelection 与可选 `investigate`（要求 Runner 保证只读工具的跨轮调查，15 分钟超时；不支持时显式失败并提示换模型）（`packages/provider-core/src/server/textGenerationOperations.ts:24-52`）。回复按 JSON 抽取与 schema 解码，主题标题做占位符与净化处理（`packages/provider-core/src/server/textGenerationOperations.ts:56-84`）；`fromRunner` 把 Runner 适配成完整契约（`packages/provider-core/src/server/textGenerationOperations.ts:79` 起）。

支持矩阵：Claude、Codex、OpenCode（按代路由，`packages/provider-opencode/src/server/driver.ts:199` 起）、Pi、Cursor、Grok、Muse、Antigravity 提供；Fx、Kiro、AcpRegistry 不提供（引用见"降级与回落"节）。实现差异：

- **Grok** 每次调用起一条临时 ACP 会话，固定 approval-required 并拒绝一切权限请求，从文本增量收集 JSON（`packages/provider-grok/src/server/textGeneration.ts:39-60`）。
- **Antigravity** helper 拒绝工具请求，但原生 hook 与 MCP 配置仍可在 prompt 前运行，故拒绝带此类配置的 profile（`docs/internals/providers.md`）。
- **Cursor/Muse** 走各自 SDK 的单轮调用；**Claude/Codex/OpenCode/Pi** 复用会话协议的最小调用形态。

## 原生历史导入（Importer/Scanner）

导入来源限定 `claudeAgent`、`codex`、`pi` 三种（`packages/contracts/src/agentSessions.ts:5`）。来源记录以 provider/session ID 加文件指纹（size/mtime/device/inode/birthtime）标识，使重复导入按文件身份去重（`packages/contracts/src/agentSessions.ts:8-19`）。

- **Scanner** 按实例解析各家的 home：Claude 读 `CLAUDE_CONFIG_DIR` 或 `~/.claude` 下的 `projects/`，Codex 读 `CODEX_HOME` 或 home layout 的共享 home，Pi 读会话目录环境解析（`apps/server/src/project/AgentSessionScanner.ts:1385-1391`、`1755-1800`）。Codex 项目清单来自其 sqlite 数据库（`apps/server/src/project/AgentSessionScanner.ts:69`）；转写文件匹配 `*.jsonl` 与 `.jsonl.zst` 压缩格式（`apps/server/src/project/AgentSessionScanner.ts:183-185`），流式读取并受预算约束（`1147`、`1232`）；Pi 转写按活跃分支收敛（`580`）；cwd 从 `session_meta` 等记录提取并归一化 `/tmp` 变体、排除 home/tmp 目录（`766-783`、`856-864`）。入口 `scan`（项目候选发现）与 `recentThreads`（按工作区根的近期线程流）（`apps/server/src/project/AgentSessionScanner.ts:2252-2258`）。
- **Importer** 把扫描结果写成编排领域事件：应用线程 `import:<instanceId>:<sessionId>`、provider 线程绑 strong 原生引用（Pi 用文件路径作 nativeThreadId，其余用 session ID）、消息与 turn item 以 run-less 形式入库，被截断的历史补一条系统提示（`apps/server/src/project/AgentSessionImporter.ts:277-279`、`303-305`、`364-421`、`423-475`、`434-461`）。Claude 会话要求 UUID 形态否则视为不可恢复（`apps/server/src/project/AgentSessionImporter.ts:51-52`、`293-301`）；接续游标按来源区分——Claude 存 resume session ID、其余存 nativeThreadId（`315-318`）。导入的运行模式默认 full access，但受管理策略上限时收敛到项目默认且不超过上限（`229-242`）。已导入转写记录在 runtime payload 中，使重复导入与同项目校验幂等（`250-264`、`351`）。
- **原生历史补全** `importNativeHistory`：线程绑定原生会话但还没跑过轮次时，经正式 `openSession(initialNativeThreadId)` 打开 adapter 并 `readThreadSnapshot`，把快照消息复制为 run-less 历史；整个过程持线程命令锁、2 分钟超时，`v1_import` 标记使重复调用幂等（`apps/server/src/project/AgentSessionImporter.ts:88-102`、`501-597`）。OpenCode 等其余 Driver 的"恢复"走 Adapter 会话，不在文件导入之列。
