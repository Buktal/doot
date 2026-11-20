# Kettu 会话生命周期与任务编排

源码基线为 `f5fc36b7e820e79683c411b28f0f671fff3dd6a2`（2026-11-19）。本文覆盖会话状态机（创建/加载/恢复/分叉/接管）、轮次（prompt Promise 完成判定、cancel 兜底、steer、排队）、idle-release 闲置释放三模式、carried-context 跨会话携带、子代理与 hand-off、问题卡与 plan 工具、workflow 任务引擎、routines 定时触发、任务板与 Overview 总览页。协议适配与连接建立归 agent-protocol-adapters.md，审批策略与安全归 permissions-and-safety.md，线程持久化存储模型归 data-and-usage.md。 [会话管理器][sessions-head] · [连接契约][connection]

## 会话模型与状态机

`SessionManager`（`src/agent-host/sessions.ts:1080`）持有两类状态：磁盘上的 `SessionRecord`（索引，含 agentId、acpSessionId、projectPath、worktree、parentId、origin 等）与内存中的 `Live`（线程状态、轮次、连接、排队与计时刻度，`src/agent-host/sessions.ts:619-771`）。会话按 `origin` 分类：`user`、`subagent`（`parentId` 指向父会话）、`task`（workflow 步骤会话）、`routine`（定时运行会话）。每会话的关键状态字段：`turn`（进行中的轮次）、`permissions`（待答审批）、`queuedBy`（排队消息归属）、`unansweredCancel`（取消未确认的轮次）、`startedMode`（被代理启动时的模式封顶）、`routineMode/routineScope`、`background/scheduled`（后台工作与定时唤醒计数）。

`SessionStatus` 的取值由线程视图定义；`canSend` 只允许 `ready` 与 `closed`（可重新 attach）两种状态接受新 prompt（`src/agent-host/sessions.ts:10767-10769`），其余状态抛 `busy`（`src/agent-host/sessions.ts:10934`）。轮次期间为 `running`，有阻塞审批时为 `awaiting_permission`，启动失败为 `failed` 或 `auth_required`。

生命周期时序统一在 `SESSION_TIMINGS`（`src/agent-host/sessions.ts:347-359`）：补丁合并 16ms、cancel 兜底 10_000ms、线程 checkpoint 5_000ms、离开前台后闲置释放 60_000ms、前台闲置释放 30 分钟、只读未用释放 60_000ms、缓存 TTL 读取 1_000ms、设置变更后 prepared 会话替换延迟 500ms、列表标题重试 10_000ms。

## 会话创建：create、prepare/adopt 与 startNew

`create`（`src/agent-host/sessions.ts:4182-4321`）是用户与会话工具共用的入口：校验 agent 可用；带 `preparedId` 且无 worktree 请求时先尝试 `adopt` 已 prepared 的会话；子会话（`parentId`）必须与父同项目并继承其 worktree；顶层会话可请求新建 worktree（按 prompt 首行异步命名分支）。首条 prompt 在 `session/new` 返回前就写入线程（`live.first`），保证会话永不以空索引入库。发送窗口已关闭且启动失败时，消息进 `returned` 文件等待下一个窗口取回（`takeReturned`，`src/agent-host/sessions.ts:4448-4457`）。

`startNew`（`src/agent-host/sessions.ts:4770-4910`）执行 `session/new`，随后应用启动选项（记忆值 + 用户选择）；`auth_required` 时会话保留等待登录并挂首条消息（`signInNotice`），quit 期间到达的启动以 `closed` 状态入库并暂存首条消息（`holdFirst`，`src/agent-host/sessions.ts:4917-4942`——消息停在暂停队列队首）。routine 会话在发消息前先套用其 scope 允许的最严模式（`applyRoutineMode`），被代理启动的会话套用 `startedMode` 封顶。

prepared 会话是 New session 菜单的预启动：每窗口一个 slot（`current`/`next`，`src/agent-host/sessions.ts:586-592`），`prepare` 对同参数复用现有一个（`src/agent-host/sessions.ts:4472-4510`）；agent 设置文件变更时标记 `stale` 并以 `settingsDelayMs` 防抖替换（`watchPrepared`，`src/agent-host/sessions.ts:4664-4680`）。发送首条消息时 `adopt`（`src/agent-host/sessions.ts:4721-4761`）把 prepared 会话收编进索引并直接开轮次；未收编的由 `dropPrepared` 从 agent 侧删除、无痕清理（`src/agent-host/sessions.ts:4683-4705`），崩溃遗留的记录由新 host 启动时 `removeLeftovers` 清除（`src/agent-host/sessions.ts:4708-4713`）。

