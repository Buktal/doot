# Agent 会话运行时

ZCode 的 Agent 会话运行时内核是 `apps/zcode-cli/packages/core/src/runtime/` 下的 `AgentRuntime`：单会话单实例，装配模型、工具、上下文、事件账本与输入队列，驱动 turn 状态机与 model/tool loop，并负责 compact/memory、steering、fork/rewind/checkpoint、冷恢复与 goal 续跑。`AgentRuntime` 类本体只保留状态字段、构造器、生命周期方法与公开 API 类型，全部业务方法由 `installAgentRuntimeMethods` 在原型上安装（apps/zcode-cli/packages/core/src/runtime/agent-runtime.ts:159,902）；这是 `docs/design/v2/runtime-refactor.md` 明确的拆分契约——runtime 内部按 context/model/turn/tools/compact/rewind/persistence/background 拆为独立模块，模块间只经 `AgentRuntimeInternal` 内部契约调度（apps/zcode-cli/docs/design/v2/runtime-refactor.md:8-13,25）。基线：ZCode commit `fec975905a2abd4c07e35c40d51fa097a2258ec9`（2026-11-13，v3.18.2 sync），引用路径相对 ZCode 仓库根。权限决策归 permission-mode-approval.md；工具与子代理执行归 tools-subagents-workflow.md（本文只写 loop 编排）；会话持久化的存储层归 config-storage-telemetry.md。

## AgentRuntime 装配与职责边界

构造器注入 `AgentRuntimeDeps`（模型工厂、event store、session store、各能力 port），并建立进程内状态：

- 会话事实：`sessionId`、`turnNumber`（出生为 0）、`messageHistory`（provider 可见历史）、`readFileState`、`branchGeneration`（rewind 分支纪元，出生 0）（apps/zcode-cli/packages/core/src/runtime/agent-runtime.ts:168-169,241,359-360）。
- 基础设施：`PermissionService`/`permissionBroker`、`ToolScheduler`（并发上界来自 `config.toolConcurrency.maxConcurrency`）、`EventReducer`、`eventStore`、`sessionStore`、logger、`runtimeCommandQueue`（apps/zcode-cli/packages/core/src/runtime/agent-runtime.ts:325-334,362）。
- 队列与抢占态：`activeTurn`（当前可 steer 的轮）、`activeTurnStartReservation`（turn 起跑预约）、`pendingInputReservations`/`pendingInputEditLocks`（排队输入的预约与编辑锁）、`queueAutoDrain`/`queueExternalDrainActive`（队列自动消费授权位与外层 FIFO 恢复窗口）、`foregroundPromotionLease`（`sendQueuedNow` 的调度权）；注释明确这些只活在当前 CLI 进程（apps/zcode-cli/packages/core/src/runtime/agent-runtime.ts:270-284）。
- 上下文与记忆：`contextBuilder`/`contextInitialized`/`latestContextBuildResult`、`memoryRecallState`、`memoryExtractionScheduler`、`totalTokensBudget`、`autoCompactConsecutiveFailures`（apps/zcode-cli/packages/core/src/runtime/agent-runtime.ts:203-266）。

构造尾部按序：解析初始 dynamic workflow 工具激活态（必须先于工具装配，灰度门读它）、`initializeRuntimeTooling`（hookRunner + tool executor）、传入 contextBuilder 时立即 `initializeMessageHistoryFromContext` 并标记 `contextInitialized`、启动 MCP 连接（apps/zcode-cli/packages/core/src/runtime/agent-runtime.ts:382-394）。

生命周期三档：`retire()` 幂等等待 residency blocking work（后台任务、memory 提取、session features 写盘）自然结束后释放资源；`closeOwnedWork()` 强制停前台执行、取消后台任务并排空提取；`beginShutdown()` 置位 shuttingDown、abort shutdown signal、停提醒钟、终止 memory 提取（apps/zcode-cli/packages/core/src/runtime/agent-runtime.ts:414-436,456-480,500-512）。会话进程级启停由 bootstrap 的 `SessionLifecycle` 承担，它只管理当前进程内的运行实例（getState/ensureReady/stop/restart），不创建删除持久会话、不替代停止生成接口（apps/zcode-cli/packages/bootstrap/src/session-lifecycle/contract.ts:9-19）。

与 Host 的权属边界：CLI（runtime）持有 turn、被接受的输入队列、工具交互与会话事实；Host 的 owner/lease 只做路由，不保存第二份 accepted input queue，FIFO 以 CLI 串行 admission 顺序为准（docs/agents/runtime-boundaries.md:61）。

## CLI 进程内 Session 常驻池

上文 `SessionLifecycle` 只管理当前进程内运行实例的启停；在这一层之外，CLI bootstrap 还有容量维度——`SessionResidentPool`（apps/zcode-cli/packages/bootstrap/src/zcode-protocol/session-resident-pool.ts:1-5）。它是「容量与生命周期控制器，不拥有 session 内容」，只维护 idle TTL、LRU touch、operation lease 与去激活 gate；宿主提供 resident registry、同步安全事实与去激活执行面。规格 docs/session-idle-deactivation.md 状态为「已确认，按本 spec 实现」，并声明 protected/idle/LRU 分类只表达回收策略，不是第二套生命周期状态（docs/session-idle-deactivation.md:3-7）。

