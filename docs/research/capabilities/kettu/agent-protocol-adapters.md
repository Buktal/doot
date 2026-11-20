# Kettu Agent 接入与协议适配

源码基线为 `f5fc36b7e820e79683c411b28f0f671fff3dd6a2`（2026-11-19）。Kettu 自身不实现任何 agent：每个内置 agent 经四种协议 driver 之一接入——45 家走 ACP（默认协议），Claude Code 走 claude-sdk（Claude Agent SDK 装入 agent host）、Codex 走 codex-app-server（用户自备 `codex app-server`）、DeepSeek Harness 走 dsh-sdk（`dsh --profile sdk`）。driver 的统一产物是 `AgentConnection`，会话、agent 与报表代码只依赖该契约（src/agent-host/connection.ts:1-3）。本文覆盖 driver 分派、契约面、48 个内置 agent 目录、ACP 公共层与厂商怪癖、CLI 发现与安装更新、签名兼容清单与登录流。宿主进程拓扑与崩溃接管归 host-architecture.md，审批流语义归 permissions-and-safety.md，会话生命周期（register/轮次/中断兜底）归 sessions-and-tasks.md。

## Driver 分派与四种协议

协议是 catalog 的静态字段：`AgentProtocol = 'acp' | 'claude-sdk' | 'codex-app-server' | 'dsh-sdk'`（src/agent-host/catalog.ts:119），def 未声明时 `protocolOf` 取 `'acp'`（src/agent-host/catalog.ts:250-252）。`driverOf` 按 def 的协议查 `DRIVERS` 表取 driver，测试可用 `DriverOverrides` 把某 agent 的协议或某协议的 driver 换成假实现（src/agent-host/drivers.ts:11-28）。

driver 分 process 型与 hosted 型（src/agent-host/driver.ts:1-4）：process 型由 launcher 统一 spawn 一个 agent 进程、driver 在其 stdio 上组帧，`connect(transport, context)` 直接产出连接；hosted 型在 agent host 进程内自行 spawn（如 Claude 每个会话一个 CLI 进程），经 `HostedSpawn` 把每个进程记入 agent 的进程树，随 agent 停止、重启、退出或崩溃一并终止（src/agent-host/driver.ts:69-95）。两者都可选声明 `reads`（agent 未启动即可直读的能力，如 limits/context）与 `restoreConfig`（不开 agent 即升级存储配置）（src/agent-host/driver.ts:28-56）。

| 协议                         | driver              | 型      | 接线                                                                     | 生产/含测试行数 |
| ---------------------------- | ------------------- | ------- | ------------------------------------------------------------------------ | --------------- |
| acp（45 家，默认）           | `ACP_DRIVER`        | process | 官方 SDK `@agentclientprotocol/sdk/unstable`，stdio + NDJSON             | 3528 / 6977     |
| claude-sdk（仅 Claude Code） | `CLAUDE_SDK_DRIVER` | hosted  | SDK 以 `library:true` 装入数据目录后动态 `import()`，每会话一个 CLI 进程 | 5979 / 10601    |
| codex-app-server（仅 Codex） | `CODEX_DRIVER`      | process | 用户自备 `codex app-server`，自有 JSON-RPC 2.0 NDJSON                    | 5416 / 7889     |
| dsh-sdk（仅 DeepSeek）       | `DSH_DRIVER`        | hosted  | host 内每会话 spawn `dsh --profile sdk`                                  | 2214 / 2806     |

transport 抽象有两态：`StdioTransport`（进程 stdio）与 `MessageTransport`（进程内流，测试与开发直连），process driver 对两者都能组帧（src/agent-host/driver.ts:12-26、src/agent-host/acp/connection.ts:117-152）。

## AgentConnection 契约面

`AgentConnection` 是 provider 侧完整契约（src/agent-host/connection.ts:406-540）：

