# T3Code 线程、运行与会话管理

源码基线为 `D:/GitHub/T3Code` 的 `main` 提交 `6ef2c05410b43a06eea6493a0dc66c1c92f5592f`（2026-11-17）。本文覆盖 thread 生命周期（创建、准备、归档、删除、停止）、run/turn 的完成判定（含流式结束条件）、消息摄取与排队引导（steer/restart）、分叉 lineage、provider 切换与 context handoff、continuation 与进程重启恢复、settlement 与 idle compaction、附件声明生命周期、定时任务与 webhook 触发线程的语义。事件持久化/Outbox 机制归 [orchestration-core.md](orchestration-core.md)；审批与权限请求归 [permissions-approvals.md](permissions-approvals.md)；Git ref 级检查点的捕获与回滚细节归 [workspace-checkpoints.md](workspace-checkpoints.md)。

## 核心模型与状态机

AppThread 是用户可见会话；Run 是一次被计数的用户可见轮次；ProviderThread 是 provider 原生会话句柄，ProviderTurn 是其原生轮次。Run 上挂 RunAttempt（`packages/contracts/src/orchestrationV2.ts:775-798`），attempt 的 `reason` 取 `initial`/`steering_restart`/`retry`/`provider_recovery`，状态含 `superseded`——一次 Run 可因 steering 重启拥有多个 attempt，只有被选中的最终 attempt 完成 run 并产生检查点。

Run 状态全集为 `preparing/queued/starting/running/waiting/completed/interrupted/failed/cancelled/rolled_back`（`packages/contracts/src/orchestrationV2.ts:643-655`）：

- 活跃状态为 `preparing/starting/running/waiting`（`apps/server/src/orchestration-v2/ThreadManagementService.ts:538-547`；`CommandPolicy.ts:119-127` 有一份同义实现，判定"仍持有线程 provider turn 的 run"）。
- 终态为 `completed/interrupted/failed/cancelled/rolled_back`（`ThreadManagementService.ts:549-559`）。
- `waiting` 是中间缓冲：provider turn 已 `completed` 但检查点尚未落盘，run 以 `waiting` 写入（`apps/server/src/orchestration-v2/RunExecutionService.ts:820-835`），由检查点捕获 effect 提升为 `completed`（见下文）。

Run 记录携带 lineage/handoff/continuation 字段：`checkpointId`、`contextHandoffId`、`restartContinuationOfRunId`、`manualContinuationOfRunId`、`usageLimitContinuationOfRunId`、`freshContext`、`queuePosition/queueHeld/steerWhenReadyRunId`（`packages/contracts/src/orchestrationV2.ts:729-767`）。`freshContext` 语义是"开一个新 provider 会话，先前的 run 仍然可见但永不再到达 provider"（`packages/contracts/src/orchestrationV2.ts:764-765`）。

## 线程生命周期

### 创建与启动（ThreadLaunchService）

`launch` 是唯一的建线程入口（`apps/server/src/orchestration-v2/ThreadLaunchService.ts:1205-1474`）：

1. Scratch 项目（无 Git 仓库）的 worktree 策略归一化为 `root`（`ThreadLaunchService.ts:1209-1213`）；项目克隆期间拒绝建线程（1214-1217）。
2. 重试恢复：接受过的 `thread.create` 回执里存有 threadId，重试先从回执恢复 id 再分配新 id，避免 id 碰撞（1241-1270）。`reuseExistingThread` 只允许复用"目标项目内、未归档、未删除、零消息、零 run"的空线程（346-368）。
3. 文件夹分配：`root` 策略在无回执时可被 `folderForThread` 改写为 `existing_worktree`（1276-1291）。
4. 初始消息随 `thread.create` 一起提交（"新线程的 claim 携带首条消息"）；复用线程或回执重放没有携带消息时，以独立 `message.dispatch` 提交，`dispatchMode` 为 `defer_start` 并携带 workspace 策略（1315-1415，`defer_start` 在 1383）。deferred run 停在 `preparing`，直到后台准备工作发出 `prepared-run.release` 提升（1028）或 `prepared-run.fail` 判负（1122）；准备进度以 `prepared-run.progress` 记录阶段（645、937）。
5. 准备工作（worktree 供给、setup 脚本、agent 阶段）在后台 fiber 执行，与"run 被中断/取消"的事件竞争，谁先到谁取消谁；失败经 `failPreparedRun` 落盘（1175-1202）。`prepareRun`/`retryPreparation` 支持对已接受 run 的重试（1476-1507）。

worktree base ref 与分支名冲突在创建前用 `checkWorktreeBase` 预检（370-460）；为分支名生成设置 20 秒超时（"agent 在等它的分支名，限流的 provider 会拖住它"，63-64）。reused/recorded base ref 失效时逐级回退：远端默认分支 → 追踪 ref → 当前分支 → HEAD（482-523）。

### 删除（ThreadDeletion）

