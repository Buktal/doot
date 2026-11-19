# T3 Code MCP 服务与 agent 工具面

源码基线为 `6ef2c05410b43a06eea6493a0dc66c1c92f5592f`（2026-11-17）。T3 Code 的 server 进程对外暴露一个 MCP HTTP 端点 `/mcp`，两类调用方共用它：provider 子进程（thread 作用域的内部注入）与经 OAuth 分级授权的外部 agent（Claude Code、Codex、ChatGPT、任意支持 remote MCP 的客户端，docs/user/outside-agents.md:3-8）。端点注册 15 个 toolkit、81 个工具，按调用方作用域裁剪可见性与写权限。 `t3` CLI 的 `thread` 子命令复用同一批工具（docs/user/outside-agents.md:138-148）。

## 对外 MCP server

端点路径为常量 `MCP_HTTP_PATH = "/mcp"`（apps/server/src/httpCors.ts:16），由 Effect 的 `McpServer.layerHttp` 挂载，server 名 `T3 Code`、版本取自 package.json，协议支持 `2025-06-18` 与 `2026-07-28` 两个版本（前者作为未知版本客户端的回退），并允许客户端终止会话（apps/server/src/mcp/McpHttpServer.ts:1334-1343）。`layerTools` 合并 14 个 toolkit 注册，`layerToolSearch` 在其外追加 `tool_search` 与延迟列表中间件（apps/server/src/mcp/McpHttpServer.ts:1346-1361、1397-1401）。

鉴权中间件先拒绝携带浏览器 `Origin` 的请求（MCP 规范要求，apps/server/src/mcp/McpHttpServer.ts:286-287），再解析 Bearer token：先查 provider 会话注册表，失败后走 OAuth client 鉴权；无法解析时返回 401，`WWW-Authenticate` 按 RFC 9728 附带 `/.well-known/oauth-protected-resource/mcp` 元数据地址（apps/server/src/mcp/McpHttpServer.ts:97-100、248-282）。token 形如 `<payload>.<signature>` 被视为环境会话 token，裸 base64url 才视为 provider token，据此决定 401 是否提供 OAuth 发现信息（apps/server/src/mcp/McpHttpServer.ts:170-171、272）。

每个工具调用包一层 analytics 与 tracing：span 名为 `mcp.tool.<name>` 且不带参数；`mcp.tool.invoked` 事件只记录失败调用与「移交类」工具（`delegate_task`、`create_threads`、`t3_thread_launch`、`t3_thread_send*`、`schedule_task`、`run_scheduled_task_now` 及若干 action），成功的高频读工具不记，属性不含 ID、prompt 或自由文本（apps/server/src/mcp/McpHttpServer.ts:937-956、995-1132、1134-1162）。

## 鉴权：provider token 与 OAuth 分级授权

Provider 会话凭据由 `McpSessionRegistry` 签发：32 字节随机 token 只以 SHA-256 哈希留存，作用域绑定环境、thread、provider instance 与 provider session，默认授予 `orchestration`、`worktree`、`pull-requests`、`issues` 四个 capability，`preview` 按浏览器工具可用性追加、`device` 由注入方在 `capabilities` 里显式传入（apps/server/src/mcp/McpSessionRegistry.ts:121-165；apps/server/src/orchestration-v2/ProviderSessionManager.ts:566-572）。凭据空闲 24 小时后停止鉴权（空闲时长取墙钟与单调钟的较大者，防时钟回拨延长），活跃请求续期，provider 会话释放或 thread 删除时撤销（apps/server/src/mcp/McpSessionRegistry.ts:68-83、167-219）。

外部 agent 走 OAuth 2.0 authorization code + PKCE（仅支持 `S256`），token endpoint 无客户端认证（public client），metadata 暴露 `register`/`authorize`/`token` 三个端点并支持 RFC 8707 resource indicator 与 `iss` 参数（apps/server/src/auth/McpOAuth.ts:93-106）。动态客户端注册是无状态的：client_id 由 server 用本地签名密钥对「名称 + redirect URI 列表 + peer-link 标记」签名而成，不落库（apps/server/src/auth/McpOAuth.ts:54、147-154、277-306）。redirect URI 只接受 `https` 或 loopback 上的 `http`（RFC 8252 端口宽松匹配），注册上限 10 条，超过 5 条且编码后 client_id 超 10 KiB 时拒绝（apps/server/src/auth/McpOAuth.ts:56-62、108-133、327-374）。

