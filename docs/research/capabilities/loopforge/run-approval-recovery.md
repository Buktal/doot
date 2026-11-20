# LoopForge 审批与可恢复运行（SOP 引擎侧）

源码基线为 `6f606cf2a7354f05d1dbf2085f4eb832b7e89ccb`（2026-11-19）。本文覆盖 SOP 引擎侧的人工关口操作集与 decision 留痕、「待我确认」跨运行收件箱页、运行租约 + Generation 写栅栏、服务重启恢复（ResumeInterruptedRuns）、工作区检查点/恢复链路与空闲回收上界。对话（Main Bot）侧三档确认模式与 PreToolUse 审批网关见 [conversation-workbench.md](./conversation-workbench.md)，门禁（VerificationGate 三模式与 `submit_gate_result` 终态）的定义见 [sop-orchestration.md](./sop-orchestration.md)。

## 关口等待：waiting_approval 的入口

关口统一落在一个节点状态上：节点转 `waiting_approval`、`FinishedAt` 记录等待时刻，运行随之转 `waiting`（调度器退出，`internal/engine/node_outcome.go:13-20`、`internal/engine/node_execute.go:141-151`）。到达该状态的路径不止 `approval` 节点一种：

| 入口             | 触发条件                                                                                                                                                 | 留痕                                                                                                                                           |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 人工关口节点     | `approval` 类型节点执行即等待；等待理由由 `ApprovalWaitReason` 生成（上游已完成步骤、确认后继续的下游、`rejectTo` 打回目标、节点审查要求），拼进等待消息 | `gate.waiting` 事件（`internal/engine/node_execute.go:372-397` · `internal/domain/approval_reason.go:11-45`）                                  |
| 必选 manual 门禁 | Agent 节点执行成功后存在 `mode=manual, required` 的门禁或必选介入点                                                                                      | `gate.waiting`「等待人工验证」（`internal/engine/node_execute.go:1094-1097`）                                                                  |
| 对话轮次用尽     | 执行器返回 max turns 类错误                                                                                                                              | `agent.turns.exhausted` 事件，Activity「对话轮次用尽，等待确认是否重试」（`internal/engine/node_execute.go:1025-1035`）                        |
| 失败策略转人工   | 终态决策为 human、门禁 `onFailure=human`、MR 门禁不可核验、`submit_gate_result` 缺失且无可恢复 session 等                                                | `gate.waiting`「Agent 请求人工确认」（附 ActionRequired 或截断到 300 字符的失败详情）（`internal/engine/node_execute.go:1036-1052,1208-1215`） |
| 自修正耗尽       | Loop 开启且 `onExhausted=human`，迭代用完仍失败                                                                                                          | `agent.loop.exhausted` 事件（`internal/engine/node_execute.go:1053-1063`）                                                                     |
| 返工预算耗尽     | Agent 终态为 rework 但 `RejectTo` 节点的 `MaxReworks` 已用尽：不按 failed 终止，而是停人工门（批准=接受当前上游结果继续，其余仍由人定）                  | `gate.waiting`，Error 写明预算与 Agent 理由（`internal/engine/node_outcome.go:60-77`）                                                         |
| 用户暂停         | 暂停请求打断在执行节点                                                                                                                                   | `node.paused`，Activity「已由用户暂停，等待补充信息」；脚本节点提示继续后将从头执行（`internal/engine/node_outcome.go:186-208,266-294`）       |

例外：基线对齐运行（`BaselineAlignWorkflowID` 或 `AlignOnly` 仓库）的 approval 节点无需人工确认，执行与恢复路径都自动通过并记 `gate.auto_approved` 事件（`internal/engine/align.go:38-89` · `internal/engine/node_execute.go:372-389` · `internal/engine/run_recovery.go:128-147`）。

## 人工关口操作集

所有控制操作共用前置：引擎本地 `stateMu` 串行化；执行实例上工作区若绑定在别的实例（`workspaceBlocked`）则拒绝并提示到绑定实例操作；随后获取运行租约；关闭的工蜂 Issue 拒绝一切放行类决策（`internal/engine/run_ops.go:140-166,444-459` · `internal/engine/run_recovery.go:35-48`）。操作完成后 `persistControlDecision` 落盘：决策使运行回到 running 时清掉 cancel/pause 请求位；带节点期望（聊天卡片场景）时用 `PutRunAtRevision` 按运行 Revision 做条件写，否则普通写入；本实例执行则重新拉起调度协程，非执行实例（API 进程）替已死 worker 释放其租约（`internal/engine/run_ops.go:14-45` · `internal/repo/runs.go:1945-1951`）。