`planThreadDeletion` 纯函数式生成事件与副作用（`apps/server/src/orchestration-v2/ThreadDeletion.ts:17-240`）：写 `thread.deleted`；把全部活跃 run（含 `queued`）置 `cancelled` 并清队列位（69-82）；取消 pending/running 的 attempt 与 node（83-112）；pending 的运行时请求置 `cancelled` 且响应能力为 `not_resumable`（113-128）；delegated completion cohort 置 `disposed`、未投递任务置 disposed（130-183）；非 stopped 的 provider session 全部 detach（副作用带 `revokeMcpCredential: true`，185-211）；最后排队 scheduled-tasks、terminal、preview、attachment 四类清理副作用（212-238）。删除线程同时解绑其定时任务与 webhook 投递（`ScheduledTaskService.deleteForThread`，`apps/server/src/scheduledTasks/ScheduledTaskService.ts:271`）。

### 中断、停止与 Force stop

- `interruptThread`：目标是最近的活跃 run；显式 `runId` 必须等于该 run，否则 `not_interruptible`；已终态返回 `already_terminal`；无活跃 run 返回 `no_active_run`。它只派发 `run.interrupt`，终态等待 provider 生命周期确认（`ThreadManagementService.ts:1251-1297`）。
- `forceStopThread`：provider 无响应时的兜底。在 thread 锁内锁定目标（活跃 run，否则最近一个已启动过的非 queued run；queued follow-up 既不是目标也不使请求失效，1315-1323），用 `agentScope.kill` 杀掉该线程自己的 agent 进程（共享 scope 不按线程追踪，1330-1331）；随后按是否有 running provider turn 派发 `thread.background-work.settle` 或 `run.interrupt`（1344-1370）；对线程拥有的每个活会话，先看是否与其他工作中的线程共享——共享则只 detach，否则 `releaseUnlessBusy`（带 `laterRunActive` 复查，防止 settle 期间被提升的 follow-up 被误杀，1375-1441）；释放等待上限 10 秒，超时改为后台继续释放（1443-1455）。返回 `killed/shared/releasing/released` 及共享线程列表（1456-1459）。
- `stopWorkflow`：停止 provider 原生（仅 `claudeAgent` driver）的 workflow 子任务，调 runtime 的 `stopTask`，15 秒上界防止 provider 永不应答占住线程锁（1471-1555）。
- `stopDelegatedTasks`：对 app_owned 委派子任务深度优先发送 `thread.stop`（`stopDelegatedTasks: false` 防重复递归），远端子任务按有无结果分别派发 `delegated_task.remote.stop/complete`；follow-up 复用的子线程只走一次（1612-1681）。

归档线程拒收消息（`ThreadManagementThreadArchivedError`，`ThreadManagementService.ts:252-261`；发送前检查 872-876）。

## 消息摄取与排队引导

### 摄取（ThreadMessageIntake）

`dispatchCommand` 是消息入队的统一前门（`apps/server/src/orchestration-v2/ThreadMessageIntake.ts:88-214`）：

- 客人（guest）消息的附件永远取自线程 pending guest share 里对应消息的附件，客户端不能指定（65-86）。
- `runtime-request.respond` 按问题 id 认领附件、把附件路径追加进答案，dispatch 被拒绝或答案未落盘时释放认领（94-157）。
- `queued-run.edit` 在无回执时校验附件文件仍存在（另一客户端的编辑可能已删源文件，163-180）。
- `message.dispatch` 先 `claimPendingAttachments` 认领 pending 上传并重映射 composer 上下文引用，接受后释放未被消息实际保留的副本（181-213）。

错误分类 `dispatchWasNotAccepted` 罗列提交前失败（拒绝、线程已存在、投影错、provider 适配错、模式越限等），只有这类错误才回滚附件认领（15-36）。

### 派发模式决策

发送模式 `auto|queue|steer|restart`（`ThreadManagementService.ts:75`）。服务端预解析（877-904）：

- `freshContext` 把 steer/restart 降级为 queue——"新发送永不加入运行中的 turn"（877-883）。
- steer/restart 要求存在 steerable run：`status === "running"` 且 `activeAttemptId` 对应的 provider turn 正在 running（`latestSteerableRun`，588-601）；没有则报 `NoSteerableRunError`（263-273）。
- `auto` + steerable → steer；`auto` 无活跃 → start；`queue` 显式排队。

Orchestrator 在命令锁内二次解析并做迟滞降级（`apps/server/src/orchestration-v2/Orchestrator.ts:7099-7148`）：目标 run 已 completed 或其 turn 已 completed → `start_immediately`（"客户端可能还在显示运行中的 turn，而其完成正在投影"；太迟的 steer 落成新 turn）；`deliveryIntent: "auto"` 的 steer 遇到 Stop 已到达 run → `queue_after_active`（7125-7133）；显式 restart 遇到 Stop 已到达 → `start_immediately`；`freshContext` 的 steer/restart → queue（7144-7148）。目标 run 还在 preparing/starting 或 turn 未启动时，steer 改记 `steerWhenReadyRunId` 并转为 queue，等 turn 启动再注入（7385-7411）。

能力驱动降级（`apps/server/src/orchestration-v2/CommandPolicy.ts`）：