授权分五档 `AuthMcpClientAccess`：`read-only`、`approval-required`、`auto-accept-edits`、`auto`、`full-access`（packages/contracts/src/auth.ts:259-265），一次性批准码以档位为前缀（`READ-`/`SUPERVISED-`/`EDITS-`/`AUTO-`/`FULL-` + 12 位字符），无码批准从 Read only 起、选码默认 Auto（docs/user/outside-agents.md:66-81）。档位映射 scope：read-only 仅 `orchestration:read`；中间三档加 `orchestration:operate`；full-access 再加 settings 与 source-control 写 scope（packages/contracts/src/auth.ts:269-279）。批准会话必须同时持有 `access:write` 与 `orchestration:read`，且只能授予自己持有的 scope 子集（apps/server/src/auth/McpOAuth.ts:426-442、492-503）。OAuth authorization code 60 秒有效且一次性消费（apps/server/src/auth/McpOAuth.ts:55、543-561），兑换出的 MCP client 会话 30 天过期（apps/server/src/auth/EnvironmentAuth.ts:86；docs/user/outside-agents.md:168-169）；host 上粘贴的配对码一次有效、5 分钟（docs/user/outside-agents.md:21-22）。OAuth client 鉴权后得到的能力集固定为 `orchestration`、`worktree`、`pull-requests`（无 preview/device/issues），非 peer-link 客户端附带托管 app URL 用于渲染线程链接（apps/server/src/auth/McpOAuth.ts:606-656）。托管策略的 runtime mode 上限会改写 client 的请求档位，使超出上限的批准视为自缩到上限（apps/server/src/mcp/McpInvocationContext.ts:110-133；apps/server/src/mcp/McpHttpServer.ts:243、277）。

peer link（Linked environments，beta）是注册时的 `software_id` 标记：Labs 开关关闭时拒绝注册，调用时整请求 403；开启后链接环境可用 `T3-Mode-Limit` 头把本次请求档位收窄到它为下游 agent 申请的范围（只能收窄），并用 `T3-Sender-Thread` 头声明代为调用的线程（apps/server/src/auth/McpOAuth.ts:349-356；apps/server/src/mcp/McpHttpServer.ts:190-237；apps/server/src/mcp/McpInvocationContext.ts:56-69、90-108）。

## 作用域模型与访问控制

`McpInvocationScope` 携带环境 ID、capability 集合和两种调用方身份之一：thread caller（threadId + providerSessionId + providerInstanceId + subagent 标记）或 client caller（sessionId、label、access 档位）（apps/server/src/mcp/McpInvocationContext.ts:27-54、136-150）。工具声明只允许经 `McpToolAccess` 的构造入口创建，外部构造直接抛错（apps/server/src/mcp/McpToolAccess.ts:39-114），声明类别决定检查链：

| 声明 | 检查 |
| --- | --- |
| `reads` | 仅参数校验 |
| `readsAsCaller` / `actsAsCaller` | 必须 thread caller，否则 `thread_credential_required`；写类再要求活跃 run |
| `writes` / `writesWithCapability` | 拒绝 read-only client + 调用方必须活跃；默认拒绝 peer link 发起的写 |
| `writesThreads` | 逐个目标线程校验模式上限与 link 归属，handler 外再套 `DispatchModeLimit` 二次拒绝（模式可在校验后升高） |
| `startsThreads` | 请求模式不得超过调用方，解析后的模式与 link origin 交给 handler |
| `writesEnvironment` | 额外要求 full-access/default，且等待后重查调用方档位 |

来源：apps/server/src/mcp/McpToolAccess.ts:116-197、199-231、254-282、325-354。底层谓词在 apps/server/src/mcp/threadAccess.ts：`orchestration` capability 缺失拒绝控制线程（106-115）；client caller 的写上限由批准档位决定（`clientModeCeiling` 在 apps/server/src/mcp/McpInvocationContext.ts:90-108，经 `loadCaller` 注入，117-143）；目标线程模式高于调用方即拒（145-159）；调用方线程必须未归档、instance 匹配且有活跃 run 或其后台 subagent，否则 `parent_not_active`（162-189）；`resolveProjectId`/`resolveThreadId` 对外部 client 强制显式传 ID（196-218）。