workflow 步骤与 routine 各有专用入口：`createStep`（`src/agent-host/sessions.ts:4323-4374`，`origin: 'task'`，模式封顶且首条消息为步骤 prompt）与 `createRun`（`src/agent-host/sessions.ts:4393-4442`，`origin: 'routine'`，携带 routineMode/routineScope）；两者都在 `session/new` 之前通过 `deps.task/routine.current.sessionCreated` 把会话 id 通报给引擎，保证首个审批请求就有去处。

## 打开与恢复：open、reconnect、revive、retry

`open`（`src/agent-host/sessions.ts:5175-5198`）按序尝试：已在内存直接返回快照；有线程存储页且外部程序未持有时返回存量快照，否则 `revive`；subagent 会话随父会话加载回来；都没有则 `runOpening` 走 `reconnect`。`reconnect`（`src/agent-host/sessions.ts:5262-5347`）按握手能力分派：有 `loadSession` 则重放历史——`prepareReplay` 先 `thread.reset` 父会话与全部子会话（`src/agent-host/sessions.ts:5350-5364`），完成后 `finishReplay` 把未被提及的子会话标记 missing 并下线（`src/agent-host/sessions.ts:5370-5390`），失败置 `partial` 阻止落盘；只有 `resumeSession` 则只绑定不重放，线程为空时插入「历史不可用」通知。曾在外部（Claude Code CLI）使用过的会话由 `takeOutside` 恢复其上一 model/effort/mode 以对齐 prompt cache，但从不恢复 full access（`src/agent-host/sessions.ts:5230-5259`）。

闲置释放与唤回是恢复路径的另一半：`holdReason`（`src/agent-host/sessions.ts:5596-5609`）列出让 agent 留住的七种理由（轮次、attach、后台工作、scheduled 任务、待答审批、上下文读取、side question、工作中的子代理），无理由的会话按 `releaseShownMs/releaseHiddenMs/releaseUnusedMs` 释放连接；`revive`（`src/agent-host/sessions.ts:5933-5984`）等释放完成后从线程存储回填整棵子树（`fill`），外部程序仍持有（`heldBy`）或已在外部写入（`writtenOutside`）时改走 agent 侧历史。`attachStored`（`src/agent-host/sessions.ts:6091-6196`）是唤回的实际 attach：优先 `resumeSession`，失败时 carry 会话回退为从头携带；resume 后发现的模式漂移由 `modeLost` 记录通知并把等待中的 prompt 退回暂停队列队首（`src/agent-host/sessions.ts:6203-6234`）。

`retry`（`src/agent-host/sessions.ts:5528-5586`）按 `Failure` 分类重试：`create` 重跑 `startNew`、`prompt` 用原 entryId 重开轮次、`load/resume` 重跑 `runOpening`（resume 失败可回退为 load 重放）；重启后可从存量线程找到可重试轮次（`retryableTurn`）。

## idle-release：闲置释放的三种模式

前节 `releaseShownMs/releaseHiddenMs/releaseUnusedMs` 是非 Claude Code 会话的固定时序；Claude Code 会话（闲置进程内存占用大，是这套机制的目标）改按 Settings › Agents › Idle sessions 的规则释放（`src/shared/idle-release.ts:1-2`）。规则有三种模式 `IDLE_RELEASE_MODES = ['auto', 'custom', 'never']`：auto 按系统内存定档、custom 用用户自选值、never 对闲置不释放（`src/shared/idle-release.ts:5`）。设置节为 `idleSessions{release, outOfView, inView, limit}`，custom 的档位固定枚举：离开视图 {1, 5, 15, 30, 60} 分钟、视图内闲置 {5, 15, 30, 60} 分钟、闲置进程上限 {不限, 1, 2, 3, 5}（`src/main/settings-schema.ts:200-205`、`src/shared/idle-release.ts:9-13`）。

