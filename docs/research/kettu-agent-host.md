# Kettu Agent Host 架构

源码基线为 `63a7d8d14d4cdc86e07f10452ae67e813a2512aa`。Kettu 提供操作 Agent 的 Electron 桌面界面。48 个内置 Agent 声明中，Claude Code、Codex 和 DeepSeek Harness 分别选用 Claude Agent SDK、`codex app-server` 和 `dsh --profile sdk`。其余 45 个共用 ACP（Agent Client Protocol）驱动。 [产品定位][agents-md] · [协议分派][drivers] · [Agent 清单][catalog]

## Driver 抽象与连接契约

Agent host 是独立于 UI 的进程（Electron utility process，或 CLI 守护形态下 fork 的 node 进程），内部再以 worker_threads 承载线程存储与用量统计。Driver 按 agent 进程的所在位置分两种：process 型由 host 统一 spawn 一个进程、driver 在其 stdio 上组帧；hosted 型在 host 进程内自行 spawn（如 Claude 每个会话一个 CLI），经 `HostedSpawn` 记入 agent 进程树，随 agent 的停止、重启或崩溃一并终止。两种 driver 都可选声明 `reads`（无需启动 agent 即可提供的直读能力）与 `restoreConfig`（不开 agent 升级存储配置）。 [进程拓扑][host-entry] · [driver 契约][driver]

Driver 的产物是 `AgentConnection`，即 provider 侧的完整契约：`initialize` 握手返回 `AgentInit.capabilities`（loadSession/resumeSession/forkSession/steering/mcp 等能力协商）；`newSession/loadSession/resumeSession/forkSession` 管理会话；`prompt(sessionId, blocks)` 返回 Promise，resolve 出 `PromptResult{stopReason, tokens, models}`——轮次完成由该 Promise 判定，流式内容另经 `SessionTarget.apply` 投递；`steer` 按能力返回 `'injected' | 'promptRequired'`；`cancel` 请求中断。反向接口 `SessionTarget` 由 host 提供：`apply(MapperOutput)` 落补丁、`requestPermission(request, signal)` 发审批。所有协议的 driver 都把各自事件映射为同一套 `MapperOutput{patches, effects}`，patch 是对线程的四类原语操作（entry.add/update/appendText、session.update）。 [连接契约][connection] · [能力协商][agent-init] · [mapper 输出][session-updates]

| 协议                         | driver 型 | 接线方式                                                                                     | 规模（生产/含测试） |
| ---------------------------- | --------- | -------------------------------------------------------------------------------------------- | ------------------- |
| acp（默认，45 家）           | process   | 官方 SDK `@agentclientprotocol/sdk/unstable`，stdio + NDJSON                                 | 3528 / 6977 行      |
| claude-sdk（仅 Claude）      | hosted    | Claude Agent SDK 以 `library:true` 装入数据目录后动态 `import()`，每会话一进程               | 5917 / 10459 行     |
| codex-app-server（仅 Codex） | process   | 用户自备 `codex app-server`，自有 JSON-RPC 2.0 NDJSON（复用 ACP SDK 的 `ndJsonStream` 组帧） | 5321 / 7638 行      |
| dsh-sdk（仅 DeepSeek）       | hosted    | host 内每会话 spawn `dsh --profile sdk`                                                      | 2214 / 2806 行      |

## 会话生命周期

会话以 agent 原生 id 为键（`acpSessionId`），与 Kettu 自身会话 id 分离，映射存入线程记录；`connection.register(sessionId, target)` 把更新路由到宿主会话，未注册会话的早到更新进 pending 缓冲（上限 32 会话 / 2000 条 / 60s TTL），register 时重放。发消息即 `await connection.prompt(...)`，resolve 后 `endTurn(stopReason, tokens, models)`；agent 自发轮次走 `agentTurn` effect。中断请求 `session/cancel` 后，host 等 10 秒（`cancelFallbackMs`）未确认则结束轮次、发警告通知，并把该轮存为 `unansweredCancel` 以便 agent 事后补报用量——连接保留不回收。审批走 `session/request_permission`：未知会话一律回 `cancelled`（"Never approve without the user"），host 先把工具条目落线程再挂 `PendingRequest`（带 AbortSignal），轮次结束或撤回时 abort；多问与 MCP 表单（elicitation）复用同一请求通道。 [原生 id 绑定][sessions-new] · [pending 缓冲][acp-pending] · [中断兜底][cancel-fallback] · [审批流程][permission]

