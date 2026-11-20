# ZCode 自动化调度与消息渠道

本文覆盖 ZCode 的定时自动化（cron Automation）、闲时任务（off-peak task）的 ticket 准入/排队/续跑、Bot 配置绑定，以及飞书/Lark、Telegram、微信、Webhook 四类渠道运行时与群协作语义。会话运行时本体（agent loop、turn、协议）归 agent-session-runtime 篇，本文只写调度面与渠道面。源码基线：ZCode `D:\GitHub\ZCode` commit `fec975905a2abd4c07e35c40d51fa097a2258ec9`（2026-11-13，`chore: sync ZCode source v3.18.2`）。以下引用路径相对 ZCode 根目录。

## 定时自动化（Automation）领域模型

- 定时任务定义存 `tasks-index.sqlite` 的 `automations` 表，run 台账存 `automation_runs`；跨端共享类型在 `packages/shared/src/automation-types.ts:5-7`（camelCase 领域类型，SQLite 列 snake_case）。
- 单个本地任务索引允许保留的 automation 总数为 20（含全部生命周期状态）：`AUTOMATION_CREATE_LIMIT = 20`（packages/shared/src/automation-types.ts:10）；仓库创建时事务内计数超限即抛 `AUTOMATION_CREATE_LIMIT_REACHED`（packages/services/src/session/automationRepo.ts:360-363）。
- 调度权威是结构化 `scheduleRule`（minute/hourly/daily/weekly/monthly/yearly + interval + anchorAt + weekdays/monthDays/months），`cronExpr` 仅保留为兼容展示（packages/shared/src/automation-types.ts:34-46）。会话侧模型不能直接写 scheduleRule，只能提交 `intervalUnit + interval`（1–200 整数间隔）的 carrier，由 service 层归一化（packages/shared/src/automation-types.ts:175-183）。下一触发点计算：有 scheduleRule 走规则引擎，否则走 cron 解析（packages/services/src/session/automationCron.ts:343-350）。
- automation 生命周期 `active/completed/failed/paused`，单轮派发状态 `idle/claimed/dispatched/failed_to_dispatch`，run 级派发状态另有 `skipped`（错过窗口）；run 结果 `running/succeeded/failed/stopped` 仅由 session runtime 回写展示（packages/shared/src/automation-types.ts:19-62）。
- runId 契约：`{automationId}:{scheduledAt}`（schedule 触发）或 `{automationId}:manual:{uuid}`（立即运行），唯一解析入口 `parseAutomationRunId`，不符合格式返回 null（packages/shared/src/automation-types.ts:107-130）。
- 会话内创建的 cron 可绑定 `targetTaskId`：后续触发都投递回该 task，不再新建 session（packages/shared/src/automation-types.ts:83-84）；Bot 会话创建时可注入 `botDeliveryTarget` 供终态回推（见「自动化结果回推」），该字段由 Host 注入、模型不可控（packages/shared/src/automation-types.ts:168-170）。

## 常驻调度器进程

调度器是一个由 Electron main 用 `utilityProcess.fork` 拉起的独立 utilityProcess（服务名 `zcode-cron-scheduler`），只读写 tasks-index，不碰 UI 与 agent runtime；createTask 由 host 域执行（packages/desktop/src/scheduler/index.ts:1-10；packages/desktop/src/main/desktopCronScheduler.ts:61-73）。main 侧进程管理器负责拉起/销毁该进程、路由派发与结算回执（packages/desktop/src/main/desktopCronScheduler.ts:1-3）。