### Approve / DeclineRetry

Approve 要求节点处于 `waiting_approval`，直接标记 `succeeded`、运行回 running，写 `decision` 类产物 `decision.md`（正文 `# Approval` + 人工附言）、`gate.approved` 事件与控制遥测（`internal/engine/run_ops.go:140-179`）。DeclineRetry 是轮次用尽后的否定分支：节点转 failed（Error「对话轮次用尽，人工选择不重试」）、运行转 failed，记 `agent.turns.declined` 事件与遥测，不产 decision 产物（`internal/engine/run_ops.go:924-958`）。

### Reject

打回目标取请求显式 `targetID`，否则用节点 `rejectTo`；`MaxReworks > 0` 且目标 `ReworkCount` 已达上限时报「rework limit reached」（`internal/engine/run_ops.go:294-313`）。语义：目标节点及其全部后代重置为 pending（清 Error/Output/ChildRunID/FinishedAt），目标节点 `ReworkCount+1` 并把打回理由与人工附言记为 `Feedback`；仍在 reset 范围内执行的并行兄弟被计为中断（重跑算新 attempt 而非续断），其节点执行被取消；reset 范围内引用的子 SOP 运行被异步取消；节点绑定（Agent/执行器/onFailure/rejectTo/重试策略/上限）从最新发布的 SOP 版本叠加（`internal/engine/run_ops.go:314-351,960-995`）。引擎侧自动打回（节点失败且配置 reject、或 Agent 终态 rework）走同一入口，返工预算用 `max(1, MaxReworks)`（`internal/engine/node_outcome.go:50-87,144-166`）。

### Retry

重开已停止的流程：目标节点与后代重置 pending，保留运行本身、已成功上游节点及其冻结产物（`internal/engine/run_ops.go:543-601`）。约束与语义：

- 允许 `waiting`/`failed`/`cancelled` 与「已成功运行的重放」；running 或仍有活动节点时拒绝。空 nodeID 从中断节点续跑（`resumeNodeID` 依次选失败/取消节点、就绪节点、兜底第一个未成功节点）（`internal/engine/run_ops.go:479-490,997-1025`）。
- 显式指定节点重跑要求上游全部成功；工作区已清理（cancelled 或 `WorkspaceCleanedAt` 非零）时只有显式节点或成功重放才可继续（`internal/engine/run_ops.go:488-494`）。
- 人工重试在节点耗尽配置的自动尝试时恰好追加一次：`MaxAttempts` 提升为 `Attempt+1`（`internal/engine/run_ops.go:353-358,528-533`）。
- 已清理工作区先恢复快照（见下文），取消/等待残留的 runner 清理任务，重置清理标记并丢弃旧沙箱容器；成功运行重放整个 SOP 时也先丢弃容器，避免继承上次尝试污染的环境（`internal/engine/run_ops.go:495-527,545-555`）。
- 与本次取消一并停掉的并行分支视为非自身失败，一并复活，否则无人再调度它们（`internal/engine/run_ops.go:556-572`）。
- 重试原因与人工附言记入目标节点 `Feedback`（脚本节点丢弃附言）；记 `node.retry_requested` 事件（含复活分支清单）与遥测；关联 Issue 转 `in_progress`、Task 转 running；stale 子 SOP 运行被取消（`internal/engine/run_ops.go:573-629`）。
- 子 SOP 被重试或 Pass 恢复后，因该子运行失败而失败的父流程自动接上：父节点重放并跟随已恢复的子运行而非新开一个，沿链向上递归（`internal/engine/run_ops.go:395-435`）。

### Pass

仅作用于脚本节点（`script`/`command`）：失败的运行上失败的脚本节点可标记 `succeeded` 继续下游而不重新执行；被用户暂停卡在 `waiting_approval` 的硬脚本同样可 Pass（重跑无益的场景）。写 `decision.md`（正文注明是在节点失败后或运行暂停中通过）、`node.passed` 事件与遥测（`internal/engine/run_ops.go:181-269`）。

### Pause / ResumePaused