- `resolveDeliveryIntent`（auto 意图）：无活跃 run → start；活跃 run 但 turn 未启动（preparing/starting 或无 running turn）→ queue（"在这些间隙里排队，steering 不会拒收消息"）；然后按能力选 steer → queue → interrupt-restart → queue（154-192）。
- `resolveMessageDispatchIntent`：对 `/compact`、`/logout` 这类原生维护命令的 turn 不能 steer，排队（93-105）；provider 既不能原地 steer 也不能 interrupt-restart 但支持排队消息时 → queue（106-117）。
- steering 执行策略二选一：`active_steering`（原地）或 `interrupt_restart`（中断并重启），由 `decideSteeringExecution` 按 `supportsActiveSteering`/`supportsInterrupt + supportsSteeringByInterruptRestart` 判定（267-288）。不支持 interrupt-and-restart 的 provider 的 restart 表现为"停掉当前 turn，把 restart 作为下一个 turn 跑"——sendToThread 从本命令自身事件里识别这种情形并把 delivery 报告为 `restarted`（`ThreadManagementService.ts:969-987`）。
- 派发模式上限（组织治理）：`DispatchModeLimit` 在命令锁内按目标线程模式复查，用户在预检后抬高模式也会被拒；`runtimeModeCeilingRefusal` 从计划事件判定建线程/切模式/起 turn 是否越过 `maxRuntimeMode` 上限，降档命令保持放行（"这是用户回到限下的路"，`apps/server/src/orchestration-v2/DispatchModeLimit.ts:21-94`）。

非 steer 发送前尝试恢复缺失的 worktree；回执重放跳过该失败（`ThreadManagementService.ts:906-924`）。

### 排队顺序

queued run 按 `queuePosition`（缺省 ordinal）排序后，把 delegated-completion run 与普通消息 run 按 `requestedAt` 归并交错——"两类各自保持队序、按请求时间交错，任何一类都不能堵死另一类"（`apps/server/src/orchestration-v2/QueuedRunOrder.ts:13-51`）。

## Run/Turn 的完成判定

### Root turn 终态是唯一完成信号

RunExecutionService 为 run 订阅 provider 事件流。`routeProviderEvent` 决定事件归属：root run 的 id、run 拥有的子线程（provider 原生 subagent 线程经 lineage 认领）、root turn 采纳的更早 plan 行等（`apps/server/src/orchestration-v2/RunExecutionService.ts:409-597`）。只有 root provider turn 的 `turn.terminal` 事件置位 `rootTerminalSeen` 并触发 `finalizeRootRun`（1960-1964）；子执行节点的完成永不关闭父 run。

finalizeRootRun 幂等（`rootRunFinalized` ref，1267-1327）；workspace handoff 场景下把 `interrupted` 终态改写为 `completed`，且与存储中的 Stop 请求在同一事务里互斥——"竞态的 Stop 保持权威"（1314-1321）。

### Finalization 事件包与原子门

`writeFinalRunEvents` 一次性写入终态事件束（866-1007）：级联终结 run 拥有的开放 subagent/node/turn-item（`cascadeTerminalizeRunOwnedSubagents`，230-343；`childTurnsContinue` 的 failed turn 例外，199-201）；中断时为丢失的工具调用补 `interrupted` 终态、写 `run_interrupt_result` 信号项（898-918）；completed 但 provider 给出停止原因时写 "Stopped by the provider" 系统提示（Codex 会把 hook 停止报成 completed，919-954）；failed 且未落盘失败项时写 provider failure 项（955-978）；最后是 run-attempt/run/root node/provider thread 四条终态（979-1007）。

原子性由 `writeIfRunCurrent` 保证：终态写入只在 run 仍处于同一 attempt 且期望状态（finalization 为 `running`，启动前失败为 `starting`）时提交；`unlessInterruptRequested` 进一步把未配对的 interrupt-request/result 信号项纳入同门（1009-1037；启动失败路径 `ProviderTurnStartService.settleRunBeforeStart`，`apps/server/src/orchestration-v2/ProviderTurnStartService.ts:456-462`）。Stop 因此总能在竞态中获胜。

### Waiting → Completed：检查点捕获才是完成

provider turn `completed` 时 run 以 `waiting` 持久化（`RunExecutionService.ts:820-835`），并向 effect 通道排入 `checkpoint.capture`（completed/interrupted/cancelled 三种终态都排，847-865——"停止的 run 为下一条消息捕获回滚点"）。CheckpointCaptureService 执行时（`apps/server/src/orchestration-v2/CheckpointCaptureService.ts:63-235`）：

- 幂等：run 已带 `checkpointId` 且为 completed/interrupted/cancelled 时直接返回；`rolled_back` 跳过（73-84）。
- 目标校验：run 必须处于 `waiting`（或 stopped 两态）且投影上下文完整，否则报错（86-100）。
- 捕获后写 `run.updated`：非 stopped 提升为 `status: "completed"` 并落 `checkpointId`，root node 同步 completed（197-232）；stopped 保持原终态，仅落 checkpointId（205-206）。

即 `completed` 只有在检查点落盘后才成立；检查点机制本身归 workspace-checkpoints.md。

完成后的非阻塞收尾：`RunFinalizationService.finalize` 先执行检查点捕获，再异步刷新工作区显示（workspace 条目、本地 VCS 状态、缺失仓库身份、PR 状态查找）——"刷新只更新显示，线程的下一个 turn 不等它"；连续 turn 的刷新互相替换而非排队（`apps/server/src/orchestration-v2/RunFinalizationService.ts:62-94, 135-162`）。