- 数值上界：每 CLI 进程 idle TTL 10 分钟、数量迟滞 highWater 16 / lowWater（targetCount）8（session-resident-pool.ts:7-9）。pool 在协议 server 构造时创建；兼容字段 `sessionResidentTargetCount` 只覆盖 low-water，仅配置 target 且超过默认 high 时隐式抬升 high，防止迟滞窗口塌为 0（apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server.ts:384-405）。
- 触发节奏：每个协议请求的 operation lease 释放后触发一次 rebalance，使 create/resume/unsubscribe 后及时更新计时或收敛；既有进程资源 sampler 的 60 秒节拍只作兜底，不新增 per-session 定时器，因此 TTL 的实际回收窗口是成为 eligible 后约 10-11 分钟（server.ts:407-412；docs/session-idle-deactivation.md:250-259）。
- 回收判定是保护事实的并集：已持久化（`persistence === "immediate"`）、无 runtime 阻塞工作（`AgentRuntime.hasResidencyBlockingWork()` 聚合 active/queued turn、runtime command queue、后台 task registry、detached sidecar 与 memory extraction/recall prefetch）、无协议收尾（`residencyFinalizationCount === 0`）、无 pending interaction、无 V4 command queue/inbox pin、无 conversation 订阅者、无 legacy stream 订阅（旧 `session/subscribe` 无 unsubscribe，保守保护到 CLI 退出）、无协议请求在途（operation lease）（apps/zcode-cli/packages/bootstrap/src/zcode-protocol/session-residency.ts:264-283；docs/session-idle-deactivation.md:169-186）。任一保护事实存在即受保护，允许 resident 暂时超过 highWater。
- 两条回收路径：TTL 到期候选无视当前 resident 数量；resident 超过 highWater 时按 `lastUsedAt`（max(updatedAt, lastTouchedAt)）LRU 回收到 lowWater 或没有候选（session-resident-pool.ts:161、195-205；docs/session-idle-deactivation.md:250-255）。
- 回收执行面与显式 close/delete 语义不同：resident 回收先 `assertSessionRuntimeDeactivatable` 纯校验（失败不产生副作用），通过后 unsubscribe → `deactivateSession`（清 publisher/cache/inbox，不发 `session.removed`，也不向 renderer 发回收通知）→ 同步摘除 registry record → `app.close()` 异步收尾；新请求要么先取得 operation lease 阻止回收，要么看到 DEACTIVATING 等待后走冷恢复，不会命中半拆除 record（session-residency.ts:105-123、125-240；docs/session-idle-deactivation.md:268-286）。回收后的内存状态与「CLI 刚启动、该 session 从未加载」完全等价，后续订阅按既有 cold resume 恢复，不新增第二条恢复链路（docs/session-idle-deactivation.md:31-33）。
- 同一套 residency 事实还服务两个消费者：`readSessionBusyState`（会话忙/闲查询）与彻底删除前的预检 `session/releaseUnderDirectory` 复用同一判定（session-residency.ts:242-255）；插件安装后的 Session Reload 也在同一事实上等待空闲窗口（见 plugins-skills.md「安装、升级与生命周期」）。
- 边界：pool 位于实际承载 session 的 CLI 进程——SSH/WSL/Docker workspace 的 pool 在对应远端 CLI，不下沉到 relay、desktop main 或 Host；renderer 不镜像 CLI 常驻池、不接收回收通知，pane 关闭走自己的 keep-warm 30s → unsubscribe → 投影 store 关闭链（docs/session-idle-deactivation.md:290-309、317-318）。

## Turn 状态机

turn 的阶段与合法转移集中在 `apps/zcode-cli/packages/core/src/agent/turn-state.ts`：

- 10 个阶段：`idle → processing_input → awaiting_model_response → streaming → scheduling_tools → executing_tools → aggregating_results → awaiting_permission → completing/error`，`completing`/`error` 为终态且可回到 `idle`（apps/zcode-cli/packages/core/src/agent/turn-state.ts:27-38,233-266）。
- `TurnState` 携带 id/sessionId/turnNumber/phase/traceId、模型请求、流式内容、toolCalls（每个调用有 `scheduled/waiting_permission/permission_denied/running/completed/failed` 六态）、toolResults、`pendingInputs`、pending/resolved permissions、`resultType`（apps/zcode-cli/packages/core/src/agent/turn-state.ts:46-68,97-114,151-158）。
- `TurnResultType` 中 `cancelled` 表示用户主动中断属正常结束，复用 TurnComplete 上报而非 TurnError（apps/zcode-cli/packages/core/src/agent/turn-state.ts:151-158）。

