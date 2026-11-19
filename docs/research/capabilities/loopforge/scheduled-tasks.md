# LoopForge AI 定时任务

LoopForge 的定时任务域由一个进程内调度器驱动，承载两种互斥的任务类型：触发任务（trigger job，按需求状态扫描并自动派发 SOP）与 AI 任务（assistant job，按提示词在 Studio 会话中无人值守执行）。AI 任务以最后保存者的凭据运行，共享任务市场把任务定义发布为不可变版本化模板供其他项目订阅。本文覆盖调度器实现与 cron 语义、任务定义可配项、AI 会话模式与修剪、凭据边界、执行历史存储与上界、共享任务市场的版本化机制、新需求自动派发的触发条件与门禁。基线 commit `6f606cf2a7354f05d1dbf2085f4eb832b7e89ccb`（2026-11-19）。

## 调度器与 cron 语义

调度器 `internal/schedule.Service` 在 HTTP 服务装配时创建，注入基线门禁、带 runID 回报的派发器和 AI 提示词执行器，随进程启动；`AGENTFLOW_SCHEDULER_ENABLED=false` 可整体关闭（`internal/httpapi/server.go:189-199,681-688`）。核心是一个 15 秒周期的 ticker，每轮遍历全部任务判断到期（`internal/schedule/service.go:115-126`）。到期判定 `jobDue`：任务须 enabled 且当前不处于 running；配了 cron 时以 `LastRunAt` 为起点计算下次匹配时间，不晚于当前时刻即到期；只有间隔（`IntervalSec`）时按间隔比较，间隔下限 30 秒（`internal/schedule/service.go:180-202`）。因此服务停机错过的 cron 点在恢复后至多补跑一次，而任务运行期间错过的 cron 触发直接丢弃、不排队——认领时用最近完成时间（而非 `LastRunAt`）作为 cron 下界，`LastRunAt` 保持描述实际执行（`internal/schedule/service.go:254-265`）。

并发控制分三层：同一任务不并发（认领时进程内 `running` 标记加上持久化 `lastStatus=running` 双重判断，冲突返回 `ErrAlreadyRunning`），不同任务并发执行（`internal/schedule/service.go:18-20,244-277`）；需求扫描与 SOP 派发由 `dispatchMu` 全局串行化，防止两个触发任务认领同一需求，AI 提示词执行在锁外（`internal/schedule/service.go:60-62,299-328`）。执行通过 `RunDispatcher` 走平台派发接口，runID 写回执行记录（`internal/httpapi/schedule.go:412-422`）。触发来源记为 `timer` 或 `manual_run`（`internal/domain/schedule_execution.go:23`）；HTTP 立即运行端点返回 202 并在后台继续，关闭客户端不取消运行（`internal/httpapi/schedule.go:384-410`）。

服务重启恢复：`StartAfter` 可等待 recoveryGate（前任进程可能还在执行任务）后，把仍为 running 的任务标记 failed（原因「上次运行中断（服务重启）」），并把本进程启动之前开始的 running 执行记录批量置为 failed（`internal/schedule/service.go:91-114,140-161`；`internal/repo/schedule_job_executions.go:295-321`）。

cron 表达式是自研的 5 段解析器（分 时 日 月 周），时区固定 `Asia/Shanghai`，加载失败回退宿主本地时区（`internal/cronexpr/cron.go:10-16,27-41`）。字段支持逗号分段、`a-b` 范围、`n` 步长（须为正）与 `*`，值域为分钟 0-59、小时 0-23、日 1-31、月 1-12、周 0-7（`internal/cronexpr/cron.go:62-114`）；7 与 0 都归一为周日（`internal/cronexpr/cron.go:51-54`）。日与周的字段采用标准 cron 语义：两字段同时受限时任一匹配即命中，任一以 `*` 开头时两者须同时匹配（`internal/cronexpr/cron.go:18-23,127-132`）。`Next` 从给定时刻的下一分钟起逐分钟扫描，上限 366 天，找不到报「一年内没有下次执行时间」（`internal/cronexpr/cron.go:135-148`）。保存接口与旧助手任务接口共用同一解析器，校验文案统一为「需为 5 段（分 时 日 月 周，东八区）」（`internal/httpapi/assistant_cron.go:10-16`；`internal/httpapi/schedule.go:107-110`；`internal/httpapi/assistant_tasks.go:405-409`）。