可见性由 `McpSchema.EnabledWhen` 注解控制三个谓词：`hiddenFromSubagents`（委派子任务不见）、`hiddenFromOutsideClients`（外部 client 不见）、`hiddenWhileLinksOff`（Labs 关闭时隐藏链接工具）（apps/server/src/mcp/McpInvocationContext.ts:174-200）。注册路由层强制一致性：一个未标注对外隐藏的声明若没有远程检查路径，注册直接 die——「以调用线程身份行动的工具不得提供给外部 client」（apps/server/src/mcp/McpToolAccess.ts:429-434）。带 `environmentId: OrchestratorMcpEnvironmentTarget` 参数的工具自动获得跨环境路由：本环境查调用方，其余检查在被调环境执行（apps/server/src/mcp/McpToolAccess.ts:395-462）。

## 工具清单与自描述

工具以 Effect `Toolkit` 声明，输入/输出契约唯一事实来源在 `packages/contracts/src/orchestratorMcp.ts`、`worktreeMcp.ts` 等文件；实际注册时用 `advertisedJsonSchema` 把完整 codec schema 换成面向 agent 的紧凑 schema，并对顶层未知参数报错（最多点名 5 个）（apps/server/src/mcp/advertisedJsonSchema.ts:1-111；apps/server/src/mcp/McpHttpServer.ts:519-556、1164-1191）。15 个 toolkit：

| Toolkit | 工具 | 备注 |
| --- | --- | --- |
| orchestrator（20） | `orchestrator_capabilities`、`delegate_task`、`task_status`、`task_cancel`、`t3_workflow_stop`、`t3_background_wait`、`schedule_task`、`list_scheduled_tasks`、`delete_scheduled_task`、`request_secret`、`create_threads`、`t3_thread_list`、`t3_thread_read`、`t3_thread_update`、`t3_thread_send`、`t3_thread_wait`、`t3_thread_interrupt`、`t3_environment_links`/`link`/`unlink` | apps/server/src/mcp/toolkits/orchestrator/tools.ts:75-386；`t3_environment_*` 仅链接开启时可见 |
| thread（7） | `t3_thread_organize`、`t3_queue`、`t3_pending_request`、`t3_thread_configure`、`t3_thread_transfer`、`t3_thread_search`、`run_scheduled_task_now` | apps/server/src/mcp/toolkits/thread/tools.ts:33-252；`t3_pending_request` 的 respond 不能批准权限请求 |
| project（7） | `t3_thread_launch`、`t3_project_list`/`read`/`create`/`update`/`delete`/`clone` | apps/server/src/mcp/toolkits/project/tools.ts:53-194；`t3_thread_launch` 支持三种 `workspaceStrategy` 与 `scratch`，message 上限 120,000 字符、附件 8 个 |
| preview（12） | `preview_status`、`preview_open`、`preview_navigate`、`preview_resize`、`preview_set_appearance`、`preview_snapshot`、`preview_act`、`preview_evaluate`、`preview_wait_for`、`preview_dialog`、`preview_recording_start`/`stop` | apps/server/src/mcp/toolkits/preview/tools.ts:60-262；录屏上限 50 MiB |
| device（4） | `device_list`、`device_open`、`device_screenshot`、`device_close` | apps/server/src/mcp/toolkits/device/tools.ts:30-105；驱动本身走 `agent-device` CLI |
| worktree（3） | `t3_worktree_handoff`、`t3_worktree_status`、`t3_worktree_list` | apps/server/src/mcp/toolkits/worktree/tools.ts:28-91；handoff 移动当前线程并结束会话 |
| pullRequests（9） | `link_pull_request`、`link_pull_requests`、`unlink_pull_request`、`unlink_pull_requests`、`list_thread_pull_requests`、`watch_pull_request`、`unwatch_pull_request`、`write_pull_request_guides`、`read_pull_request_guide` | apps/server/src/mcp/toolkits/pullRequests/tools.ts:244-431 |
| issues（8） | `list_issues`、`read_issue`、`create_issue`、`comment_on_issue`、`set_issue_state`、`link_issue`、`unlink_issue`、`list_thread_issues` | apps/server/src/mcp/toolkits/issues/tools.ts:241-385 |
| attachment（3） | `t3_attachment_prepare_upload`、`t3_attachment_discard`、`t3_thread_send_attachments` | apps/server/src/mcp/toolkits/attachment/tools.ts:34-55 |
| html（2） | `html_preview`、`html_render` | apps/server/src/mcp/toolkits/html/tools.ts:30-118；HTML 上限 512,000 字符 |
| environment（2） | `t3_environment_read`、`t3_environment_preferences_update` | apps/server/src/mcp/toolkits/environment/tools.ts:41-70 |
| theme（2） | `t3_theme_read`、`t3_theme_set` | apps/server/src/mcp/toolkits/theme/tools.ts:27-58 |
| previewControls（2） | `t3_preview_list`、`t3_preview_close` | apps/server/src/mcp/toolkits/previewControls/tools.ts:26-43 |
| message（1） | `send_to_user` | apps/server/src/mcp/toolkits/message/tools.ts:11-40；Markdown 上限 4,000 字符（packages/shared/src/toolOutput.ts:20-22） |
| tool_search（1） | `tool_search` | apps/server/src/mcp/toolkits/toolSearch/tools.ts:8-23 |