- 生命周期：`closed` Promise 双向收尾；`initialize(appVersion)` 握手返回 `AgentInit.capabilities`（loadSession/listSessions/resumeSession/closeSession/deleteSession/forkSession/forkAtMessage/ownTitles/logout/steering/mcpHttp/mcpSse/mcpStdio/prompt 能力，src/agent-host/connection.ts:125-156）；`newSession/loadSession/resumeSession/forkSession/closeSession/deleteSession/listSessions/copySession?` 管会话（src/agent-host/connection.ts:432-451）。
- 路由：`register(sessionId, target)` 把该会话的更新路由到 host 提供的 `SessionTarget`，未注册会话的早到更新进 pending 缓冲（见下）；`unregister/reopen/rootOf` 管注销与子会话归属（src/agent-host/connection.ts:453-460）。
- 轮次：`prompt(sessionId, blocks)` 返回 Promise，resolve 出 `PromptResult{stopReason, tokens, models}`，轮次完成由该 Promise 判定；`collect` 对无线程的隐藏会话收集回复文本；`steer` 按能力返回 `'injected' | 'promptRequired'`；`cancel` 请求中断；可选 `stopTask/taskOutput/sideQuestion/injectHistory/setMode/setConfigOption`（src/agent-host/connection.ts:462-499）。
- 隐藏会话：`hiddenSessions/unpromptedSessions` 能力标志与 `removeHidden`（打开供 Kettu 自用、不留痕于 agent 历史的会话），`answerQuestion?` 直接以目录跑一次无痕问答（src/agent-host/connection.ts:502-525）。
- 直读与逃生口：可选 `readLimits`（plan 限额）、`readContext/readContextEstimates`（上下文占用）、`request<T>`（协议级任意请求，取只有该 harness 有的信息）（src/agent-host/connection.ts:527-539）。

反向接口 `SessionTarget` 由 host 提供，全部为 Kettu 类型：`apply(MapperOutput)` 落线程补丁、`requestPermission(request, signal)` 发审批并等用户答案、`send` 代发用户消息、`startMode/readAgentFile/readProjectFile` 供给审批整形与 plan 读取（src/agent-host/connection.ts:61-85）。prompt 的内容块是中性 `PromptBlock`（text/image/resource_link/resource），各协议自行转换（src/agent-host/connection.ts:262-291）；会话选项 `SessionOptions` 携带 MCP 服务器、skill 根、插件目录、project-mcp/hooks 门、memory 与 Kettu MCP service token（src/agent-host/connection.ts:315-360）。

## 48 个内置 agent 目录

目录在 `src/agent-host/agents/`：48 个 def 文件（合计约 880 行，一家一文件约 20 行）加一个测试用 `fake-agent.ts`。`buildCatalog` 按固定顺序列出 48 个内置声明，fake agent 仅在主进程传入路径时追加（src/agent-host/catalog.ts:307-361）。构成：45 个未声明 `protocol`（即 ACP），claude-code/codex/deepseek 三家各自声明 claude-sdk/codex-app-server/dsh-sdk（src/agent-host/agents/claude-code.ts:13、src/agent-host/agents/codex.ts:10、src/agent-host/agents/deepseek.ts:12）。

`AgentDefinition` 的契约字段（src/agent-host/catalog.ts:137-211）：id/name/registryId（ACP Registry 的 id）、launch（见下四种）、requiresNode（如 deepseek 要求 `>=24.9.0`）、requires（adapter 另行运行的程序，如 pi-acp 要求用户自装 `pi` 且 `>=0.81.0`，src/agent-host/agents/pi.ts:12）、install（安装提示与文档 URL）、installs（Kettu 代装路线，见安装节）、cli（用户自备 CLI 的发现规则，见 CLI 发现节）、configVariable（独立配置目录）、mcpConfig/mcpServersByName、modelNotes、以及一组逐 agent 语义开关：`signInWithCli`（pi）、`levelsAsModes`（pi）、`startupNote`（pi）、`reportsAccount`（codex）、`movedAccounts`（Gemini 个人账号被迁往 Antigravity 的拒答改写，src/agent-host/agents/gemini.ts:13-18）、`sharesSignIn`/`keySignIn`/`terminalSignIn`（Antigravity，src/agent-host/agents/antigravity.ts:31-37）、`mcpServersByName`（OpenCode，src/agent-host/agents/opencode.ts:11）。

