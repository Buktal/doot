# 桌面进程与窗口 Host

ZCode 桌面端是 Electron 四类进程协作体：Main（平台调度）、每窗口一个 Renderer（React UI）、每窗口一个 Window Host（`utilityProcess` fork 的 Node 进程，装配全部本地服务并管理远端连接），以及 Host 按需拉起的 zcode-cli/app-server 子进程；扩展宿主与定时调度器是另外两个独立 `utilityProcess`。本文覆盖三层职责边界、Host fork 与 MessagePort 端口分发、`createLocalServices` 服务装配、反馈工单服务与全量日志归档、受管 worktree 的 Host 服务、远端 Prompt 附件物化与云内容资源/输出风格服务、`ZCodeAgentProcessManager` 的 CLI 生命周期与共享分配、进程监督/退出屏障/更新安装器、内置浏览器 guest 的 CDP 执行宿主与 CUA Helper 的平台侧支持。远程连接与 source-server 归 remote-workspace-delivery.md；Renderer 侧内容渲染归 ui-workbench-rendering.md；RPC 传输与协议细节归 communication-protocol-sdk.md。基线：ZCode commit `fec975905a2abd4c07e35c40d51fa097a2258ec9`（2026-11-13，`chore: sync ZCode source v3.18.2`），引用路径相对 ZCode 仓库根。

## Electron 三层进程分工

Main、Renderer、Window Host 的职责边界由架构总览冻结（docs/architecture/zcode-code-architecture-overview.md:32-50）：

- Main 只做平台调度：窗口生命周期、native dialog、external URL、OAuth callback、窗口 Host 进程的监督、MessagePort/broadcast/远控 attachment 薄转发、日志接收。Main 不拥有连接池、logical session、task projection、row、stream、queue 或 conversation 状态；`remoteSessionId` 由 Window Host 分配（overview.md:34）。
- Renderer 负责 React UI、路由、布局与草稿/滚动/焦点等本地状态，通过 hooks/service proxy 发意图、订阅 snapshot/delta 渲染投影；不直接调用 Repo/Node/CLI，也不维护第二份权威 conversation（overview.md:38）。
- Window Host 由 `createLocalServices({ parentPort })` 初始化本地服务，并在同一进程内维护 `RemoteConnectionRegistry`、`ControllerProjection` 与 `AttachmentRegistry`；按 workspaceKey 选择或启动本地 CLI（overview.md:42）。
- zcode-cli 每 workspaceKey 最多一个聊天 CLI 进程，承载 session/core runtime、V4 command inbox、ProductProjection reducer 等权威状态（overview.md:48-50）。

Preload 是 Renderer 与 Main 之间的权限边界：`contextBridge.exposeInMainWorld("zcode", ...)` 只暴露需要 Main 参与的平台操作（对话框、外链、更新、通知、内置浏览器权限等约百个方法），凭据管理已迁到 Host 进程的 `ICredentialService` 经 MessagePort RPC 访问、不再经过此 bridge（packages/desktop/src/preload/index.ts:276-282）。进程名统一由 `packages/shared/src/process-names.ts` 生成：Host 为 `zcode-host-<label>`（process-names.ts:46-48），Renderer 在 preload 阶段按窗口标题补 `zcode-renderer-*` title 便于系统进程列表筛选（preload/index.ts:240-274），Host 入口同样按 `ZCODE_PROCESS_LABEL` 重写 `process.title`（packages/desktop/src/host/index.ts:284-286）。

窗口与 Host 的对应关系：每个窗口 `label = local-<webContents.id>`，一个窗口只有一个 Host（packages/desktop/src/main/desktopWindowLifecycle.ts:98）；Host 退出时从 `windowHostProcessMap` 反查清理登记（packages/desktop/src/main/desktopHostProcess.ts:767-785）。数据面端口按 scope 分发（下一节），`BroadcastHub` 在 Main 中转跨窗口广播（Renderer → Host → parentPort → Main → 各窗口，packages/desktop/src/main/broadcastHub.ts:13-19），`TaskRealtimeBus` 为每窗口唯一 realtime `hostId` 维护手机/远控推送通道（packages/desktop/src/main/desktopHostProcess.ts:754-763）。

## Window Host 的 utilityProcess fork 与端口分发