cron 与间隔互斥：保存时填写 cron 会清零 `IntervalSec`；无 cron 且间隔小于 30 秒时默认改为 300 秒（`internal/httpapi/schedule.go:107-115,154-156`），仓储层再兜底一次 30 秒下限（`internal/repo/catalog.go:665-667`）。另有一套遗留的每用户助手任务（`/api/assistant/tasks`），间隔范围 60 秒至 7 天，其 30 秒 ticker 已不再启动，仅保留手动运行与数据管理，官方描述建议改用 `skipDispatch` 的平台级 AI 任务（`internal/httpapi/assistant_tasks.go:29-34,156-167`；`internal/application/operations.go:131-134`）。

## 任务定义与可配项

`ScheduleJob` 是两种任务的统一实体，按 `SkipDispatch` 区分：true 为 AI 任务，false 为触发任务（`internal/domain/sync.go:60-119`）。保存接口按类型做互斥清洗：

- 触发任务：`WorkflowID`（默认 SOP）必填；`MaxDispatch` 限定单次执行最多成功派发的需求数，取值 1-10，缺省 10（`internal/domain/sync.go:138-146`；`internal/httpapi/schedule.go:85-99`）。扫描的需求状态从 `backlog/todo/in_progress/in_review/blocked` 中选，新任务缺省 `backlog+todo`，空列表等效全部开放状态（`internal/domain/sync.go:148-184`）。来源过滤支持空（工蜂+TAPD+本地）/`gongfeng`/`tapd`/`github`（`internal/domain/sync.go:186-207`）。每个项目至多一条触发配置，重复创建返回 409，唯一性在项目行锁下检查（`internal/repo/schedule_trigger_config.go:11-53`）。
- AI 任务：`AssistantPrompt` 或共享任务订阅（`SharedTaskID`）二者必居其一，触发类字段全部清空（`internal/httpapi/schedule.go:75-84`）。`AssistantModel` 在保存时归一化（`internal/httpapi/schedule.go:116-119`）。

两类任务都可有 cron 或间隔调度、启用开关、通知绑定（成功/失败事件绑定至多 3 个项目 Bot，`internal/repo/notifications.go:354-356`；结果落库时入队通知，`internal/repo/schedule_job_results.go:74-82`）。

保存接口防御两类伪造：运行时产出字段（`LastRunAt/LastStatus/LastError/LastPulled/LastDispatched/LastAssistantMessage/LastTraceID/LastSessionID`）一律以库中旧值覆盖，不接受请求提交（`internal/httpapi/schedule.go:167-175`）；按 id 保存须同时通过原项目与目标项目的写权限校验，防止跨项目接管（`internal/httpapi/schedule.go:40-54`）。启用开关走独立端点，只翻转 enabled 标志，不重写提示词、凭据绑定或会话配置（`internal/httpapi/schedule.go:353-382`；`internal/repo/catalog.go:691-712`）。执行结果落库用 `LastRunAt` 毫秒值做写栅栏：任务被编辑或重跑后，旧执行的结果不覆盖新状态（`internal/repo/schedule_job_results.go:39-69`）。

## AI 会话模式

AI 任务在 Studio 会话中执行，会话模式由 `SessionMode` 决定：空值表示每次执行新开一个会话；`fixed` 表示固定会话模式，持续续接同一个会话（`internal/domain/sync.go:88-91`）。固定会话 ID（`FixedSessionID`）完全由服务端管理：保存请求无法指定，保存时先清空、仅当此前已是 fixed 模式且项目未变时从库中恢复，离开 fixed 模式即解除绑定，重新启用后从新会话开始（`internal/httpapi/schedule.go:176-186`）；执行时首次打开的会话被写回任务（`internal/schedule/service.go:304-307`），会话在创建瞬间（提示词尚未跑完）即回报并落库，中断的执行仍能链接到它做过的工作（`internal/schedule/service.go:390-405`；`internal/repo/schedule_job_results.go:10-37`）。续接前校验目标会话确实属于本任务、本来源（scheduled）且同项目，否则新开会话并成为新的固定会话（`internal/httpapi/assistant_tasks.go:264-273`）。