`TurnMachineImpl`（apps/zcode-cli/packages/core/src/agent/turn-machine.ts:68-344）是状态机的可变门面：每次转移经 `canTransitionTo` 守卫，非法转移抛 `InvalidTurnPhase`（turn-machine.ts:92-104）。关键动作：`startModelRequest` 只允许从 `processing_input` 或 `aggregating_results` 进入（循环回合复用同一状态机实例）（turn-machine.ts:110-133）；`startToolExecution` 依据是否存在 `waiting_permission` 的调用分流 `AwaitingPermission`/`ExecutingTools`（turn-machine.ts:166-182）；`queuePendingInput`/`drainPendingInputs` 维护轮内待处理输入（turn-machine.ts:221-236）；`getNextPhase` 给出推导：streaming 有工具调用去调度、无工具且有文本去完成、工具全部收敛后聚合、聚合后有失败去完成否则回到 awaiting_model_response 开始下一回合（turn-machine.ts:308-339）。

实际执行路径并不严格逐相走状态机：turn-model-step 在每个模型步重建 `TurnMachineImpl` 包装最新状态，主要用它表达 startModelRequest/receiveModelResponse/aggregateResults 的合法推进锚点（apps/zcode-cli/packages/core/src/runtime/methods/turn-loop.ts:234-239；turn-model-step.ts:366-367,792-794,824）。

## Runtime command 队列与 turn 准入

`executeTurn` 不直接执行，而是把输入包成 `PromptRuntimeCommand` 经 `enqueueCancellableRuntimeCommand` 进入 runtime 命令队列（apps/zcode-cli/packages/core/src/runtime/methods/turn.ts:107-145）。队列命令分六种 mode：`prompt`、`target-continuation`、`target-continuation-loop`、`task-notification`、`subagent-message`、`control-only-turn`，优先级三档 `now > next > later`（apps/zcode-cli/packages/core/src/runtime/command-queue.ts:10-17,110-116）。出队按优先级选择最小 rank（command-queue.ts:149-167）；`dequeueNextBatch` 对 task-notification 按同优先级且同 offPeakExecutionId 批量出队，其余单条（command-queue.ts:185-211）。队列本身无长度上界，enqueue 仅追加（command-queue.ts:213-215）。

`PromptRuntimeCommand` 可携带 admission 已建立的 `ActiveTurnStartReservation`，注释明确「执行阶段不得再次创建/竞争 turn」（command-queue.ts:36-37）。`control-only-turn` 是一个排队的控制轮：GUI「配置」已把 run 修订掉，该命令只负责把这件事记进会话——它不进模型轮但要落一条 user 消息，而 user 消息插不进正在跑的 turn（provider 语法：assistant 的 tool_use 与 tool_result 之间不能夹 user），所以排队等当前 turn 结束，并带 `branchGeneration` 供 rewind 后丢弃（command-queue.ts:91-108）。

活动 loop 中途只消费通知类命令：`drainPendingRuntimeCommandsForActiveLoop` 取出 `next` 及更高优先级的 task-notification/subagent-message 落盘为 user entry，遇到 control-only-turn 即停下（它之后入队的通知说的是它刚记下的新 run，必须留给外层按序跑）（apps/zcode-cli/packages/core/src/runtime/methods/runtime-command-active-loop.ts:22-91）。

## Turn 执行生命周期

`executeTurnCommand` 是一个 turn 的完整生命周期（apps/zcode-cli/packages/core/src/runtime/methods/turn.ts:147-1188）：

1. 准入冻结：在任何 await 之前冻结本轮模型选型、输出样式、加速卡回退快照；解析 `/compact` 与 `/rewind` 命令；创建 turnId/queryId/trace 上下文（turn.ts:147-208）。分阶段计时 `turn.phase.started/completed` 覆盖 context_initialization、hooks、persistence、target_accounting、regular_turn_loop 等（turn.ts:216-254）。
2. 模型创建：创建失败不直接终止——已接纳输入仍会走完 TurnStarted 与用户消息落库，错误由主链 catch 统一写终态；带退回声明的执行句柄按候选列表降级创建并发布 `TurnExecutionModelFallback`（turn.ts:280-407,780-794）。
3. 上下文与会话：已初始化时 rebuild context prefix，未初始化时完整构建；运行 SessionStart hooks，结果先入待写槽、会话落库后提交（turn.ts:411-434,483-487）。
4. 命令分流：`/compact` 转 `executeManualCompact`、`/rewind` 转 `executeRewindCommand`（turn.ts:436-463）。
5. 起跑：`beginActiveTurn` 建立可 steer 的活动轮（重复起跑抛 `TurnInProgress`）；`ensureSessionPersisted` 落首条会话行；发 `TurnStarted`（含 messageId、inputId、附件元信息、goal targetId 等）；goal run 记账并启动 15 秒心跳（turn.ts:465-482,510-574；心跳常量 turn.ts:102）。
6. 输入持久化：UserPromptSubmit hooks 可 `preventContinuation` 直接收口；hook 上下文挂到本轮首次附件收集批次末尾；`model-only` 可见性的输入（如 goal 自动续跑）进内存历史并持久化为 `visibility: "model-only"`，不渲染成用户气泡；普通输入经 `persistUserPrompt` 保存原始 query（slash command 展开后模型可见历史用展开文本，UI/标题用原始输入）（turn.ts:576-634,694-774）。
7. 主循环：构建 `RegularTurnLoopState` 后进入 `runRegularTurnLoop`（turn.ts:844-917）。
8. 收口：goal usage 结算与 stable fork boundary 持久化后发 `TurnComplete`（含 usage、toolCallCount、historyRoundCount、cacheStats），`turnNumber++`，重建投影，调度 memory 提取（turn.ts:920-1013）。
9. 失败路径：统一 `createTurnFailureError` 归一；被中止的轮写中断标记（send-now 抢占不加）；取消时 goal 转 paused、未消费 guide 原地改投普通队列、有排队输入时翻转 `queueAutoDrain=false` 进入 held（TurnError 将投影切成 error-paused，等待用户显式继续）（turn.ts:1014-1130）。
10. 清理：finally 释放 turn 起跑预约、结束活动轮、按结果释放 off-peak 票据、通知浏览器 turn 结束（turn.ts:1157-1187）。