`LaunchKind` 四种（src/agent-host/catalog.ts:86-116）：`package`（npm 包装入数据目录，`perSession` 经 session router 每会话一进程，`library` 不运行而是由 driver 装载，`fromVendor` 表示打包版本即最老可运行版本，`minimum`/`updates` 约束版本区间，`args` 开 ACP 模式，`env` 限定其变量）；`binary`（用户机器上的命令，`perSession` + `sessionFlag` 支持每会话一进程并按需附加标志）；`uvx`（`uvx <package>==<version>`，首次使用即装）；`node-script`（Electron 自带 Node 运行的脚本，仅测试 fake agent）。48 家中 23 个 package、23 个 binary、2 个 uvx（fast-agent、minion）；`perSession` 2 家：pi 与 Antigravity（src/agent-host/agents/pi.ts:9、src/agent-host/agents/antigravity.ts:15）。

`detectAgent` 是启动前的发现入口，按 launch.kind 分派（src/agent-host/catalog.ts:791-1113）：package 型先做版本选择与 CLI 门控（有 `cli` 的先找用户 CLI，缺/过旧则整个检测失败、什么都不装，src/agent-host/catalog.ts:813-829），再查 Node/npm 与 `requires` 程序及其版本；binary 型优先用户自备程序，PATH 无命中时回退 Kettu 的 release archive 安装（src/agent-host/catalog.ts:1033-1053）；uvx 型用 uv 已缓存的版本或上次运行的版本；`userProgramFound` 判定用户自备程序是否存在（Kettu 自装目录之外的命令，src/agent-host/catalog.ts:517-529）。

## ACP 公共层

连接从 SDK 的 `unstable` 入口导入（src/agent-host/acp/connection.ts:1-9）：stable schema 缺 `subagent_update` 与 `session_message`，且 unstable client 对每条 `session/update` 做入站 schema 校验；仅允许三项 unstable 特性——subagents、prompt 响应的 `usage`、带 fork point 的 `session/fork`，其余不宣告不调用。

握手（src/agent-host/acp/connection.ts:728-786）：上报 `CLIENT_CAPABILITIES`（fs 读写全 false、terminal false、auth.terminal true、subagents、仅 URL elicitation、`_meta` 宣告 `terminal-auth` 与 `browser-auth-delegated`，src/agent-host/acp/connection.ts:174-185）；要求 `protocolVersion === 1` 否则报错（src/agent-host/acp/connection.ts:740-744）；把 `agentCapabilities` 折算为 Kettu 能力集，其中 `steering` 读响应 `_meta` 的 `_session/steering` 扩展标志（src/agent-host/acp/connection.ts:762-765），`mcpStdio` 恒 true，`mcpHttp` 允许未声明的 antigravity ≥1.5.9 例外（src/agent-host/acp/connection.ts:223-231、766-770）。

