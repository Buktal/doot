# MCP、Hooks 与命令扩展面

ZCode（AI 编程工作台）在本主题上提供三层扩展面：MCP runtime 把外部 server 的工具接入 agent 工具表（stdio/HTTP/SSE 三种传输、OAuth 两阶段授权、dual-era 协议协商、连接池与诊断）；hooks 契约把 7 类生命周期事件暴露给 process/command 型外部程序；markdown 自定义命令与内置命令共同构成 slash 表面。官方 Server MCP（ZCode 自营的 MCP 端点）以独立鉴权通道接入同一 runtime。插件与 skills 体系见 plugins-skills.md；workspace hook trust 门禁见 permission-mode-approval.md（本文只写契约与运行时）。

基线：commit `fec975905a2abd4c07e35c40d51fa097a2258ec9`（2026-11-13，v3.18.2 sync），路径相对 ZCode 根目录。

## 代码入口

| 区域            | 目录/文件                                                                                               | 职责                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| MCP adapter     | `apps/zcode-cli/packages/adapters/src/mcp/`                                                             | 传输、OAuth、连接池、诊断、遥测（核心 `index.ts` 2582 行） |
| 工具桥接        | `apps/zcode-cli/packages/core/src/mcp/`                                                                 | descriptor → core ToolEntry 投影、命名、结果规范化         |
| runtime 编排    | `apps/zcode-cli/packages/core/src/runtime/methods/mcp.ts`                                               | 启动调度、工具注册与 `tools/list_changed` 刷新             |
| hooks runner    | `apps/zcode-cli/packages/core/src/hooks/`                                                               | 注册、匹配、执行、输出消费                                 |
| hooks 契约      | `apps/zcode-cli/packages/contracts/src/hooks/`                                                          | 事件枚举、输入/输出 schema、workspace hook trust store     |
| hooks trust CLI | `apps/zcode-cli/packages/cli/src/hooks-trust-command.ts`                                                | `zcode hooks trust` 查询/预建立/撤销 workspace hook trust  |
| 配置与命令      | `apps/zcode-cli/packages/bootstrap/src/mcp-config.ts`、`custom-commands.ts`、`slash-command-surface.ts` | 状态投影、命令发现、slash 表面                             |
| 命令适配器      | `apps/zcode-cli/packages/adapters/src/commands/`                                                        | markdown 命令扫描与解析                                    |
| 官方 MCP 服务   | `packages/services/src/official-mcp/`                                                                   | 凭证解析与发放审计（宿主侧）                               |

## MCP runtime：连接生命周期与三种传输

- 传输三态由 `McpServerConfig.type` 决定：stdio 走 `ProcessTreeStdioClientTransport`（SDK `StdioClientTransport` 子类，接管整棵进程树回收并附加 Windows Job Object），http 走 `StreamableHTTPClientTransport`，sse 走 `SSEClientTransport`（`apps/zcode-cli/packages/adapters/src/mcp/index.ts:165`、`:1969-2025`；`stdio-transport.ts:28-35`、`:47-53`；`windows-job-object.ts:22-30`）。
- stdio 环境按 `宿主 env + 网络出口策略 + server env` 合并，可注入 Electron Node 回退（PATH 缺 node/npm/npx 时回退随包运行时）（`index.ts:1978-1984`、`:132-136`）。stderr 进管道，滚动保留 4000 字符，失败时脱敏后附进错误与日志；截断后丢弃首行残片以防凭证键名被切断漏脱敏（`index.ts:115`、`:2142-2165`、`:2497-2551`）。
- 每条出站协议消息可携带 `com.zcode/request-context` `_meta`（trace/session/workspace/runtime_scope 等，子代理带 `root_session_id`）（`index.ts:2360-2386`）。
- 连接超时默认 30s（`config.timeoutMs` 可覆盖），connect 与 tools/list 分别受同一预算约束（`index.ts:111`、`:1595-1611`）。设置页刷新用 5s ping 探活，server 返回 JSON-RPC 错误（数字 code）也判活，只有 SDK 本地错误才拆连接（`index.ts:113`、`:487-523`）。
- 连接意外断开（stdio 子进程死亡、transport onclose）把 record 置为 `disconnected`，记 `mcp.server.connection_lost`（附 PID、exit code、stderr 尾部）并上报遥测；下一次工具调用前对断连 record 自动重连一次（`index.ts:1660-1695`、`:943-955`）。
- server 通知四类经 `setNotificationHandler` 接入：`tools/list_changed` 只置 stale 标记并累加 revision；资源更新/列表变化附订阅者；logging message 透传（`index.ts:181-184`、`:754-795`）。
- 资源面：`resources/list`、`resources/templates/list` 游标透传；`resources/subscribe` 按 (serverName, uri) 计数，多 session 共享连接只订阅一次，server 未声明 subscribe 能力抛专用错误；重连后按登记表重放（`index.ts:563-726`）。