### 流式结束条件（ingestion 循环退出）

事件流消费循环的退出由两道闸门共同决定：

1. `agentTurnsSettled`：root terminal 已见，且（completed 终态时）没有 pending 的后台 provider turn、活跃子 provider turn、活跃子 subagent（`RunExecutionService.ts:1595-1613`）。
2. `shouldStopProviderEventIngestion`：在 1 的基础上，还要等活跃后台 turn item 与子线程快照 pending work 清空；再向会话探针 `hasPendingBackgroundWorkForThread` 查询线程级 pending work（Claude 后台 Bash 没有 turn-item 投影，只能靠该探针；会话级 pending work——兄弟线程、wake buffer——不得钉住本 root 订阅）（1632-1668）。failed 终态且 live 进程仍有后台工作时继续消费，除非 runtime 已丢失（1638-1649）。owner 丢失（更新的 run 认领了 provider thread）在集合清空后立即放行（1656-1659）。

异常路径：

- 事件流无 root terminal 即结束（如会话被释放）→ run 以 `ProviderAdapterEventStreamError` 判 failed（"没有终态的干净结束意味着 run 永不 settle"）（2000-2011）。
- 摄取失败 → 尝试中断未结束的 root turn（`requestRuntimeRestart: true`）后写 failed 终态，失败写入按 1 秒指数退避（上限 30 秒）重试并 fork 进服务 scope——"只有服务关闭或原子门能结束恢复"；判定为 runtime 丢失时，从存储行终结 root 上仍开放的进程绑定工具调用与 subagent（`endWorkLostAfterRootRun`，1374-1446；2066-2195）。
- 启动失败（session open、worktree 重建等）由 ProviderTurnStartService 在 `starting` 状态门内原子判负（见下节）；服务级兜底 `failStartingRun` 用 "Turn failed to start" 判负（`ProviderTurnStartService.ts:2068-2111`）。

流式文本经 `assistantStreaming` 过滤器缓冲，由并入摄取流的 idle tick 定时冲刷；root run settle 后其消息已关闭，只有子线程允许继续流式（1816-1867）。

### /compact 作为 turn

`startRootRun` 把无附件、文本恰为 `/compact` 的消息识别为压缩命令，走 `session.compactThread`；不适配的 driver 报 `ProviderCompactionUnsupportedError`（`RunExecutionService.ts:2251-2265`）。ThreadManagementService 另有整线程 transcript 导出，受 `PROVIDER_SEND_TURN_MAX_FILE_BYTES` 上限与 2 并发信号量约束（`ThreadManagementService.ts:712-748`）。

## Provider Turn 启动

ProviderTurnStartService 是 run 从 `starting` 进入 provider 执行的唯一通道（`apps/server/src/orchestration-v2/ProviderTurnStartService.ts:475-1994`）：

- 门禁：`run.status !== "starting"` 直接返回（489-491）；所有启动前失败经 `settleRunBeforeStart` 在 `expectedStatus: "starting"` 原子门内落盘（380-473）。
- 原生维护命令：无附件、`/compact` 或 `/logout` 的消息不启动 provider turn——空线程 `/compact` 判负"先开始会话再压缩"；`/logout` 走 `providerAuth.tryHandlePromptCommand`，成功写 `command_execution` 项完成 run，失败按 `permission_error` 判负（604-694）。
- 废弃 turn 恢复：同 provider thread 上"run 已非完成终态但 provider turn 仍 running"的废弃 turn（被忽略的 Stop、超时的中断）会阻止会话复用；启动前先对精确 turn 发 `interruptTurn(requestRuntimeRestart: true)` 并把这些 turn 原子标记 interrupted（764-838）。
- 基线：会话打开前 fork 检查点基线捕获（与 session 启动重叠），prompting 前等待（840-844；`RunExecutionService.forkBaseline` 1071-1076，side chat 跳过 1049-1069）。
- 会话打开失败：`requiresSignIn` 类失败即使 willRetry 也立即判负（865-879）。
- handoff/上下文装配：拾取 pending handoff（见下节）后由 `startWithHandoffs` 包装 session 的 start/resume/compact（1819-1939）：inline 上下文拼在用户文本前（`withInlineContext`，`apps/server/src/orchestration-v2/ContextHandoffDelivery.ts:16-17`）；侧聊上下文与重启说明、漏发附件一并注入（1840-1877）；provider 在 prompt 消费前拒绝时回滚 handoff 的 pending 标记，保留原生会话（1878-1891）。
- 启动输入：`providerTurnOrdinal` 取该 provider thread 现有最大 ordinal + 1（1959-1965）；manual continuation 且消息已发送时以 `resume` 原生续跑（1966；`manualContinuation.ts:3-35` 判定 steering restart 的消息是否从未被接受）。
- 整个启动持有 workspace 租约与 turn-start 预约，与存储清理互斥（2003-2024）。

## 分叉 Lineage

`thread.fork` 只做两件事：建目标线程 + 记 pending `ContextTransfer`，不建 provider session、provider thread 或便携上下文（`apps/server/src/orchestration-v2/ThreadForkService.ts:77-175`；官方模型见 `docs/orchestration-v2/thread-lineage-and-context-transfer.md:270-282`）。