- 轮询间隔 20 秒（cron 最小粒度为分钟）；misfire 宽限 5 分钟：`next_run_at` 早于 now 超过 5 分钟视为关机/休眠期间错过的窗口，记 `skipped` 不补跑（packages/desktop/src/scheduler/index.ts:32-38）。一次性任务（如 delayMinutes 落成的 minute 规则）错过即终态，不得再排后续周期（packages/desktop/src/scheduler/index.ts:138-161）。
- 认领是事务化的 single-flight：`claimDue` 在 `BEGIN IMMEDIATE` 内先回收僵尸认领（`CLAIM_STALE_MS = 10` 分钟），再对到期行原子 `running 0→1`；退避中（有 retry_at）只按 retry_at 到期认领，防止 next_run_at 停在过去导致每 tick 立即重试（packages/services/src/session/automationRepo.ts:770-832；常量 packages/services/src/session/automationRepo.ts:54-58）。
- 到期截止（`end_at < now`）在 claimDue 事务内先转 `completed` 并停用（packages/services/src/session/automationRepo.ts:780-785）。
- 立即运行（manual）：`runNow` 短暂占用同一把 running 锁避免与定时触发并发投递同一 task，落一条 `automation_runs` manual 行，不改 next_run_at（packages/services/src/session/automationRepo.ts:680-766、834-839）。manual claim 由 host 心跳续租（60 秒，packages/desktop/src/host/cronRunLifecycle.ts:38-58），只有真实终态后释放；scheduler 收到派发失败回执时立即释放（packages/desktop/src/scheduler/manualClaimRelease.ts:35-42）。
- 派发结算：成功写 `dispatched` 并用 `computeAutomationNextRunAt` 推进 next_run_at；失败按 `failureKind` 分支——`transient` 以 30 秒为基、2 的幂退避、15 分钟封顶（`DISPATCH_RETRY_BASE_MS/CAP_MS`），累计 `DISPATCH_MAX_ATTEMPTS = 5` 次后循环任务放弃本轮跳到下一个正常 next_run_at、有限次任务转 `failed`；`permanent` 直接 failed 终态停用（packages/desktop/src/scheduler/index.ts:279-341；packages/services/src/session/automationRepo.ts:1055-1125、241-245）。
- 退出时释放全部在途认领（含 manual 与 off-peak），main 侧 dispose 先发 `scheduler-dispose` 优雅收尾，1.5 秒后强杀兜底（packages/desktop/src/scheduler/index.ts:343-382；packages/desktop/src/main/desktopCronScheduler.ts:59、218-242）。
- manual run 落库后 main 发 `scheduler-wake` 立即触发 tick，不等下一轮 20 秒轮询；结算释放锁后也主动补跑一次 tick（packages/desktop/src/scheduler/index.ts:112-127、384-429）。
- 调度器进程自带资源遥测：唯一的 unref 定时器每 60 秒采样 CPU/heap，发给 main 作为 scheduler 角色事件的 heap 来源（packages/desktop/src/scheduler/schedulerResourceTelemetry.ts:1-8）。

## 调度器 ↔ main ↔ host 派发协议

- scheduler(utilityProcess) ↔ main 走 parentPort 私有消息协议（与 host↔main 的 CronRun/CronRunResult 通道分离）：scheduler→main 有 `cron-dispatch-request`、`offpeak-dispatch-request`、`scheduler-log`、`offpeak-active-count`、`scheduler-resource-sample`；main→scheduler 有 `cron-dispatch-result`、`offpeak-dispatch-result`、`scheduler-dispose`、`scheduler-wake`（packages/desktop/src/scheduler/schedulerProtocol.ts:7-87）。
- main 侧进程管理器把派发请求翻译为 host 消息：cron 转 `HostMessageTypes.CronRun`，off-peak 转 `OffPeakRun`；无可用本地 host 时按 transient 回执让调度器退避重试（packages/desktop/src/main/desktopCronScheduler.ts:107-199）。
- off-peak active 计数随 tick 上报（值变化才发），main 据此加 keep-awake 设置决定 powerSaveBlocker（packages/desktop/src/scheduler/index.ts:220-235；packages/desktop/src/scheduler/schedulerProtocol.ts:44-49）。

## Cron 派发在 host 侧的执行与终态收口

Host（utilityProcess）内的派发状态机集中在 host/index.ts:649-1368：`trackOffPeakRunOutcome/dispatchOffPeakRun`（off-peak）与 `trackCronRunOutcome/dispatchCronRun/dispatchManualAutomationRun`（cron/manual）两条对称链路，均按"注册终态订阅 → createTask/resumeTask → sendPrompt → 回执/终态结算"推进。

- 目标服务解析：先按 workspace 找远程窗口会话，找不到时远程身份只能失败，不允许静默回落本地 host（packages/desktop/src/host/index.ts:924-949）。
- 模型选择：长期配置是原意图，首次派发在目标 Host 解析后固定进 run 台账；同一 run 的派发重试直接复用 `fixedSelection`，不因账号变化重新解释历史执行（packages/desktop/src/host/index.ts:1091-1109）。
- 执行路径：无 targetTaskId 时 `createTask`（带 automationId 标记）+ `sendPrompt`；绑定会话时先 `resumeTask` 再应用保存的 model/mode/thoughtLevel 配置，prompt trace 统一使用 runId（建会话 trace 与 runId 是两种身份）（packages/desktop/src/host/index.ts:1114-1150、1185-1191）。
- 终态收口：派发前先注册 `onDynamicTaskTerminalOutcome` 订阅，`inputId === traceId` 才结算 outcome；manual run 的 claim 保留到 turn 终态（sendPrompt ACK 只表示进入 busy queue），并配 60 秒续租心跳（packages/desktop/src/host/index.ts:1023-1072；packages/desktop/src/host/cronRunLifecycle.ts:122-134）。后台完成统一置任务未读（packages/desktop/src/host/index.ts:1048-1054）。
- Bot 回推订阅必须在 prompt 派发前完成，避免快速任务先完成后才注册 listener 漏回推；订阅失败只记警告，不阻断派发与结算（packages/desktop/src/host/cronBotDelivery.ts:20-43；packages/desktop/src/host/index.ts:1151-1171）。