### 连接池（workspace/session 隔离）

- `McpConnectionPool` 按 entry 复用 adapter：默认 session 隔离（connectionKey 含 leaseId，不跨 session），仅显式 `isolation: "workspace"` 的 server 跨 session 共享，scope 由 workspace key + workspaceKey 组成（`apps/zcode-cli/packages/adapters/src/mcp/pool.ts:642-660`、`:621-634`）。
- 引用计数 lease：release 后引用归零的 entry 经 30s idle grace 再关闭；session 隔离的 lease 关闭立即回收（`pool.ts:18`、`:101-112`、`:225-250`）。设置页显式 revalidate 时先 ping 探活，stale 则原地重连，不打扰进行中的 OAuth 握手（`pool.ts:114-173`）。
- lease 生命周期有独立日志链：`mcp.pool.connection.created` → `mcp.pool.lease.acquired/released`（含 refCount、sessionId）→ `closed`，可沿 `sessionId → lease → connection → stdio PID` 追踪（`pool.ts:320-325`、`:356-367`、`:237-244`）。

## OAuth 两阶段流程

设计规格 `docs/mcp-oauth-two-phase.md`（v4，2026-08-14 定稿），生产 SDK `@modelcontextprotocol/client@2.0.0`。两阶段划分在源码中成立：

- **Phase 1 运行期纯 AuthProvider**：只实现 `token()` 与 `onUnauthorized()`，不是完整 `OAuthClientProvider`——建连零 discovery、零 DCR、零 localhost listener；401 只触发自家刷新并自动重试一次，SDK 的 `auth()` 完全不参与（`apps/zcode-cli/packages/adapters/src/mcp/oauth-provider.ts:20-71`）。`token()` 临期（30s skew，`oauth-credentials.ts:180-194`）主动刷新，无 refresh token 时用现值撑到 401（`oauth-provider.ts:48-56`）。
- **触发条件**：HTTP/SSE 且无静态 Authorization header 的 server 都按 authorization_code 处理（OAuth 由服务端 `WWW-Authenticate` 触发，不要求预写 oauth 字段）；官方鉴权与 MCP OAuth 互斥，官方配置在此短路（`index.ts:2455-2481`、`:2086-2115`）。
- **Phase 2 交互授权事务**：不创建任何 MCP transport，直接调 SDK `auth()` 驱动 discovery → DCR → authorize → code exchange。跨进程单飞靠独立授权锁：`tryAcquireAuthorizationLease` 用 250ms 非零预算、25ms 重试（保证失败前至少执行一次 owner-dead 回收检查），抢不到即 follower，读共享 pending 键投影同一授权 URL 并以 500ms 轮询 canonical generation（`oauth-interactive.ts:77-111`；`oauth-lease.ts:18-19`、`:37`；follower 轮询 `oauth-interactive.ts:39`）。
- leader 每次授权重新 `listen(0)` 随机端口并做 fresh DCR（redirect_uri 锁死注册端口的问题从根上消除）；DCR client 信息只写事务内存不落盘（`oauth-interactive.ts:121-137`）。授权事务全局 TTL 300s（`MCP_OAUTH_AUTHORIZATION_TRANSACTION_TTL_MS`），与 caller 等待预算分离——session 侧只等 15s，到点返回带授权 URL 的快照，后台事务继续存活（`oauth-interactive.ts:37-38`；`core/src/runtime/methods/mcp.ts:12`、`:91-93`；caller 预算语义 `index.ts:456-460`、`:1490-1517`）。
- **刷新单飞锁**：所有 refresh 汇入跨进程文件锁（独立于凭据文件，锁等待预算 45s 覆盖两次网络请求），锁内重读凭据，凭据带 `generation`（每次发布唯一的随机 id）做 CAS——stale 事务按 generation 条件删除，不可能覆盖 winner（`oauth-refresh.ts:35`、`:78`；设计 `docs/mcp-oauth-two-phase.md:135-178`）。
- **403 step-up**：`InsufficientScopeError` 触发重授权，最终 scope = 配置 scope ∪ token.scope ∪ challenge scope（三项并集，不是两项），并传递 `resourceMetadataUrl`；requiredScope 是现 token scope 严格超集时强制重新授权（refresh 无法扩权）（`index.ts:1820-1828`、`:1834-1836`；`docs/mcp-oauth-two-phase.md:391-403`）。SSE 的 403 不产生结构化 step-up，按不可分类错误处理，不进 Phase 2（`docs/mcp-oauth-two-phase.md:405-411`）。
- **运行期自愈**：`callTool()` 捕获认证类错误后走与建连期同一套 Phase 2 → Phase 1 编排，授权成功后原 tool call 最多安全重试一次；共享恢复任务挂在 record 上，caller 超时只结束自己（`index.ts:837-854`）。裸 `"Not connected"` 只对这一种确定断连错误重连重试一次（`index.ts:855-883`）。
- 凭据存 `~/.zcode/v2/credentials.json` 共享 store，canonical + legacy 镜像双写；失败分类产出 `failureKind: oauth_authorization_failed`，编排异常统一收敛为 failed outcome 而非 rejected Promise（`index.ts:1748-1765`、`:1854-1866`）。
- 已知限制（规格明示）：远程 SSH/容器下 localhost callback 不可达；迟到授权不会向运行中 session 注入工具（工具注册只在启动时执行一次）（`docs/mcp-oauth-two-phase.md:554-566`）。