- 源点约束：可分叉的源 run 状态为 `completed/waiting/failed/interrupted/cancelled`——`waiting` 表示 provider 已结束但检查点待落盘（34-43）；进行中与 `rolled_back` 拒绝（45-49）。
- 目标线程继承源线程项目/设置，重置运营字段（activeProviderThreadId、guestShare、opens 等清空），`lineage = { parentThreadId: 源, relationshipToParent: "fork", rootThreadId: 继承根 }`，`forkedFrom = { type: "run", runId }`（103-126）。侧聊不能再开侧聊，subagent 不能开侧聊（81-94）；PR 上下文跟随会话但 watch 留在源线程（106-109）。
- Transfer 记录：`status: "pending"`、`resolution: null`；仅当源 run completed/waiting 且原生 ref 为 strong 时保留 `sourceTokenUsage`；源原生 ref 不 strong 时预记 error（146-173）。
- 首次派发时惰性解析：turn start 找到目标 run 的 pending fork transfer（`ProviderTurnStartService.ts:544-551`），`CommandPolicy.decideForkExecution` 决策——仅当源 run completed/waiting、同 provider、强原生 id、源不忙（或 `canForkWhileSourceRunning`）、支持 `canForkThread`/`canForkFromTurn` 时走 `native_fork`；否则回退 `portable_context`（要求 full_thread_summary handoff 能力）（`CommandPolicy.ts:385-407`）。
- merge-back（`thread.merge_back`）是带 `basePoint` 的 delta transfer：`ContextHandoffService.prepareForkDelta` 生成 `fork_delta_summary` handoff（`ContextHandoffService.ts:418-486`）；投递时 coverage 标注为 "merge_back / fork_delta_summary"（`ContextHandoffDelivery.ts:45`）。

## Provider 切换与 Context Handoff

### 会话转移决策

`ProviderSwitchService.plan` 输出 `{ instanceChanged, releaseProviderSessionIds, transition }`（`apps/server/src/orchestration-v2/ProviderSwitchService.ts:64-181`）。同实例换模型时先问适配器 `planSelectionTransition`（无会话记录可换则 `apply_on_next_turn`，101-115）。`decideProviderSessionTransition` 决策序（`apps/server/src/orchestration-v2/ProviderSessionTransitionPolicy.ts:32-88`）：

1. 目标实例不可用 → `reject`。
2. 无当前会话/provider thread → `create_with_handoff`。
3. driver 或 continuation key 不兼容 → `create_with_handoff`。
4. 实例/运行时模式/workspace 变化 → `restart_and_resume`。
5. 同会话内换模型 → 按适配器计划 `switch_model_in_session` 或 `restart_and_resume`；适配器未分类 → `reject`。
6. 其余（如 interaction mode）→ `reuse`。

会话释放集：`restart_and_resume` 只释放被替换的那个会话；`create_with_handoff` 释放所有不在目标实例上的活会话（`ProviderSwitchService.ts:163-175`）。

### Handoff 生成与预算

`ContextHandoffService` 生成四类 handoff：legacy 导入（`manual_context`）、fork delta（`fork_delta_summary`）、provider 切换（`delta_since_target_last_seen` | `full_thread_summary`）、侧聊上下文（`manual_context` + transferId）（`apps/server/src/orchestration-v2/ContextHandoffService.ts:357-610, 286-287`）。历史条目经 `selectHistory` 在 token 预算内挑选；预算默认 `DEFAULT_HANDOFF_TOKEN_CAP = 16_000`，可由服务端配置覆盖（`packages/provider-core/src/server/handoffBudget.ts:14-17`）。

### Handoff 投递

`deliverContextHandoffs`（`apps/server/src/orchestration-v2/ContextHandoffDelivery.ts:20-146`）：

- 按 `delivery.nativeThreadId` 与 itemIds 去重，避免重复投递已交付历史（33-38, 55-62）。
- coverage 文本超过 `min(4_000, budget/2)` 时压缩为一句指引（让 agent 用 `t3_thread_read` 按需取回被省略条目）（51-54）。
- 超预算：`deferInline`（compact/goal turn）时静默顺延；否则抛 `ContextHandoffBudgetError`（78-81）。
- 原生注入优先：`session.injectHistory` 存在且原生 thread id 已知时，先持久化 `pending` 再注入，成功记 `injected`；存在未决 pending 注入时抛 `ContextHandoffDeliveryUncertainError`——"历史投递不确定，重试前必须更换原生线程"（113-131, 148-155）。
- 否则 inline：handoff 上下文渲染在用户消息前，投递记录 `inline` 并带上 item/omitted ids；prompt 被拒前可回滚为 unsent（135-144；回滚见 `ProviderTurnStartService.ts:1878-1891`）。
- compact/goal turn 不携带 inline transcript，handoff 顺延到下一个会发 prompt 的 turn（135-139；判定含"completed 但未投递"的源 run，`ProviderTurnStartService.ts:509-536`）。侧聊 handoff 同样等待 prompting turn（537-543, 1840-1844）。

策略语义与官方文档一致：返回旧 provider 默认 resume 其原 provider thread 并注入离场期间的 delta（`docs/orchestration-v2/provider-switching-and-context.md:7-20`）；实现以 `ContextTransfer`/`ContextHandoff` 记录保证可审计（`thread-lineage-and-context-transfer.md:110-152`）。