恢复路径按能力分派：有 `loadSession` 则重放历史（thread 整段替换写入），否则 `resumeSession` 只绑定不重放；跨 agent 移交（takeover）清空原生 id 重开。崩溃存活记录 `PreparedRecord{agentId, acpSessionId, cwd}` 持久化到 `state/prepared-sessions.json`，新 host 启动时接管前任遗留。 [恢复分派][reconnect] · [崩溃接管][prepared]

## ACP 层与厂商适配

ACP 层从 SDK 的 unstable 入口导入，原因写在文件头：stable schema 缺 `subagent_update` 与 `session_message`，且 unstable client 会对每条 `session/update` 做 schema 校验；只允许使用 subagents、prompt 响应的 usage、带 fork point 的 `session/fork` 三项 unstable 特性。握手时上报 `CLIENT_CAPABILITIES`（elicitation.url、subagents 等），要求 `protocolVersion === 1`，把 `agentCapabilities` 折算为 Kettu 能力集。 [unstable 入口][acp-unstable] · [握手][acp-init]

接入一家新 ACP agent 通常只需一个 def 文件（约 20 行）：声明 npm 包或二进制命令与 `--acp` 参数即可，例如 Gemini 全部接入为 `@google/gemini-cli --acp`；怪癖多的 agent（Antigravity）另加 per-session、sessionFlag 等标志。版本来源走 ACP 官方 Registry CDN。厂商怪癖全部收敛在 acp/ 目录的独立模块里，用 agent 的 name+version 门控：pi-acp 的 select UI 伪装成 permission request（options 全是 `allow_once` 且与 `rawInput.choices` 一一对应），识别后重整为问题卡片；Antigravity 的命令输出整形、OpenCode 的 Code Mode 错误语义、各家 MCP 工具命名差异（`mcp__s__t` vs `mcp_s_t`）各有适配表，注释标注所读版本。 [def 文件][gemini-def] · [Registry][registry] · [select 识别][select-question] · [命名表][kettu-calls]

## 线程持久化

单一 SQLite（`state/threads.db`，WAL + NORMAL + foreign_keys），`node:sqlite` 是同步 API，故所有查询移入 worker_threads：一个 writer（全部写与全量 load）+ 一个 reader（分页读），同会话的读等在途写完成。条目表按 `(session_id, pos)` 主键，追加写、流式 chunk 原位 UPDATE、replay 后整段替换，非纯事件溯源。live 线程与磁盘经 checkpoint 解耦：默认 5 秒落一次增量，写失败按 `checkpointMs × 2^失败数` 指数退避，同一错误只通知一次；关机强制 final checkpoint 并 `wal_checkpoint(TRUNCATE)`。库损坏（SQLITE_CORRUPT/NOTADB）时把 db/wal/shm rename 成 `*.corrupt-<时间戳>` 后从空库重来。无应用级锁文件，靠每数据目录单宿主进程（单实例锁 / control socket 占用）保证单写者。下发为 16ms 合并的 `PatchBatch{sessionId, seq, from?, patches}`，seq 单调递增、快照带 `from` 对齐游标。 [双 worker][db-head] · [checkpoint][checkpoint] · [损坏恢复][corrupt] · [补丁批次][patch-batch]

## 测试装置

三层 fake：`fake-claude-sdk.ts` 实现 SDK 接口（可替换 script 的 FakeQuery + 记录调用）；`fake-app-server.ts` 在进程内用两条 TransformStream 组成 JSON-RPC peer，按 handler 应答并可主动发通知；`tools/fake-agent/` 是进程外真实 ACP 协议假 agent，40+ 剧本（permission、parallel-permissions、cancel、long-turn、crash、auth-required、subagent、plan、compact 等），可注入 `crash(code)`。`harness.ts` 的 `startTestHost` 在临时目录起完整 AgentHost（进程内 launcher、线程服务跑在测试线程里经 structuredClone 模拟真实 worker），`TestPort` 模拟渲染端，按 seq 严格递增断言补丁（有 gap 即失败），提供 `until/untilStatus/untilEntry` 条件等待。ACP driver 的 transport 抽象（stdio / messages）让测试在进程内以 TransformStream 直连 SDK 双端。 [fake SDK][fake-sdk] · [fake app-server][fake-app-server] · [harness][harness] · [seq 断言][test-port]

## 对 Doot 的启示