## Dual-era 协议版本协商

规格 `docs/mcp-dual-era-version-negotiation.md`（已实现）。client 同时支持 MCP `2026-07-28`（modern：逐请求 `_meta` + `server/discover`，无 initialize）与 `2025-11-25` 及以前（legacy：initialize/initialized 握手）。

- 配置 `protocolVersion?: "legacy" | "auto" | "2026-07-28"`：未配置等价 `auto`；`sse` 传输恒为 legacy；`2026-07-28` 是严格 pin，server 不支持即失败不降级（`index.ts:2388-2394`；`docs/mcp-dual-era-version-negotiation.md:25-42`）。
- `auto`/pin 的探测由 SDK 在 disposable sibling process 中执行。probe 超时取 min(5s, 连接预算一半)；pin 模式不设 5s 上限（用满 `timeoutMs`，避免把冷启动慢的 `node_repl` 静默移出工具池）（`index.ts:114`、`:2421-2442`）。
- legacy 判定不绑定单一错误码：stdio 接受非 modern 错误/合理超时，HTTP 只接受符合规范的 legacy 响应，probe 超时视为网络故障而非 legacy 证据（`docs/mcp-dual-era-version-negotiation.md:61-78`）。
- 协商结果经 `client.getProtocolEra()`/`getNegotiatedProtocolVersion()` 进入 `McpServerStatus.protocolEra` 与 `mcp.server.connected` 日志（同时记录配置策略与实际结果，两者不可混用）；era 在连接期内不可切换，重连重新协商（`index.ts:1629-1634`、`:1696-1717`）。
- 探测硬失败（`SdkError(EraNegotiationFailed)` / `UnsupportedProtocolVersionError`，按结构化类型识别、禁止匹配错误文本）映射 `failureKind: protocol_negotiation_failed`，设置页据此给「切换为兼容旧版」引导而非误报网络不可达（`index.ts:2404-2414`、`:1774-1789`）。
- 内置 `node_repl` 固定 pin `2026-07-28` + workspace isolation，per-call stateless（`docs/mcp-dual-era-version-negotiation.md:33-39`）。

## 异步 catalog：已实现的异步启动与规划中的 catalog cache

**已实现**（本基线源码事实）：

- MCP 初始化在 session 创建时提前调度：`startMcpStartup()` 把 `connectConfiguredServers` 存为共享 startup Promise，与 context/skills/memory 等准备阶段并行；首轮模型请求仍被最慢 server 的 initialize + tools/list 阻塞（`core/src/runtime/methods/mcp.ts:57-139`、`:141-195`）。
- `notifications/tools/list_changed` 驱动回合边界刷新：adapter 置 stale + 累加 revision，runtime 在回合开始前发现 revision 变化才重拉 tools/list、比较签名（serverName+toolName+description）、注销旧工具并重注册（`index.ts:193-194`、`:529-561`；`mcp.ts:218-262`）。回合内工具表不刷新。

**规划中、未实现**：`docs/mcp-async-tool-catalog-cache.md`（状态「规划」）定义进程级 tool catalog cache（LRU 32 entries、TTL 30 分钟、单 entry 2 MiB / 进程 16 MiB 字节预算、generation newest-wins、只缓存 stdio、执行前 live preflight、provider-invisible tombstone），目标让 warm hit 的新 session 在 live 初始化完成前发起首轮请求。代码中不存在 `McpToolCatalogPort` 或任何 catalog cache 实现（contracts 接口目录仅有 `mcp.port.ts`）。该文档中的 Phase 划分、identity 规范与验收矩阵均未落地，引用时须注明是设计而非现状。

## 工具桥接与执行边界