`spawnHostProcess` 用 `electronUtilityProcess.fork(hostModulePath)` 拉起 Host：`serviceName` 为 `formatZCodeHostProcessName(label)`，`execArgv` 带 `--no-warnings`（调试时可加 `--inspect-brk`），env 由 `buildHostProcessEnv`（dotenv + 过滤后的本机 runtime 环境）、E2E coverage、`ZCODE_PROCESS_LABEL`、macOS 专属 `ZCODE_CUA_LAUNCHER_PID`（见 CUA 一节）与 Desktop Context 灰度快照 `ZCODE_DESKTOP_CONTEXT_PROMPT_ENABLED` 合成（packages/desktop/src/main/desktopHostProcess.ts:273-299；模块路径定义在 packages/desktop/src/main/desktopRuntimeEnv.ts:86-89）。系统凭据库只由 Main 访问：fork 时绑定 `credentials.json` 路径创建 `createSystemCredentialCipher`，Host 不能指定其他凭据目录（desktopHostProcess.ts:268-271）。

端口分发是一条 MessageChannelMain 两端交接：

1. Main 构造 `new MessageChannelMain()`，把 `InitLocal` 消息与 port2 一起 `postMessage` 给 Host（desktopHostProcess.ts:732-733）。
2. port1 经 `InternalChannels.ServicePort` 发给窗口 renderer；preload 收到后把 MessagePort 原样 `window.postMessage` 转进 renderer world——contextBridge 会把端口包成 Proxy 丢失原生方法，所以必须走 transfer（desktopHostProcess.ts:738-745；preload/index.ts:1023-1034）。
3. `attachInitialServicePort: false` 时只发 InitLocal 不建端口，供共享 SSH/WSL Host 等不需要首个 workspace RPC 端口的场景（desktopHostProcess.ts:117-119、729-731）。
4. scoped 端口走另一通道：远程 session/Source 设置页 attachment 由 Main 向同一 Host 发 `AttachServicePort`（带 scope 与 port2），port1 经 `InternalChannels.ScopedServicePort`/`SourceSettingsServicePort` 交 renderer，preload 只做 schema 校验后的原样转交与 ready ACK 薄转发（desktopRemoteSessions.ts:330-404；preload/index.ts:1036-1105）。

InitLocal 携带窗口引导事实：`workspacePath`/`workspaceIdentity`（首个 warmup target）、`agentWarmupTargets`、`agentSpawnFallbackCwd`、`deviceMid`、`runtimeProcessEnvPatch`、`zcodeBuiltinProviderConfigFilePath`（Main 解析后的内置 Provider Config 路径，Host/Services 不感知 Electron 安装布局）、`locale`（desktopHostProcess.ts:85-105；desktopWindowLifecycle.ts:197-224）。

Main ↔ Host 的 parentPort 消息是一个受 schema 校验的双向通道。Host → Main 方向（全部经 `hostResponseMessageSchema` 校验后分发）：凭据加解密请求（`CredentialCipherRequest`，Main 执行后回包，凭据输入与结果不进日志）、数据根切换的密钥共享请求、数据库启动状态、结构化日志、网络遥测/抓包批次、CLI/Host/MCP/ToolExec 资源样本、Agent 进程 spawned/ready/exited/error/exception（spawn/exit 时在 Main 的资源管理器登记/注销 pid）、cron/off-peak 派发结果与 scheduler 唤醒请求、退出阻止事项（QuitBlockers）与运行中任务计数、CUA turn 状态投影、浏览器命令执行请求（`BrowserExecuteRequest`）、本地媒体预览路径授权、插件 UI 沙箱登记、反馈日志归档（desktopHostProcess.ts:329-717）。

Host 生命周期收尾：`disposeHostProcess` 先发 `Dispose` 消息等 Host 自行清理（含 agent 进程树 SIGTERM/SIGKILL 兜底），强杀 timer 取 `max(forceKillDelayMs, 3500)`——下限 3.5 秒是为避免 Main 先杀 Host 导致 zcode-cli/app-server 被 init 接管成孤儿（desktopHostProcess.ts:790-834，815-825）；`disposeHostProcessAndWait` 以 exit 事件为准等待退出（不依赖 `exitCode` 字段，UtilityProcess 没有该字段），支持 `waitTimeoutMs` 超时放行（desktopHostProcess.ts:835-890）。

窗口侧生命周期在 `createWindow` 中编排：renderer `dom-ready` 时若已有存活 Host（renderer reload 场景），不重建 Host——旧实现会连带杀死运行中会话；现改为向存活 Host 发 `AttachServicePort`（`clientMode: "desktop-continuous"`、`scope: { kind: "local" }`）补挂一条新 RPC MessagePort，reattach 失败才降级为 dispose+respawn（desktopWindowLifecycle.ts:145-188）。新 spawn 前有一个有界灰度裁决门 `awaitFirstHostSpawnDecision` 与 runtime env 预热等待（缺省超时 4500ms，超时/失败用 shell-free fallback patch，不让 Host 再同步跑 login shell，desktopWindowLifecycle.ts:27、69-76、190-271）。窗口 `closed` 时 dispose Host、释放 web 远控与远程 session（desktopWindowLifecycle.ts:274-286）；关闭驻留（win32/linux 托盘）、macOS 红绿灯、最后窗口确认退出由 `handleDesktopWindowCloseRequest` 统一裁决（desktopWindowLifecycle.ts:414-483）。