auto 按每分钟读一次的系统内存定档（`MEMORY_READ_MS`，`src/agent-host/idle-release.ts:17`）：macOS 用 `kern.memorystatus_vm_pressure_level` 压力级加可用比例（free 页数长期接近 0 不可用）、Linux 读 `/proc/meminfo` 的 MemAvailable、Windows 用 `os.freemem` 占比；可用 ≥20% 为 plenty、<10% 为 critical、其间 tight（`src/agent-host/idle-release.ts:60-95`、`src/agent-host/idle-release.ts:23-24`）。档位到时序：critical 立即释放全部闲置会话（`now: true`），tight 用 1/5 分钟，plenty 用 15/30 分钟；进程上限按「每个闲置 Claude Code 进程约 300 MB（实测 173-294 MB）、闲置合计不超内存 10%」推得，内存读不出时沿用 plenty 时序但不上限（`src/agent-host/idle-release.ts:19-21`、`src/agent-host/idle-release.ts:97-119`）。页面经 `sessions.idleRelease` 读取各主机的现行状态（内存档位、规则、fallback 版本），并由 `idleRelease.changed` 事件保持最新（`src/renderer/src/stores/idle-release.ts:1-2`、`src/renderer/src/app/bootstrap.ts:172`）。

例外是 prompt cache 守卫：resume 后缓存未过期时的首个请求若读到的上下文不足释放前的一半记为 miss（阈值 `MISS_SHARE = 0.5`），同一 Claude Code 版本连续两次 miss 即进 fallback——该版本的会话无视规则保留 agent，直到 prompt cache 过期为止（内存 critical 除外）；该版本不再被任何 agent 运行即解除（`src/agent-host/idle-release.ts:29-31`、`src/agent-host/idle-release.ts:121-178`；miss 判定与登记在 `checkResumeRead`，`src/agent-host/sessions.ts:5883-5910`）。释放时刻的完整裁定在 `releaseAt`（`src/agent-host/sessions.ts:5755-5789`）：规则只作用于 Claude Code，其余 harness 用固定时序；释放从不早于闲置后 `releaseUnusedMs` 的下限；cache 即将过期时提前到过期点——过期后下一轮本来就要重写全部上下文，进程留着所省无几。超上限时按「视图外的先走（各按离开视图或闲置时刻），视图内的后走（按闲置时长），最久优先」逐个释放（`src/agent-host/sessions.ts:5822-5848`）；规则、内存档位或 fallback 一变，全部闲置会话重新计时（`src/agent-host/sessions.ts:5850-5855`）。

## 分叉 fork 与跨 agent 接管

`fork`（`src/agent-host/sessions.ts:7493-7660`）调用 `forkSession` 能力：不带 `entryId` 时复制全史；带时以 `ForkPoint`（消息 id + 文本 + 出现序号，`src/agent-host/connection.ts:229-233`）截断，要求 agent 具备 `forkAtMessage`；轮次运行中只允许分叉到该轮之前的回复。分叉会话过滤掉 subagent 卡片、预读附件 blob、继承源会话配置并重放启动选项；worktree 中的源会话默认为新分叉再切一个 worktree（`worktree: 'new'`）。若截断点属于前任 agent 的轮次（`writerOf` 判定），改走 `forkToEarlier`（`src/agent-host/sessions.ts:7666-7753`）：不给它分叉自己的旧会话，而是开一个新会话、以 carry 记录从第一轮携带对话——与 takeover 同构。标题以 `forkTitle` 生成去重后缀并存为 `customTitle`。

`switchAgent`（`src/agent-host/sessions.ts:6667-6695`）在轮次间隙把会话交给另一 agent：`handOver`（`src/agent-host/sessions.ts:6701-6796`）关闭全部子代理与原 agent 的自身会话（`letGo`，`src/agent-host/sessions.ts:6799-6820`），把原 agent 记入 `record.earlier`（含其 acpSessionId 与结束 entry），写 `record.carry`（起始轮次、是否要求先总结、初始选项值），线程中追加 `takeover` 条目；若新 agent 曾持有过该会话，则从 `earlier` 取回其旧 acpSessionId 继续用（从其上次离开的轮次之后开始携带）。首次轮次发送时 `withCarried`（`src/agent-host/sessions.ts:6842-6882`）生成携带内容：支持 `injectHistory` 的 agent 直接注入历史，否则以 `<earlier_conversation>` 文本前置到 prompt；`takeover` 条目更新实际携带的轮次数与省略数。

## carried-context：跨会话/跨 agent 携带的渲染