- 命名：模型可见的 MCP 工具名为 `mcp__<server>__<tool>`（非法字符折叠为 `_`）（`core/src/mcp/name.ts:3-24`）。注册时按 allowlist/denylist（新旧名任一命中 deny 即拒）过滤（`core/src/mcp/index.ts:82-104`）。
- 风险与审批：readOnly/destructive annotation 映射 riskLevel（host node_repl 的 `js` 特判 `system`/`high`），`needsApproval` 恒 true，权限 patternSources 含 toolName/input/network，deny 优先级 `beforeAsk`（`core/src/mcp/index.ts:129-147`、`:219-227`）。
- 结果预算：普通 MCP inline 100 KB / model 50 KB 截断；官方 CUA 256 KB 且图片块受内容保护；host node_repl 走 artifact 策略（`core/src/mcp/index.ts:150-173`）。工具超时默认 30s（descriptor 可带，调用不可覆盖）（`core/src/mcp/index.ts:48`、`:229-232`）。handler 内做图片规范化，base64 副本落 artifact，避免 provider 请求体膨胀（`core/src/mcp/index.ts:287-297`）。
- 能力宣告：宿主向 server 宣告 MCP Apps UI mimeType 能力与 elicitation form 模式（url 模式不做）（`index.ts:1579-1584`）。
- 进度：MCP 进度通知映射 `ToolCallProgress` 会话事件，与 Bash 输出进度同路径（`core/src/mcp/index.ts:275-285`、`:302-326`）。
- 官方 CUA 投影：只有经不可伪造 authority 凭据验明的 server 才把模型名投影为 `mcp__computer-use__*` 并挂 provider 拼写别名；server/tool 名称本身不构成信任（`core/src/mcp/index.ts:106-120`、`:176-190`；验明逻辑 `core/src/runtime/methods/mcp.ts:30-55`）。

## Hooks 契约

规格 `docs/hooks-runtime-contract.md`（Implementation Spec，代码与测试的共同验收依据）。事件固定 7 个：`SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PermissionRequest`、`PostToolUse`、`PostToolUseFailure`、`Stop`（`apps/zcode-cli/packages/contracts/src/hooks/index.ts:7-15`）。

- 持久化类型两种：`process`（argv 执行，不经 shell）与 `command`（完整 shell 命令，兼容 Claude Marketplace 插件）；`prompt`/`agent`/`http`/`callback` 类型与 `if`/`once`/`asyncRewake` 字段明确不支持（`docs/hooks-runtime-contract.md:23-29`）。
- matcher：缺省/空/`*` 匹配全部；仅字母数字下划线和 `|` 时按精确名列表；其余按 JS 正则（非法正则不执行并记诊断）；tool 事件匹配 `tool_name` 并兼容 `Agent`/`Task` 别名；`UserPromptSubmit` 与 `Stop` 无 matcher query，配了也整组执行（`core/src/hooks/output.ts:98-112`；`docs/hooks-runtime-contract.md:109-118`）。一条注册可对多个匹配值求值（`matchValues`，`core/src/hooks/types.ts:69-73`）。
- stdin：单行 JSON 加换行，同时保留 ZCode camelCase 字段与 Claude Code snake_case 字段（`session_id`/`transcript_path`/`cwd`/`permission_mode`/`hook_event_name`/`tool_name`/`tool_input`/`tool_use_id`/`tool_response`/`error`/`is_interrupt`/`stop_hook_active`/`last_assistant_message` 等）。ZCode 无 Claude JSONL transcript，runner 为每次 hook 建临时兼容 transcript 文件，用后清理（`core/src/hooks/configured-runner-input.ts:14-55`；`docs/hooks-runtime-contract.md:120-152`）。
- stdout：空成功；非 JSON 仅诊断；以 `{` 开头的合法 JSON 校验消费，未知字段忽略，已知字段类型错或 `hookSpecificOutput.hookEventName` 不符则该 hook 失败且与其他 hook 隔离（`docs/hooks-runtime-contract.md:153-162`）。输出消费实现按事件归类：`continue:false`/`decision:"block"` 阻断，`PreToolUse` 的 `permissionDecision`（deny/ask/allow）与 `updatedInput`（改写后重新过 schema 校验），`PermissionRequest` 的 decision 与 permissions，各事件 `additionalContext` 注入模型上下文（`core/src/hooks/output.ts:11-65`、`:118-143`）。
- 退出码：0 成功解析；2 阻断（Stop 产生继续一轮）；其他非零可恢复失败。hook 自身失败可写 `onError: "deny"`（仅 `PreToolUse` 生效，用户中断不算失败），与退出码 2 同形走 deny 路径；缺省 `allow` 放行但记 `hook.run.allowed` info 日志（内置 hook 不记）（`core/src/hooks/runner.ts:214-247`、`:516-541`、`:276-300`；`contracts/src/hooks/index.ts:34-41`）。
- async：仅 `command` hook 支持 `async:true`——启动后立即继续当前事件，后台输出不能 block/改写/注入；仍受 timeout 与取消管理，取消产生 `cancelled` lifecycle 事件；`process` hook 保持同步（`core/src/hooks/runner.ts:127-156`、`:302-380`；`docs/hooks-runtime-contract.md:213-223`）。
- 事件效果矩阵（可阻断/可修改/模型可见上下文）见规格表（`docs/hooks-runtime-contract.md:184-211`）。`additionalContext` 不进 tool result，而是作为这批 tool result 之后的 `tool_hook_context` 附件持久化。runtime 侧约束：Stop 钩子最多连续 3 次续跑；hook context 上限 24000 字符、预览 4000 字符（`core/src/runtime/methods/hooks.ts:12-15`）。
- 执行预算：hook 级 `timeoutMs` 覆盖默认 60000ms（`command` 类型还兼容秒制 `timeout` 字段）；输出上限默认 32768 字节（`packages/shared/src/workspace-hook-config.ts:7-8`、`:117-125`、`:129-131`；`core/src/hooks/runner.ts:44`）。
- 配置来源与合并：user config + 已启用插件 hooks 直接进可执行 config（user 先执行）；workspace project hooks 走隔离快照 + trust admission（未信任不产生 callback），插入顺序为 user 之后、其他来源之前；`.agents/settings.json` 与 `.claude/settings.json` 只读展示可导入；单条 `enabled:false` 真跳过（`core/src/hooks/configured-runner.ts:15-28`、`:74-101`、`:176-193`；`docs/hooks-runtime-contract.md:57-80`）。trust 门禁与 review 流本身归 permission-mode-approval.md。