输出体积有多重上限：`preview_snapshot` 的元数据 JSON 硬顶 20,000 字节（可见文本 8,000 字符、console/network/timeline 各 40 条、单条 500 字符，超限按「日志→可见文本→ARIA 树→交互元素」顺序裁剪并报告 omitted），注释明言 Claude Code 会把超限结果落盘丢失定位符（apps/server/src/mcp/McpHttpServer.ts:301-309、354-473）；`t3_thread_read` 单次结果约 30,000 字符截断并用 `earlierPosition`/`hasMore` 续读（docs/orchestration-v2/orchestrator-mcp-server.md:378-381）。`create_threads` 单次 1-20 个线程（packages/contracts/src/orchestratorMcp.ts:284-290）。

## 工具暴露与 tool_search 延迟加载

Provider 会话在请求头带 `MCP_TOOL_EXPOSURE_HEADER: deferred` 时，`tools/list` 只暴露直出工具（`orchestrator_capabilities`、`delegate_task`、`task_status`）加已通过 `tool_search` 加载的工具；其他客户端列全部工具但不见 `tool_search`。调用永不门控——未列出的工具仍可直接调用（apps/server/src/mcp/McpHttpServer.ts:1363-1395；apps/server/src/mcp/McpToolExposure.ts:7-16）。搜索按名称/描述打分，每次至多 10 条，命中即入该 provider session 的已列集合并广播 `notifications/tools/list_changed`，会话记忆上限 256 个、超出淘汰最旧（apps/server/src/mcp/McpToolExposure.ts:14-16、35-86）。`request_secret` 与 `send_to_user` 带 `anthropic/alwaysLoad` 注解对抗 Claude Code 的 ToolSearch 延迟加载（apps/server/src/mcp/toolkits/orchestrator/tools.ts:220-221；apps/server/src/mcp/toolkits/message/tools.ts:37-38）。

## thread 作用域的工具注入（平台侧）

Provider 会话打开前，`prepareMcpSession` 按 thread 串行准备凭据：能力集由环境/项目设置解析（浏览器与设备访问可被项目覆盖，解析失败则两者都不给），thread lineage 为 `subagent` 时凭据带子任务标记；已有凭据在 thread、instance、preview/device 能力、subagent 标记全部匹配时复用，否则撤销重发；provider 会话释放时按 `providerSessionId` 撤销（apps/server/src/orchestration-v2/ProviderSessionManager.ts:452-492、553-639）。各 Driver 如何把该凭据注入自家进程（Codex 的双服务器注册、Claude 的 `mcpServers` + `allowedTools`、OpenCode 的每轮注册等）归 provider-adapters.md。

ACP 系 agent 默认不注入 HTTP 服务器，而是注入 stdio 桥命令；仅当 flavor 声明 `mcpOverHttp` 才注入 HTTP 型服务器，并可同时带 deferred 暴露头（packages/provider-acp/src/server/adapter.ts:911-955）。桥本身是本文主题：`runAcpMcpStdioBridge` 把 agent 的 stdio JSON-RPC 逐行 POST 到 `/mcp`，原样转发载荷（不做 schema 解码，兼容外来 payload），按序建立会话（initialize 屏障）后并发转发，对 server 发来的请求回 `ping` 空 result 或 `-32601`，并跟踪协商出的协议版本与会话 ID（apps/server/src/mcp/AcpMcpStdioBridge.ts:1-12、195-343）。桥与 `acp-mcp-call`（一次一调用的终端回退，供「接受 `mcpServers` 但不把工具暴露给模型」的 ACP agent 使用）经 `binMain` 快速路径启动，凭据经 `T3_ACP_MCP_ENDPOINT`/`T3_ACP_MCP_AUTHORIZATION` 环境变量传入（apps/server/src/mcp/AcpMcpStdioBridge.ts:178-193、346-421；apps/server/src/binMain.ts:4-27）。