## Model/tool loop 推进语义

`runRegularTurnLoop` 是 `while(true)` 循环，每次迭代是一个「模型步」的预备段（apps/zcode-cli/packages/core/src/runtime/methods/turn-loop.ts:67-268），按固定顺序：

1. abort 检查与 off-peak 接管刷新（turn-loop.ts:72-73）。
2. 带新输入的请求前取出通知命令（完整工具批次之后、文本回复后续上 guide；Stop hook 续跑等重发同一份输入的请求不插入通知）（turn-loop.ts:83-97）。
3. MCP 初始化与 `tools/list_changed` 刷新（只在回合开始前生效）、按 `getTurnTools` 决定本轮工具可见面（turn-loop.ts:99-107）。
4. 输入附件收集（仅轮首、完整工具批次后、guide 续上三种时机），详见「上下文构建」（turn-loop.ts:109-130,283-415）。
5. 完整工具批次后注入 memory recall 结果（turn-loop.ts:132-140）。
6. microcompact → auto compact（`PreRequest`/`MidTurn` 两相）→ rapid-refill 熔断 → 请求前公告 → `prepareRuntimeProviderRequest`（含 cache-control 与 provider 投影）→ prompt snapshot → ToolSearch 能力标签（turn-loop.ts:142-219）。
7. `turnMachine.startModelRequest` 后调 `runModelBackedTurnStep`（turn-loop.ts:222-262）。

`runModelBackedTurnStep`（apps/zcode-cli/packages/core/src/runtime/methods/turn-model-step.ts:106-151）返回三值：`continue`（有工具调用，执行后继续循环）、`output_continuation`（finish reason 为 length 触发续写）、`break`（无工具调用，turn 自然收口）。步内语义：

- 先持久化 assistant message 与 `step-start` part，发 `ModelRequest` 事件（记录消息投影、provider/model、toolCount），流式期间经 streaming tool coordinator 接收 tool call 快照（turn-model-step.ts:196-237）。
- 输出预算按模型上限与当前输入估算动态求解（`resolveModelStepMaxOutputTokens`）（turn-model-step.ts:253-270）。
- 请求失败按序恢复：执行 Selection 声明式降级（先于同模型 stream recovery）、通用 stream recovery（恢复已收到的工具锚点）、off-peak 用户接管、Start Plan admission 忙短重试；取消时把已收到的流快照按有序块提交进 live history，与冷恢复共用 `buildAssistantEntries`（turn-model-step.ts:289-514）。
- 响应后：provider 侧内置工具轮（web_search 等）已切独立轮次，不计入本步 tool call；automation 上限命中后强制纯文本终止；finish reason 归一（非标 output-limit 统一 `length`）、超窗 finish reason 先识别 overflow 以便 reactive compact、空结果与内容过滤单独归因（turn-model-step.ts:564-717）。
- 持久化 reasoning/text part（带 blockIndex），发 `ModelComplete`（usage、cacheHit、fileChanges、contextUsageBreakdown），`receiveModelResponse` 推进状态机（turn-model-step.ts:718-794）。
- 有工具调用：流中已 admit 的调用经 coordinator drain 合并结果后交 `executeToolCallsForModelStep`（执行细节归 tools-subagents-workflow.md）；工具批次结束会 `recordCompletedToolBatch` 标记下轮收集输入附件并重置 reactive compact 尝试位（apps/zcode-cli/packages/core/src/runtime/methods/turn-loop-state.ts:207-214）。每步收尾写 `step-finish` part 并回写 assistant 完成态（apps/zcode-cli/packages/core/src/runtime/methods/turn-step-finish.ts:13-46）。
- 输出续写：`classifyOutputTokenContinuation` 判定 `continue` 时追加续写提示返回 `output_continuation`；恢复次数耗尽则按 `model_output_limit_exceeded` 结束当前 turn（turn-model-step.ts:811-867）。
- 超窗恢复：`recoverModelStepAfterContextExceeded` 每 model step 只尝试一次 reactive compact，成功后重置状态机继续循环；rapid-refill 熔断器 trips 时抛 `CompactRapidRefillError`（turn-model-step.ts:918-981）。