`carried-context.ts` 是 carry 与 history 工具共用的渲染器：把线程按「非 steered 的 user 条目」切轮，每轮携带 agent 归属由 `takeover` 条目推进（`threadTurns`，`src/agent-host/carried-context.ts:222-261`）。预算以「1 token ≈ 1 UTF-8 字节」计：默认 `HISTORY_BUDGET` 16_000 tokens，受上下文窗口约束（预留 max(16_000, 25% 窗口)，未知窗口按 128k），单条消息至多 6_000 字节、工具结果至多 300 字节（`src/agent-host/carried-context.ts:8-17,90-94`）。`carriedContext`（`src/agent-host/carried-context.ts:356-459`）从最新轮向前装填、保持顺序，第一条请求永远保留；头部说明来源 agent、携带范围、省略说明与 `read_session_history` 工具指引，`summarize` 时要求新 agent 先通读并给出小结。agent 自身的 compaction 由 `compactionPoint`（`src/agent-host/carried-context.ts:278-302`）识别（completed compaction 条目或得到回复的 `/compact` 轮），携带从其后开始。side question 复用同一渲染：`sideContext` 以四档递减的工具细节尝试全量装入，最新轮保持最富细节（`src/agent-host/carried-context.ts:29-38,467-488`）。history 工具按 `historyPage` 分页（单轮 24KB、单页 64KB 上界，`src/agent-host/session-tools.ts:42-43`）。

## 轮次：完成判定、取消兜底与失败路径

轮次的完成判定是 `connection.prompt()` 的 Promise：`runTurn`（`src/agent-host/sessions.ts:7755-7807`）attach → 解析附件 → 拼携带与前导文本（Kettu guide/memory，`aheadText`，`src/agent-host/sessions.ts:6890-6907`；以 `/` 开头的命令轮不加前导）→ `await prompt()` → `endTurn(stopReason, tokens, models)`。`StopReason` 全集为 `end_turn/max_tokens/max_turn_requests/refusal/cancelled`（`src/agent-host/session-updates.ts:215-221`）。`endTurn`（`src/agent-host/sessions.ts:7889-7981`）落 `turn_end` 条目（含耗时）、累计 tokens、记录用量行、投递通知，然后 `end_turn` 或 Send-now 选中的排队项触发 `drainQueue`，否则暂停队列。

agent 自发轮次由 mapper 的 `agentTurn` effect 驱动（`src/agent-host/session-updates.ts:105-108`）：`started/joined` 时若无 host 轮次则以无消息轮次示人（`followAgentTurn`），`ended` 携带 `PromptResult` 结束它，与 host 轮次交叉时合并为一个轮次（`src/agent-host/sessions.ts:7389-7415`）。

`cancel`（`src/agent-host/sessions.ts:8307-8363`）：标记 `cancelRequested` 后发送 `session/cancel`，同步把该轮全部阻塞审批置 `cancelled`；agent 未在 `cancelFallbackMs`（10_000ms）内确认时，发警告通知、把该轮存为 `unansweredCancel`（等待 agent 事后补报用量）并强制 `endTurn('cancelled')`——连接保留不回收。仍在 attach 中的轮次直接本地结束。失败路径 `failTurn`（`src/agent-host/sessions.ts:8168-8268`）区分三种退出：`auth_required`（会话转该状态、消息可重试）、agent 进程退出（连接置空、会话回到 ready）、一般错误（error 字段记录）；agent 尚未产出任何内容且非登录/额度/取消问题时，把原消息连同附件记录退还给发送窗口（`giveBack`，`src/agent-host/sessions.ts:8274-8290`）。轮次结束统一由 `finishTurn` 收尾（清理兜底定时器、关闭流式条目、按需清审批；`src/agent-host/sessions.ts:7837-7887`）。

标题生成：首个 user 轮次开轮时，若 agent 不自报标题（`ownTitles` 为 null），由隐藏会话代写一次，失败后 5 分钟内不重试（`src/agent-host/sessions.ts:7421-7464`）；自列标题的 agent 在首轮结束后 10 秒再读一次（`listedTitleRetryMs`）。

## 排队、steer 与 Send now

排队是 Kettu 自有的（ACP 无此概念）：一轮次运行时新 prompt 入队，正常结束后取最旧一条（`src/agent-host/sessions.ts:7139-7140`）。`queue`（`src/agent-host/sessions.ts:7147-7176`）是 composer 的唯一入口——竞态下「先听到的先排队而非拒绝」；队列无上界（数量与长度都没有限制），排队项持久化进线程视图。失败或模式丢失后队列置 `queuePaused`，由 `resumeQueue` 恢复；`unqueue` 移除单项。