## MCP Apps

MCP App 是 provider 轮次中一次带 UI 资源的 MCP 工具调用：server 从 `dynamic_tool` turn item 解出 app 引用（server/tool/resourceUri），从 provider 侧读 `ui://` 资源，MIME 为 `text/html;profile=mcp-app`，HTML 上限 5 MiB，注入资源级 CSP 后落盘为线程的沙箱化 HTML 附件，并保留 `_meta.ui` 的 permissions 与 prefersBorder（apps/server/src/mcpApps/McpAppSnapshot.ts:20-94；packages/shared/src/mcpApp.ts:4-14）。`McpAppRequests` 提供四个操作——`callTool`、`toolInfo`、`readResource`、`updateModelContext`——全部锚定 `(threadId, itemId)` 且只面向仍在运行的 provider 会话（不为他启动会话）；server 侧强制「app 只能调用 `_meta` 允许的工具」，六类失败原因：`not-an-app`、`provider-unsupported`、`session-stopped`、`tool-not-callable`、`unsupported-content`、`request-failed`（apps/server/src/mcpApps/McpAppRequests.ts:89-165；packages/contracts/src/mcpApps.ts:60-94）。

模型上下文由 app 经 `updateModelContext` 写入：只接受文本块与 structuredContent，拼接后上限 16 KiB，按 `(threadId, itemId)` upsert、空文本删除；目标线程必须是 app 所在线程或其 fork 后代（沿 lineage 上溯校验）；读回时过滤已回滚 run 的条目（apps/server/src/mcpApps/McpAppRequests.ts:167-220；apps/server/src/mcpApps/McpAppModelContext.ts:10、47-86）。各 provider 对 Apps 三个能力的协商差异归 provider-adapters.md。

## 预览自动化（PreviewAutomationBroker）

`preview_*` 工具不直接驱动浏览器：server 内的 broker 维护一组「预览宿主」连接（桌面/Web 客户端经 `connect` 注册，声明支持的 操作集、可见 tab 列表与焦点状态），工具调用作为请求投递到选中的宿主执行（apps/server/src/mcp/PreviewAutomationBroker.ts:62-127、455-489）。路由以 `environmentId\0providerSessionId\0threadId` 为键固定分配，使共享 provider 会话的 Codex/OpenCode 线程互不串台；无活跃分配时按「持有目标 tab > preferred > 持有可见目标 tab > 持有目标 tab > 焦点 > 注册顺序」排序选宿主，cookie/DOM 状态不跨宿主漂移（apps/server/src/mcp/PreviewAutomationBroker.ts:166-168、536-566）。请求默认 15 秒超时；`preview_open` 的 preferred 宿主给 660 秒（首次可安装 Chromium）；超时给 1 秒宽限后驱逐宿主且不重放可能已生效的动作，后台元数据读（`updateCurrentTab=false`）不驱逐；共享的内置 server 浏览器永不驱逐（apps/server/src/mcp/PreviewAutomationBroker.ts:45、571-573、660-676）。无可用宿主报 `PreviewAutomationNoAvailableHostError`。`preview` capability 要求调用方是 thread caller（apps/server/src/mcp/McpInvocationContext.ts:236-246）。

## Device Manager

Device 域由 `DeviceService` 统一编排，平台细节全部藏在 `DeviceHost` 接口后，四类 host：local（本机模拟器/仿真器）、ssh（远端机器，转发两个端点到 server loopback）、eas（Expo Simulators 云端会话）、simlock（Simlock 网关租约，alpha）；host 列表由设置变更驱动 reconcile，SSH host 按需启动（apps/server/src/device/DeviceService.ts:79-82、1270-1597；docs/internals/devices.md:3-27）。流送与驱动是两个外部工具，均为固定版本 npm 安装到 T3 home：`expo-device-hub@0.22.1`（流送，supervised 子进程防 CoreSimulator 崩溃拖垮 server）与 `agent-device@0.21.36`（驱动），版本记录在 apps/server/src/device/deviceToolVersions.json:2-3 与 apps/server/src/device/DeviceToolchain.ts:54-71；手动安装只装 hub，agent-device 在授予 agent 访问前不装不启（docs/internals/devices.md:8-19）。