## Hooks runner 执行模型

- `InMemoryHookRunner` 串行执行同一事件的匹配 hooks：先按事件 + matcher 过滤，再解析 admission（skipLifecycle 的不计入 hookCount），逐条 dispatch；生命周期事件 `HookRunStarted/Completed/Blocked/Failed` 带 hookInvocationId/hookRunId/hookIndex/hookCount 进入会话投影（`core/src/hooks/runner.ts:54-269`、`:429-467`）。
- 授权决定不缓存：预扫描只用于 hookCount 计算，每条 hook 实际 dispatch 前重新求 admission——前序 hook 运行期间的 revoke/政策收紧/trust reload 立即对后续生效（`runner.ts:66-92`）。
- 超时与取消：每条 hook 独立 `AbortController`，timeout 到点 reject `HookTimeoutError`，父级 signal 链接取消；timer `unref` 不阻退出（`runner.ts:382-427`）。async hook 的后台 Promise 捕获自身错误，不产生 unhandled rejection（`runner.ts:129-155`）。
- 执行通道统一走 `ExecutionPort`：`command` 以 shell 模式、`process` 以 argv 模式运行，cwd 取 hook 输入或工作目录，注入插件环境 overlay（`CLAUDE_PLUGIN_ROOT`/`ZCODE_PLUGIN_*` 等），插件变量（`${CLAUDE_PLUGIN_ROOT}` 等）在命令与参数中展开（`core/src/hooks/configured-runner-callback.ts:14-88`；`configured-runner-input.ts:70-159`）。
- 阻断原因随终态事件持久化（不只放 TurnResult），重放/移动端恢复可判断是哪条 hook 拦截；被阻断时的 diagnostics 经展示脱敏并截断 4000 字符（`runner.ts:172-186`、`:489-506`）。
- runtime 分发点：SessionStart 按 source（startup/resume/fork/clear/compact，compact 每次压缩后运行，其余每 runtime 一次）触发并先激活 workspace admission；UserPromptSubmit/PreToolUse/PermissionRequest/PostToolUse/PostToolUseFailure/Stop 分别在回合循环、工具执行器与停止路径调用（`core/src/runtime/methods/hooks.ts:17`、`:30-63` 及后续导出函数）。

## hooks trust CLI（无交互预建立信任）

`zcode hooks` 目前只有 `trust` 一个子命令，且在全局参数解析之前分派（`apps/zcode-cli/packages/cli/src/run.ts:356-358`）。trust 门禁、状态机与软门禁交互归 permission-mode-approval.md；本节只写 CLI 分发面：