## 闲时任务（Off-Peak）：一次性任务 + 服务端 ticket 准入

闲时任务是 Automations 体系下的一次性后台任务，与 automation 表/消息/常量完全独立，禁止往 automations 表上加字段（packages/services/src/session/offPeakTaskRepo.ts:6-10）。产品契约见 docs/off-peak-task/spec.md 与 docs/off-peak-task/glossary.md（排队权威在服务端、2026-10-21 起关闭自动补号）。

- 领域状态机：客户端 `queued ⇄ paused / running / completed / failed / cancelled`，终态不可逆；服务端 ticket 态 `queued/ready/active/expired/settled/not_found` 是另一条轴，两轴不是同一 FIFO（docs/off-peak-task/glossary.md:23-24、57-71）。
- 存储仓库守卫两条不变量：终态不可逆出；单任务派发 single-flight（任务间并发不设本地上限，并发额度由服务端调度决定）（packages/services/src/session/offPeakTaskRepo.ts:152-158）。
- 创建即取号：`POST /ticket` 成功才落库（status=queued），失败（3101 资格 / 3103 取号额度超限）抛类型化错误给 UI，fail-closed（packages/services/src/session/offPeakTaskService.ts:3-10、210-273、104-120）。取号可用性快照 `GET /ticket/availability` 只作前置置灰；真实取号是最终权威（docs/off-peak-task/spec.md:280-287）。
- 服务端契约五接口：availability 快照 → 取号（返回 Snowflake ticket_id/state/position/next_poll_after）→ 批量查状态 `POST /ticket/status`（≤100 票）→ 调模型（`POST /anthropic/v1/messages` 带 `+X-Off-Peak-Ticket-ID`，ready 后 5 分钟内发首个请求即准入 active）→ 终态结算 `POST /ticket/:ticket_id/settle`（docs/off-peak-task/spec.md:249-276）。
- 轮询同步（offPeakTaskSync）：一个共享 timer，有非终态任务才批量轮询；间隔以服务端 `next_poll_after` 优先，钳制在 5 秒～5 分钟，失败按 10 秒基数指数退避到 5 分钟封顶（packages/services/src/session/offPeakTaskService.ts:32-35、636-722）。`ready` 写成本地 `schedulable=true` 并唤醒 scheduler tick（packages/services/src/session/offPeakTaskService.ts:732-741）；`expired` 且 queued 直接失败收口，paused 保留等手动 Continue（packages/services/src/session/offPeakTaskService.ts:756-762）。
- 排队/晋级语义在服务端，本地 `schedulable` 只是 host 轮询写回的快照；本地 claim FIFO 按 queued_at 只是派发顺序，权威序由服务端取号顺序保证（packages/services/src/session/offPeakTaskRepo.ts:570-613）。
- 单任务认领：`claimDue` 只认领 `status=queued AND schedulable=1` 且无在途认领的行，原子 `claim_running 0→1`；缺 ModelSelection 的历史行跳过不阻塞后续健康任务（packages/services/src/session/offPeakTaskRepo.ts:575-613）。认领超时回收 `OFF_PEAK_CLAIM_STALE_MS = 10` 分钟，与 automation 的同语义常量独立（packages/services/src/session/offPeakTaskRepo.ts:31-33）。
- 编辑窗口：仅 queued/paused 可改 title/prompt/permissionMode/modelSelection；票只锁队列身份，prompt 派发时才读；模型必须替换为当前 Registry 可解析的明确 Selection，清空即拒绝（packages/services/src/session/offPeakTaskRepo.ts:489-526；packages/services/src/session/offPeakTaskService.ts:436-468）。
- Pause/Continue：Pause 只停本地派发（服务端票继续老化，paused 竞态下的派发结果作废）；Continue 先按 ticketId 精确匹配查批量状态，票活则复用，expired/not_found/缺票才重取号——只有显式 Continue 允许消耗新额度（packages/services/src/session/offPeakTaskRepo.ts:703-728；packages/services/src/session/offPeakTaskService.ts:379-414）。
- 票据过期收口（2026-10-21 修订后）：运行中收到 3102/3106 一律失败结束并停止换票等待及后台工作，不自动取新票、不重发 prompt；遗留无票 queued 任务也由轮询失败收口（packages/services/src/session/offPeakTaskService.ts:515-528、669-674；docs/off-peak-task/spec.md:3-5）。
- 终态核销 outbox：终态即 settle，网络/5xx 失败随轮询周期捎带补报 + host 启动扫描，不新增计时器；4xx 视为已无票可释放（packages/services/src/session/offPeakTaskRepo.ts:822-847；packages/services/src/session/offPeakTaskService.ts:648-655、772-782）。
- 启动回收：scheduler 是 app 单例、先于任何派发启动，此刻 DB 里的 running 必属上一个 app 实例残留，置回 queued（保留 session 供 resume 续跑），并清理超时认领（packages/services/src/session/offPeakTaskRepo.ts:756-785；packages/desktop/src/scheduler/index.ts:431-445）。
- 绑定约束：会话内创建的闲时任务绑定当前会话，同一 (workspace, session) 同时只允许一条非终态绑定任务（唯一索引 `idx_off_peak_bound_active`，并发双创建失败方报冲突）（packages/services/src/session/offPeakTaskRepo.ts:159-167、462-474）。