guide 的注入点是合法 model-step 边界：文本步收口后（turn-stop.ts:205）与工具批次结算后（turn-tools.ts:318）调用 `drainInlineGuideForNextRequest`，按 FIFO 取出全部等待中的 guide、合并 toolDisallowlist、必要时换模型并重建 context prefix（apps/zcode-cli/packages/core/src/runtime/methods/turn-guide-drain.ts:14-71）。

## 上下文构建与注入物

system prompt 由 `ContextBuilder.build()` 组装（apps/zcode-cli/packages/core/src/context/builder.ts:83-231）。section 装配顺序：CLI/产品前缀 → 稳定身份段（自定义 system prompt、workflow actor 身份、默认 identity 三者互斥，workflow actor 与 custom prompt 同在抛错）→ 动态 system 段（desktop 段、Dynamic Behavior、Session Guidance、memory、环境、Context Management、total tokens、Git system context）→ Skills（meta user system-reminder，Skill 工具未注册时不发）→ meta user context（AGENTS.md 等指令文件 + 记忆索引）→ 当前日期 → 自定义 section（builder.ts:105-213）。最终排序把 section 分四个注入桶：system-stable、system-dynamic、meta_user-stable、meta_user-dynamic（builder.ts:323-338）；system 消息组装时 stable 段与 dynamic 段各挂 `ephemeral` cache control，环境/模型/日期是运行时公告不进 system（builder.ts:36,238-293）。

turn 内的动态注入物在 `collectInputAttachments` 按固定顺序写入历史并持久化（冷恢复后前缀不变）（apps/zcode-cli/packages/core/src/runtime/methods/turn-loop.ts:283-415）：runtime context 公告 → ToolSearch 公告（deferred tools 增量）→ agent listing → skills 公告 → 上一代 runtime 中断的后台 Agent 提醒 → plan 模式退出提醒（由历史推导，内存标记只是额外触发，冷恢复不丢）→ runtime mode 提醒 → todo 提醒 → silent turn 提醒 → total tokens 预算倒数提醒 → output style 提醒（每次收集都产出、不去重）→ 一次性 memory 更新 → UserPromptSubmit hook 上下文（本轮第一次收集时写在批次末尾）。每类提醒都有「先落盘再进内存历史」或「先提交再落盘」的一致性注释，失败时回滚内存标记避免虚假计数（turn-loop.ts:368-403）。

上下文组成可观测：`getContextComposition` 对相同模型返回最近一次真实请求的组成，否则按所查模型无副作用预演下一个请求；组成变更经 `subscribeContextCompositionChanged` 通知（apps/zcode-cli/packages/core/src/runtime/agent-runtime.ts:696-707）。分解的细类别定义见设计文档（apps/zcode-cli/docs/design/v2/model/context-composition.md:41-56）。

## Compact 与 memory

compact 分四层：

- 策略层（apps/zcode-cli/packages/core/src/compact/policy.ts）：默认上下文窗 200,000；输出预留普通 32K/预算策略 21K；摘要生成上限 20K；buffer 13K；阈值默认 100%（即 effective window 减 buffer）；连续失败熔断 3 次（policy.ts:6-14）。`shouldAutoCompact` 依次判 disabled、历史不足（≥2 个 assistant 起始轮且有 assistant）、熔断、阈值（policy.ts:90-157）。token 计数优先用最近一条已提交 assistant 的 provider usage 反推基线 + 增量估算，否则本地估算（apps/zcode-cli/packages/core/src/runtime/methods/compact.ts:335-362）。
- microcompact：本地轻量清理，不调模型；达到阈值（默认随 full compact 阈值推导）时清理旧工具输出等条目，同步 canonical 历史前缀，发 `MicrocompactBoundary` 事件（apps/zcode-cli/packages/core/src/runtime/methods/microcompact.ts:25-102）。
- auto compact：主循环每步预备段判定，压缩成功后 `turnRequestState.entries` 替换为压缩结果、total tokens 预算滚动、失败计数清零；失败计数递增（apps/zcode-cli/packages/core/src/runtime/methods/compact.ts:185-333）。reactive compact 在模型上下文超窗错误后触发，每步一次（compact.ts:374-490；turn-model-step.ts:918-981）。
- 压缩执行 `compactActiveConversation`：auto trigger 最多尝试 3 次（apps/zcode-cli/packages/core/src/runtime/methods/compact-active.ts:101,233）。选区按 assistant 起始轮分组（provider 内置工具轮经 compactGroupKey 合组），auto/reactive 保留最近组：基础保留 1 组，上限为组数减 1；摘要区至少 2 组（apps/zcode-cli/packages/core/src/runtime/helpers/compact-selection.ts:31-58,148-155）。摘要请求自身超长时按 token gap 或 20% 比例丢最老轮重试，达到重试上限失败（compact-selection.ts:169-209,281-337）。持久化侧按同样的分组规则从 session store 反选 tail 保留段（`CompactPreservedSegment`），供冷恢复把 compact 前消息插回 provider 上下文（apps/zcode-cli/packages/core/src/runtime/helpers/compact-preservation.ts:13-45）。手动 `/compact` 是独立维护轮：`inputVisibility: "model-only"`，不产生用户气泡（apps/zcode-cli/packages/core/src/runtime/methods/compact.ts:46-183）。