pending 缓冲与数值上界（当前复核值）：agent 在 `session/new` 应答后立即发送的早到更新，暂存于待注册缓冲（src/agent-host/acp/connection.ts:268-277）——上限 32 会话（`PENDING_SESSIONS`）、每会话 2000 条（`PENDING_UPDATES`）、TTL 60 秒（`PENDING_TTL_MS`）。超限策略：register 时重放并清空（src/agent-host/acp/connection.ts:636-649）；每条新更新触发一次 TTL 扫描，过期会话整批丢弃并记 `ignored`（src/agent-host/acp/connection.ts:582-588）；第 33 个未知会话的更新直接丢弃（src/agent-host/acp/connection.ts:591-594）；单会话满 2000 条后新更新不再入队（src/agent-host/acp/connection.ts:598）。Kettu 主动关闭的会话进 `unregistered` 集合，迟到更新直接丢弃而非缓存（src/agent-host/acp/connection.ts:578-580），集合上限 256（`CLOSED_SESSIONS`）；OpenCode 的子会话映射表上限 1000（`CHILD_SESSIONS`，src/agent-host/acp/connection.ts:273-275）。同构缓冲在 claude（32/2000/60s，src/agent-host/claude/connection.ts:129-131）与 codex（32/2000/60s，src/agent-host/codex/connection.ts:134-139）各自实现；dsh 仅缓冲 2000 条事件（src/agent-host/dsh/connection.ts:64）。会话侧轮次中断的 10 秒兜底（`cancelFallbackMs`，src/agent-host/sessions.ts:349、8362）与线程 checkpoint 的 5 秒周期（src/agent-host/sessions.ts:350）归 sessions-and-tasks.md 与 data-and-usage.md。

隐藏会话的删除方式按 agent 收敛为查表（src/agent-host/acp/hidden-sessions.ts:15-31）：`delete`（opencode/pi/junie）、`delete-again`（claude-agent-acp 需延时重删）、`close`、`close-unprompted`（antigravity：打开过就删不净，只允许开而不问）；查表未列的 agent 一律不开隐藏会话——没有跨请求的回退，因为选错请求会在 agent 历史留痕（src/agent-host/acp/hidden-sessions.ts:46-60）。`session/fork` 的 fork point ACP 请求本身带不了，放进 `_meta.jetbrains.air.fork`（消息 id + 文本 sha256 + 出现序号），目前仅 fake-agent 响应（src/agent-host/acp/fork-point.ts:1-33）。会话自命名能力同样按 agent 名+版本查表：`sent`（fake-agent、agy）或 `listed`（OpenCode 2.0.32），未知则由 Kettu 代写（src/agent-host/acp/own-titles.ts:11-30）。

认证与请求面：auth method 的元数据形态归一（terminal/env_var/agent 三型，含 `_meta["terminal-auth"]` 的独立命令，src/agent-host/acp/connection.ts:233-266）；`steer` 走 `_session/steering` 请求并以 `idleBehavior: promptRequired` 约定空闲行为（src/agent-host/acp/connection.ts:1150-1168）；`cancel` 是 `session/cancel` 通知（src/agent-host/acp/connection.ts:1170-1172）；Kettu MCP service 与 model scope 文件经 `session/new` 的 `_meta`（`sh.kettu/mcp`、`sh.kettu/model-scope`）交给 session router 注入进程环境（src/agent-host/connection.ts:362-372、src/agent-host/acp/connection.ts:788-808）。SDK 不认识的 `session/update` 变体在读入流上被静默拦截并记 `ignored`，避免 unstable schema 校验对未知变体报错（src/agent-host/acp/connection.ts:504-537、1498-1505）。

## 厂商怪癖适配

怪癖全部收敛在 `acp/` 的独立模块里，用 `initialize` 上报的 agent 名+版本门控，注释标注所读版本：