## 闲时任务派发、续跑与票据运行时

派发三分支由 `conversationId`/`sessionId` 判定：有 conversationId = 已跑过的 `resume`；只有 sessionId = 会话内创建尚未跑过的 `bound-first-run`；都没有 = 表单创建的 `init`（packages/desktop/src/host/offPeakDispatchPlan.ts:10-19）。

- scheduler 侧结算（packages/desktop/src/scheduler/offPeakDispatchSettlement.ts:22-87）：
  - 成功：清退避表；`lifecycleManaged=true` 的回执不覆写状态（Host 已先落 running）；否则 markRunning（queued→running，回填 conversation/session/ticket，释放认领；续跑段保留首段 started_at）。
  - `permanent`（缺模型/凭证等确定性配置错误）：直接 markTerminal failed，禁止伪装成长期"等待闲时算力"无限退避消耗 ticket。
  - `transient`：进程内退避表记录 30 秒基数、指数增长、15 分钟封顶（`OFF_PEAK_DISPATCH_RETRY_BASE_MS/CAP_MS`），释放认领回 queued 等下轮——off-peak 无 misfire-skip 语义，顺延不丢弃。
- 无服务端票派发按 transient 回执等轮询补票；迟到的派发不能重放已终态任务，需先核销票（packages/desktop/src/host/index.ts:710-720）。
- host 侧 `dispatchOffPeakRun`（packages/desktop/src/host/index.ts:696-908）：
  - 驻留执行换票：同任务已有驻留 CLI 执行时，派发只交付新票（`deliverTicket`），绝不重发初始 prompt；RPC 在途发生接管/完成时回执不夺回调度归属，按需 `requeueForContinuation`（packages/desktop/src/host/index.ts:721-749）。
  - bound-first-run：先探测绑定会话（忙碌 = 用户 turn 在跑 → transient 退避且不写配置；已删除 = permanent），再 resume + setMode（packages/desktop/src/host/index.ts:765-799；packages/desktop/src/host/offPeakDispatchPlan.ts:22-48）。
  - resume：resume 同一 session（冷恢复水合历史），发固定 `OFF_PEAK_RESUME_PROMPT`（"不要从头开始，审阅已完成工作并完成剩余部分"），权限模式随派发幂等下发；每次自动轮生成独立 traceId（`{offPeakTaskId}:resume:{uuid}`），不复用 task ID（packages/desktop/src/host/index.ts:513-516、800-822）。
  - init：createTask 新建空 session（`deferPersistenceUntilFirstPrompt`），首条 V4 admission 先持久化（packages/desktop/src/host/index.ts:823-840）。
  - 工具面收敛：闲时轮 `toolDenylist: ["CronCreate", "OffPeakCreate"]`，防止模型在后台递归创建持久化定时任务；`OffPeakList` 只读保留（packages/desktop/src/host/index.ts:864-867）。
  - 3 小时时间盒/ready 废票的续跑回队：running → queued，保留 session/conversation/started_at 供 resume，清 schedulable 等重新取号（packages/services/src/session/offPeakTaskRepo.ts:787-807）。
- CLI 运行时票据机制（apps/zcode-cli/packages/core/src/runtime/off-peak/）：
  - `OffPeakLifecycle` 只管闲时归属与票据寿命：状态 `running_idle / running_user / waiting_background / waiting_ticket / completed / cancelled`；工作事实（主轮、后台任务、未消费通知、待接纳输入）由 Runtime 登记表提供，全部归零且无换票等待时整项完成（apps/zcode-cli/packages/core/src/runtime/off-peak/lifecycle.ts:4-10、86-113）。
  - 票据过期：`ticketExpired` 生成递增 renewalId 并进入 waiting_ticket，发 `ticket_needed` 事件；`replaceTicket` 幂等安装新票并唤醒等待方，旧重试不能覆盖更新的凭据（apps/zcode-cli/packages/core/src/runtime/off-peak/lifecycle.ts:115-147）。
  - 用户接管（user takeover）：用户消息被 CLI 接纳即接管整项任务，等待中的票据请求全部拒绝并释放旧票；接管只改归属，主轮在完整请求边界应用新选择（apps/zcode-cli/packages/core/src/runtime/off-peak/lifecycle.ts:182-190；apps/zcode-cli/packages/core/src/runtime/off-peak/turn.ts:8-34）。
  - `OffPeakTicketAuthority` + Model binding：动态凭据只驻内存，AsyncLocalStorage 按请求隔离票据归属；`generateText/streamText` 在票据等待/过期时循环重试——已产生可见输出的流不重试，只重试未输出的拒绝；旧请求晚于换票失败时直接用当前票重试（apps/zcode-cli/packages/core/src/runtime/off-peak/model-binding.ts:26-153）。
  - 429/3105 容量等待：仅 idle provider 特判，单次等待 `min(Retry-After 或 60s, 5min)`，abort-aware、无限探测且不消耗普通 retry budget（docs/off-peak-task/glossary.md:32）。