memory 分三路，均挂在 turn 边界：

- recall（检索）：turn 起跑即启动预取（turn.ts:835-843），完整工具批次后把已结算结果作为附件注入下一请求（turn-loop.ts:132-140）；会话累计召回字符上界 61,440（apps/zcode-cli/packages/core/src/memory/recall/index.ts:20,29-30）。
- extraction（提取）：turn 成功结束后调度（可被单轮执行策略跳过）（turn.ts:997-1003）；提取提示要求用户消息最少 3 词，由调度器管理生命周期（apps/zcode-cli/packages/core/src/memory/extraction.ts:8,44-87）。
- dream（整理）：基于上次整理时间的自动时机评估与文件锁（apps/zcode-cli/packages/core/src/memory/dream.ts:18-95）；完成产生的一次性更新在紧随其后的输入附件收集中注入（turn-loop.ts:383-403）。

## 输入队列与 steering

steering 入口 `steerTurn`：无活动轮、expectedTurnId 不匹配、轮不可 steer、空输入、超长输入五种拒绝原因，全部落 `TurnSteerRejected` 事件；接受则构造 `PendingTurnInput`（pendingInputId、queryId、delivery、intent、附件、toolDisallowlist）推入 `activeTurn.pendingInputs`，发 `TurnSteerQueued`（apps/zcode-cli/packages/core/src/runtime/methods/steering.ts:71-230）。单条输入上界 200,000 UTF-8 字节，预览截 200 字符（apps/zcode-cli/packages/core/src/runtime/helpers/steering.ts:11-13）。`enqueueDeferredInput` 在无活动轮时把输入落成事件账本中的排队项，由 CLI 恢复后按投影 FIFO 提升（steering.ts:232-338）。

`pendingInputs` 同时承载两条消费车道（steering.ts:484-511）：`delivery: "guide"` 是内联当前轮的中途改向——在合法 model-step 边界按 admission FIFO 一次取出全部等待 guide（见上节）；`delivery: "queue"`（缺省）是独立轮排队，只能由 bootstrap 在 session-ready 与 goal gate 后提升，不能偷跑。stop/中断或 FIFO barrier 阻止安全内联时，未消费 guide 原地改投普通队列并发 `TurnSteerDeliveryChanged`（steering.ts:534-586）。用户亲手 steer 的判据是 `inputPresentation === "user_steer"`，入队与取出共用（steering.ts:497-504）。

v4 队列管理原语全部落事件供投影消费：按 id 删除（`TurnSteerDiscarded`，含 held 项经投影反查的回落路径）、原地编辑（重发同 id `TurnSteerQueued`，保位）、重排（`TurnSteerReordered`，同步 intent.queuePosition 防冷热投影分叉）、编辑锁（`TurnSteerEditLockChanged`，锁与 reservation 互斥、只活在当前 CLI 进程、不超时释放）、预约提升三态（`TurnSteerDispatchChanged`：queued/reserved/promoting）、清空全部（heldQueueDisposition=clearQueueAndSend 的执行件）（steering.ts:650-914,954-1243）。会话级开关：`setQueueAutoDrain` 翻转自动消费授权位并按投影进入外层 FIFO 恢复窗口（steering.ts:1250-1278）；`setFollowupMode` 选择 queue/guide 路由（steering.ts:1285-1299）。

guide 消费（`drainPendingInput`）逐条持久化 user 消息后才进内存历史（写库失败的 guide 留在队列，避免模型看到两次而冷恢复只剩一次），每条发 `TurnSteerDrained`；同批取出多条时最后一条带 intent 的输入决定下一 step 的模型、权限与 Plan（steering.ts:1376-1548）。turn 结束时未消费输入按原因丢弃（`turn_cancelled`/`turn_failed`/`session_resumed`）（steering.ts:1550-1589）；重启不保留队列——恢复时把账本中所有 admitted 的 session_input 结算为 `discarded/session_resumed` 并补 `TurnSteerDiscarded`，留痕不静默（steering.ts:1591-1663）。

## Fork、rewind 与 checkpoint

checkpoint 在每次文件变更前生成：工具结果中带 filePath + structuredPatch + originalFile 的变更被序列化成 `application/vnd.zcode.workspace-checkpoint+json` artifact，并落 `CheckpointCreated` 事件（scope 为 Workspace/Both）（apps/zcode-cli/packages/core/src/runtime/helpers/rewind.ts:23,58-81,83-135）。

`/rewind` 命令轮分五个动作：status（报告最近 checkpoint）、fork、message、cascade-message、workspace（apps/zcode-cli/packages/core/src/runtime/methods/rewind.ts:36-183）。workspace rewind 从 artifact 恢复文件快照，不改对话历史，发 `RewindTriggered`（rewind.ts:202-343）；目标不可用（无 checkpoint、artifact 缺失、目标被 compact 覆盖需 fork 等）以结构化 reason 收口（rewind.ts:345-391；helpers/rewind.ts:293-324）。