Agent 侧工具面刻意只有四个 `device_*` 工具；真正的驱动走 `agent-device` CLI：server 在 provider 的 PATH 前插入 shim 目录，`device_open` 返回绑定该设备会话的 launcher（`--config`/`--session` 已内建，无需目标 flags），并按命令剔除会 rejected 的 flags（`cdp` 不收 `--platform`/`--udid` 等）、拒绝会替换 T3 连接的托管命令（`connect`/`disconnect`/`auth`/`daemon`）与读取本机声明的 `device status`，先行探测 daemon 可达性并区分网络沙箱（EPERM/EACCES）与隧道断开两类失败（apps/server/src/device/AgentDeviceShim.ts:154-224、252-279；docs/internals/devices.md:100-124）。设备会话结束即释放 launcher 并结束 agent-device 会话（apps/server/src/device/DeviceService.ts:335-381、1198-1229）。`prepareMcpSession` 在 provider 子进程 spawn 时决定是否装 CLI：设备支持与 agent 访问都开启、会话有 `device` capability 且机器能跑至少一个平台（docs/internals/devices.md:106-113）；持有 `device` 的会话另收一段编排指令块，Pi 与 Muse 不发，Claude 原生子代理经 `SubagentStart` hook 补发（docs/internals/devices.md:126-134）。

Hub 永不直接暴露：其 shell-exec 路由与无鉴权 action 只在 loopback，唯一入口是 `/api/device-hub` 代理——路径白名单（列表、config、截图、流、WebRTC 信令），默认仅 GET，控制类请求要 `orchestration:operate` scope，读类要 `orchestration:read`；`<img>`/WebSocket 用 cookie 或短期 `wsTicket` 鉴权且票据在转发前剥离；MJPEG/AVCC 响应带 `no-transform` 并在静默期重发末帧（apps/server/src/device/DeviceHubProxy.ts:2-4、26-54、177-259；docs/internals/devices.md:68-86）。设备设置面板不经 hub：`device.action` RPC 用类型化动作直接跑 `simctl`/`adb`/helper 二进制（docs/internals/devices.md:89-98，实现在 apps/server/src/device/DeviceActions.ts）。

配额与上限：Expo 云 host 按会话计费，`maxSessionMinutes` 1-115（默认 30，Expo 硬顶 115 分钟）、`idleMinutes` 1-60（默认 10，须小于会话时长）、`maxConcurrentSessions` 1-20（默认 2），超限拒开并提示先关闭；关闭 host 即停其全部会话，server 死亡后由下一个 server 停掉遗留会话，每会话自带 preview host 与 agent-device daemon、token 由 server 侧持有（packages/contracts/src/device.ts:33-69；apps/server/src/device/EasDeviceHost.ts:472-478；docs/internals/devices.md:29-45）。Simlock host `maxLeases` 1-20（默认 2）、`maxLeaseMinutes` 5-240（默认 60）；租约经 agent-device front 开启并绑定单个会话与目录，跟踪期间续期，崩溃遗留的租约一个 TTL 后自清，无账本；其面板只有输入（无 MJPEG/截图/host 命令路由）（packages/contracts/src/device.ts:72-98；apps/server/src/device/SimlockDeviceHost.ts:40、413-437；docs/internals/devices.md:47-66）。设备 ID 只在 host 内唯一，跨 host 定位要求 hostId 唯一匹配否则报歧义/异宿错误（apps/server/src/device/DeviceService.ts:1051-1104）。

## 边界备注

- 各 provider Driver 进程内的 MCP 注入差异（Codex 双注册、Claude allowedTools、Pi 桥扩展等）归 provider-adapters.md；本文只写平台侧凭据、路由与桥。
- 权限模式（Supervised/Auto 等 runtime mode）与审批请求的机制归 permissions-approvals.md；本文仅涉及其作为调用方上限的用途（`clientModeCeiling`、`assertTargetWithinLimits`）。
- `t3` CLI 子命令面与三端客户端归 clients-and-remote.md；`mcp.tool.invoked` 遥测与 evals 的 MCP 工具评估归 usage-observability.md。