- 凭据链：同一次请求只解析一次 credential snapshot，同时填 JWT 与 Coding Plan key；BigModel Team 连接五个端点必须成对携带 `bigmodel-organization`/`bigmodel-project`；秘密不写入 task/SQLite/renderer state（docs/off-peak-task/spec.md:191-228）。

## Bot 配置与绑定模型

- 存储：`bot-config.v3.json`（配置）+ `bot-state.v3.json`（运行态）为唯一版本；v3 不存在时从 `bot-config.json`/`bot-state.v2.json`/`bot-state.json` 单向导入并立即写 v3，旧文件仅为回滚保留，不双写（packages/services/src/bots/config.ts:15-21；docs/bots.md:7-9、273-279）。秘密（bot token、webhook secret）存 CredentialService，配置文件只存 `credentialRef`/`webhookSecretRef` 引用（packages/services/src/bots/config.ts:88-94）。
- 渠道枚举：`telegram/webhook/feishu/lark/weixin` 已实现，`discord/wecom` 预留（packages/shared/src/bots.ts:27-37）。
- 每个 bot 是完整接入实例：provider、credentialRef、单一绑定 actor（`providerUserId` + `displayName`）、`allowedWorkspaces`（`["*"]` 放行全部）、`allowedCommands` 命令策略、`currentOptions`（modelSelection/mode/sandboxMode/approvalPolicy）、`replyMode`（packages/shared/src/bots.ts:113-129；docs/bots.md:26-34）。
- 回复粒度四档 `assistant_changes / assistant_toolcalls_changes / summary_changes / streaming_card`；飞书/Lark 仅支持 `streaming_card`（旧配置归一化回该值），其他渠道仅支持前三档（packages/shared/src/bots.ts:63-74；docs/bots.md:34）。
- 私聊授权：运行时按 `provider + providerUserId` 精确解析唯一启用 bot；`/bind <code>` 绑码 TTL 30 秒，重绑覆盖不追加（packages/services/src/bots/botConfigHelpers.ts:54-62、64-66；packages/shared/src/bots.ts:77；docs/bots.md:62-70）。未绑定 bot 只接受 `/bind`。
- 远程 workspace：执行由注入的 runtime connector 守卫，断连的远程 workspace 不因普通消息静默重连，只有 `/reconnect` 显式重连；身份解析统一走 Window Host 的 stable identity resolver，禁止按路径猜测（docs/bots.md:22、281-299）。
- 入站消息流：渠道 runtime 收到事件 → `processProviderCallback` → `handleInboundMessage` → 授权/去重/工作区解析 → `sendPromptInBackground` 后台派发（Telegram 单循环顺序处理 update，prompt 必须 await 后台跑，否则权限按钮 callback 会排队到整轮结束）；prompt 统一带 `formatBotInputClientId` 标识 Bot 输入（packages/services/src/bots/botsService.ts:7162-7231）。

## 渠道运行时：互斥、生命周期与四渠道接入

所有渠道运行时共享一套跨窗口互斥与配置对账机制（packages/services/src/bots/channelRuntime.ts）：

- 跨进程文件锁：锁目录 `bots-runtime-locks/{namespace}/{sha256(key)}.lock`，owner.json 记 pid/botId/nonce，lease 文件 10 秒心跳、30 秒租约；持有者进程存活且租约未过期则其他窗口不接管，否则清理后重试。锁目录用唯一临时目录写完 owner 后原子 rename，Windows 下 rename 冲突（EPERM/EEXIST）按锁竞争处理（packages/services/src/bots/channelRuntime.ts:70-248）。锁竞争时状态报 idle（"由另一个窗口处理"），每 10 秒重试（`BOT_RUNTIME_LOCK_RETRY_MS`，packages/services/src/bots/channelRuntime.ts:7-8）。
- 连接指纹：`sha256(provider + credentialRef + credential + [appId])`，配置保存后指纹变化先完整停旧连接（等锁释放）再起新连接，避免新旧两实例短暂并行（packages/services/src/bots/channelRuntime.ts:25-27；packages/services/src/bots/feishuChannelRuntime.ts:286-294）。
- 配置对账：串行 refresh 队列 + generation 失效，后一轮等待前一轮释放连接；bot 被删/禁用时停连接并报 disabled（packages/services/src/bots/channelRuntime.ts:49-68）。remote workspace host / desktop-attached 远端 `runBackgroundTasks=false`，不启动任何后台连接（packages/services/src/bots/feishuChannelRuntime.ts:312-324）。
- 回调失败语义：provider callback 以返回值表达可恢复业务失败；外部消费游标只能在 `ok=true` 后提交，否则瞬时失败会确认掉消息造成永久丢失（packages/services/src/bots/channelRuntime.ts:29-39）。