`steer`（`src/agent-host/sessions.ts:7193-7248`）把指定排队项经 `connection.steer` 注入运行中的轮次：返回 `injected` 即落一条 `steered: true` 的 user 条目并跳过该轮中被 agent 挂起的问题卡（`skipQuestions`——用户的话语就是回答，`src/agent-host/sessions.ts:7255-7261`）；返回 `promptRequired`（agent 说没有运行中的轮次，轮次正在结束）则该项留在队首。无 steering 能力的 agent 抛 `restricted`。`sendNow`（`src/agent-host/sessions.ts:7267-7295`）对支持 steer 的 agent 直接 steer，否则把该项提到队首并 cancel 当前轮次（`sendNext` 标记保证停止落地后立即发送选中项，`endTurn` 的 `chosen` 分支）。

连接级契约（`src/agent-host/connection.ts:462-473`）：`prompt(sessionId, blocks): Promise<PromptResult>`、`steer → 'injected' | 'promptRequired'`、`cancel`。审批与轮次的交互：阻塞审批把状态切到 `awaiting_permission`（`src/agent-host/sessions.ts:8943-8945`），`nonBlocking` 请求不持轮次；`stopWaiting` 在最后一个阻塞请求了结后把状态还原为 running/ready（`src/agent-host/sessions.ts:9063-9068`）。cancel 清理时保留 nonBlocking 请求（`clearPermissions`，`src/agent-host/sessions.ts:9010-9060`）。审批选项、问题卡校验与表单（elicitation）的应答结构见 `respond`（`src/agent-host/sessions.ts:9070-9139`）与 `question-answers.ts`（选项下标/多选/自由文本校验，`src/agent-host/question-answers.ts:23-53`；答案落卡 `questionsResult`，未答计数为拒绝，`src/agent-host/question-answers.ts:79-91`；秘密答案不落卡，56-70）。连接侧可代用户发消息（plan 批注等）：`sendForUser` 可在会话空闲时立即开轮、运行中排队或以 `now` 强制 steer（`src/agent-host/sessions.ts:9158-9183`）。

## 子代理（subagent）

父会话的 mapper 报告 `subagent` effect 时，host 以 agent 原生会话 id 建或复用 `origin: 'subagent'` 的子记录，共享父连接与 worktree，父线程落一张 `subagent` 卡片（`applySubagent`，`src/agent-host/sessions.ts:3836-3910`）。子状态机（`applySubagentState`，`src/agent-host/sessions.ts:3912-3979`）：`running/requires_action` 置 running 或 awaiting_permission；`idle` 落 `turn_end`（带 stopReason 与 tokens）、非前台置 unread；`unknown/cleared` 只标 `stateKnown: false`。子会话不接受直接 prompt/config/fork（`restricted`），cancel 需 effect 授权 `canCancel`。子代理影响父会话的资源持有（`holdReason` 的 `subagent` 理由）；agent 列出后台工作清单后以清单为准，避免「结束通知丢失」的子代理无限期拖住 agent。子代理也是任务板的一等公民（见任务板一节）。

## 会话工具与 hand-off：agent 启动/驱动另一个会话

Kettu 的 hand-off 不是一个协议动作，而是一组 MCP 会话工具 + started-mode 封顶的组合。`SESSION_TOOLS`（`src/agent-host/session-tools.ts:352-486`）提供 `list_agents`、`list_sessions`、`get_session`（含 `last_reply`）、`rename_session`、`archive_session`（有后台工作则拒绝或转「轮次后归档」）、`start_session`（在调用者项目下开子会话，首条 prompt 必带）、`read_session_history`（读自己的或自己启动的会话历史，接管后可读被省略的轮次）、`send_message`（投递 `sent/queued/steered/interrupted`，`now` 时注入运行轮次）。调用侧约束：`WORKING_LIMIT = 3`（单 caller 同时工作子会话上界）、`DAILY_LIMIT = 10`（start_session 每日上界）、`REPORT_LIMIT = 10`（用户未回话前报告累计唤醒上限，此后静默，`src/agent-host/session-tools.ts:28-43`）；`startFromTool`（`src/agent-host/sessions.ts:9593-9633`）记录 `startedBy` 与 `startedMode`，`sendFromTool`（`src/agent-host/sessions.ts:9639-9669`）可唤醒已归档会话。轮次结束后 `reportTurn`（`src/agent-host/sessions.ts:9676-9683`）只对「首条消息来自调用者且未声明 `report: false`」的轮次回报调用者（`deliverReport` 以 `session_message` 条目投递）。