- MCP 工具命名表（src/agent-host/acp/kettu-calls.ts:25-32）：`claude`（标题即 `mcp__<server>__<tool>`；fake-agent 0.1.0、pi-acp 0.0.34）、`agy`（工具名在调用旁的私有字段 `mcp_<server>_<tool>`；Antigravity ACP Server 1.5.9）、`code`（OpenCode 2.0.32 经 Code Mode 从 `execute` 调 MCP，命名 `tools.<server>.<tool>`，结果元数据列 `metadata.toolCalls`）。Kettu 自有工具的调用按表去行，计划/草稿/记忆写满类调用不显示行。
- pi 的 select 问题卡（src/agent-host/acp/select-question.ts:1-52）：pi 扩展的选择 UI 伪装成 permission request（options 全为 `allow_once` 且与 `rawInput.choices` 一一对应）；识别后剥掉编号与破折号、重整为问题卡片，否则按普通审批渲染。
- OpenCode Code Mode 错误语义（src/agent-host/acp/code-mode.ts:1-8）：抛异常的脚本以 `completed` 状态结束、`metadata.error` 置位，整形改判为 `failed`。
- Antigravity（agy）专用模块组：`agy-access.ts`（Full access 经 per-session 进程标志 `--dangerously-skip-permissions`，切换需重启会话进程，轮次中先挂起、轮次结束执行，失败回滚并落通知）、`agy-plan.ts`（Plan mode 的计划写在其文件里，轮次结束读文件成条目并发起审批卡）、`agy-compact.ts`（未声明的自动压缩补分隔条目）、`agy-prompt.ts`（新会话经 `_meta` 附加 system prompt）、`agy-tools.ts`（MCP 工具调用整形与免审名单）。接线在连接内以 `this.agy` 分支散布（src/agent-host/acp/connection.ts:79-101、420-434、544-546、1278-1402、1449-1460）。
- 登录交接（src/agent-host/acp/sign-in.ts:1-46）：Mistral Vibe 的 `browser-auth-delegated`（3.0.1，`authenticate` 分 `start`/`complete` 两步，页面 URL 在 `_meta`）与 Factory Droid 式的 URL elicitation（绑定 `authenticate` 请求的 JSON-RPC id）；页面只在发起登录的那台客户端打开（src/agent-host/acp/connection.ts:453-468、1404-1434）。
- 其他：`movedAccounts` 拒答改写（Gemini → Antigravity，src/agent-host/agents/gemini.ts:14-19、src/agent-host/acp/connection.ts:706-720）；账号状态双通道 `auth/status_update` 与 `_auth/status_update`（src/agent-host/acp/connection.ts:471-491）；antigravity 的 HTTP MCP 未声明即用（src/agent-host/acp/connection.ts:223-231）。

## claude-sdk：Claude Agent SDK 装载

SDK 不是依赖：其许可不允许随应用分发，Kettu 在首次使用时装入数据目录再从那里加载（src/agent-host/claude/sdk.ts:1-3、src/agent-host/agents/claude-code.ts:5-13）。`loadClaudeSdk` 动态 `import()` 入口并核对十项导出函数齐全，缺失即报错（src/agent-host/claude/sdk.ts:510-533）。def 声明 `library:true` + `fromVendor:true` + `updates:'~0.3.314'`——0.x 小版本可能改接口，更新锁在映射所写的小版本内；registryId 挂 `claude-acp`（该 harness 在 Registry 以 ACP 适配器 listings），SDK 自身版本不来自 Registry（src/agent-host/agents/claude-code.ts:12、14-19）。

连接是每会话一个 SDK query（streaming input）即一个 Claude Code 进程，进程经 `spawnClaudeCodeProcess` 由 host 的 `HostedSpawn` 启动以入进程树（src/agent-host/claude/connection.ts:1-3、976-979）。CLI 解析优先级：detection 传入的 `spec.cli` → `CLAUDE_CODE_EXECUTABLE` 变量 → SDK 平台包自带的 `claude` 二进制（linux 分 glibc/musl，src/agent-host/claude/connection.ts:541、430-455）；运行中 CLI 可被替换，每次开新进程都经 `currentCli` 重新确认（src/agent-host/claude/connection.ts:640-649）。能力静态全开（load/resume/fork/forkAtMessage/steering/mcp 全传输/ownTitles sent，src/agent-host/claude/connection.ts:563-581）；`steer` 是进程内注入（无 turn 即 `promptRequired`，src/agent-host/claude/connection.ts:1729-1737）；`cancel` 调 `query.interrupt()`（src/agent-host/claude/connection.ts:1739-1750）；`driver.reads` 声明 limits/context 直读（src/agent-host/claude/driver.ts:13）。秘密 MCP 服务器不上 SDK 命令行（其他用户可读），改经控制通道在 query 启动后下发（src/agent-host/claude/connection.ts:949-951）。`restoreConfig` 在不开 agent 的情况下升级存储选项（src/agent-host/claude/driver.ts:14）。