各渠道接入：

- 飞书/Lark：持久 WebSocket 长连接；`@larksuiteoapi/node-sdk` 仅在带合法 App ID 与凭据启动 WebSocket 时动态 import，HTTP/卡片路径不加载 SDK（packages/services/src/bots/providers/feishuProvider.ts:1823、1843；docs/bots.md:36-60）。provider id 决定 OpenAPI 域（feishu=open.feishu.cn，lark=open.larksuite.com），配置不另存 domain 字段。SDK 重连耗尽必须进 catch 更新错误态、关 client、释放锁并进入外层恢复循环（错误后等 5 秒重试）（packages/services/src/bots/feishuChannelRuntime.ts:96-189）。
- Telegram：host 侧长轮询，`getUpdates` 服务端等待 25 秒、客户端请求超时 40 秒（覆盖响应体读取，防半开连接占用锁）；启动先 `deleteWebhook`；`allowed_updates` 限 message/callback_query；409（token 被其他客户端占用）等 10 秒，其他错误 5 秒；连续失败按 5 秒基数指数退避、5 分钟封顶（`getBotPollingRetryDelayMs`）（packages/services/src/bots/telegramChannelRuntime.ts:30-32、141-275；packages/services/src/bots/channelRuntime.ts:41-47）。offset 是外部队列消费确认点：逐条处理、成功后才写 `update_id + 1`，失败不推进（packages/services/src/bots/telegramChannelRuntime.ts:228-232）。
- 微信：内置 iLink 客户端（基于腾讯 openclaw-weixin 协议参考），无需外部网关；QR 登录保存 bot_token，长轮询 getupdates（游标 `get_updates_buf` 存 bot-state），发送走 `/ilink/bot/sendmessage` 的 `msg.item_list` 载荷，typing 先取 `typing_ticket` 再 `/ilink/bot/sendtyping`；iLink 登录返回机器人身份，单聊接收人来自首条已授权入站消息（首条消息只收欢迎回复，不进任务流）（docs/bots.md:221；packages/services/src/bots/providers/weixinProvider.ts:611-641；packages/services/src/bots/botsService.ts:1759+）。
- Webhook：入站为 HTTP 回调 `POST /api/bots/:provider(/:botId)`（packages/server/src/http.ts:449-450）；出站为可选 webhook 回复。业务失败必须向 HTTP 侧透传可重试状态（503），返回 200 会让网关误以为已消费（packages/server/src/http.ts:440-447）。elicitation 走结构化 `zcode.bot.elicitation_request/response` 消息（docs/bots.md:182-196）。
- 飞书无原生 typing API：任务运行期间对入站 message_id 加 `Typing` 表情，完成/出错/停止/等权限时移除；回调缺 message_id 则跳过（docs/bots.md:247）。
- 私聊 streaming_card（仅飞书/Lark）：一张 Card JSON 2.0 消息随 assistant 文本与工具调用持续原位更新；阻塞交互（AskUserQuestion/权限/Plan）先封存当前卡（保留内容、去掉运行态），后续输出开新卡段；交互消息本身不进 streaming 时间线；卡片正文是有序块时间线（message 块/tools 折叠面板交替），工具调用只用紧凑摘要渲染（docs/bots.md:225-245）。

## 自动化结果的 Bot 渠道回推