每次新开模式附带会话保留数 `SessionKeep`：可取 10、50、100 或 -1（不限），缺省 50；fixed 模式无此限制（单一会话），但保存值保留以备切回（`internal/domain/schedule_execution.go:94-132`；`internal/httpapi/schedule.go:187-198`）。修剪分两级：每次执行结束后立即按保留数修剪本任务会话，高频任务不必等日间清扫（`internal/httpapi/assistant_session_cleanup.go:100-116`）；会话 janitor 启动 1 分钟后首跑、之后每 24 小时运行，按计数限制的任务保留最新 N 个会话（不限时全保留），无计数限制的组（遗留无任务 id 的会话、已删除或切到 fixed 模式任务的遗留会话）只保留每个任务的最新一条、其余超过 3 天删除；归档会话与固定会话指向的会话永不删除且不占计数（`internal/httpapi/assistant_session_cleanup.go:18-26,34-59,61-152`）。执行记录可能比会话活得久，列表读取时动态计算 `sessionGone` 标记（`internal/httpapi/schedule_executions.go:131-158`）。

执行链路复用主页对话：`executeAssistantTask` 把任务提示词作为一轮普通对话，走与聊天页相同的生成路径（流式、停止、技能、CLI、重试、草稿），审批模式固定为完全权限 auto（`internal/httpapi/assistant_tasks.go:194-310`；`internal/httpapi/assistant_schedule.go:90-97`）。定时运行没有时长上限，直到 CLI 结束或有人从会话页停止（`internal/httpapi/assistant_tasks.go:297-299`）。系统提示词由平台注入无人值守约束：不提问、不等待确认、歧义时按最小影响假设执行并汇报假设、除提示词明确要求外不改动平台配置（`internal/httpapi/assistant_tasks.go:375-387`）。读取结果时，回复中面向 Bot 的通知块被剥离只留正文；无人值守下未确认的写入草稿视为失败（`internal/httpapi/assistant_tasks.go:315-373`）。

## 执行凭据：按最后保存者

AI 任务以最后保存者的身份与凭据执行。保存时 `bindScheduleRunAs` 把 `RunAsUserID` 绑定为当前登录的保存者（创建者及后续每个编辑者），绑定值从不取自请求——请求中的 `ownerUserId`、`runAsUserId` 一律不生效；未登录保存（如遗留链路）时保持项目 Owner 路径（`internal/httpapi/schedule.go:123-131,233-245`；`docs/ai-scheduled-task-capabilities.md:20`）。保存时即校验凭据可用性：保存者没有任何可用凭据时，仅允许「停用任务」这一种保存——请求必须 `enabled=false` 且运行配置（提示词、模型、共享任务版本、参数）与库中完全一致，在行锁下复核后只翻转 enabled，否则 400 拒绝或 409 冲突；原因是停用的任务可手工运行，改运行内容则必须有人为提示词负责（`internal/httpapi/schedule.go:220-283,288-307`；`internal/repo/catalog.go:714-746`）。

运行时的凭据解析顺序（`internal/httpapi/assistant_schedule.go:111-146`）：绑定了保存者（`RunAsUserID>0`）则只用该成员的凭据，且要求其账号仍存在、仍是项目可写成员，否则报错并提示「编辑并保存一次任务」（`internal/httpapi/assistant_schedule.go:148-170`）；未绑定的遗留任务依次尝试项目 Owner、（独立任务）任务记录的 Owner。每个候选人先看个人凭据——个人 API Key，或默认个人执行机器上启用账号登录的 Runner；都没有时仅 CodeBuddy 可回退平台共享 Key，且只能使用管理员允许的模型列表、任务指定的模型不在列表内时拒绝运行而不是静默换模型（`internal/httpapi/assistant_schedule.go:74-82,190-211`；`internal/httpapi/schedule.go:273-283`；模型不可用同样不静默替换，`internal/httpapi/assistant_tasks.go:473-492`）。Codex 与 Claude Code 优先走执行机器账号登录（要求 Runner `RunnerVersionCLISettings` 及以上版本并启用对应 CLI），机器离线或未启用时回退执行账号的个人 API Key（`internal/httpapi/assistant_tasks.go:225-255`；`internal/httpapi/schedule.go:318-326`；`docs/ai-scheduled-task-capabilities.md:16`）。