## codex-app-server：自有 JSON-RPC 协议

协议类型以 Codex 0.166.0 为准，镜像自 `codex app-server generate-ts` 的输出，文件头注明来源，只类型化 Kettu 读写的小子集以便新版加字段不破（src/agent-host/codex/protocol.ts:1-6）。wire 是 JSON-RPC 2.0 每行一条，Codex 发的消息缺 `jsonrpc` 字段也接受；组帧复用 ACP SDK 的 `ndJsonStream`（src/agent-host/codex/rpc.ts:1-4）。CLI 兼容锚点即 `CODEX_CLI.oldest = '0.166.0'`——「app-server 协议映射所写的版本」（src/agent-host/installed-cli.ts:151-152）。

一个 app-server 进程服务全部 Codex 会话，Kettu 会话即一条 Codex thread（按其自身 id），会话设置不落 app-server、随每轮下发（src/agent-host/codex/connection.ts:1-3）。`initialize` 宣告 `experimentalApi: true` 并 opt-out `turn/moderationMetadata` 通知（src/agent-host/codex/connection.ts:512-520）；版本从应答 `userAgent` 解析（src/agent-host/codex/connection.ts:532-533）。能力：forkAtMessage true、ownTitles null（app-server 不自命名，Codex 自家客户端才写标题）、mcpSse false（只有 streamable HTTP 与 stdio，src/agent-host/codex/connection.ts:538-555）。轮次面：`prompt` 走 `turn/start` 并等 turn 结束（src/agent-host/codex/connection.ts:1450-1496）；`steer` 走 `turn/steer` 且带 `expectedTurnId`，无运行中轮次返回 `promptRequired`（src/agent-host/codex/connection.ts:1532-1558）；`cancel` 走 `turn/interrupt`，turn id 未回填则先记取消标记（src/agent-host/codex/connection.ts:1560-1585）；历史注入走 `thread/inject_items`，旧版无此方法返回 false 由 host 随 prompt 发送（src/agent-host/codex/connection.ts:1516-1529）。`driver.reads` 声明 limits/contextEstimates（src/agent-host/codex/driver.ts:9）。登录全部是终端型（`codex login` 三式与 `codex logout`，src/agent-host/codex/connection.ts:561-601）；开新会话前 `requireSignIn` 在 `requiresOpenaiAuth` 且无账号时抛 `auth_required`（src/agent-host/codex/connection.ts:619-634）。

## dsh-sdk：DeepSeek Harness SDK

wire 无版本协商且随版本变更，因此 Kettu 从 npm 装 `@deepseek-ai/dsh` 并把更新锁在 `~0.2.2-rc.2`（映射所写的小版本），要求 Node `>=24.9.0`（src/agent-host/agents/deepseek.ts:1-20）。host 内每会话 spawn 一个 `dsh --profile sdk` 进程（src/agent-host/dsh/driver.ts:1-3）。wire 不能停轮次也不能关会话、模型在 `initialize` 定死：Stop 和换模型都结束该会话进程，下一条 prompt 起一个新进程 resume 该会话（src/agent-host/dsh/connection.ts:1-4）。RPC 复用 codex 的 `RpcPeer`（src/agent-host/dsh/connection.ts:28）；数值锚点：pending 2000 条事件、`initialize` 超时 60 秒、关停等待 5 秒（src/agent-host/dsh/connection.ts:64-66）。认证错误码归一为 `auth_required`（AUTH/UNAUTHORIZED/ACCOUNT_SIGN_IN_REQUIRED/MISSING_CREDENTIAL，src/agent-host/dsh/connection.ts:68-73）。MCP 服务器经 `--patch` 挂载文件随进程生灭（src/agent-host/dsh/connection.ts:92-93）。

## CLI 发现与版本兼容