## Host 服务装配（createLocalServices）

Host 收到 `InitLocal` 后先建数据库启动协调器 `createHostDatabaseStartup`，`initializeServices` 回调里完成服务装配；服务就绪后才把初始端口登记为 base attachment（`clientMode: "desktop-continuous"`、`scope: local`），并 `announceReady()` 请 Main 牵线扩展进程（packages/desktop/src/host/index.ts:4009-4051、4474-4487）。

`createLocalServices` 装配入口（packages/services/src/node.ts:1256-1393）的注入点包括：`parentPort`（广播中转）、`credentialCipherProvider`（Desktop 注入 Main 私有加解密桥，系统主密钥不进 Host/CLI）、`settingService`（与网络 transport 同一 Window Host 生命周期）、`hostApiNetworkTransport`（读设置页代理/CA）、`resolveClientLanguage`（Main 实时界面语言 → `X-Client-Language`）、`runtimeProcessEnvPatch`（Main 预采集的 login shell 环境）、`agentTelemetry.runtimeSurface: "desktop_local_host"`、`serviceAuthorityMode: "desktop-local"`、`browserControlExecutor`（host→main 浏览器执行桥）、`cuaOperationStateReporter`（仅 win32）、`quitBlockerReporter`、`registerPluginSandbox` 等（node.ts:1256-1393；host/index.ts:4066-4322）。装配开始时统一修正运行时环境（GUI 启动拿不到 login shell PATH，注入内置 rg），并幂等生成 app 自签 CA 供 agent 子进程经 `NODE_EXTRA_CA_CERTS` 信任（node.ts:1395-1417）。

服务清单以 `ServiceCollection` 链式注册（node.ts:2962-3305），约 50 个服务域：文件/媒体预览/云内容、Git/受管 worktree/checkpoint、系统、终端、设置、onboarding 记录、凭据（对 Renderer 暴露受限视图：整库检查/恢复开放，`OAUTH_LINKED_BIGMODEL_KEY` 等私有 key 抛错，node.ts:3000-3016）、广播、ZCode 任务/Agent/会话、项目/任务组/远端项目、CUA 权限与画中画会话、会话分享、Bots、文件 watcher、OAuth、Source workspace、用量统计、Coding Plan 订阅、客户端配置/场景、闲时任务（OffPeak）、高速卡、技能/技能同步/MCP 同步、Gen UI、插件 UI 桥/采样/App 工具、插件同步、用户配置同步、插件/插件管理、子代理、命令、hooks、memory、输出风格、设置同步、反馈、prompt 附件传输、营销触达、语音输入；Provider runtime 相关的 `IProviderSettingsService`/`IModelSelectionService` 在 runtime 启动后补注册，`IProviderProvisioningTargetService` 仅 desktop-attached-remote 或显式开启时注册（node.ts:3341-3359）。Host 入口在本集合上追加窗口级服务：`ISourceServerManagementService`、`IDeviceSyncStateService`（仅本机 Host）、`IProviderProvisioningStatusService`、扩展门面三件套 `IExtensionsService`/`IExtensionViewsService`/`IExtensionGrantsService`（host/index.ts:4409-4448）。清单中的「App 工具」承载模型驱动的产品会话控制：`AppControlService` 不注册进 ServiceCollection、不出现在 RPC 上，由 `createLocalServices` 的 `onAppControlServiceCreated` 回调交给进程内扩展网关（`packages/services/src/app-control/CONTRACT.md:23`），其工具面与授权语义归 [tools-subagents-workflow.md](./tools-subagents-workflow.md) 的 App Control 节。

CUA Helper 的宿主生命周期 owner 在装配尾注册：`registerManagedCuaHelperHostForDispose` 保证 terminal fence 早于任意延迟 acquire 生效；Helper 懒启动、零常驻（node.ts:3309-3318）。Host 释放走 `disposeServiceResourcesAndWait`：先关 Agent admission 并等每棵 agent 进程树 graceful+force 回收，再依次收口云内容/终端/任务/会话/Bots/文件 watcher/子代理/闲时任务，最后同步停托管 Helper、关共享 tasks-index sqlite 句柄（node.ts:3502-3530、3459-3500）。

## 反馈工单服务与全量日志归档