## Continuation 与重启恢复

### 崩溃/重启对账（ProviderRuntimeRecoveryService）

`reconcile(trigger: "startup" | "shutdown")` 逐恢复线程对账（`apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts:1101-1165`）：

- 未接受运行回卷：标记 `running`/`starting` 但没有任何已接受 provider turn 的 run 回卷为 `starting` 且 `startedAt: null`——"run 在 provider 接受 prompt 前就标记 running，只有其 attempt 的 provider turn 能证明 prompt 已到达"（216-270）。
- `waiting` run 若尚有可重放的 `checkpoint.capture` outbox effect 则不动（283-303）。
- 终结一切非终态 run：cancelled + attempts/nodes/provider turns/turn items/streaming 标志全清；每条留 `Server restarted`/`Server shut down` 系统提示（609-772）。pending 运行时请求按 trigger 置 `expired`/`cancelled` 并 `not_resumable`；已持久化的 `user_input` 问题改挂 `message` 响应能力，允许用新用户消息作答（306-324, 586-608）。
- 未启动 run 的消息分流：用户消息退回队列（`queueHeld`，队列位重排）；scheduled/MCP 来源的无人值守 prompt 在 `continueThreadsAfterServerUpdate` 开启时以 `provider-turn.start` outbox effect 重发，重发上限 `MAX_RESENDS = 3`（"不断让服务器重启的 prompt 不能永远重发"）（425-467, 62）；缓冲的 provider 通知保留（505-527）。
- 后台工作登记：被切断的 command_execution/dynamic_tool/subagent item 与 provider thread roster 中的后台任务并入 `run.background-work-cancelled` 事件，按等待方 provider thread 归组，供 continuation 提示重启说明（338-360, 906-925）。provider thread 置 idle 并清 roster；session 置 stopped；孤儿原生 subagent 与 runless root turn 一并取消（849-904）。
- 进程绑定 outbox effect 取消（967-990）；shutdown 对账按 32 线程一组共用 provider batch（1113-1115）；`outbox.reconcileAfterProcessLoss` 排干后，重发 effects 才写入（1166-1183）。

### Restart continuation

`restartContinuationRun` 挑选可续跑的 run：最近一个真正跑过的（非 queued、非 never-started）；状态须为 running / 带续跑标记的 starting / 已 settled 但仍有 open awaited work；要求强原生 thread ref、实例匹配、会话在恢复前存活；被归档/settled/贪睡/未决阻塞请求/secret 请求/turn 已终态阻止（`apps/server/src/orchestration-v2/RestartContinuation.ts:44-90, 165-234`）。

`continueRestartedRun`（236-378）：

- 设置门 `continueThreadsAfterServerUpdate`；按确定性 message id 幂等（246, 257）。
- 防循环：连续续跑链上限 `MAX_CONTINUATION_CHAIN = 3`，且限 5 分钟窗口（41-42, 285-307）；`processLossCount` 经 outbox effect 跨重启累加（`ProviderRuntimeRecoveryService.ts:931-949`）。
- 用户/委派方的 Stop 抑制：源 run 或其父任务的 `run_interrupt_request` 存在则不续（93-136, 308）。
- 原生维护命令不续（312）。
- 派发 continuation 消息：`CONTINUE_PROMPT`（要求先确认被切断的动作是否已生效再重复）+ 被取消后台工作说明，`restartContinuationOfRunId`、`start_immediately`、`createdBy: "agent"`（38-39, 313-348）。实例禁用/越上限降级为日志并继续子任务回收（350-366）。

`prepareForShutdown` 在进程退出前为启用项目预写 `provider-runtime.continue` effects（并发 2），正常升级不耗尽崩溃配额（1186-1240）。`waitForThread` 沿 `restartContinuationOfRunId` 链等待终态（`ThreadManagementService.ts:567-578, 1022-1033, 1106-1109`）——等待被切断 run 的调用方在其 continuation 结束前不结算。

### Provider continuation 唤醒

后台任务完成、delegated completion 等适配器唤醒请求由 `ProviderContinuationService` 消费，统一以 `queue_after_active` 消息派发（`createdBy: "agent"`；`creationSource` 按投递通道区分 server/provider）（`apps/server/src/orchestration-v2/ProviderContinuationService.ts:20-27, 240-292`）。delegated completion 投递先对 run cohort 的 generation/messageId 校验，过期即弃（29-51）；失败按指数退避重试（上限 5 秒），按线程串行，实例禁用时改为 dispose（62-345）。

## Settlement 与 Idle Compaction

### 会话结算（settle）

两套机制：

1. 请求驱动的 `settleAfterRun`：等 run 终态（上界 `SETTLE_AFTER_RUN_WAIT_MS = 24 小时`，`ThreadManagementService.ts:603`），只接受 `completed`；结算请求之后 agent 自己发起的 PR watch 必须存活（1138-1146）；后续 run 中只要有一条人类消息（非通知、非委派完成）就保持活跃，纯自动 follow-up 必须处于 queued/completed 才放行（1147-1198）；最终以带 `expectedLatestRunId` 守卫的 `thread.settle` 命令结算，并在事件流上重试竞态失败（1199-1228）。`settleThread` 在线程仍有活跃 run 时转为 `settleAfterRun`（返回 `settlesWhenTurnEnds`），否则直接结算（1231-1249）。
2. 自动侧栏结算（ThreadSettlementService）：全量 sweep 每 1 分钟一次（810-815），另由事件驱动单线程 sweep（run 终态、subagent 结束、provider thread/session 更新、可结束后台工作的 turn item、PR link/sync）（750-800）；PR merge 事件触发全量重扫（826）。