Pause 先持久化 `pause_requested` 位（仅 running/waiting 可置位），递归暂停 running 的子 SOP 运行，取消 runner 任务，跨进程通知持有者中断；本进程无调度协程且租约可取时直接落 `pauseAt`（`internal/engine/run_ops.go:106-138` · `internal/repo/runs.go:1876-1935`）。`pauseAt` 把 running/pending_input 节点停到 `waiting_approval`（脚本节点 Activity 提示继续后从头执行），运行转 `waiting`（`internal/engine/node_outcome.go:266-294`）。Pause 不终态化运行、不销毁工作区，停在人可补充上下文的决策点（`internal/engine/run_ops.go:106-108`）。

ResumePaused 与审批是独立操作，不动普通人工关口。子 SOP 先于父恢复；runner 任务仍在停止时拒绝（等待远端进程退出）；恢复前若工作区已回收先原地恢复快照。用户暂停节点按 Activity 含「用户暂停」识别（`isUserPausedNode`）：Agent 节点把 `SessionID` 转入 `ResumeSessionID` 续 CLI 会话并附加人工补充信息，脚本节点回 pending 重跑。无停驻节点时识别群协作「切回 SOP，等待继续」检查点（`group.sop_restored` 事件）；仍无则只清暂停标志继续图（finished SOP 回调度器收敛、pending 继续、空闲群回 waiting），普通人工门禁始终不被 Resume 代批（`internal/engine/run_ops.go:632-813,868-901`）。

### Cancel

排队中运行直接取消出队；终态但残留活动节点的运行强制收敛（`forceTerminate`）；waiting 运行无活动进程可确认请求，同步终态化（`cancelled`），保证纯控制面 API 进程总能取消审批/暂停记录；活运行则持久化 `cancel_requested`、递归取消子运行、取消 runner 任务、通知或本进程中断裂程，均不可得时取租约后按孤儿收敛（`internal/engine/run_ops.go:47-104` · `internal/engine/lifecycle.go:120-156`）。运行终止时仍 running 的节点被收敛为 cancelled，避免卡死协程把节点留在 running 使后续重试找不到目标（`internal/engine/node_outcome.go:348-349,390-408`）。

### RefreshRunSOP

仅停止的运行（waiting 或终态、无活动节点）可把冻结的 `WorkflowSnapshot` 换成最新发布 SOP：同 ID 已完成节点保留结果，新节点 pending，已物化的沙箱环境冻结不换（`SandboxProfileID`/`SandboxSnapshot` 保持原值）。版本无变化时为空操作。记 `run.workflow_refreshed` 事件（`internal/engine/run_ops.go:815-866`）。

## 「待我确认」收件箱页

管理页的「待我确认」（导航文案 `web/index.html:96-98` · 视图标题 `web/app.js:1784`，`web/app/approvals.js`，文件头注释「待办验收」）把跨运行的等待关口聚合成一个收件箱：从运行列表筛 `status=waiting` 的 SOP 运行，排除工作区运行、已退役群协作与自动通过不再等人的基线对齐；登录用户只看分派给自己的流程，`responsibleUserId=0` 的历史/无主流程对所有人可见，避免升级后旧数据被藏没（`web/app/approvals.js:333-346`）。首屏单独拉一次 `/api/runs` 预取以点亮导航徽标（`/api/bootstrap` 不带 runs，347-348）。

收件箱复用单运行的操作集而非另起语义。等待理由由 `approvalWaitReason` 按 `internal/domain/approval_reason.go` 同规则同文案在页面重放（`web/app/approvals.js:30-49`）；每条带人工补充上下文输入框，提交时并入 `context` 字段并追加进 `reason`（`withHumanContext`，11-16）；按钮集对应上文操作集——通过、退回上游、补充信息重跑当前节点、轮次用尽的「不重试」、脚本 pass、暂停、换最新 SOP（`bindWaitingActions` 323-332；`approve`/`reject` 353-354 · pass 175 · retry 256 · decline-retry 258 · refresh-sop 311 · pause 263），全部打同一批 `/api/runs/:id/*` 端点，完成后刷新收件箱并联动需求抽屉。排队中的运行不可直接操作，先取消排队（22）。批量模式仍是「每次运行 × 节点」一次判定，只把同一组逐条执行并汇总结果，批量通过不携带卡片里填的补充上下文（359-361,397,414）。

## 决策留痕

每次人工决策落在四处，随运行快照持久化：