conversation rewind 是 append-only branch cut：在 active branch 上定位目标 user prompt（v4 edit/retry 允许把 assistant 锚点回溯到所属 user prompt），写 `session.revert`（`keptMessageIDs` 保存保留前缀防旧分支复浮，`branchCutAfterMessageID` 指向截断点，`branchGeneration` 单调递增），同步 runtime 的 branchGeneration 与 runtimeTaskRegistry，取消被移除分支上仍在跑的后台任务，重建派生状态，发带 branchGeneration 的 `RewindTriggered`（apps/zcode-cli/packages/core/src/runtime/methods/rewind-message.ts:405-441,441-541,543-627,629-647）。cascade 变体按目标消息之后的后缀收集多个 checkpoint 一起回滚（rewind-message.ts:75-120,153-197）。`branchGeneration` 同时是排队命令的过期判据（rewind 后丢弃）（command-queue.ts:96）。

fork 有四条入口（apps/zcode-cli/packages/core/src/runtime/methods/session-fork.ts:54,163,319,350）：legacy checkpoint/message fork、V4 stable fork（运行中纯 transcript copy，不读 checkpoint，要求原子 child 元数据持久化）、selection side chat、edit/retry 的 before-message fork。`forkWorkspaceFromCheckpoint` 的语义区分：message 目标是「历史包含目标回合，工作区停在 fork 点时刻」，只撤销 fork 点之后的 checkpoint；显式 checkpoint 目标保持「回到该 checkpoint 修改前」（apps/zcode-cli/packages/core/src/runtime/methods/workspace-checkpoints.ts:164-176）。fork 执行：基于 active branch 复制消息（新 id + `forkOrigin` 溯源元数据，part 级内嵌引用按 map remap，映射不到的 timeline 锚点降级为 provenance 字段；tool callID、compaction boundary 引用同样 remap）（workspace-checkpoints.ts:52-115；helpers/steering.ts:36-80,164-348）、复制 goal 状态、恢复文件、写 fork 分隔 timeline part 与 fork 提示合成消息、发 `SessionForked`（workspace-checkpoints.ts:252-345）。

## 冷恢复与 goal 续跑

`resumeFromStore` 是冷恢复主入口（apps/zcode-cli/packages/core/src/runtime/methods/resume.ts:81-378）：读 session（拒绝软删除）、按 `session.revert` 还原 rewind 过滤器与 branchGeneration、切 workingDirectory、重置 memory root 的 workspace identity 与全部内存计数器、hydrate readFileState、`ensureContextInitialized` 重建 system/context、装 prompt snapshot、恢复中断的 compact timeline、`hydrateMessageHistoryFromSession` 重建 provider 可见历史、恢复 checkpoint/rewind 条目与 mode（只有权威 mode 事件能恢复历史值，防止局部事件把 headless yolo 覆盖成默认 build）、恢复 dynamic workflow 激活态与会话能力标签、恢复权限授予标记、按 active 非隐藏 user 消息数重建 `turnNumber`、`sessionPersisted=true`、丢弃持久化的 pending steer 输入、对账上一代 runtime 中断的后台 Agent（只记提醒随下一轮落盘）、读 todo 与 goal 并把 goal 状态注入历史（`resume_goal_state` 附件，声明它是权威长期目标、完成计划不等于完成目标）（resume.ts:120-291,484-503）。最后发 `SessionResumed`（含恢复的 message/part/interrupted tool 计数）并运行 SessionStart hooks——fork 子会话在 fork 提示后还没有输入时用 `fork` 源，之后用 `resume` 源，由历史推导不另存状态（resume.ts:46-64,293-314）。interrupted tool part 在 hydrate 时一律转失败 tool result，避免 provider 收到 dangling tool call（恢复规则见设计文档 apps/zcode-cli/docs/design/v2/session-persistence.md:462-477）。

goal（target）续跑：`continueActiveTargetIfIdle`/`continueActiveTargetLoop` 经命令队列入队（apps/zcode-cli/packages/core/src/runtime/methods/target.ts:36-75；target-continuation-loop.ts:16-47）。续跑循环每次：yield 给待处理命令、（task-notification 触发且启用校验时）先跑完成校验器、校验通过则停止续跑、verifier 失败且无 nextAction 也停止（防止内部错误变成无限迭代）、重读目标状态（校验请求可能在用户 Stop 后返回，避免旧对象续跑），然后以 `inputVisibility: "model-only"`、`inputSource: "goal-continuation"` 发起 continuation turn（apps/zcode-cli/packages/core/src/runtime/methods/target.ts:77-179）。循环内第一轮保留 continuationIntent，之后每轮读取新的 Session Selection，允许中间插入的用户 turn 成为新权威（apps/zcode-cli/packages/core/src/runtime/methods/target-continuation-loop.ts:70-98）。turn 侧配套记账：goal run 起跑/心跳（15 秒）/完成/暂停（turn.ts:552-574,1043-1050）。

## 事件账本