服务清单中的 `IFeedbackService`（node.ts:3297-3299）把工单创建/查询/评论/附件上传收敛到 Host 进程（`packages/services/src/feedback/feedbackService.ts`）：

- 双身份鉴权：登录请求带 `zcodejwttoken` 的 Bearer；匿名请求用凭据库键 `zcodefeedbackaccesstoken` 的专用 access token、以 `X-Feedback-AccessToken` 头携带（feedbackService.ts:30-31,53-59）。token 首用时申请并 `saveIfAbsent` 入凭据库（同文件:119-124）；只有服务端明确判定 token 无效才丢弃——网络错误不能丢，否则会无故丢失匿名身份（同文件:126-134）；建单在鉴权阶段被拒且工单尚未创建时，丢弃失效值重申请一次再重试、不会重复建单（同文件:148-170）。
- 创建取消以 `operationId` 关联 AbortController：UI 关闭弹窗也 abort 在途 HTTP 请求，避免「正在连接反馈服务」永久悬挂（同文件:185-207）。
- 附件上传：`uploadAttachment` 缺省图片 image/png、其余 zip（同文件:222-231）；`uploadAttachmentWithProgress` 按 progressId 挂 Emitter，phase 走 preparing → uploading/complete 并报 uploadedBytes/totalBytes，支持取消（同文件:171-182,233-260）。
- 全量日志归档由 Main 提供：Host 把 `createFullLogArchive` 注入为 `createFullFeedbackLogArchiveViaMain`（host/index.ts:4297；实现在同文件:466 起）——问题反馈的完整日志打包委托 Main「导出日志」同源逻辑（补齐 zcode-cli 日志、rollout/debug 与导出链路脱敏），Host 只拿 zip 路径继续上传；旧实现走 host service 内 compactLogArchive 的 full fallback，收集范围与「导出日志」不一致，已替换（同文件:481-483 注释）。Main 侧转发通道是 parentPort 的反馈日志归档消息（见「Window Host 的 utilityProcess fork 与端口分发」节清单）。
- 附件目录固定在数据根 `feedback/attachments`（`packages/services/src/paths.ts:189-195`）。UI 侧（反馈中心、工单列表/详情、截图选择、时间线、补充材料）归 [ui-workbench-rendering.md](./ui-workbench-rendering.md) 反馈中心节。

## 受管 Worktree 的 Host 服务

受管 worktree 任务编排跑在本机 Window Host（RPC 通道 `managed-worktrees`），Host 是唯一 worktree 管理者（`docs/git/worktree.md:294`）；手机 attachment 不放行该通道（`packages/services/src/managed-worktree-tasks/CONTRACT.md:3`）。

- 装配：`createWorktreeRemovalGate()` 建删除租约闸门（node.ts:2402），同一实例两路分发——Agent 服务侧以 `runSessionOperation` 包裹会话命令，cwd 只经 tasks-index 同一任务行取得、无任务行返回 unknown 由闸门在删除期间拒绝（node.ts:2403-2412）；终端服务侧以 `isCwdBlocked` 拒绝正被删除目录下的新建终端（node.ts:2742-2746）。`createManagedWorktreeService` 注入 removalGate 与 `hasTerminalsUnder`/`releaseSessionsUnder` 端口（node.ts:2748-2760）并注册 `IManagedWorktreeService`（node.ts:2993）。租约只在本 Host 内生效，前提是一台机器只有一个本地 Host（单实例锁，见「进程监督」节；node.ts:2398-2401）。
- 事实源边界：worktree 是否存在以 `git worktree list` + 受管布局为准；「使用它的任务」按 tasks-index `worktree_root` 精确匹配；创建记录与删除租约只在本服务内存（`managed-worktree-tasks/CONTRACT.md:4`）。`startNewTask`/`forkToWorktree` 建好 worktree 后预留任务行（workspace = 项目，cwd 与 `worktree_root` 写一次），再以 Host 可信身份向项目 CLI 发带 `cwd`/`targetCwd` 的命令；fork 带入父任务 cwd 的未提交改动（同文件:5）。
- 删除流程：先同步取得删除租约，再检查任务与终端；等待租约之前已过闸门的全部会话操作结束后，请求项目 CLI `session/releaseUnderDirectory` 卸载 cwd 位于 worktree 内的驻留会话（会话选择与忙闲以 CLI 为准）；忙或卸载失败中止删除，最后执行 `git worktree remove` 并释放租约（同文件:7）。`dismissCreation`/`continueWithoutWorktree` 先按最后一次发出的命令向 CLI 查询（`commands/query`），已执行按「会话已启动」结束，否则撤销尚无 CLI 事实的预留行再删残留 worktree（同文件:8）。UI 侧（创建视图、fork 目标菜单、composer 控件）归 [ui-workbench-rendering.md](./ui-workbench-rendering.md)。