- 回推目标 `ZCodeAutomationBotDeliveryTarget` 只含稳定会话地址：`provider(仅 feishu/lark/weixin) + botId + providerUserId + chatType(private/group) + threadId/rootMessageId`；明确不含入站消息 id 或临时 context token（packages/shared/src/bots.ts:40-57）。Telegram/Webhook 等不在枚举内的渠道返回 undefined，即无回推目标（packages/services/src/bots/botsService.ts:548-563）。
- 目标是 Host 注入的可信 turn 元数据，不属于模型可见的 CronCreate 参数，模型不能选择其他 bot 或会话；普通桌面/移动 UI turn 不注入该元数据，不会顺带获得 Bot 回推（docs/bots.md:131-133）。协议面：`session/prompt` 携带 `botDeliveryTarget`，存入 `record.activeBotDeliveryTarget`，CronCreate 经 automation-port 读取（apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/prompt-turn.ts:256；apps/zcode-cli/packages/bootstrap/src/zcode-protocol/automation-port.ts:146）。
- scheduler 在派发 prompt 前调 `watchAutomationRun` 订阅终态：校验 bot 存在/启用/provider 匹配；群目标还要求群已启用且 owner 匹配（旧 alias 不回退默认任务）；订阅时固定 `replyMode: "summary_changes"`——中间 chunk 与工具轨迹不发消息，完成发最终结果 + 变更摘要，失败发一条本地化失败消息，不复用用户当前 streaming/card 设置（packages/services/src/bots/botsService.ts:8123-8188）。
- 回推是 best-effort 辅助通道：bot 删除/禁用/换 provider/丢凭据/发送失败只记节流警告（同 key 5 分钟一条，`BOT_AUTOMATION_DELIVERY_WARNING_TTL_MS`），不触碰 automation 派发与结算，也不是调度器重试权威（packages/services/src/bots/botsService.ts:744、8108-8121；docs/bots.md:156）。
- 持久化目标跨应用重启存活；workspace 隔离沿用 `workspaceIdentity?.trim() || workspacePath`（docs/bots.md:155）。

## 群协作语义（飞书/Lark）

规范契约在 docs/bots-feishu-group-collaboration.md（847 行）；代码层要点：

- 会话键：私聊 = `botId`；群默认会话 = `(botId, chatId)`；话题 = `(botId, chatId, threadId)` 三元组各自独立任务/工作区/模型/交互/历史状态，话题不得覆盖群默认任务（packages/services/src/bots/groupSessions.ts:4-15；docs/bots-feishu-group-collaboration.md:14-19）。
- 授权与角色：仅私聊绑定 owner 可 `/enable` 群（激活幂等，复制私聊工作区/模型/思考档，不复制任务）；`/disable` 停收不取消已接纳工作；退群/解绑/换 owner 撤销授权。群内所有人可提交 prompt 与 help/status；普通问题可由 initiator 或 owner 回答（Plan 审批仅 owner）；owner 专属命令涵盖 enable/disable/new/clear/stop/workspace/model/mode/think/reconnect/审批（packages/services/src/bots/groupSessions.ts:26-37；docs/bots-feishu-group-collaboration.md:21-31、327-335）。
- 话题接入：普通群话题首次 @ 机器人或回复机器人消息即接入，须核验真实 sender/chat/native thread ID；已接入话题收所有真人消息。其他机器人的原生消息也触发相同处理（中断续接+回复），但每个话题连续最多接收 5 条机器人新消息，第 6 条起静默忽略（真人消息清零计数；自身消息按原生 open_id 排除）（docs/bots-feishu-group-collaboration.md:44-84、67-68）。`/history on` 选择性开启话题增量背景；每次自动读取历史最多 200 条并按消息 ID 去重（docs/bots-feishu-group-collaboration.md:92-93、134-136）。
- 停止后续接：新消息立即请求停止当前轮（expectedForegroundExecutionId 绑定旧运行），材料准备并行，权威终态 + 全部材料就绪后提交下一轮；停止期间消息按接入顺序合并、各自保留原文；同一 run 只停止一次（docs/bots-feishu-group-collaboration.md:95-116）。Bot 服务不建第二份 accepted queue——准备缓存只存未接受输入，CLI CommandInbox 是唯一接受队列（docs/bots-feishu-group-collaboration.md:112-113）。
- 输入队列与投递：群输入 FIFO 交付（CLI 准入序），从不自动 steer；ACK 后才确认，排队项可取消；群只收最终 per-input 摘要、必要问题/审批与终态，从不收 streaming/工具进度（docs/bots-feishu-group-collaboration.md:344-366）。
- 群表情即输入生命周期：等待 `OneSecond` → 执行 `OnIt` → 成功 `CheckMark` → 失败 `CrossMark`，取消/停止无表情；迟到的 admission 不能覆盖运行/终态，表情状态单向推进（packages/services/src/bots/groupQueueCard.ts:36-49；docs/bots-feishu-group-collaboration.md:369-379）。
- 群结果投递状态机（`BotGroupDelivery.status: pending/sent/failed/unknown/invalidated`）：发送前先落盘 unknown（进程中断后不得把不确定结果当未发送）；只有明确拒绝（deliveryRejected）才降级——普通群去引用、话题最多退到根锚点；带 retryAfterMs 的拒绝最多重试 2 次（250ms~30s 退避）；同 id 在途去重；崩溃恢复的 unknown 直接展示为 unknown（packages/services/src/bots/groupResultDelivery.ts:15-92；packages/shared/src/bots.ts:233）。失败/不确定投递在 UI 时间戳旁显示本地化图标，点击重试/对账，不重发正文（docs/bots.md:303-312）。
- 发送节流：每群共享 250ms 发送间隔额度，只预留时间不排队内容（packages/services/src/bots/groupDeliveryThrottle.ts:1-12）。
- 管理员提醒：仅服务明确识别的配置/连接错误升级为 @owner，按 (bot,chat,thread,owner,reason) 去重（内存上限 1000 条），重启允许重新提醒；不扫描模型输出猜测待办（packages/services/src/bots/groupAdminAttention.ts:1-33）。