- 四个动作（`apps/zcode-cli/packages/cli/src/hooks-trust-command.ts:13-19`）：`status`（缺省）与 `review` 走 `inspectWorkspaceHookTrust`，`grant` 走 `grantWorkspaceHookTrust`，`revoke` 走 `revokeWorkspaceHookTrustCli`；`--json` 输出结构化状态，缺省人读格式逐条列出 trustState/enabled/event/matcher/命令展示/来源路径/声明 digest（`hooks-trust-command.ts:60-94`、`:144-160`）。
- 授权粒度跟随门禁的逐条 digest 模型：`grant --hook-digest <sha256>` 可重复多次精确预建立；`grant --all-current --bundle-digest <sha256>` 一次信任当前启用声明的精确 bundle；`revoke` 支持按 digest 列表或 `--all`（`hooks-trust-command.ts:16-18`、`:64-80`）。
- `--workspace` 接受本地路径或 workspace identity（按 `local|remote|ssh|container|wsl:` 前缀判定）；受管 worktree 的 trust identity 是源仓库路径，提示命令按此回填，本地路径一律回填当前 workspacePath（`hooks-trust-command.ts:113-142`）。
- 输出内嵌恢复指引：pending 状态打印两条 grant 示例命令（精确 digest 或 `--all-current --bundle-digest`）；trust store 损坏时提示 grant/revoke 被拒绝、损坏文件已移为 `workspace-hook-trust-v1.json.corrupt-<timestamp>`，须恢复备份或移除残留后重跑（`hooks-trust-command.ts:161-176`）。

## markdown 自定义命令与 slash 表面