- 事件流 `Run.Events`：`gate.approved`、`gate.rejected`、`node.retry_requested`、`node.passed`、`run.resumed`、`agent.turns.declined`、`run.workflow_refreshed` 等（`internal/engine/run_events.go:17-19`）。
- 控制遥测 `Run.Telemetry`：`appendControlTelemetry` 以 `category=verification` 记录同一动作，供时间线审计（`internal/engine/run_events.go:284-288`）。
- 产物：Approve/Pass 各写一份按 attempt 归属的 `decision` 产物 `decision.md`，正文含决策类型与人工附言（`internal/engine/run_ops.go:169-174,252-261` · `internal/engine/artifacts.go:411-419`）。
- 人工附言：`recordHumanContext` 把附言追加进 `Run.HumanContext`（多条以分隔线累积）并写 `human-context` 产物 `human-context.md`；单条附言截断到 8000 字节。附言在下次执行时物化为工作区 `human-context.md`（rename 原子替换，避免并行分支读到截断文件）（`internal/engine/human_context.go:10-48,50-79` · `internal/engine/node_execute.go:528-531`）。

Reject/Retry 的理由走目标节点 `Feedback`（下轮提示词的 `{{feedback}}`），Pause/Resume 的附言走续跑提示（「操作员补充了以下信息，请结合它继续」），均不产 decision 产物（`internal/engine/run_ops.go:336,580,781-799` · `internal/engine/node_execute.go:743-755`）。

## 运行租约与 Generation 写栅栏

运行行上持久化 `OwnerInstanceID`/`Generation`/`LeaseUntil` 三个租约字段。实例 ID 默认 `host-pid`，租约 TTL 默认 30 秒（启动参数可覆盖）（`internal/engine/engine.go:101-135` · `cmd/agentflow/main.go:148-166`）。

- 获取：`TryAcquireRunLease` 在行锁事务内判定——他人有效租约报 `ErrRunLeaseHeld`；Generation 不匹配报 `ErrRunLeaseLost`（唯一例外 0→1 首取）；换主接管、或同主对已停运行重新取租约时 Generation 递增（`internal/repo/runs.go:1112-1151`）。
- 续约：执行调度器的心跳协程每 `leaseTTL/3` 续约并顺带读取控制请求位；`RenewRunLease` 按 (owner, generation) 条件更新，RowsAffected≠1 即失租，调度器自取消；续约失败重试 3 次、间隔 1 秒（`internal/engine/node_execute.go:31-57` · `internal/repo/runs.go:1153-1164` · `internal/engine/run_recovery.go:83-101`）。调度器退出时释放租约（`internal/engine/node_execute.go:73-81`）。
- 归属判定：`ownsRun` 要求本实例启用执行、owner 为本实例、`Generation > 0` 且租约未过期（`internal/engine/run_recovery.go:14-19`）。

写栅栏保证接管后旧实例的迟到结果既不覆盖重置也不重复调度：

- 节点结果提交的唯一入口 `shouldCommitNodeOutcome`：Generation 不符直接丢弃；节点必须仍处于 running/pending_input；成功结果容忍 attempt 已被重试抬高（活 agent 通过了门就不丢），失败结果按 attempt 精确匹配（`internal/engine/node_outcome.go:30-48`）。
- 状态写路径 `updateRunAtErr`：活状态运行存在他人有效租约时整体跳写（`internal/engine/run_state.go:34-45`）。
- 收尾栅栏 `finishAt`：Generation 或归属不符时仅当 `canSettleUnowned`（图确实已收敛到同一终态，且非「计划集成未完成」的成功）才允许写入；终态幂等；失败收尾在有活动节点时忽略；已被打回清除的失败收尾丢弃（`internal/engine/node_outcome.go:304-358` · `internal/engine/lifecycle.go:80-102`）。`pauseAt`/`parkForResumeAt` 同样带 Generation+归属双栅栏（`internal/engine/node_outcome.go:230-249,266-272`）。
- 聊天卡片决策的乐观并发：`NodeExpectation` 绑定卡片展示时的节点状态/attempt/reworkCount，不符即拒绝；落盘走 `PutRunAtRevision` 的 Revision 条件写（`internal/engine/bot_control.go:8-25` · `internal/repo/runs.go:1945-1951`）。
- 节点执行注册表：每个在飞执行按 (run, node, attempt) 注册取消句柄；调度心跳 `reconcileNodeExecutions` 发现持久化节点已被控制决策重置或换 attempt（含在其他实例上做出的）即取消旧执行、释放节点锁——其结果本就会被写栅栏丢弃（`internal/engine/parallel_exec.go:85-157` · `internal/engine/node_execute.go:50-54,354`）。
- 跨进程中断：`RequestRunCancel`/`RequestRunPause` 只写持久位（仅 running/waiting），worker 心跳每 `leaseTTL/3` 读到即自停；API 侧同时按实例注册的 interrupt URL（`/internal/runs/{id}/interrupt`，共享 token 常量时间比较鉴权）立即唤醒持有者，实例心跳按 `leaseTTL/3` 发布自己的控制 URL（`internal/repo/runs.go:1870-1935` · `internal/engine/node_execute.go:50-53` · `internal/engine/run_control.go:34-45,56-86,116-190`）。