「用户自备 CLI 是唯一运行的」是 codex/claude/agy/opencode 四家的共同约束，发现规则集中在 `installed-cli.ts`（src/agent-host/installed-cli.ts:1-3）。`AdapterCli` 契约：`command`（PATH 上的命令）、`variable`（环境变量直接指定程序）、`installedAt`（vendor 安装器落点，PATH 未命中时补查——安装脚本只把目录写进 shell profile，新开 shell 才可见）、`pinsVersion`（SDK 是否定死 CLI 版本）、`resolve`（Windows `.cmd`/`.bat` shim 解析到真实可执行文件）、`minimum`（从 SDK 安装目录读出其所需 CLI 最老版本）、`oldest`（自行运行 CLI 的映射兼容下限）（src/agent-host/installed-cli.ts:50-74）。

四家清单：`CLAUDE_CLI`（`claude`，`CLAUDE_CODE_EXECUTABLE`，pinsVersion true，minimum 读 SDK 包 `package.json` 的 `claudeCodeVersion`，Windows 必须是 `.exe` 因为 SDK 以子进程方式拉起，src/agent-host/installed-cli.ts:130-145）；`CODEX_CLI`（`codex`，`CODEX_PATH`，oldest 0.166.0，npm shim 解析到平台二进制直接跑，src/agent-host/installed-cli.ts:147-168）；`AGY_CLI`（`agy`，oldest 1.5.9，落点 `~/.local/bin` 与 `%LOCALAPPDATA%\agy\bin`，src/agent-host/installed-cli.ts:172-189）；`OPENCODE_CLI`（`opencode`，oldest 2.0.32，src/agent-host/installed-cli.ts:194-205）。发现顺序：环境变量命名（视为用户的选择、不设版本下限）→ PATH → `installedAt` 落点（src/agent-host/installed-cli.ts:307-332）；版本经 `<program> --version` 探测，按文件 size+mtime 缓存（CLI 自更新后自动重问），超时 10 秒，超时/启动失败/信号这类瞬态失败重试一次后保留结论，避免挂死程序反复消耗探测（src/agent-host/installed-cli.ts:217-280）。`checkCli` 把低于下限的 CLI 判 `too-old`（src/agent-host/installed-cli.ts:338-344）。SDK 型 agent（claude）的 CLI 门控前置：CLI 缺失或过旧则不装任何东西（src/agent-host/catalog.ts:813-829）；`installForCli` 再按 CLI 版本从已装 SDK 版本中挑可用的（src/agent-host/catalog.ts:693-720）。

## 安装与更新机制

版本来源三级（src/agent-host/harness-versions.ts:1-6）：Kettu 签名清单的推荐版本 → ACP Registry 的 listing → 随应用打包的版本；候选按 `usable`（清单未标 broken 且在 supported 区间）过滤（src/agent-host/harness-versions.ts:254-269）。某 harness 是否跟随 Registry 由 `followsRegistry` 判定：npm/uvx 包与 archive 皆跟随，`fromVendor` 的除外（src/agent-host/registry.ts:47-53）。Registry 地址 `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`，响应上限 4 MiB，版本号必须是三分段稳定版（进入目录名与 uvx 命令行，别的一律不收），archive 下载须 https 且带 SHA-256（src/agent-host/registry.ts:11-27、95-165、227-266）。

安装路线按 launch.kind：package 型由 `adapter-install.ts` 以固定参数（`--ignore-scripts` 等）装进数据目录、一版本一目录，启动时 `node <entry>` 无注册表往返；`--omit=optional` 省掉 SDK 自带的 CLI 平台包（src/agent-host/adapter-install.ts:1-29）。binary 型由 `binary-install.ts` 按 vendor 路线代装——Homebrew、安装脚本（脚本 URL、shell、参数、落点全部来自 catalog，无一字用户输入，`npm.cmd` 亦经 cmd.exe 规则处理）、WinGet、全局 npm，以及 Registry 列出的 release archive；更新按原路线执行，脚本装的可走 `selfUpdate`（如 `claude update`）（src/agent-host/binary-install.ts:1-60）。archive 路线先下进 `.partial-` 目录、校验 SHA-256、解出 Registry 指名的程序、最后写 `installed.json` 记录，版本目录要么完整要么不存在（src/agent-host/archive-install.ts:1-5）。