模式封顶（started-mode）：跨 harness 把权限模式按「不问就做什么」排名 1-4（`ModeRank`），被启动会话的实际天花板为 min(启动者排名， agent 自身默认排名， `STARTED_MAX = 3`)——full access 永不继承（`src/agent-host/started-mode.ts:19-22,105-111`）。封顶值在 `session/new` 返回其自身模式后确立（`holdStartedMode`，`src/agent-host/sessions.ts:5106-5122`）。

## plan 工具与 plan 审批卡

两个「plan」要区分。进度计划 `set_plan` 是 Kettu MCP 服务的工具（`src/agent-host/plan-tool.ts`）：每次调用整表替换 1-20 个步骤（每步 ≤60 字符，`MAX_STEPS/STEP_CHARS`，`src/agent-host/plan-tool.ts:13-16`），host 直接写调用会话的线程顶栏（`planSet`，`src/agent-host/sessions.ts:1575-1592`），不产生工具行、不经过 mapper，所以所有协议表现一致；限频每会话每分钟 60 次（`src/agent-host/plan-tool.ts:238-248`）；subagent 禁止调用；schema 带 `anthropic/alwaysLoad` 保证 Claude Code 不把它藏进工具搜索（`src/agent-host/plan-tool.ts:82`）。

审批 plan 是另一种卡：审批请求可携带 `plan`（Markdown），host 以 `planRevision` 对照线程中上一版本号（`src/agent-host/sessions.ts:8890`），答案记录用户选择的构建模式；Codex 在轮次外提出的 plan 请求标 `outsideTurn`，答复后经 `afterAnswer` 在下一拍驱动队列（`src/agent-host/sessions.ts:9145-9150`）。审批策略细节（allow_always、scope 规则）归 permissions-and-safety.md。

## workflow 任务引擎

任务（Task）= 锁定的 workflow（YAML，`format: 1`）在一个项目上的运行实例。workflow 上界：≤30 步、每步 ≤8 个 outcome、≤20 个 MCP/skills 工具、文件 ≤256KB、默认 send-back 限 3 次、上限 20（`src/shared/workflow.ts:8-28`）；库容量 200 个（`src/agent-host/workflow/library.ts:33`），文件哈希须用户批准才可用（`library.ts:36-51`）。任务记录 `TaskRecord`（`src/agent-host/workflow/model.ts:92-138`）存于线程数据库（`put/all/remove` 三个调用，`model.ts:396-402`），含 rounds、waiting、lanes、箭头计数、ahead picks、notes。

执行模型（`TaskEngine`，`src/agent-host/workflow/engine.ts:173`）：所有变更走单 Promise 链锁（`locked`，`engine.ts:225-229`）；引擎只按 workflow 画出的箭头推进、校验提交物、绝不判断内容（文件头，`engine.ts:1-4`）。步骤的执行者为「轮次」RoundRecord（状态机 `queued/starting/working/picking/reviewing/person/stuck/done/stopped`，`model.ts:156-166`）；全局并发上界 `MAX_WORKING_STEPS = 3`，`pump` 按入队时间最旧优先补位（`engine.ts:503-523`）。join 语义：`joinReady` 用前向可达集判断所有分支到齐（`engine.ts:355-365`）；并行分支（一个 outcome 指向多步）每支一条 lane、各得一个 worktree，join 时按最近公共 lane 逐支合并、冲突退回 agent 提交解决（`laneOfJoin/prepareLane/mergeArrivals`，`engine.ts:484-497,577-635`）。

谁执行一步的裁定顺序（`whoFor`，`engine.ts:368-397`）：任务 pin > workflow pin > 上次执行者 > 首步的任务启动值 > agent 预先 pick（ahead）> 阻塞（无人可 pick）。agent 通过 `report_step` 提交（outcome + note + 可选 document artifact id），引擎逐项检查（step 开放、outcome 合法、note 必给、文档确实在本次期间写过、合并已提交、工作区已 commit）后接受并推进；回箭头（send back）计数超限（workflow limit + 用户 Retry 追加）则 stuck（`engine.ts:697-845,971-1026`）。需要为后续 agent 步指派时进入 `picking`，`pick_step_agents` 的结果存为 ahead pick；连续 3 次非法 pick 判 stuck（`MAX_PICK_REFUSALS = 3`，`engine.ts:56,905-915`）。`you_review` 步进 `reviewing` 等用户批准或退回（`review`，`engine.ts:1145-1185`）；`by: you` 步进 `person` 等用户给 outcome（`answer`，`engine.ts:1188-1207`）。卡死原因（start_failed/no_report/no_pick/picks_refused/send_back_limit/merge_failed/session_gone）由 `retry` 统一处理（`engine.ts:1210-1285`）。步骤会话的轮次结束若未报告/未 pick，先提醒一次、再卡（`turnEnded`，`engine.ts:650-668`）。任务结束（done/dropped）时停掉全部活动轮次、非主 lane 的 open 分支废弃；分支以 done 结束任务时先并回主 lane（`end`，`engine.ts:1078-1104`）。plan-limit 阻塞的步骤由定时器在窗口重置 +5s 时 `recheck`（`armLimitTimer`，`engine.ts:1427-1443`）。工具面：普通会话得 `list_workflows/suggest_workflow`（建议卡，用户按 Start 才启动）、可写 `create_workflow`（入库待批准）；步骤会话独得 `report_step/pick_step_agents`（`src/agent-host/workflow/tools.ts:25-38`）。renderer 侧只有 claude-code 与 codex 两种 harness 允许执行步骤（`STEP_HARNESSES`，`src/renderer/src/features/tasks/model.ts:29-31`）。