## 远端 Prompt 附件物化、云内容资源与输出风格

- 远端 Prompt 附件物化：`IPromptAttachmentTransferService` 在 host→remote 边界前把带 `localPath` 的 prompt 附件（超阈值长文本粘贴落盘、文件选择/拖拽/大图的本地路径）物化到远端 runtime 可读的用户私有临时目录 `~/.zcode/tmp/prompt-attachments/<trace>/<random>/`，避免 remote agent 按本机路径 stat/read 失败导致粘贴内容/附件不可读（`docs/remote-prompt-attachment-materialization.md:25-30`；V4 eager staging 时序与生命周期同文件:37-56）。本地 workspace 实现保持 `localPath` 零拷贝、`staged: false`（`packages/services/src/prompt-attachment-transfer/promptAttachmentTransferService.ts:9-36`）；attachment scope 注入见「Attachment 注册表」节的远端 prompt 附件传输项。
- 云内容资源服务：`ICloudContentService`（node.ts:2986-2987 注册）只负责已授权资源的 readPublishedMedia/prepare/release；Desktop local host 完成下载、校验、安全解压与缓存，经随机 lease 的 loopback URL 把资源提供给 `sandbox="allow-scripts"` iframe（`docs/cloud-content-dialog.md:13,20`）。展示壳 `CloudContentDialog` 归 [ui-workbench-rendering.md](./ui-workbench-rendering.md)；Web/mobile 不使用 Desktop loopback URL，未解析的远端 bundle 用 fallback/占位、不执行 ZIP（同文件:140）。
- 输出风格服务：`IOutputStyleService`（通道 `ServiceChannels.OutputStyle`，`packages/services/src/output-style/outputStyle.ts:43`）管理输出风格目录——内置 default/explanatory/learning 三样式（`packages/services/src/output-style/outputStyleService.ts:11-39`），用户自定义样式读 `~/.claude/output-styles/*.md` 的 front-matter（同文件:46-48,145 起），激活样式写 `~/.claude/settings.json` 的 `outputStyle` 字段（同文件:50-58,117-143）。

## Attachment 注册表与 MessagePort scope 路由

每条 MessagePort attachment 由 `windowHostAttachmentRegistry` 管理，scope 三类：`local`（本窗口 base 服务）、`source-settings`（Source 设置页薄集合）、`remote`（按 `remoteSessionId` 解析远端 logical session 的 scoped services）；scope 解析失败（如远端离线）必须关闭已转移端口并明确记录，禁止回退 active local services（host/index.ts:2926-2973、3973-3978）。端口暴露由 `exposeServicesOnMessagePort` 完成：`wrapElectronPort` → `MessagePortProtocol` → `ChannelServer`（deferInit，remote 建连慢时延发 Initialize）→ Logging/NetworkTelemetry 中间层；每条连接建 `createZCodeAgentConnectionScope`（CLI 流控背压按 connection 隔离），并按 clientMode/scope 覆盖若干频道：手机 attachment（`web-remote-replayable`）注入控制端项目服务、终端 owner 绑定、远端媒体 Range 代理、远端 prompt 附件传输、控制器路由任务服务与分享服务 scope（host/index.ts:2748-2924）。协议与传输细节归 communication-protocol-sdk.md。

端口生命周期与 Host 退出：`AttachServicePort` 在 local scope 且数据库未 ready 时挂起到 `pendingStartupAttachments`，ready 后统一回放（host/index.ts:3944-3951、4018-4027）；`DetachServicePort` 即刻摘除（host/index.ts:3982-3988）。拓扑日志输出 pid、连接数、logical session 数与 attachment 数（host/index.ts:2975-2980）。

## zcode-agent 进程管理器与共享 CLI 分配

`createZCodeAgentService` 内部持有三个 `ZCodeAgentProcessManager` 实例（packages/services/src/zcode-agent/zcodeAgentService.ts:1404-1444）：

- 主 chat 泳道：默认实例，无 lane 标记，不空闲回收。
- plugin 泳道：插件管理专用进程，共享命令解析但不共享请求队列。
- `mcp-status` 泳道：MCP 状态探测专用，`lane: "mcp-status"`，空闲回收阈值缺省 5 分钟（`MCP_STATUS_LANE_IDLE_TIMEOUT_MS`，zcodeAgentService.ts:459、1443）——mcp/list 的慢握手曾堵住串行 stdio 队列连带卡住插件卸载，独立进程+空闲回收恢复后互不影响（zcodeAgentService.ts:1433-1435）。