工作区绑定是租约之外的粘性约束：首次物化后运行记住 `(WorkspaceHost, WorkspaceRoot)`，控制决策与清理拒绝跨绑定实例操作；绑定宿主下线且含代码工作区时运行按失败收敛（节点从不推中间提交，改动随宿主丢失），并把绑定迁回本机让重跑从新检出开始（`internal/repo/runs.go:1179-1205` · `internal/engine/run_recovery.go:21-64,221-240`）。

## 服务重启恢复（ResumeInterruptedRuns）

`StartClaimLoop` 每 2 秒在执行实例上跑一遍 `ResumeInterruptedRuns`（`internal/engine/run_state.go:130-152`）。单轮顺序（`internal/engine/run_recovery.go:103-251`）：

1. 分桶晋升排队运行（PromoteQueuedRuns），失败桶不阻断后续恢复。
2. waiting 且等待审批的对齐运行：租约空闲则接管并自动通过关口。
3. waiting 且带取消请求：接管租约、取消 runner 任务、按孤儿收敛为 cancelled（审批/暂停运行本无调度器，竞态取消请求由恢复循环兜底结算）。
4. running 但图已完备：按收敛状态结算；「计划集成本完成」的成功除外（此时结算会删掉正在推送的检出）。
5. 其余 running：本实例无调度协程且租约过期才接管。绑定在存活他宿主的运行不可恢复执行，但 cancel/pause 只写运行状态，仍须接管结算；绑定宿主已消失的按工作区丢失收敛并迁移绑定；否则重置在飞节点、记 `run.resumed`（含 generation 与前持有者）后 `resume` 拉起调度。

停在人工关口的运行不被动：Approve/Retry 随时可续（`internal/engine/run_recovery.go:103-106`）。

中断不消耗 MaxAttempts 的机制：实例退出或沙箱中断时，在飞节点被重置为 pending 并把 Activity 置为「执行实例退出，等待恢复」/「沙箱执行中断，等待恢复」，Agent 节点把 `SessionID` 存入 `ResumeSessionID`（脚本节点清空，恢复即从头重跑）；下次执行时 `continuingInterruptedAttempt`（有 attempt、无 Error、Activity 含「等待恢复」）判定为续跑，不再 `Attempt++`（`internal/engine/node_outcome.go:210-264` · `internal/engine/lifecycle.go:11-53` · `internal/engine/node_execute.go:328-348`）。续跑提示词固定「请从刚才中断的位置继续执行。」并附操作员补充；CLI 会话已不在该执行机器上时丢弃续跑目标、整个节点重新开始（`internal/engine/node_execute.go:750-755,1173-1206`）。调度协程被取消时的收尾按优先级分流：暂停请求→`pauseAt`，取消请求→终态 cancelled，图已完备→结算，否则挂起等待接管（`internal/engine/node_outcome.go:210-228`）。

配合的运维语义：`Drain` 让实例停止认领并停车在飞运行（等待 CodeBuddy 节点自然结束会超出 systemd 停止时限而被 SIGKILL），供替换 worker 接管（`internal/engine/run_recovery.go:264-296`）；控制决策刚重开运行而旧调度器尚未退净时，`resumeAfterSchedulerRelease` 在一个租约 TTL 内等待槽位释放后重拉，保证持久化的 running 状态不悬空（`internal/engine/run_recovery.go:314-359`）。

## 工作区检查点与恢复

### 对话工作区按轮租约

对话工作区（含对话型 SOP 运行与群协作）的快照元数据持久在 `run_workspace_checkpoints`：租约 token/到期、`SavedAt`/`SHA256`、保存失败计数与退避时间、`FollowUp`、`RestoreStatus`、`ReleasedAt`（`internal/repo/workspace_checkpoints.go:17-44`）。租约期固定 15 分钟（`workspaceUseTerm`）。