`SessionEvent` 是单会话事实的追加账本：id、sessionId、turnId、type、timestamp、traceId、sequenceNumber、payload（apps/zcode-cli/packages/contracts/src/events/session.events.ts:73-82）。`SessionEventType` 定义约 90 种事件，覆盖会话生命周期（created/resumed/forked/compacted）、turn 生命周期（started/complete/error）、steering 全链（queued/delivery_changed/dispatch_changed/edit_lock_changed/drained/rejected/discarded/reordered + queue_auto_drain/followup_mode）、模型与流（request/streaming/network_status/complete/error/anomaly + stream recovery 五种）、工具（scheduled/started/progress/result/error/batch_complete）、后台任务、权限、hook、compact（started/completed/failed/boundary/microcompact_boundary）、rewind/checkpoint、goal（target_changed/target_completion_verification）、子代理与 workflow 进度（session.events.ts:84-192）。少数事件只进 live 投影不落盘（PluginUiResourceUpdated、PluginUiAppToolCallRequested 等）（session.events.ts:158-163）。

写入路径 `appendEvent`：先 `eventStore.append` 落库拿权威 sequenceNumber，再持久化派生事实、记录工具用量、通知 live sinks；只发布已落库事件，让 live、replay、snapshot 的 eventSeq 全部来自同一个 event store（apps/zcode-cli/packages/core/src/runtime/methods/events.ts:82-148）。高频流类事件（ModelStreaming、ModelNetworkStatus、StreamingToolLedgerUpdated、ToolCallProgress）按 100 条聚合为摘要日志，低频生命周期事件单独记录（events.ts:34-52,150-192）。

`SessionEventStorePort` 提供 append/getEvents/getEventsAfter/getLatestSequenceNumber/deleteSession；实现可附带驻留统计与瞬态事件淘汰——瞬态事件按 turn 窗口策略只保留进行中 turn 加一个滞后 turn（apps/zcode-cli/packages/contracts/src/interfaces/session.port.ts:79-101）。`SessionEventSink` 是 live 订阅口；`SessionProjection` 是 EventReducer 对事件的归约投影（mode、status、pendingPermissions、pendingSteerInputs、activeToolCalls、lastCompact/lastCheckpoint/lastRewind、target 与校验时间线等）（session.port.ts:107-140）。runtime 另有三个外部子 runtime 接缝：交出 event store 共享、把子会话事件扇出给本 runtime sink 集（保留子 sessionId、只通知不 append）、铸造子 runtime 的对外交互端口（apps/zcode-cli/packages/core/src/runtime/agent-runtime.ts:709-736）。

## 数值上界汇总

| 项                                | 上界                                              | 出处                                                                              |
| --------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------- |
| steer 输入单条                    | 200,000 UTF-8 字节                                | apps/zcode-cli/packages/core/src/runtime/helpers/steering.ts:11                   |
| steer 输入预览                    | 200 字符                                          | apps/zcode-cli/packages/core/src/runtime/helpers/steering.ts:13                   |
| checkpoint 列表预览               | 140 字符                                          | apps/zcode-cli/packages/core/src/runtime/helpers/rewind.ts:166                    |
| runtime command 队列长度          | 无显式上界                                        | apps/zcode-cli/packages/core/src/runtime/command-queue.ts:213-215                 |
| turn 内 pendingInputs             | 无显式上界                                        | apps/zcode-cli/packages/core/src/runtime/methods/steering.ts:174                  |
| rapid-refill 熔断                 | 连续 3 次 / 距上次 compact 不足 3 个工具轮        | apps/zcode-cli/packages/core/src/runtime/methods/turn-loop-state.ts:24-25         |
| auto compact 连续失败熔断         | 3 次                                              | apps/zcode-cli/packages/core/src/compact/policy.ts:14                             |
| auto compact 单次尝试             | 3 次                                              | apps/zcode-cli/packages/core/src/runtime/methods/compact-active.ts:101            |
| compact 摘要 prompt-too-long 重试 | MAX_COMPACT_PROMPT_TOO_LONG_RETRIES（上限后失败） | apps/zcode-cli/packages/core/src/runtime/helpers/compact-selection.ts:177-186     |
| compact 保留组                    | 基础 1 组，上限组数减 1                           | apps/zcode-cli/packages/core/src/runtime/helpers/compact-selection.ts:37,42-45    |
| memory recall 会话累计            | 61,440 字符                                       | apps/zcode-cli/packages/core/src/memory/recall/index.ts:20                        |
| memory 提取最低输入               | 3 词                                              | apps/zcode-cli/packages/core/src/memory/extraction.ts:8                           |
| goal run 心跳                     | 15 秒                                             | apps/zcode-cli/packages/core/src/runtime/methods/turn.ts:102                      |
| CLI resident 池 idle TTL          | 10 分钟                                           | apps/zcode-cli/packages/bootstrap/src/zcode-protocol/session-resident-pool.ts:9   |
| CLI resident 池高/低水位          | 16 / 8                                            | apps/zcode-cli/packages/bootstrap/src/zcode-protocol/session-resident-pool.ts:7-8 |
| 高频事件摘要聚合                  | 100 条 flush                                      | apps/zcode-cli/packages/core/src/runtime/methods/events.ts:34                     |