## routines 定时触发

`RoutinesManager`（`src/agent-host/routines/manager.ts:113`）保存 routine（JSON 文件）并在线程数据库记录每次 run。调度器（`RoutineScheduler`，`src/agent-host/routines/scheduler.ts:91`）用单个 ≤60s 的定时器从墙钟重算（`MAX_DELAY`，`scheduler.ts:26`），错过的时间在启动或休眠恢复后的第一拍按 `catch-up` 触发（`evaluate`，`scheduler.ts:181-201`）；`checkedThrough` 记账，开启或改期不追补关闭期间的时间（`manager.ts:267-270`）。

触发与并发上界：到期 run 若该 routine 已有活动 run 则记 skipped（overlap）；全局并发 `WORKING_RUNS = 2`（`src/shared/routines.ts:132`），超出的排队（`launch`，`manager.ts:571-607`）。run 的时间限额从 {15,30,60,120,240} 分钟取（默认 60，`shared/routines.ts:53,174`），只计 working 时间（waiting 暂停时钟）；到点 `reachLimit` cancel 会话并记 `timed_out`（`manager.ts:969-998`）。plan-limit 联动：窗口使用 ≥90% 或已 reached 时暂停该 agent（按模型区分）的 scheduled runs（`NEAR_LIMIT_PERCENT = 90`，`scheduler.ts:29`），无重置时间的窗口至多停 1 小时（`PAUSE_WITHOUT_RESET_MS`，`scheduler.ts:32`）；限额读取超过 10 分钟即视为过期并在运行前重读（`LIMITS_FRESH_MS`，`scheduler.ts:35`）；被暂停期间的到期时间记 skipped 并记账，不追补（`skipPausedSpans`，`scheduler.ts:204-227`）；manual run 不受暂停约束（`begin`，`manager.ts:746-747`）。连续同因的 skip 合并为一条记录计数（`skip`，`manager.ts:526-568`）；一次性 routine 跑完即关（`finishOnce`）。

run 的会话即 `createRun` 创建的 routine 会话：scope 由 `withinScope` 按工具种类与路径判定（read/edit/commands 三级 + web 开关，位置须在项目内且编辑不进 `.git`，`src/agent-host/routines/scope.ts:29-49`），host 在 scope 内自动答 `allow_once`（从不 `allow_always`，`scopeAnswer`，`scope.ts:55-63`；plan 与 elicitation 仍交给用户，`manager.ts` 的 `routineAnswer` 于 `sessions.ts:8806-8825`）；会话以各 agent 的「多问模式」启动（Claude default、Codex read-only/workspace-write、OpenCode plan/build，`ASKING_MODES`，`manager.ts:1159-1169`）。首轮结束即 run 结束：`reportRun`（`src/agent-host/sessions.ts:8092-8119`）把 stopReason、答案文本（截 64KB，`RUN_OUTPUT_BYTES`，`shared/routines.ts:135`）、用量与改动文件清单交给 manager 定级 `succeeded/failed/cancelled/timed_out`。崩溃重启时遗留的 working run 记 `interrupted`，不续跑（`manager.ts:170-178`）。run 会话按 `keptRunSessions`（10/25/50/100/200，默认 100）滚动清理（`trim`，`manager.ts:818-843`）。Runs 分页 50 条（`RUNS_PAGE`，`shared/routines.ts:129`）。

## 任务板与后台任务 UI