分配策略（packages/services/src/zcode-agent/zcodeAgentProcessManager.ts）：

- 绑定模型：`bindings: workspaceKey → processKey`。workspaceKey 来自 `workspaceIdentity?.trim() || workspacePath`；`processKey` 缺省等于 workspaceKey，共享时为常量 `SHARED_TASK_RUNTIME_KEY = "shared-local-tasks"`（zcodeAgentProcessManager.ts:70-75、644-688）。架构上界：每个 workspaceKey 最多一个聊天 CLI（overview.md:7）。
- 共享判定：`useSharedTaskRuntime` 只在无 `workspaceIdentity` 的本地 workspace 上调用；装配点实现为「远端 Host（`projectStorageHostId !== "local"`）不共享；tasks-index 中不属于任何 project workspace 的自由目录共享同一聊天 CLI，project workspace 独占进程」（node.ts:2421-2424；zcodeAgentProcessManager.ts:657-660）。共享进程的 spawn cwd 用 `getZCodeDataRootDir()` 而非任一 workspace（zcodeAgentProcessManager.ts:1098-1099）。
- 命令解析顺序（`resolveDefaultZCodeAgentCommand`）：`ZCODE_AGENT_SERVER_COMMAND` 显式覆盖 → monorepo dev 源码/dist 入口（`app-server --stdio`）→ 桌面打包态用 Electron 自带 Node runtime 跑 `zcode.cjs`（`ELECTRON_RUN_AS_NODE=1`，避免子进程被当成 Chromium 子进程卡 GPU 初始化；体积从随包内置 Node 的 ~180MB 降到 ~16MB）→ 已部署 native binary 兜底（远端 SSH 形态）（zcodeAgentProcessManager.ts:468-494、383-466、421-440）。`presentationSurface === "desktop"` 时统一剥掉已有 `--surface` 参数再追加 `--surface desktop`（zcodeAgentProcessManager.ts:496-528；推导链见 docs/desktop/zcode-desktop-context.md:103-145）。
- spawn 与运行时身份：Windows 经 `spawnWindowsRuntimeHost`、POSIX 以 detached 进程组启动（pid 即 Host 拥有的 PGID，异常退出后可按组回收后代）（zcodeAgentProcessManager.ts:1273-1290、1337-1339）。每次 spawn 递增 runtime generation，身份串 `workspaceKey:generation:pid[:lane]`（zcodeAgentProcessManager.ts:1352-1366）。
- 生命周期事件：`onRuntimeLifecycle`（spawn 后 available、client 关闭 unavailable）、`onRuntimeRestarted`（generation>1，v4 订阅方须重订——订阅活在 CLI 进程内存里）、`onRuntimeExited`（仅主泳道 unexpected 退出，附退出码归因，如 Windows 0xE0000008 内存耗尽）（zcodeAgentProcessManager.ts:224-256、611-622）。`spawn` 事件确认进程真实存在后才发布 available，防止「失败启动 → 假重启 → 重连」自激风暴（zcodeAgentProcessManager.ts:1411-1422）。
- 回收路径：请求超时（watchdog 主动回收整棵进程树，协议链路已不可信）、protocol close（按原进程组幂等回收后才释放所有权）、workspace dispose、manager dispose、idle timeout（仅配了 `idleTimeoutMs` 的泳道；在飞请求归零重新计时）（zcodeAgentProcessManager.ts:745-788、875-1049、1557-1615）。Windows 上同一次关闭与重试共用 3250ms 预算（zcodeAgentProcessManager.ts:1013）。`disposeAllAndWait` 等 graceful+force 完成，防止 app 退出后 unref timer 失效留下孤儿（zcodeAgentProcessManager.ts:1768-1794）。
- 观测：spawn/ready/exit/error/exception 全量上报 `processLifecycleReporter`（旁路失败不阻断主流程），stderr 尾部 20 行脱敏后随 unexpected exit 上报（zcodeAgentProcessManager.ts:284-324、1486-1554）；Main 侧再经 `AgentProcessSpawned/Exited` 在资源管理器登记（desktopHostProcess.ts:619-651）。Agent 预热 `warmUpZCodeAgent` 按窗口 warmup target 调 `initializeWorkspace`，不额外创建 Agent App（host/index.ts:4454-4473、1733-1777）。

进程数上界：无全局数量上限，随窗口/workspace 线性——每窗口 1 Host + 每 workspaceKey ≤1 chat CLI（共享目录收敛到 1 个共享进程）+ 每窗口插件/MCP 探测按需进程；Main 持有的 utilityProcess 另有扩展宿主与 cron 调度器各 1 个（见下节）。