- Doot 的 provider 范围已定为：现有四家（Claude、Codex、OpenCode、Pi）加 DeepSeek DSH 与 ZCode CLI，小厂 agent 不接。此范围内大厂 agent 多数只有 ACP 一个通道（Gemini、Antigravity、Copilot、CodeBuddy、Qwen、Qoder、Grok、Kimi、MiniMax、Bob、Mistral Vibe），Doot 若决定接入其中任何一家，ACP 客户端都是比手写协议便宜的路径；对照 t3code 为四家 agent 手写约 39k 行适配的反例。ACP 同样驱动用户自备的 CLI，与 Doot ADR-0001 一致。注意 ACP 不等于零成本：Antigravity 在 Kettu 需要 perSession 标志加五个适配模块（agy-*）。
- DSH 的接线事实：npm 包 `@deepseek-ai/dsh`，`dsh --profile sdk` 每会话一进程，wire 无版本协商且随版本变更，Kettu 用 `~0.2.2-rc.2` 锁 minor 升级、要求 Node ≥ 24.9；Rust 侧参照实现为其 `src/agent-host/dsh/`。协议不稳定意味着 Doot 的 DSH adapter 也需要锁版本策略。
- ZCode CLI 的接线事实：开源 zai-org/ZCode（Apache-2.0，快照式发布），monorepo 内 `packages/client` 为官方 Agent 客户端 SDK，`packages/server` 提供 HTTP/WebSocket 服务（authToken 认证），CLI 文档声明支持非交互调用，无 ACP 支持。其 RPC 属内部契约且公开仓库为定期快照，稳定性弱于厂商 SDK；对 Doot 而言 claude-bridge 的桥接模式（Node 桥接进程消费厂商 SDK，Rust 侧维持稳定的 ProviderCommand/ProviderEvent wire）是同构的低风险路径。
- 能力协商发生在连接握手（`initialize` 返回 capabilities），不是静态声明；Doot 延后的 capabilities 真实化以此为目标形状。
- 轮次完成用 `prompt()` Promise 判定、中断兜底 10 秒后只结束轮次不回收连接（保留补报用量通道）；Doot 的 15 秒 watchdog 连接一并回收，做用量统计前无需对齐。
- Doot 的 `protocol_round_trip` 缺少 crash 中断轮次、审批等待中进程退出、坏帧三类场景，Kettu 的 fake-agent 剧本目录是现成参照。
- Kettu 的 worker_threads 与独立 agent-host 进程是 Node/Electron 约束（同步 SQLite、utility process 隔离）；Doot 的 runtime 在 Tauri 进程内是 Rust 下的合理选择，但 store 在 async 路径上同步调用 rusqlite 是同类问题的轻量版本，事件量上来后需挪入 `spawn_blocking`。
- 损坏恢复（rename `*.corrupt-<ts>` 重开空库）与写失败退避是 Doot 存储层暂缺的健壮性模式。

[agents-md]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/AGENTS.md#L9
[drivers]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/drivers.ts#L11-L28
[catalog]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/catalog.ts#L307-L361
[host-entry]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/index.ts#L30-L44
[driver]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/driver.ts#L50-L91
[connection]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/connection.ts#L405-L538
[agent-init]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/connection.ts#L124-L164
[session-updates]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/session-updates.ts#L68-L124
[sessions-new]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/sessions.ts#L4562-L4620
[acp-pending]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/acp/connection.ts#L562-L649
[cancel-fallback]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/sessions.ts#L8239-L8297
[permission]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/sessions.ts#L8776-L8900
[reconnect]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/sessions.ts#L5218-L5300
[prepared]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/prepared.ts#L13-L89
[acp-unstable]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/acp/connection.ts#L1-L9
[acp-init]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/acp/connection.ts#L728-L786
[gemini-def]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/agents/gemini.ts#L1-L19
[registry]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/registry.ts#L1-L30
[select-question]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/acp/select-question.ts#L1-L52
[kettu-calls]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/acp/kettu-calls.ts#L26-L35
[db-head]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/threads/db.ts#L1-L12
[checkpoint]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/sessions.ts#L2522-L2631
[corrupt]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/threads/db.ts#L722-L756
[patch-batch]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/shared/thread.ts#L915-L937
[fake-sdk]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/testing/fake-claude-sdk.ts#L47-L232
[fake-app-server]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/testing/fake-app-server.ts#L100-L259
[harness]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/testing/harness.ts#L325-L455
[test-port]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/testing/harness.ts#L147-L276