renderer 的任务板有两层。会话级 Board（`src/renderer/src/features/board/`）聚合一个会话的进行中事项：后台任务列表（运行中按启动时间倒序、已结束按结束时间倒序，`src/renderer/src/features/board/board-model.ts:17-24`）、子代理（等用户的排前，`src/renderer/src/features/board/board-model.ts:35-38`）、线程写过的 artifact（`src/renderer/src/features/board/board-model.ts:91-111`）；`useBoardActivity` 汇出 `running/needs` 计数驱动入口徽标（`src/renderer/src/features/board/use-board-activity.ts:33-41`）。后台任务是 agent 汇报的进程级工作：host 侧 `stopTask`（要求连接声明 `stopTask/taskOutput` 能力，`src/agent-host/sessions.ts:8394-8402`）与 `taskOutput`（输出至多 8KiB，`src/agent-host/connection.ts:475-477`）；mapper 的 `background/backgroundRunning/scheduled/tasks` effect 维护 `Live.background/scheduled` 与任务视图（`src/agent-host/session-updates.ts:94-102`）。

workflow 任务页（`src/renderer/src/features/tasks/task-page.tsx`）在顶栏给出进度与两种视图：Timeline（轮次时间线）与 Flowchart（流程图渲染，`flowchart.tsx` + `flow-layout.ts`）；需要用户的步骤以 NeedCards 呈现（`src/renderer/src/features/tasks/needs.tsx:52`）。任务列表/取消/删除/钉选/归档由 `task-menu.tsx` 与 `actions.ts` 提供，store 为 `useTasksStore`。

## Overview 页：跨会话任务总览

Overview 页（`src/renderer/src/features/overview/`，9 个文件约 1970 行，含样式表）把每个已连主机列出的 workflow 任务与顶层会话聚合成一份行清单（`src/renderer/src/features/overview/model.ts:1-2`），按四种状态分栏：`ready`（做完待取）、`you`（等用户回答）、`running`、`stopped`，页头给出各状态计数（`src/renderer/src/features/overview/model.ts:10-11`、`src/renderer/src/features/overview/overview-page.tsx:1-2`）。行有两个来源：`useTasksStore` 的任务摘要与会话树 `liveTree(byId)`（`src/renderer/src/features/overview/use-overview.ts:5-11`）；行上的 `hostId` 由项目路径解析出所属主机，组内按更新时间倒序（`src/renderer/src/features/overview/model.ts:57-91`）。状态归类（`src/renderer/src/features/overview/model.ts:38-53`）：任务非 running 且未读即 ready、出错即 stopped、`needsYou` 即 you、归档不列；会话有待答审批即 you、出错或 failed 即 stopped、运行中或 starting 即 running、自身或子会话未读即 ready，其余不列。

三个视图切换的是同一份行（`OverviewView`，`src/renderer/src/features/overview/use-overview.ts:21-22`）：Inbox 只看与用户相关的 ready/you 行（`src/renderer/src/features/overview/inbox-view.tsx:1-10`），Flow 表格化呈现并按状态或项目分组（默认视图，分组键 `GroupBy`），Timeline 把任务与会话画成以当下结尾的时间条（`src/renderer/src/features/overview/flow-view.tsx:1-10`、`src/renderer/src/features/overview/timeline-view.tsx:11-13`）；视图与分组偏好持久化在 `kettu:overview`，跨启动保留（`src/renderer/src/features/overview/use-overview.ts:29-37`）。侧栏入口的待处理计数取 ready 与 you 两态之和（`useOverviewCount`，`src/renderer/src/features/overview/use-overview.ts:15-19`）；行内呈现任务的步骤与 workflow 名需任务全貌，由 `useTaskViews` 对列出的任务惰性读取（`src/renderer/src/features/overview/use-overview.ts:54-61`）。

## 与能力协商的关系

本文涉及的全部分支都以 `AgentInit.capabilities` 为准（`src/agent-host/connection.ts:125-156`）：`loadSession/resumeSession/forkSession/forkAtMessage/steering/closeSession/deleteSession` 决定恢复、分叉、steer、释放与删除路径；`prompt` 子能力、`stopTask/taskOutput/sideQuestion/injectHistory/readContext` 等可选方法（`src/agent-host/connection.ts:462-539`）缺失时 host 各有回退（carry 改走 prompt 前置、上下文改隐藏 fork 读取等）。

[sessions-head]: src/agent-host/sessions.ts:1-2
[connection]: src/agent-host/connection.ts:402-540