- 取用：前台轮次 `BeginConversationWorkspaceUse` 可抢占后台保存的租约（保存必须按 token CAS 收尾，无法影响新使用）；执行/恢复/维护租约互相排斥（`internal/engine/conversation_workspace.go:44-59` · `internal/repo/workspace_checkpoints.go:79-86,115-183`）。
- 轮末保存：同步路径 `EndConversationWorkspaceUse` 先保存再释放；异步路径 `EndConversationWorkspaceUseAsync` 前台只把租约无缝移交为 `save:` 前缀的保存 token，压缩/上传/发布在后台 5 分钟预算内进行，保存 watcher 每 100ms 校验租约仍归属，被前台接管即取消并不报错（`internal/engine/conversation_workspace.go:96-107` · `internal/engine/conversation_workspace_save.go:13-92` · `internal/repo/workspace_checkpoints.go:88-111`）。
- 保存失败退避：失败计数上限 12，下次尝试时间按 `min(5min·2^(n-1), 6h)` 指数退避（`internal/repo/workspace_checkpoints.go:234-239`）。
- 死轮遗留租约：被收割轮次持有的前台租约由 `ReleaseAbandonedWorkspaceUse` 释放，token 必须匹配且续约静默超过心跳时限，防止误放活着持有者的租约（`internal/repo/workspace_checkpoints.go:366-408`）。
- 会话切换：`ReleaseWorkspace` 标记 `released_at`，空闲清扫不必等满空闲期即可保存回收（`internal/engine/conversation_workspace.go:64-68` · `internal/repo/workspace_checkpoints.go:419-429`）。

### 快照捕获与分块传输

快照为 tar.gz（BestSpeed）流，排除项两层：`.agentflow` 恢复侧绝不还原；`node_modules`/`.cache`/`__pycache__`/`.zvec-grep` 捕获时跳过（作为 Git 跟踪文件保留的除外）。尺寸上界：内联 RPC 12 MiB、归档 512 MiB、分块 4 MiB、展开后 2 GiB——「存不下的有界归档绝不允许授权删除工作区」（`internal/runtime/workspace_checkpoint.go:20-39`）。

本地工作区直接打流存库：`SaveWorkspaceCheckpointStream` 先读 12 MiB 前缀，小的仍存内联列，超过则按 4 MiB 分块落 `run_workspace_checkpoint_chunks` 行、按租约 CAS 发布 manifest（失败保存不能覆盖上一份归档，崩溃残留的分块行一小时后过期清理）；执行机器/远宿主走分块协议：导出（export/read/close）与上传（upload/append/commit）均带 manifest 的 SHA256 与偏移校验，下载侧逐块核对哈希；对旧执行器回退单次 inline 快照（≤12 MiB），大归档绝不当一次巨大 RPC 重试（`internal/repo/workspace_checkpoint_chunks.go:16-113` · `internal/engine/workspace_checkpoint_stream.go:20-59,95-172,241-292`）。恢复前先探测远端目录是否仍在：只有确认缺失才允许重传，busy/离线宿主绝不触发二次恢复（`internal/engine/workspace_checkpoint_stream.go:174-235`）。

### 恢复链路

`WorkspaceRestoreStatus` 是持久状态机（idle/restoring/failed/ready），刷新或另一 API 实例看到的是同一个后台恢复而非竞争传输；租约过期却停在 restoring 的按中断报告「工作区恢复已中断，请重新发起重跑」（`internal/engine/workspace_restore.go:14-43` · `internal/repo/workspace_restore.go:9-24` · `internal/repo/workspace_checkpoints.go:150-158`）。`StartWorkspaceRestore` 认领恢复租约后立即应答，后台操作 10 分钟有界（低于 15 分钟租约期），期间对 `ErrWorkspaceInUse` 每秒重试；恢复在绑定工作区时即清运行的 `WorkspaceCleanedAt` 并按恢复宿主重绑（早于剩余收尾工作完成），其后 `FinishWorkspaceRestore` 记录结果——失败或被中断的恢复不会被报成 ready（`internal/engine/workspace_restore.go:48-105` · `internal/repo/workspace_checkpoints.go:286-312`）。