运行哪个已装版本由 `orderInstalls` 定：`wanted` → 上次运行的 `ran` → 最新，标 `failed` 的版本不再运行；`fromVendor` 型带 `floor`（打包版本为地板，只跑地板及以上，地板下最新一份作兜底）（src/agent-host/harness-versions.ts:272-326）。新版本稳定运行后清理更早的安装、保留最近一份旧版本作回退（src/agent-host/harness-versions.ts:333-344）。

## 签名兼容清单

`harness-manifest.ts` 是 Kettu 下载服务签名的 harness 兼容清单：每 harness 一组规则，按 Kettu 版本区间匹配，只存版本、区间与哈希（src/agent-host/harness-manifest.ts:1-5）。地址 `https://download.kettu.sh/harnesses.json`，信封为 `{payload, signature}` 的 base64url，Ed25519 验签接受当前与 next 两把钥匙（换钥不弃旧客户端），`sequence` 单调拒绝回滚，payload 上限 128 KiB（src/agent-host/harness-manifest.ts:14-53、118-153）。单条规则（src/agent-host/harness-manifest.ts:26-35）：`kettu`（适配的 Kettu 版本区间）、`supported`（可用版本区间）、`recommended`（推荐版本）、`broken`（不可用版本与区间）、`sha256`（按 `<platform>-<arch>` 键，与 ACP Registry 的 archive 键一致）。规则匹配 `ruleFor` 取第一条命中的；`isBroken` 命中的安装只在恰为 `wanted` 时运行（src/agent-host/harness-manifest.ts:172-191、src/agent-host/harness-versions.ts:282-288）。

## 登录流程

登录方法来自 `initialize` 的 `authMethods`，归一为三型（src/agent-host/connection.ts:103-113）：`agent`（连接内 `authenticate(methodId, client)` 完成，`SignInClient.openLink` 在发起请求的客户端打开页面并携带取消信号）、`terminal`（host 代跑命令，用户在终端完成）、`env`（提示用户去设置里配键）。`agents.ts` 的 `authenticate` 入口拒答 env 型（指路设置）与 terminal 型（指路命令行）；配对设备只允许发起页面交接型登录（`pageSignIns`），避免在无人值守的电脑上开浏览器（src/agent-host/agents.ts:4353-4397）；新的登录中止进行中的登录，`cancelSignIn` 以 AbortSignal 收尾（src/agent-host/agents.ts:4373-4402）。

各家路径：ACP agent 走 `authenticate` 请求，页面交接型分 `start`/`complete` 两步（Mistral Vibe）或经 URL elicitation 绑定请求 id（Factory Droid 式），认证状态经 `auth/status_update`/`_auth/status_update` 推送、`auth/status` 可拉取（src/agent-host/acp/connection.ts:471-491、1404-1447）；`keySignIn` 型先由 host 设好键再调 `authenticate` 切换（agy 的 `gemini-api-key`，src/agent-host/agents/antigravity.ts:31-33、src/agent-host/agents.ts:4502-4527）。Claude 全部 terminal 型：本地双法（`claude auth login --claudeai` / `--console`），SSH 等无浏览器环境退化为单一「跑 `claude` 后 `/login`」；`logout` 代跑 `claude auth logout`（src/agent-host/claude/connection.ts:582-625）。Codex 同为 terminal 型三法（chat-gpt / device-code / api-key）与 `codex logout`（src/agent-host/codex/connection.ts:561-601）。登录失败的会话连接标记 `stale`、下次操作前静默重开（src/agent-host/claude/connection.ts:1516-1544）。