## 配额、并发与超限策略汇总

| 维度                     | 上界                                           | 超限策略                                                                                                         | 证据                                                                                                    |
| ------------------------ | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| automation 总数          | 20 条（含全部生命周期）                        | 创建拒绝，错误码 `AUTOMATION_CREATE_LIMIT_REACHED`                                                               | packages/shared/src/automation-types.ts:10-11                                                           |
| automation 派发重试      | 5 次（30s 基数指数退避，15min 封顶）           | 循环任务跳下一个正常 next_run_at；有限次任务转 failed；permanent 直接终态                                        | packages/services/src/session/automationRepo.ts:54-58、1055-1125                                        |
| cron misfire             | next_run_at 过期 > 5 分钟                      | 记 skipped run 不补跑；一次性任务直接终态                                                                        | packages/desktop/src/scheduler/index.ts:38、138-161                                                     |
| 认领僵尸回收             | 10 分钟（cron 与 off-peak 各自独立常量）       | claimed_at 过期即回收重认领                                                                                      | packages/services/src/session/automationRepo.ts:58；packages/services/src/session/offPeakTaskRepo.ts:33 |
| off-peak 派发重试        | 无限次，但 30s→15min 退避                      | transient 回 queued 顺延不丢弃；permanent 立即 failed 停止消耗 ticket                                            | packages/desktop/src/scheduler/offPeakDispatchSettlement.ts:3-5、53-87                                  |
| off-peak 取号额度        | 服务端按套餐档位/自然日控制，不下发客户端      | availability 置灰 + `429/3103 + next_take_at` 兜并发竞态；到期票失败不自动补号，仅显式创建/Continue/重试可取新票 | docs/off-peak-task/spec.md:279-287、3-5                                                                 |
| off-peak 轮询            | 5s～5min（next_poll_after 优先），批量 ≤100 票 | 失败按 10s 基数退避到 5min；无任务停止轮询                                                                       | packages/services/src/session/offPeakTaskService.ts:32-35、648-722；docs/off-peak-task/spec.md:263      |
| 闲时模型容量             | 服务端并发准入                                 | 429/3105 单次等待 min(Retry-After 或 60s, 5min)，无限探测不耗 retry budget                                       | docs/off-peak-task/glossary.md:32                                                                       |
| off-peak 绑定任务        | 每 (workspace, session) 一条非终态             | 唯一索引拒绝并发双创建                                                                                           | packages/services/src/session/offPeakTaskRepo.ts:159-167                                                |
| 机器人连续消息（群话题） | 每话题连续 5 条其他机器人消息                  | 第 6 条起静默忽略；真人消息清零                                                                                  | docs/bots-feishu-group-collaboration.md:67-68                                                           |
| 群发送节流               | 每群 250ms 间隔                                | 排队预留发送时间                                                                                                 | packages/services/src/bots/groupDeliveryThrottle.ts:1-12                                                |
| Telegram 轮询退避        | 5s 基数指数退避，5min 封顶；409 特判 10s       | 失败写日志并降低重试频率                                                                                         | packages/services/src/bots/telegramChannelRuntime.ts:195、249-265                                       |
| keep-awake               | running 任务计数驱动 powerSaveBlocker          | 全局开关 `keepAwakeWhileRunning`，不能阻止合盖/主动睡眠                                                          | packages/desktop/src/scheduler/index.ts:220-235；docs/off-peak-task/glossary.md:37                      |
| off-peak 后台工作        | 后台任务/通知/换票等待不跨 App 重启恢复        | 冷启动只回收任务行状态，不还原已消失的后台进程                                                                   | docs/off-peak-task/spec.md:549                                                                          |

## 与调度面无直接重叠的相邻事实

以下发现属于清单外主题，仅在此登记供分篇参考：Bot 的 AskUserQuestion/elicitation 各渠道呈现（docs/bots.md:159-198）、附件下载与 4 个上限（docs/bots.md:200-212）、`/model` 菜单的环境视图来源（docs/bots.md:90-100）、飞书 streaming card 的 turn 级退避与熔断（docs/bots-feishu-streaming-card-reliability.md）、话题资源反向通道（384KiB 分块、20MiB 上限、每连接 2 个并发下载，docs/bots-feishu-group-collaboration.md:213-260）。