## 进程监督、退出屏障与更新安装器

Main 对子系统的监督策略按进程分治：

- 扩展宿主（`extensionHostSupervisor`，独立 utilityProcess，serviceName `zcode-extension-host`）：崩溃预算为 5 分钟内最多自动重启 3 次，退避 1s/2s/4s，第 4 次崩溃停止并置 stopped（packages/desktop/src/main/extensionHostSupervisor.ts:25-32、380-416）；每 5 秒探测事件循环，连续 3 次无回应判卡死强杀（extensionHostSupervisor.ts:33-36、268-290）；计划内重启（reload/planned）不计入崩溃预算（extensionHostSupervisor.ts:393-397）。扩展进程运行第三方代码，env 用白名单（PATH/HOME/代理三组/CA 等，extensionHostSupervisor.ts:42-128）；dispose 优雅退出后 1.5s 强杀（extensionHostSupervisor.ts:36、418-432）。扩展进程只在首个 Window Host 就绪时拉起，并与其牵线一条 MessagePort（extensionHostSupervisor.ts:246-259、450-456）。
- cron 调度器：Main 用 `utilityProcess.fork(schedulerModulePath)` 拉起独立进程（packages/desktop/src/main/desktopCronScheduler.ts:62）。
- Window Host：无自动重启——Host 崩溃即窗口 Host 进程退出（exit 回调清空 broadcast/资源登记/windowHostProcessMap，desktopHostProcess.ts:767-785）；renderer 崩溃（`render-process-gone`）只复位窗口级 owner 状态，Host/CLI 生命周期属窗口而非 renderer 加载周期（packages/desktop/src/main/index.ts:2793-2797；desktopWindowLifecycle.ts:147-151）。Host 自身对致命错误分治：`uncaughtException` guard 区分可恢复的原生 TLS 分配失败（记录后继续）与致命错误（有界清理后 exit(1)），SIGTERM/SIGINT/disconnect/exit 各有收口路径（host/index.ts:3140-3191）。Host 内部释放按阶段预算执行：`remote-registry-dispose` 6s、`source-server-manager-dispose` 2s 与 `service-dispose` 3.5s 两组并行（remote 与本地 CLI 无关闭依赖，避免串行放大），超时/失败记入 `failedPhases` 不互相阻塞（host/index.ts:3033-3095；packages/desktop/src/host/hostShutdownPhases.ts:18-65）。
- App 退出屏障：`before-quit` 首次触发时拦截退出，`prepareAppQuit` 并行等待 telemetry flush（2s）、cron scheduler、扩展宿主（自身 1.5s）、remote session 关联清理，以及每窗口唯一 Host 的 `disposeHostProcessAndWait`（host/agent 进程树完成 SIGTERM/SIGKILL 后才放行第二次 quit，防 zcode-cli 残留）（index.ts:1332-1398、2807-2850）。退出预算由 `appShutdownPolicy` 冻结：`forceKillDelayMs: 7500`、`waitTimeoutMs: 9000`，普通退出与更新安装共用同一严格上界（packages/desktop/src/main/appShutdownPolicy.ts:14-41）。单实例锁 `requestSingleInstanceLock` 保证一台机器只有一个本地 Host，这是 worktree 删除租约等本机语义的前提（index.ts:2205；node.ts:2398-2402）。启动期另有 force update 门禁：低版本命中强更时阻止主窗口创建（index.ts:2726-2743）。

更新安装器（`autoUpdater`，基于 electron-updater，packages/desktop/src/main/autoUpdater.ts:4）：

- 「重启以更新」是显式状态机 `idle → preparing → installing`（异常进 `recovering`）：锁定 ready 后 Windows 包先验 Authenticode 签名；随后 `await onBeforeQuitAndInstall`（即进入上述退出屏障）等 Host/Agent 释放 `resources/glm` 文件锁，避免安装器在文件占用时覆盖出「能启动但 bundled agent 丢失」的半更新；最后交给 `autoUpdater.quitAndInstall()`（autoUpdater.ts:126、444-558、490-525）。macOS 的 `quitAndInstall()` 不先走 before-quit，需先置「允许真正关窗」再交接；Squirrel.Mac 可能在 update-downloaded 后报 staging error，preload 必须同步清掉一次性 ready 缓存防止 UI 回放已失效版本（autoUpdater.ts:506-509、1117-1135；preload/index.ts:258-267）。开发态无安装器上下文，退化为 `app.relaunch()`（autoUpdater.ts:536-544）；安装意图把退出场景标记为 `update_install`（index.ts:1321-1325）。更新状态有独立小窗（`windowKind: "update-status"`，desktopHostProcess.ts:81），preload 对 ready/state/release notes 做订阅缓存与回放（preload/index.ts:928-989）。