SOP 侧接入点：Retry 发现工作区已清理时先 `restoreCheckpointBeforeExecution` 再重置节点（`internal/engine/run_ops.go:495-502`）；ResumePaused 前调用 `RestoreConversationWorkspaceIfNeeded`（`internal/engine/run_ops.go:671-674`）。节点实际启动时 `restoreCheckpointForExecution` 对临时占用（聊天轮尚未释放租约）每 100ms 轮询等待直至节点执行上下文取消，且不消耗节点 attempt——「临时争用不得算作节点失败」（`internal/engine/conversation_workspace.go:398-455`）。

## 空闲回收与上界

终态语义直接决定回收：成功/取消的运行在收尾时立即释放工作区（控制面与低容量 Runner 磁盘保持有界；带静态预览的成功运行先走预览终结器再回收）；失败运行保留工作区供重试（`internal/engine/node_outcome.go:361-377`）。清扫循环 `sandboxSweep` 每 20 秒跑一轮：检查点传输清扫、预览归档对账、终态工作区清理对账、`reclaimSandboxes`（孤儿目录/容器/镜像缓存回收，活跃集合由运行状态与共享会话、检查点运行并集保护）（`internal/engine/workspace_cleanup.go:77-112,241-267,371-401` · `internal/engine/engine.go:111-120`）。

失败/等待运行只丢容器不丢目录：容器仅挂在 `sleep infinity` 上占内存与可写层，失败运行空闲 30 分钟、waiting 运行空闲 2 小时后丢弃容器、保留工作区待查；下次重试/批准/恢复重新获取环境（重建容器并重装环境）。判定要求无 running/pending_input 节点、无活跃工作区操作，受管检查点存在保存错误、活跃租约或未到期 follow-up 时同样保留（`internal/engine/workspace_cleanup.go:403-505`）。需求重新派发替代旧运行时，被替代同 SOP 运行的容器被释放（工作区保留供检查）（`internal/engine/workspace_cleanup.go:269-297`）。

对话工作区空闲 1 小时（`ConversationWorkspaceIdleTTL`）后由清扫保存快照并回收：回收认领（`ClaimCheckpointWorkspaceCleanup`）在事务内校验运行 Revision、终态、检查点已成功保存（`SHA256` 齐备且无错误，否则「工作区未成功保存，暂缓回收」）、无 running 节点；follow-up 会话（持续对话/空闲群）在最近使用后 1 小时内不被回收；保存失败按退避重试（`internal/engine/conversation_workspace.go:17,313-396` · `internal/repo/workspace_checkpoints.go:253-285`）。回收动作失败（含绑定在他人宿主时向 Runner 发 reclaim 请求失败）会重置清理标记由下轮清扫重试（`internal/engine/workspace_cleanup.go:164-239`）。显式 `DeleteRun` 只允许已停止运行，先在两个宿主上排队/执行清理并落任务终态，再删运行及其节点/事件/遥测/日志/产物/检查点行（`internal/engine/workspace_cleanup.go:299-349` · `internal/repo/runs.go:1086-1102`）。

数值上界汇总：

| 资源                    | 上界                                      | 超限策略                                         |
| ----------------------- | ----------------------------------------- | ------------------------------------------------ |
| 运行租约 TTL            | 默认 30 秒（可配置）                      | 过期即可被接管，Generation 递增 fencing 旧持有者 |
| 续约/心跳间隔           | `leaseTTL/3`（约 10 秒）                  | 失租自取消调度器                                 |
| 恢复认领循环            | 2 秒                                      | ——                                               |
| 沙箱清扫循环            | 20 秒                                     | ——                                               |
| 失败运行容器            | 空闲 30 分钟                              | 丢容器留目录，重试时重建                         |
| waiting 运行容器        | 空闲 2 小时                               | 同上                                             |
| 对话工作区空闲          | 1 小时（follow-up 从最近使用起算）        | 保存快照后回收目录                               |
| 工作区使用租约          | 15 分钟                                   | 过期可被前台/恢复抢占                            |
| 后台保存/恢复预算       | 保存 5 分钟；恢复 10 分钟                 | 超时按失败/中断记档，退避或重新发起              |
| 保存失败退避            | 计数上限 12，间隔 `min(5min·2^(n-1), 6h)` | 退避期间空闲清扫不回收                           |
| 快照内联/归档/分块/展开 | 12 MiB / 512 MiB / 4 MiB / 2 GiB          | 存不下即保存失败，绝不授权删除                   |
| 人工附言单条            | 8000 字节                                 | 截断                                             |
| 人工门详情              | 300 字符                                  | 截断加省略号                                     |