访问控制与凭据边界对齐：因为 AI 任务以保存者（或 Owner）完全权限运行，新建、修改、立即运行、删除都要求项目写权限（Owner、平台管理员或非 viewer 成员），读取提示词要求项目成员可见；项目记录已不存在的任务仅平台管理员或任务原 Owner 可管理（`internal/httpapi/shared_schedules.go:14-74`）。

## 执行历史：存储与上界

每次执行落一条 `ScheduleJobExecution`：主键由 trace 派生（`sjx-<traceID>`），W3C 兼容的 32 位 hex trace 在任务被认领时生成、写进该次执行的全部调度器日志行，失败执行可按 trace 定位服务器日志（`internal/domain/schedule_execution.go:11-47`）。记录包含任务快照（名称、类型 assistant/trigger、项目）、触发来源、状态（running/success/failed/waiting）、错误、拉取与派发计数、AI 回复摘要、会话 ID、派发起的 run 列表（issueId/issueTitle/runId）与耗时（`internal/domain/schedule_execution.go:16-42`；写入与收尾 `internal/schedule/service.go:419-463`）。任务实体本身只保存最近一次结果（`internal/domain/schedule_execution.go:11-13`）。

上界与淘汰策略：每任务最多保留 200 条执行记录（`MaxScheduleJobExecutionsPerJob = 200`，`internal/repo/schedule_job_executions.go:12-14`）；每次插入新记录的同一事务内，按 `started_at` 降序、`id` 降序列出该任务全部 id，超出 200 的最旧部分删除——每次插入最多让任务超标一行，id 列表始终有界（`internal/repo/schedule_job_executions.go:64-76`）。小时粒度统计独立存储：执行首次产生结果时计入其起始小时桶（成功/失败/计时与时长累加），统计行保留 30 天，随新记录插入清理（`internal/repo/schedule_job_executions.go:52-56,60-63,83-113`）。执行看板对比最近 7 天与前 7 天，数字取自小时统计而不依赖保留了多少条执行记录（`internal/repo/schedule_job_executions.go:115-169`）。查询面：执行列表单页上限 500（默认 100），看板分页上限 100（默认 20）、支持状态/时间/关键词（关键词在名称、id、trace、错误、AI 回复与 run 引用上不区分大小写匹配），traceId 可直接检索（`internal/repo/schedule_job_executions.go:171-293`；`internal/domain/schedule_execution.go:54-71`；`internal/httpapi/schedule_executions.go:15-129`）。删除任务时在同一事务级联删除其执行记录与统计（`internal/repo/catalog.go:748-761`）。AI 回复长度有三层截断：通知结果 18000 字符、任务摘要 1200 字符（`internal/schedule/service.go:308-310`）、任务消息字段 400 runes（`internal/httpapi/assistant_tasks.go:354-355`）。

## 共享任务市场：版本化发布与订阅

共享任务市场把 AI 任务定义发布为跨项目可订阅的模板。发布物 `SharedScheduleVersion` 是不可变、无凭据的纯定义：名称、描述、提示词、模型、推荐调度（cron/间隔）、参数表、版本说明（`internal/domain/shared_schedule.go:20-36`）。发布约束：只能从当前项目的独立 AI 任务发布（`SkipDispatch` 且尚未绑定共享任务），触发任务与已有订阅不能再发布（`internal/repo/shared_schedules.go:69-71`；`internal/httpapi/shared_schedules.go:107-123`）；共享任务 ID 由 `sha256(projectID + \x00 + jobID)` 前 16 字节派生（`shared-` 前缀），同一来源任务的版本序列单调递增，发布必须携带 `baseVersion` 做乐观并发控制，与库中最新版本不一致返回 409（`internal/repo/shared_schedules.go:72-84`；`internal/httpapi/shared_schedules.go:135-137,150-154`）。