## 浏览器宿主：webview guest 与 CDP 命令执行

内置浏览器宿主跑在 Main 进程，页面实体是窗口内 `<webview>` guest（renderer 挂载），控制面经 CDP：guest `dom-ready` 后 renderer 上报 `webContentsId`，Main 对该 webContents `debugger.attach("1.3")` 建立 CDP 会话（CDP-on-guest pivot；preload/index.ts:873-902；packages/desktop/src/main/browserView/browserGuestManager.ts:788-794）。`BrowserGuestManager` 是 Main 侧唯一 guest 注册表：`attachGuest` 按 window/workspace/session/remoteSession/residency 多重校验拒绝错配，guest 销毁触发 rebind 恢复（URL 从旧 guest 缓存回放），CDP 空闲释放与崩溃 guard 挂在 attach 生命周期上（browserGuestManager.ts:616-874、829-838）。

Agent 的 browser-use 命令链路横跨三段：agent 进程内 `zcodeAgentService` 把 `interaction/browserExecute` 交给装配注入的 `browserControlExecutor`（host/index.ts:4315-4317）→ Host 经 parentPort 发 `BrowserExecuteRequest`，Main 的 `handleBrowserExecuteRequest` 缺省回 `backend_unavailable`（通道打通但不阻塞）→ Main `runBrowserCommandOnView` 调 `browserGuestManager.execute`，经 `executeBrowserCommandOnView` 分发到页面/交互 handler，结果按 `requestId` 回传 Host（desktopHostProcess.ts:233-249、570-617；index.ts:536-616；packages/desktop/src/main/browserView/browserCommandExecutor.ts:42-134）。命令核心子集为 navigate/getState/back/forward/reload/screenshot/snapshot/click/type/press/scroll/cua*/hover/select/check/drag/elementInfo/evaluate/playwright，其余 method 结构化返回 `capability_unsupported`，错误区分 `cancelled/timeout/execution_error`（browserCommandExecutor.ts:37-41、102-133）。截图隐藏窗口时用透明窗口 presentation（`showInactive` + opacity 0 主动要帧，100ms presentation grace 防 Viz 并发崩溃；index.ts:531-533；browserTransparentWindowBootstrap.ts:17-24）。renderer 侧的浏览器 tab UI、residency 状态机与站点权限归 ui-workbench-rendering.md。

## CUA Helper 平台侧

Computer Use（CUA）的平台侧是 macOS-only：`resolveCuaOsSupport` 对非 darwin 返回 not-applicable，macOS 有 12.0（Darwin 21）地板检查——地板与 Helper Info.plist `LSMinimumSystemVersion` 联动，缺位时低版本用户只会看到授权反复无响应（LaunchServices -10825 拒启 Helper）（packages/desktop/src/main/cuaOsSupport.ts:4-31）。Helper.app 随包发布在 `resources/cua-helper/<HELPER_APP_NAME>`，打包态由 `resolvePackagedCuaHelperAppPath` 解析、`createDesktopCuaHelperInstaller` 安装；已签名 app 强制走签名 Helper，删除开发态 `ZCODE_CUA_HELPER_ALLOW_UNSIGNED_LOCAL` 逃逸口（packages/desktop/src/main/desktopCuaHelperInstaller.ts:25-57）。

签名与进程关系：Helper launcher 跑在 Host utilityProcess 内，其代码签名身份是嵌套 Electron helper 而非主 app；fork 时 Main 把自身 pid 注入 `ZCODE_CUA_LAUNCHER_PID`，Helper 以 `--launcher-pid` 完成签名/对等校验，否则健康检查超时（desktopHostProcess.ts:284-290）。Helper 懒启动：由 SDK 首次 CUA 调用（spawn env 注入稳定 socket）或用户显式授权流拉起，启动即零常驻；生命周期 owner 在 `createLocalServices` 尾部注册进 disposer 链（node.ts:3309-3318）。权限引导的平台细节：权限浮窗需要把 Helper.app 拖进系统权限列表，preload 提供 prepare/start 两个入口（dragstart 必须同步 `startDrag`，用 `send` 而非 `invoke`，preload/index.ts:770-783）；Windows 有 CUA turn 操作指示器，其 turn 状态投影由 Host 判定后经 Main 渲染——`cuaOperationStateReporter` 仅在 `process.platform === "win32"` 注入，Main 只投影 Host 已判定的状态（host/index.ts:4319-4321；desktopHostProcess.ts:512-516）。CUA 的 broker 协议与权限判定归 permission-mode-approval.md。