自动结算候选条件（`apps/server/src/orchestration-v2/ThreadSettlementService.ts:161-178`）：未归档、无 settledOverride、未 pin、未禁用自动结算、无 pending 运行时请求、无 pending 客人消息、无活跃 run、后台任务不持有完成、无 PR watch 任务、2 分钟排队 turn 宽限窗外（`QUEUED_TURN_START_GRACE_MS`，50；114-136）、不处于有效贪睡（181-211；失败唤醒打破贪睡）。结算时间决策（213-263）：PR 链接必须有快照；open 链接阻止 merge 判定；merge（`autoSettleOnMerge`）或 close 发生在用户锚点之后 → 以活动时间为 settledAt；否则按 `sidebarAutoSettleAfterDays` 不活动天数（上界即配置天数，无默认强制）；`sidebarAutoSettleKeepPullRequests` 使带 PR 的线程豁免不活动结算。subagent 线程随父线程结算（372-383）。结算动作（settle 脚本、终端关闭）按 settledAt 幂等执行一次（700-748）。

### settle 时的项目脚本与终端清理

`thread.settled` 事件触发 `cleanUpSettledThread`（`apps/server/src/orchestration-v2/ThreadSettlementService.ts:698-750`），按 settledAt 幂等——每线程记录上次执行时的 settledAtMs，重复 sweep 不重跑：

1. 先 `terminals.closeOnSettle({ threadId })` 关闭带 `stopOnSettle` 标记的终端与子进程；该标记来自脚本契约的 `stopOnSettle`，在脚本终端 open 时写入、可就地更新（`apps/server/src/terminal/Manager.ts:326,3292,3319,3916`）。
2. 关闭与 worktree I/O 之后复核线程仍为 settled 且 worktree 存在，才执行脚本；共享父 worktree 的 subagent 线程跳过（父 worktree 属于父线程）；然后以 trigger `settle` 调 `ProjectSetupScriptRunner` 运行 `runOnSettle` 脚本并观测 completion，启动后 completion 异步等待、失败只记日志（`ThreadSettlementService.ts:703-742`）。执行器机制（shell 包装、完成哨兵、每次运行独立的 settle 终端 id）见 [workspace-checkpoints](workspace-checkpoints.md) 的项目脚本节。
3. `async` 与 `previewUrl` 不参与 settle 联动：`async` 仅对 `runOnWorktreeCreate` 生效（agent 是否等脚本退出），`previewUrl` 只在桌面端手动运行时打开预览（`packages/contracts/src/t3ProjectFile.ts:55-75`）。

### Idle compaction（Claude 专属，beta）

触发窗口由 prompt 缓存过期时间推导（`apps/server/src/orchestration-v2/IdleCompaction.ts:32-106`）：最新 run 必须 completed 且其消息不是 `/compact`（"一次空闲只压缩一次"，63-64）；无 pending 运行时请求、无 pending merge-back transfer、无 pending 后台工作（66-83）；活跃 provider thread 必须是该线程当前 claudeAgent 实例上的原生会话（84-94）；最新用量不低于 `MIN_CONTEXT_TOKENS`（注释：Claude 的 idleCompaction 默认 200K、下限 100K，低于该值冷读便宜，6-9）；缓存过期时间已知且未过（100-105）。窗口 = `[过期前 2 分钟, 过期]`（`LEAD_MS`，10-12）。

`IdleCompactionService` 监听 `run.updated(completed)` 事件起定时器，按线程为键、新完成的 run 接管旧定时器；到点以确定性 command id（每 (thread, run) 一次）派发可见的 `/compact` 消息（`idleCompaction: "beforeCacheExpires"`，`start_immediately`）（`apps/server/src/orchestration-v2/IdleCompactionService.ts:33-141`）。定时器驻留内存——服务器重启会跳过等待中的压缩（22-27）。

## 附件（AttachmentClaims）

pending 上传的附件在发送边界被"认领"（`apps/server/src/orchestration-v2/AttachmentClaims.ts:67-172`）：校验 provider 附件上限与 id 去重（72-79）；按线程规划落位并校验存储大小与声明一致（114-118）；规范化 svg 命名与 mime（123-127）；不可中断地复制文件与 `.txt` 文本提取副车（141-165），失败即回滚已认领副本。

释放纪律（45-64）："只在 dispatch 前或证明未被接受后移除部分认领"。ThreadMessageIntake 在三类入口（dispatch、sendToThread、launchThread）统一接线：dispatch 前失败按 `dispatchWasNotAccepted` 释放；接受后按消息事件实际保留的附件释放多余副本（`ThreadMessageIntake.ts:40-58, 199-213, 221-229, 262-291`）。线程删除把附件清理排队为 `attachment.cleanup` effect（`ThreadDeletion.ts:230-238`）。