定义校验：名称必填且至多 255 字节，描述至多 2000、版本说明至多 1000，参数至多 20 个；参数名以字母开头、仅字母数字下划线、至多 32 字符且唯一，提示词中引用的 `{{params.name}}` 必须都有定义（`internal/domain/shared_schedule.go:38-67`）。参数类型为 string/integer/number/boolean，值统一按字符串提交并做类型校验，缺省时用默认值，显式空值不能绕过必填；渲染时单遍完成替换，参数值里包含的模板语法保持字面、不能展开其他参数（`internal/domain/shared_schedule.go:69-129`）。

订阅是目标项目里一个独立的 `ScheduleJob`，不复制提示词、不继承发布项目的凭据或执行记录。保存时校验订阅绑定：必须显式指定共享任务与版本号（≥1）、必须是 AI 任务，保存接口当场按版本定义校验并渲染参数，提示词不落库；首次创建省略名称、模型或调度时继承发布版本的推荐值（`internal/httpapi/shared_schedules.go:162-215`）。运行时调度器按 `SharedTaskID + SharedTaskVersion` 重新读取并渲染该不可变版本，不信任客户端保存的提示词副本（`internal/httpapi/assistant_schedule.go:55-64`）。升级没有隐式路径：显式修改 `sharedTaskVersion` 走同一保存接口重新校验参数，正在运行的任务用启动时的版本，之后运行用保存后的版本；发布新版本不影响已有订阅，来源任务删除不影响已发布版本与订阅（`docs/api/shared-schedules.md:3,9,18`）。浏览面为两个只读端点（最新版本列表、按任务列出版本历史），平台登录用户可见（`internal/repo/shared_schedules.go:17-55`；`internal/httpapi/shared_schedules.go:75-106`）。当前源码没有文件级的导入/导出，市场交互全部经发布-订阅 API 完成（`internal/httpapi/server.go:577-578`）。

## 新需求自动派发 SOP

触发任务每次到期执行的派发管线：按项目、需求状态、来源过滤出匹配需求（`internal/schedule/service.go:546-561`），再筛选可派发集合——能为需求解析出 SOP（任务默认或需求绑定的 workflow）、尚无任何 task、未交付锁定、未关闭/完成、`AutomationState` 不为 ignored（`internal/schedule/service.go:465-480`）；对可派发集合先过基线门禁，再逐个派发直至 `MaxDispatch` 上限（`internal/schedule/service.go:327-369`）。

基线门禁（`BaselineGuard`）在派发前按需求责任人身份对齐每个涉及仓库的集成分支与默认分支：对齐失败产出结构化 blocker（仓库、冲突文件与冲突块、原因、责任人），任务转入 `waiting` 状态并保留 blocker 列表，已阻塞仓库保留最初阻塞时间供 UI 展示阻塞时长（`internal/schedule/service.go:32-35,327-343,507-545`；`internal/domain/sync.go:44-58`）。冲突时平台自动发起「对齐默认分支到基线」的 SOP Run（专用工作分支 `agentflow/align-default`、仅对齐标记、平台校验真实合并提交后自动推送），blocker 记录该 Run 的 ID 供直达（`internal/httpapi/schedule.go:465-485,524-573`）。blocker 解除后下一轮执行自动恢复派发。

单需求派发走与手动派发相同的平台接口，额外规则：定时派发只接手从未跑过 SOP 的需求，已有任何 task 即 409（「该需求已经跑过 SOP」，另一条 SOP 车道属于人工决策）；已关闭或交付锁定的需求、声明不使用 SOP 的需求均拒绝（`internal/httpapi/dispatch.go:21-61,93-99`）；调度器把「已经跑过」与「澄清未达标」两类派发错误按跳过该需求、继续处理其余处理，其余错误使本次执行失败（`internal/schedule/service.go:350-362`）。派发成功的 runID 与需求标题写回本次执行记录的 `runs[]`（`internal/schedule/service.go:364-366`）。定时派发的工作区从集成分支基线检出（声明了集成分支且需求未指定既有工作分支时），SOP 结束只把工作分支合回集成分支（`internal/httpapi/dispatch.go:132-137,165-167`）。AI 任务不直接扫描需求，但其完全权限提示词可以主动调用平台派发工具发 SOP（`docs/ai-scheduled-task-capabilities.md:10`；`internal/httpapi/assistant_tasks.go:375-387`）。