- **发现**：`NodeCustomCommandAdapter` 扫描命令根目录下 `.md` 文件，深最多 12 层，symlink 悬空跳过；命令名 = 相对路径目录分隔折叠为 `:`（子目录即命名空间），须匹配 `^[a-z0-9][a-z0-9_:-]{0,63}$`；同名按优先级先到先赢，后者记 `custom_command_duplicate_name` 诊断（`apps/zcode-cli/packages/adapters/src/commands/index.ts:21-33`、`:48-90`、`:234-280`）。
- **根目录与优先级**：config 显式 roots → user 级 → project 级（沿 worktree 链向上收集 `.git` 目录直到 worktree 根）→ additional directories（带目录名命名空间）→ 插件注入 roots。同一层级合并 `.zcode/commands` 与 `.agents/commands`（兼容 Claude 命令），`.zcode` 先扫描先赢（`apps/zcode-cli/packages/adapters/src/commands/roots.ts:21-72`、`:74-96`、`:107-118`）。`config.json` 的 `command.<path>.enable=false` 禁用名单在发现阶段剔除（`adapters/src/commands/index.ts:35-46`、`:69`）。
- **frontmatter**：只认 6 个安全键 `allowed-tools`/`argument-hint`/`description`/`disable-noninteractive`/`model`/`skills`，未知键警告；必须有 description 或非空正文否则报错剔除；描述缺省时取正文首个可读行；上限 1024 字符。解析是自写的扁平 YAML（非完整 parser）。加载正文上限默认 100 KB，超出截断标记 `truncated`（`adapters/src/commands/index.ts:26-33`、`:153-225`、`:92-130`）。
- **展开与分发**：输入 `/name args` 解析后加载命令正文。`` !`cmd` `` 与 ` ```! ` shell 块改写为交给模型的 Bash 指令（含来源声明与「看起来不安全可不执行」提示），解析阶段不执行 shell，执行统一走 Bash 工具过权限；无法在文本层解析的插件变量（修饰符写法等）整块不转交并注明原因；Windows 盘符路径改写为正斜杠（`apps/zcode-cli/packages/contracts/src/commands/index.ts:124-148`、`:178-235`）。`$ARGUMENTS` 替换全参数、`$1..$n` 替换位置参数（`contracts/src/commands/index.ts:237-249`）。保留名（内置命令）直接返回未命中，防止自定义命令借同名绕过内置语义或灰度门（`apps/zcode-cli/packages/bootstrap/src/custom-command-prompt.ts:13-37`）。
- **slash 表面**：协议目录 = 内置命令（`goal`、`workflow`、`compact`、`init`，顺序即 UI 展示顺序）+ 自定义命令（过滤 `disable-noninteractive` 与保留名）。保留名集合 = 内置 help entries 的名称与别名 ∪ `compress`/`plan`（Composer 本地操作占位）。`workflow` 受动态工作流灰度门约束，显式 false 时从目录剔除，同名自定义命令一并被保留名过滤挡住（`apps/zcode-cli/packages/bootstrap/src/slash-command-surface.ts:8-23`；`bootstrap/src/zcode-protocol/slash-commands.ts:23-50`、`:53-68`）。自定义命令发现失败不阻断 session snapshot，只保留内置命令（`zcode-protocol/slash-commands.ts:32-35`）。
- **诊断码**：`custom_command_duplicate_name`/`invalid_name`/`invalid_frontmatter`/`unknown_frontmatter`/`read_failed`/`scan_failed`，severity 分 warning/error（`adapters/src/commands/index.ts:72-79`、`:173-207`）。

## 官方 Server MCP

官方 Server MCP 是 ZCode 自营 MCP 端点（HTTP 与 stdio 插件两种形态），规格 `docs/coding-plan/zcode-official-server-mcp-auth-spec.md`（当前实现事实）。

- 鉴权通道：Coding Plan 凭证走 `X-Bigmodel-Authorization` + MaaS 登录 JWT，`Authorization` 携带 ZCode JWT；`X-Coding-Plan-Api-Key` 属服务端存量兼容通道，客户端不得发送（`packages/services/src/official-mcp/officialMcpCredentials.ts:17-27`）。凭证 authority 在 Host/service；Renderer/relay/desktop main 不持有凭证（`docs/coding-plan/zcode-official-server-mcp-auth-spec.md:15-17`）。
- HTTP 形态：adapter 动态 fetch wrapper 逐请求校验 trusted origin 并注入身份头，覆盖 `server/discover`/`initialize`/`ping`/`tools/list`/`tools/call`；解析失败降级为匿名请求交服务端权威判定，不把鉴权失败提升为连接失败；trusted origin 依赖缺失时 fail closed（`index.ts:2028-2073`）。官方配置与 MCP OAuth 互斥：不落 OAuth 凭据、不起 callback server、401/403 不转授权流程（`index.ts:2091-2094`、`:2009-2012`）。
- stdio 形态：身份载荷随每条出站消息的 `_meta["com.zcode/official-mcp-auth"]` 下发（凭证不进 env）；失败也下发 `{ok:false, reason}` 枚举，让插件能区分「未登录」与「无套餐」；非官方 stdio server 的 `_meta` 绝不出现该键（`index.ts:168-178`、`:1001-1099`；`docs/coding-plan/zcode-official-server-mcp-auth-spec.md:22-23`）。
- 信任门：official 判定要求 `auth.type === "zcode_official"` + `auth.provider === "jwt_token"` + provenance 存在，http 与 stdio 同源判定（`index.ts:2483-2493`）。stdio 结果由插件进程产出，可伪造结构化额度标识，故只有 http 形态的 descriptor 才置 `official` 标记供 UI 信任（`index.ts:1612-1628`）。
- 凭证服务（宿主侧）：解析 Coding Plan 套餐与 MaaS JWT，显式产出 `Bigmodel-Target-Type`；只记 JWT 剩余秒数（按小时分桶去重）不记 token——MaaS JWT 无刷新链路，过期后服务端把上游 401 折叠成「需要 Coding Plan」，该数值是客户端唯一自证手段（`officialMcpCredentials.ts:43-47`、`:68-83`）。首次发放审计为进程内有界 map（默认 256 条），按 `(pluginId, mcpKey, workspaceKey)` 判首次（`officialMcpIssuanceAudit.ts:1-22`）。
- 额度 banner：服务端 `total_usage` 映射 `MCP_USAGE_LIMIT`；结构化 `quota_exceeded`/`coding_plan_required` 可投影 Composer banner，stdio 结果不作可信 UI 事实（`docs/coding-plan/zcode-official-server-mcp-auth-spec.md:45-52`）。

## MCP/hook 配置诊断与同步

- **配置入口兼容**：`~/.zcode/cli/config.json` 的 legacy 字段（`environment → env`、`http_headers → headers`、`enable → enabled`、`type: "remote" → "http"`）在配置入口归一化；MCP server 按 server 粒度容错，单个 server 不合法记 diagnostics（含 JSON path）并跳过，不再让整份配置加载失败；非法 `protocolVersion` 枚举同样按单 server 诊断处理（`docs/mcp-config-compat-diagnostics.md`；`docs/mcp-dual-era-version-negotiation.md:41-42`）。桌面 UI 链路不经此归一化，排障建议直接改 canonical 字段。
- **失败分类与展示**：连接失败产出稳定 `failureKind` 枚举（进程启动失败/网络不可达/连接超时/工具列表失败/协议协商失败/意外断连/OAuth 授权失败/官方鉴权分类等），优先级为官方鉴权分类 > 连接期诊断 > 超时 > 传输默认值；设置页按 failureKind 给国际化处理建议，不从错误文本反推；原始 error 附服务端 request id 后缀可复制（`index.ts:1895-1914`、`:1915-1929`；`docs/settings-mcp-list.md`）。stdio 失败合并脱敏 stderr 尾部（4000 字符上限）进 error 字段，CLI `/mcp` 只显示首行（`index.ts:1919-1929`；`docs/settings-mcp-list.md`「失败处理建议」节）。
- **状态控制面**：设置页初载走一次批量 `mcp/list`（快照语义，不解释为健康检查），单 server 主动检查走 `mcp/probe`；查询在独立 `mcp-status` lane CLI 进程执行，与 plugin 管理进程隔离（协议 transport 对同一条 stdio 连接严格 FIFO，慢探测会阻塞插件卸载），该 lane 启用 5 分钟空闲回收整棵进程树（`docs/runtime-tools/mcp-status-list-control-plane.md`）。宿主以 `listMcpServerStatuses` 合并 live 状态与配置态（disabled/untrusted/disconnected），已退役的 CUA 形态 server 不进投影（`apps/zcode-cli/packages/bootstrap/src/mcp-config.ts:60-87`、`:188-203`）。
- **workspace 身份**：状态查找统一 `workspaceIdentity?.trim() || workspacePath`，workspacePath 只用于文件读写/执行 cwd（`docs/runtime-tools/mcp-status-list-control-plane.md`；`pool.ts:636-640`）。
- **远端同步**：跨设备 MCP 配置同步（导出/导入用户级 server 清单、`enabled:false` 表达停用、首版不含 plugin MCP）仍为规划规格 `docs/superpowers/specs/2026-07-03-remote-mcp-sync-design.md`，本基线未见落地实现。
- **hooks 配置**：设置页对 `.zcode` hooks 增删改启停（user/workspace scope），插件 hooks 只读分组，`.agents`/`.claude` 来源只读可导入；未知扩展字段往返保留；修改仅对新 session 生效（`docs/hooks-runtime-contract.md:225-253`）。

## stdio Tap Proxy（开发期抓包旁路）

仅本地开发构建在 Help 菜单提供 `Capture Agent stdio Traffic`：app 与 ZCode Agent 之间的 stdio NDJSON 经旁路 proxy 转发并落盘抓包（`~/.zcode/v2/dev/stdio-traffic/<workspaceHash>/`，`latest.txt` 指向最近一份 `.ndjson`；开关态写入 `~/.zcode/v2/dev/zcode-stdio-tap.json`）。测试/正式安装包不显示该入口；已运行 agent 不重启，仅影响后续新启动进程（`docs/zcode-stdio-tap-proxy.md:1-12`）。

## 超时与并发上限汇总

| 项                               | 值                                      | 出处                                                  |
| -------------------------------- | --------------------------------------- | ----------------------------------------------------- |
| MCP 连接/工具调用默认超时        | 30s（config 可覆盖）                    | `adapters/src/mcp/index.ts:111`                       |
| 设置页 ping 探活                 | 5s                                      | `adapters/src/mcp/index.ts:113`                       |
| auto 协议探测预算                | ≤5s 且 ≤连接预算一半；pin 用满连接预算  | `adapters/src/mcp/index.ts:114`、`:2421-2442`         |
| session 侧 OAuth 等待预算        | 15s（caller 预算，后台事务继续）        | `core/src/runtime/methods/mcp.ts:12`                  |
| OAuth 授权事务 TTL               | 300s                                    | `adapters/src/mcp/oauth-interactive.ts:38`            |
| OAuth 授权锁 tryAcquire          | 250ms 预算 / 25ms 重试                  | `adapters/src/mcp/oauth-lease.ts:18-19`               |
| OAuth refresh 锁等待             | 45s（覆盖两次网络请求）                 | `adapters/src/mcp/oauth-refresh.ts:35`                |
| follower 授权轮询                | 500ms                                   | `adapters/src/mcp/oauth-interactive.ts:39`            |
| 连接池 idle grace                | 30s                                     | `adapters/src/mcp/pool.ts:18`                         |
| mcp-status lane 空闲回收         | 5 分钟                                  | `docs/runtime-tools/mcp-status-list-control-plane.md` |
| span→request id 暂存上限         | 64 条                                   | `adapters/src/mcp/index.ts:121`                       |
| hook 默认超时 / 输出上限         | 60s / 32768 字节                        | `packages/shared/src/workspace-hook-config.ts:7-8`    |
| hook context / 预览上限          | 24000 / 4000 字符                       | `core/src/runtime/methods/hooks.ts:14-15`             |
| Stop hook 连续续跑上限           | 3 次                                    | `core/src/runtime/methods/hooks.ts:12`                |
| stderr 诊断上限                  | 4000 字符（日志）/ 512 字符（错误消息） | `adapters/src/mcp/index.ts:115-116`                   |
| 自定义命令正文 / 描述 / 扫描深度 | 100 KB / 1024 字符 / 12 层              | `adapters/src/commands/index.ts:23-25`                |
| 规划中 catalog cache             | LRU 32 / TTL 30 分钟 / 2 MiB+16 MiB     | `docs/mcp-async-tool-catalog-cache.md`（未实现）      |