## 定时任务与 Webhook

### 调度骨架

`scheduling/Scheduler` 每 5 秒 tick 一次，逐个触发注册的到期源；单个源上一轮未跑完时跳过本轮（permit 非阻塞）；"到期工作等待启动恢复完成"（`apps/server/src/scheduling/Scheduler.ts:19-53`）。`DueHint` 记录最近到期时间让空闲 tick 跳过 SQL，写路径失效提示，10 分钟为兜底上限（`apps/server/src/scheduling/DueHint.ts:1-30`）。

### 定时任务（ScheduledTaskService）

调度类型 `once/interval/fixed_time/webhook`；interval 下限 60 秒（`packages/contracts/src/scheduledTask.ts:25`；`apps/server/src/scheduledTasks/Schedule.ts:13-46`）。fixed_time 错过超过 10 分钟宽限即视为 missed，改期并注明原因（`Schedule.ts:73-82`；`ScheduledTaskService.ts:1300-1309`）。`runDueTasks` 并发为 1，开跑前重读任务使暂停/删除的任务失效；循环任务同一 prompt 仍在队列时跳过本次并记 "previous occurrence still queued"（`ScheduledTaskService.ts:972-982, 1300-1325`）。

线程绑定模式（`packages/contracts/src/scheduledTask.ts:231-240`）：

- `new_thread`：每次运行 launch 新线程（线程不回绑）。
- `continue`：首次运行 launch 并回绑线程（`bindThread` 原子 UPDATE，线程被删则级联清任务，`ScheduledTaskService.ts:871-887`），后续运行以 `mode: "queue"` 发送到绑定线程。
- `fresh_session`：同绑定线程，但发送带 `freshContext: true`（新 provider 会话）。

commandId/messageId 按 `(task, startedAt, trigger)` 确定性生成，重放幂等（1016-1019）。结果回收：`recordRunOutcome` 最多等 24 小时（`RUN_OUTCOME_WAIT_MS`，313）run 终态；一次性任务完成后即删除（"已耗尽"，909-917）；失败从最近 root provider failure 取错误消息；消息被提升为 steer（run cancelled 且消息并入运行中 run）不算失败（919-937）。服务器重启遗留的 `running` 行启动时判失败 "Run was interrupted by a server restart." 并改期（1319-1345）。编辑任务时调度未变则保留 `next_run_at`——改标题或提示不得推迟或复活到期运行（1462-1470）。

### Webhook 触发

入口路由 `/api/hooks/{hookId}/{token}`（`WEBHOOK_ROUTE_PREFIX`，`ScheduledTaskService.ts:82`；端点在 378-395）。HTTP 层（`apps/server/src/scheduledTasks/webhookRoute.ts`）：原始 body 上限 1 MiB（17，relay 同限制）；HEAD 探测 405（44-50）；relay 投递需签名证明才采信其 delivery id/接收时间与 traceparent（93-110）；结果映射 accepted→202、not_found→404、rejected_signature→401、disabled→409、blocked_by_policy→403、rate_limited→429、expired→410、error→500（120-140）。

签名校验（`apps/server/src/scheduledTasks/webhookVerification.ts:22-46`）：配置化 header/prefix/encoding（hex|base64）的 HMAC-SHA256，常量时间比较（8-19）。触发管理侧限制（`ScheduledTaskService.ts:86-95`）：投递日志保留 50 条、dedupe/过滤记录各 20 条、每任务排队上限 20（超限 `queue_full`）、每任务速率 60/分钟（超限 `rate_limited`）、日志体/提示各 64 KiB。dedupe 产生 `pending/coalesced/duplicate` 三类结果（2350-2395）；模板渲染报告缺失字段（`webhookTemplate.ts:4-14, 154-175`），渲染后提示超长即失败入库（2400-2412）。持久化的 pending 投递行由调度源 `webhook-coalescing` 按任务逐个排干（每任务一个 worker 等允许、按 due_at 顺序；running 行保留其已发送的 prompt 以便恢复）（2529-2645）。`runWebhookDelivery`（2030）让 webhook 与 scheduled/manual 走同一条 `runTask` 路径，仅 prompt 由模板渲染而来。

## 边界与相邻文档

- 命令回执、事件存储、EffectOutbox 的实现细节（本文仅引用其语义：`commandId` 幂等、进程绑定 effect 取消、`provider-runtime.continue`/`provider-turn.start`/`checkpoint.capture` effects）归 [orchestration-core.md](orchestration-core.md)。
- 运行时请求（审批、结构化问题、密钥请求）的投影与恢复策略归 [permissions-approvals.md](permissions-approvals.md)；本文只涉及其取消与降级（`not_resumable`、user_input → message 能力）。
- 检查点捕获/回滚的 Git 机制归 [workspace-checkpoints.md](workspace-checkpoints.md)；本文只约定 `waiting → completed` 的提升点与 stopped run 的回滚点捕获。
- 周期性后台活动（git fetch、provider health 刷新、电源采样、机会性扫描）的暂停条件、客户端活动租约与 run 间防睡眠保活归 [usage-observability.md](usage-observability.md) 的后台活动策略节；PR 分支发现兜底扫描等消费方见 [source-control-delivery.md](source-control-delivery.md)。
