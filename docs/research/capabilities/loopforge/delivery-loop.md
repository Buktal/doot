# LoopForge 需求与交付闭环

源码基线为 `6f606cf2a7354f05d1dbf2085f4eb832b7e89ccb`（2026-11-19）。本文覆盖需求（Issue）实体模型与状态机、AI 澄清（chat-clarify）工作区、SOP 派发操作、「发起 MR」节点的产出契约与 mr 门禁在交付链路中的行为、定时 SOP 的工作分支集成例程（直推与工蜂 MR 自动合并）、GitHub PR 与工蜂 MR 的交付状态跟踪轮询、需求完结与重开，以及对话工作区中 Agent 自推 PR/MR 的自动登记归属。门禁（command/manual/mr）的定义模型与节点内执行顺序归 [sop-orchestration.md](./sop-orchestration.md)；Git/平台凭据的注入机制与来源管理归 [sandbox-isolation.md](./sandbox-isolation.md)；TAPD/工蜂同步的 API 面与适配器细节归 [api-mcp-and-assets.md](./api-mcp-and-assets.md)（本文只写同步结果对需求生命周期的约束）。

## 需求实体与状态机

需求实体是 `domain.Issue`（`internal/domain/issue.go:9-69`）。状态字段取值 `backlog / todo / in_progress / in_review / done / closed / blocked / cancelled`（`internal/domain/issue.go:15`）；`done/closed/completed` 视为已完成（`internal/domain/issue.go:71-77`）。交付侧字段：`DeliveryState`（`merged`/`reopened`）、`DeliveryMRURL`、`DeliveryMRState`（`merged`（默认分支）/`integrated`（基线）/`opened`/`closed`/`reopened`/`unknown`）与 `DeliveryMRs` 列表——多仓库交付每仓库一条 MR，`DeliveryMRURL` 取首条、`DeliveryMRState` 为聚合态（`internal/domain/issue.go:44-50`、`internal/domain/delivery_mr.go:136-163`）。聚合规则：closed 只在全部 MR 都关闭时胜出；全部存活 MR 到达默认分支为 `merged`，至少全部到达基线为 `integrated`，否则取第一个未决态（`internal/domain/delivery_mr.go:64-105`）。

编排绑定字段：`WorkflowID`（单 SOP）、`PlaybookID` + `SOPBindings`（需求套餐与逐步骤覆盖，含步骤责任人、`DependsOn`、`Handoff` 产物交接，`internal/domain/issue.go:21-27`、`internal/domain/issue_sop.go:11-34`）；`SOPMode=none` 表示需求不走 SOP（澄清后在对话中直接改代码），置位时清空 SOP 绑定且 `AutomationState=ignored`，定时 SOP 不会认领它（`internal/domain/issue.go:28-31`、`internal/repo/issues.go:308-315`）。仓库绑定：`RepositoryIDs` 为权威列表（legacy 单仓库 `RepositoryID` 保持与首条同步），`BaseBranch`/`RepositoryBranches` 选择已有工作分支（`internal/domain/issue.go:32-42`、`internal/domain/issue.go:125-150`）。审计：`Operations` 记录 create/edit/close/reopen/dispatch，最新 200 条（`internal/domain/issue.go:67-68, 104-120`）；`CompletedAt` 由存储层在首次完成时写入，客户端不可编辑（`internal/domain/issue.go:64-66`、`internal/repo/issues.go:295-305`）。

外部来源约束：`Source ∈ {local, gongfeng, tapd, github}`，`ExternalRef` 携带外部身份与 `SourceContentHash`（区分远端编辑与本地澄清，`internal/domain/issue.go:54-58, 185-199`）。`GongfengClosed`/`TrackerClosed` 读外部原始状态而非可能滞后的本地状态，外部已关闭的工作项不可执行（`internal/domain/issue.go:203-228`）；`ExecutionBlockedReason` 汇总手动关闭、外部关闭与交付锁定三类封锁，派发前检查（`internal/domain/issue.go:339-361`）。`DeliveryLocked`（`DeliveryState=merged`）使工作项交付即终态，重开需显式操作（`internal/domain/issue.go:230-234`）。

## 工作分支命名与多仓库绑定

派发未选择已有分支时，工作分支名由 `DefaultWorkBranch` 生成：TAPD 需求 `feature/story-{tapdId}-{时间戳}`、工蜂 issue `feature/fix-issue-{iid}-{时间戳}`、平台需求 `feature/requirement-{number}-{时间戳}`，时间戳粒度为分钟（`internal/domain/work_branch.go:9-40`）；任意值经 `SafeGitRefSegment` 清洗为单段 git ref（小写字母/数字/`-`/`_`，64 字符截断，清洗为空回落 `run`，`internal/domain/work_branch.go:63-80`）。逐仓库分支解析 `WorkBranchForRepository`：`RepositoryBranches` 优先，仅单仓库时回落 legacy `BaseBranch`（`internal/domain/issue.go:141-150`）。仓库校验集中在 `bindIssueRepositories`：仓库必须属于需求所在项目，空列表回落项目默认仓库（`internal/httpapi/issues.go:628-651`）。项目目录的归档式删除与仓库标识/集成分支的保存推导语义归 [api-mcp-and-assets.md](./api-mcp-and-assets.md#项目与仓库目录管理语义)。

## AI 澄清（chat-clarify）

澄清评估内嵌在需求上：`ClarificationAssessment{Summary, Status, History, Questions, SessionID, WriteBack*}`，状态机为 `analyzing → in_progress / ready / needs_user`（`internal/domain/issue.go:152-169`、`internal/domain/clarification.go:5-11`）。澄清永远由用户发起（需求详情页或新建需求撰写框）；服务端只恢复「分析中断」的轮次：`ShouldResumeClarification` 仅在状态为 `analyzing` 时为真，重启后 `recoverClarifyJobs` 据此重排队（`internal/domain/clarification.go:13-18`、`internal/httpapi/clarify_jobs.go:148-156`）。

- **执行入口**：`POST /api/issues/:id/chat-clarify`（SSE 或 JSON）、`/chat-clarify/cancel`（`internal/httpapi/issues.go:449-450`）。启动即把需求置 `analyzing` 并记录首次 `StartedAt`（供交付统计的澄清阶段计时），随后异步执行（`internal/httpapi/clarify_jobs.go:385-406`）。
- **参数上界**：单轮超时 10 分钟、并发上限 2、事件回放缓冲 80 条（`internal/httpapi/clarify_jobs.go:19-23`）。超时/取消时把状态回退为 `in_progress`（已有问题清单）或 `needs_user`，不丢历史（`internal/httpapi/clarify_jobs.go:523-538`）。
- **分析工作区**：`PrepareClarifyWorkspaceAtBranch` 为澄清准备仓库检出——已有检出做 fetch + force checkout + hard reset 的等价干净 pull，否则从克隆地址 `--depth 1 --single-branch --branch <base>` 浅克隆；克隆参数给了 tag 会被拒绝（必须是真实远端分支）；认证复用 SOP 执行的 git token 通道，只取需求责任人的凭据（`internal/engine/clarify_workspace.go:33-94, 118-121`）。HTTP 失败可降级到旧的（可能过期）检出（`internal/httpapi/stream.go:344-348`）。多仓库时把各检出物化为分析工作区内的真实兄弟目录；一个仓库都拉不到时切换到隔离空目录，并在提示词中禁止声称已读代码、要求结论注明「未基于代码分析」（`internal/httpapi/stream.go:496-535, 568-612`）。
- **模型协议**：澄清用 CodeBuddy 固定入口，按 bug/需求区分澄清焦点（现象复现 vs 改动验收），模型终局必须调用 `submit_clarification` 工具提交 `{summary, ready, questions[]}`；`ready=false` 时至少要有一个具体问题（`internal/httpapi/stream.go:418-447, 476-477`、`internal/httpapi/agent_tool_terminal.go:26, 203`）。
- **落库**：`ready` 结果写入 summary/questions/history，把澄清结论以「## LoopForge 澄清结论」标题块追加进描述（替换旧块避免重复），并把尚未流转（`backlog`/空状态）的需求升到 `todo`，不降级已在执行链路的状态（`internal/httpapi/clarify_jobs.go:806-841`、`internal/httpapi/issues.go:584-591, 598-616`）。
- **人工提交与回写**：`POST /api/issues/:id/clarification` 接受草稿/终稿/重试回写；终稿与重试按 summary 的 SHA256 指纹去重，置 `WriteBackStatus=pending`。仅当需求来自工蜂/TAPD 时真正回写外部原单（工蜂 `create_issue_note`、TAPD `proxy_execute_tool`，走评论不改正文），否则置 `skipped`（`internal/httpapi/issue_routes.go:63-153`、`internal/tracker/service.go:624-688`）。

## SOP 派发

派发入口 `POST /api/issues/:id/dispatch`（body 含 `workflowId`、`rerun`），统一走 `dispatchIssue`（`internal/httpapi/issues.go:456`、`internal/httpapi/issue_routes.go:307-331`、`internal/httpapi/dispatch.go:21-250`）：

1. **封锁检查**：`ExecutionBlockedReason` 非空即 409（手动关闭/外部关闭/交付锁定，`internal/httpapi/dispatch.go:26-28`）。责任人缺失时落为 `ResponsibleUser`（TAPD 跟进人或项目 Owner）。
2. **SOP 解析链**：请求 `workflowId` → 需求 `WorkflowID` → 套餐（`ResolveSOPBindings`）首个绑定 → 项目 issue 专用 SOP → 按 Source/Kind 的默认模板 → 项目默认 SOP（`internal/httpapi/dispatch.go:62-85`）。`SOPMode=none` 的需求：定时触发直接 409「该需求不使用 SOP」，手动触发必须显式给 `workflowId`，启动成功后回写 `SOPMode=sop`、`AutomationState=eligible`（`internal/httpapi/dispatch.go:54-61, 224-226`）。
3. **防重**：主任务 ID 是 `sha256(issueID + workflowID)` 的确定性 ID（`task-primary-<hex>`），经 `ReserveIssueDispatch` 原子预留——并发/重复派发同一组合返回 409；定时触发只认领从未跑过 SOP 的需求；`rerun` 必须针对已跑过的同一条 SOP，且改用新任务 ID（`internal/httpapi/dispatch.go:93-103, 172-178, 191-204, 252-255`）。定时认领的完整门槛在调度器：已跑过、交付锁定、工蜂已关闭、done/closed/cancelled 或 `AutomationState=ignored` 一律跳过（`internal/schedule/service.go:474`）。
4. **输入组装**：`标题 + 描述 + 身份块（IdentityBlock：平台工作项 ID、来源、外部 ID/链接，禁止 Agent 从分支名猜 TAPD/工蜂 ID）+ 仓库上下文（frozen：逐仓库 provider/基线分支/克隆地址/本地目录/MR 目标分支；继续已有分支时明确「不得新建或改名分支、MR 指向基线」）+ 澄清结论 + 前序 SOP 交接段（`internal/domain/issue.go:262-323`、`internal/httpapi/dispatch.go:140-171, 257-297`）。
5. **状态推进**：预留成功即 `LatestTaskID` 更新、需求转 `in_progress`；`StartWithRepositoriesContext` 失败则任务置 failed、需求转 `blocked`。SOP 绑定只在运行真正启动后回写（多绑定保留已有 lane；失败启动不落这条写）。新派发会取代该需求仍在跑的旧运行（`SupersedeIssueRuns`，`internal/httpapi/dispatch.go:205-243`）。派发动作以 `dispatch`/`rerun` 记入需求审计（`internal/httpapi/issue_routes.go:325-329`）。

## 「发起 MR」节点与产出契约

内置后端/前端/缺陷修复 SOP 在人工验收与交付汇总之间有「发起 MR」agent 节点（ID `mr`），随模板 seed（`migrations/seed/001_public_catalog.sql:9`）与存量安装手工迁移 `migrations/033_generic_sop_mr_node.sql:27` 落地；节点 `maxAttempts=2`，唯一必选产物契约是 `mr-body`（路径 `mr-body.md`，`text/markdown`）。节点 prompt 的职责边界：只提交/推送本轮工作分支并开 MR/PR，不再改业务逻辑；无改动仓库跳过不开空 MR；不得合并 MR、不得推主分支或强推；失败（缺凭据/无权限/网络）时不得提交 pass，在 `mr-body.md` 记录原因并提交 human（`migrations/033_generic_sop_mr_node.sql:29`）。

产出契约的载荷（写进 `mr-body.md`）：每个仓库的 MR/PR 链接、源分支、目标分支和提交 SHA（`migrations/033_generic_sop_mr_node.sql:29` 第 5 步）。节点配两道门禁：

- `mr-pushed`（command，run 作用域，`onFailure=loop`）：逐可写仓库校验干净检出、当前分支即本轮工作分支、`git ls-remote origin` 的远端 tip 等于本地 HEAD（`migrations/033_generic_sop_mr_node.sql:29` verification[0]）。
- `mr-opened`（mode=mr，无命令，`onFailure=loop`）：引擎在托管平台核验 MR 覆盖，见下节。

节点行为还受引擎注入的 `{{existingMR}}` 提示词变量约束：继续已有分支的场景提示「先找来源/目标均匹配的已有 MR 更新，没有才创建」并附上一轮 mr-body 内容；独立工作分支场景则禁止把 commit 推到上一轮分支或 update 上一轮 MR（`internal/engine/prompt.go:41-47, 149-183`）。`mr-body.md` 属于 SOP 报告文件，被排除出直推基线的提交内容（`internal/gitwork/exclude.go:15`、`internal/engine/integrate.go:212`）。交付汇总节点的 prompt 同步改写：链接、分支和 SHA 按 `mr-body.md` 抄进交付清单，本节点不再推送或创建 PR（`migrations/033_generic_sop_mr_node.sql:38`）。

## mr 门禁在交付链路中的行为

mr 门禁的判定语义（ahead=0 跳过；开放 MR head 等于推送 tip 或平台未报 head；已合入 MR 的 head 等于 tip；更早合入的旧 MR 不算）与失败转人工（`errMRUnverifiable`）的模型见 [sop-orchestration.md](./sop-orchestration.md#门禁的定义与校验)（`internal/engine/gate_mr.go:31-118`）。交付链路视角的三个要点：

- **与交付解析共用同一查询**：门禁的 MR 查询 `FindBranchMRsInto` 与运行收尾的交付 MR 解析、交付跟踪使用同一服务方法（`internal/httpapi/server.go:180-183`、`internal/tracker/merge_mr.go:180-218`）。因此 mr 门禁通过即保证「运行结束时，每个携带新提交的仓库都存在从工作分支指向目标分支、且 head 是推送 tip 的 MR」——这正是收尾解析要找的交付 MR，门禁不过的运行不会产生可跟踪的交付。
- **查询身份即推送身份**：GitHub 用本轮推送所用的 Git Token（本轮责任人），缺省回落运行项目 Owner；工蜂按运行项目的 MCP 以责任人身份查询；查询失败时报出所用身份（`internal/tracker/github.go:49-76`、`internal/tracker/merge_mr.go:220-240`、`internal/domain/delivery_mr.go:31-40`）。
- **目标分支是冻结值**：目标分支取运行冻结的 `RepositoryContext.BaseBranch`（需求的 release 分支或定时 SOP 的集成分支），不是实时仓库配置（`internal/engine/gate_mr.go:52`、`internal/httpapi/dispatch.go:128-137`）。

## 运行收尾与交付落账

顶层运行（`ParentRunID` 为空）成功收尾时才触发需求交付：`finishAt` 捕获成功快照，在运行状态锁外解析交付 MR 并调用 `MarkIssueDeliveredFromSOPMRs`（子 SOP 共享父需求但不重复触发，`internal/engine/node_outcome.go:353-364`）。交付 MR 解析 `ResolveRunDeliveryMRs`：每个非 align 的工蜂/GitHub 仓库按优先级取「按工作分支查到的权威 MR（`FindBranchMR`）→ 同项目产物流 MR（按 `mr-body` 40 / closeout 30 / e2e-report 20 / `mr` 节点 10 的优先级，patch/diff 类产物记 0 分）」各一条（`internal/domain/delivery_mr.go:197-260, 262-299`、`internal/domain/mr.go:140-162`、`internal/engine/lifecycle.go:167-180`）。

落账 `markIssueDelivered`（`internal/repo/delivery.go:214-255`）：`DeliveryState=merged`、逐 MR 注册进 `mr_delivery_states` 表（`EnsureMRDeliveryState`，`internal/repo/delivery.go:64-95`）、`DeliveryUpdatedAt` 写当前时间、状态未关闭时置 `done`、`AutomationState=ignored`。写入前有一组防误写守卫（`issueDeliverySkipped`，`internal/repo/delivery.go:259-281`）：手动关闭是显式终态，后台轮询不得改写；人工重开（`reopened`）必须保持打开直到新一次 SOP 成功（`fromSOP=false` 的信号跳过）；非 SOP 回调发现的、不属于本需求已登记交付 MR 的行只留作统计不替换交付列表；同一时间戳的重复信号不重复落账。定时 SOP 还有「节点全成功但集成未完成」的中间态：`scheduledIntegratePending` 阻止提前结算成功（成功会回收工作区），集成由 `integrateScheduledRun` 完成后才 finishAt（`internal/engine/lifecycle.go:80-102`、`internal/engine/node_execute.go:128-137`）。

## 工作分支集成例程（定时 SOP）

定时 SOP 成功后 `integrateScheduledRun` 把每个仓库的工作分支并回其集成分支（`internal/engine/integrate.go:53-123`）：

- **串行锁**：逐仓库取集成锁，同仓库跨实例串行；本地锁用进程内 `sync.Map` 互斥量，多实例经 `IntegrationLocker`（DeliveryRepo）实现，等待上限 10 分钟（`internal/engine/integrate.go:32-48`）。执行机器共享布局且支持 integrate 动作时在 Runner 上集成，否则在控制面工作区本地集成（`internal/engine/integrate.go:129-139, 143-156`）。
- **冲突返工**：先把最新集成分支并进工作分支再推送；冲突时运行不打失败，而是把流程打回修复节点（定位顺序：最后一个 `rejectTo` 指向的目标 → ID 含 fix/implement/develop/repair/code/change 的 agent 节点 → 首个 agent 节点），带「第 N/3 次」反馈重置下游节点，上限 `maxIntegrationReworks=3`（`internal/engine/integrate.go:14, 109-113, 242-311`）。
- **落地方式二选一**（`mergeWorkBranchIntoIntegrate`，`internal/engine/integrate.go:161-183`）：配置了工蜂 PR 合入集成（`MergeIntoBranch` 即 `EnsureAndMergeBranchMR`，SSH 仓库除外）时，创建或复用工作分支→集成分支的 MR 并立即以 merge commit 合入（合并失败不回落直推，事件 `mr.auto_merge_failed`；`internal/tracker/merge_mr.go:24-97`）；未配置时直接 `git push origin HEAD:refs/heads/<集成分支>`，事件注明「已直推合入（未配置 PR 合入集成）」。基线进主分支由人手工 MR 完成，平台只发现并跟踪这条 promote MR（`internal/tracker/mr_delivery_sync.go:166-225`）。
- **完整性警告**：非 Runner 集成前跑 `verifyDeliveryCompleteness`，比对上游节点 repository-patch 产物中的新增文件与交付工作区 `git ls-tree`，丢失（如跨实例接管后未提交的上游文件）只发 `delivery.incomplete` 事件提示人工核对 MR，不阻断（`internal/engine/integrate.go:76-82, 354-412`）。

## 交付跟踪轮询与完结判定

后台循环 `StartMRStateSync` 每 5 分钟执行一轮（服务启动即开，`internal/tracker/mr_delivery_sync.go:12-15, 32-59`、`cmd/agentflow/main.go:229`），单轮做五件事（`internal/tracker/mr_delivery_sync.go:83-164`）：

1. **一次性对账**（进程内 Once）：`ReconcileMergedMRDeliveries` 把部署前已合入的行落成交付锁定；`ReconcileCompletedDeliveries` 给「最新 SOP 已成功但先于交付锁定上线」的需求补落账；`ReconcileUnlinkedDeliveryMRs` 为已锁定但缺链接的需求从产物中找回 MR（`internal/repo/delivery.go:311-365`）。
2. **MR 发现**：扫描运行产物（名称含 mr/e2e-report/closeout、节点 `mr`，排除 patch/diff）里的 MR 链接，按 `MRArtifactPriority` 择优登记进 `mr_delivery_states` 并关联需求的 execution_context（`internal/repo/delivery.go:737-779`）。
3. **promote MR 发现**：对配置了独立基线的仓库，搜索集成分支→默认分支的开放/已合入 MR，登记为 `__baseline_promote__` 标记行（非工作项，`internal/domain/mr.go:412-416`、`internal/tracker/mr_delivery_sync.go:166-225`）。
4. **主分支包含判定**：对已合入但目标非主分支的工作 MR，取 MR 源提交并在平台查其所在分支（`get_commit_refs`，逐页最多 20 页 × 100 条），源提交包含在默认分支即把需求交付标签升级为 `merged`（`PromoteIssueToMainline`，保留工作 MR 链接），不包含则降回 `integrated`；升级过的事实被缓存不再重复查（`internal/tracker/mr_delivery_sync.go:230-323`、`internal/repo/delivery.go:432-473, 579-603`）。
5. **状态刷新**：查 `state` 未到终态或 merged 行缺时间戳、且 `checked_at` 早于 5 分钟前（`mrDeliveryStaleAfter`）的行，逐行刷新：`github:` 前缀走 GitHub API（优先以登记用户的 Git HTTP 凭据查 GHE/GitLab，回落平台 GitHub client），`ghe:`/`gitlab:` 前缀走登记用户凭据，工蜂项目走工蜂 MCP；查询失败不得把历史 merged 行降级（`internal/tracker/mr_delivery_sync.go:107-160`、`internal/tracker/external_mr.go:24-78`、`internal/tracker/github.go:307-318`、`internal/repo/delivery.go:709-722`）。

刷新结果的分类与需求侧写回（`UpdateMRDeliveryState`，`internal/repo/delivery.go:108-148`）：平台原始状态 + 目标分支按仓库配置分类——合入默认分支 `merged`、合入基线（或任何非默认分支）`integrated`、工蜂 merged 但目标为空报 `unknown` 从不误称已合入（`internal/domain/mr.go:379-395`）；带 `__baseline_promote__` 标记的行合入时不写任何需求。需求侧只在「该 MR 属于本需求已登记交付 MR」时写回（`shouldWriteIssueDeliveryFromMR`，`internal/repo/delivery.go:638-647`）：`merged` 走交付锁定（含上面那组守卫），其余状态只同步标签；已升主线的标签不被 `integrated/unknown` 回查降级（`internal/domain/mr.go:430-440`）。统计口径同样按分类取优（merged > integrated > opened/closed，`internal/domain/mr.go:397-408`），并把需求自身记录的 merged 标签叠加到仅落在基线的分类上（`internal/domain/mr.go:421-426`、`internal/repo/delivery.go:1279-1394`）。

## 需求关闭与重开

- **手动关闭**：`POST /api/issues/:id/close`。关闭前先对账任务状态（Task 状态滞后于 Run，避免刚成功的需求误答 409），存储层校验「澄清或执行中不可关」（`ErrIssueCloseBusy`），置 `Status=closed, CloseSource=manual, AutomationState=ignored`（`internal/httpapi/issue_routes.go:186-211`、`internal/repo/issues_close.go:9-26`）。
- **重开**：`POST /api/issues/:id/reopen`。仅 `closed` 或交付锁定的需求可重开；外部跟踪单仍关闭时拒绝（必须先在外部系统重开）；交付锁定的需求置 `DeliveryState=reopened`，状态回 `todo`、`CloseSource` 清空、`AutomationState=eligible`——只有新一次 SOP 成功才会再次锁定（`internal/httpapi/issue_routes.go:172-184`、`internal/repo/delivery.go:283-306`）。前端标签按有无 MR 链接区分「MR 已合入 / 已合入基线 / MR 已关闭 / 交付闭环 / 已关闭」（`internal/domain/issue.go:239-260`）。
- **创建时的同步目标**：新建需求可选 `syncTarget=local/gongfeng/tapd`，gongfeng 需绑定仓库、tapd 直接建单；手工 TAPD ID 仅限平台需求（纯数字，同步单必须用原始外部 ID）（`internal/httpapi/issues.go:300-344, 422-435, 856-872`）。

## 对话工作区的交付归属

对话工作区是没有 SOP 图的运行（`StartConversationWorkspace`，`internal/engine/chat_workspace.go:10-29`）；对话改代码的交付链路分两段：

**推送**：Agent 可用平台工具 `PushConversationWorkspace` 提交（3 分钟超时）——逐个绑定的非只读仓库：无差异仓库跳过、要求当前在工作分支上、以本轮发言人的 Git 身份与凭据 commit + push（继续已有分支走 `PushExistingWorkBranch`）；传入共享分支目标时再把工作分支合入共享分支后推送（冲突则不推并报错）；执行机器场景派 Runner 推送任务，共享直推需 runner 版本支持（`internal/engine/conversation_push.go:16-113, 115-187`）。

**登记归属**：Agent 自推 PR/MR 不需要调用登记工具。每轮回复保存前执行 `registerTurnDeliveries`，命中即把结果附在回复末尾（`internal/httpapi/assistant.go:800-802`、`internal/httpapi/assistant_workspace_mr.go:93-200`）。匹配规则（全部满足才登记）：

1. 只扫本轮实际用到 Git 凭据的主机（GitHub/GitLab），项目会话工作区，最多 10 个仓库、每仓库最近 30 个 PR/MR，总超时 20 秒（`internal/httpapi/assistant_workspace_mr.go:42-46, 107-161`）。
2. **作者匹配**：PR/MR 作者是本轮发言人 Token 对应的平台用户（GitHub `/user` 登录名比对，GitLab `author_id` 过滤）——同一用户在别的会话或浏览器开的 PR 不会被误登记（`internal/httpapi/assistant_workspace_mr.go:269-298, 300-340`）。
3. **时间匹配**：创建时间晚于工作区创建时刻。
4. **头提交匹配**：PR/MR 头提交 SHA 是工作区内某个本地分支的当前 HEAD（Runner 上的远端工作区由 Runner 扫描检出）；Agent 推送后又在本地追加了未推送提交时本轮不登记（`internal/httpapi/assistant_workspace_mr.go:126-141, 291, 331`）。
5. **状态与宿主匹配**：未关闭或已合入（关闭未合入的排除），且链接宿主与所查凭据主机一致（`sameDeliveryHost`，`internal/httpapi/assistant_workspace_mr.go:344-350`）。
6. **未被跟踪**：按 project+iid 查 `mr_delivery_states`，已被任何需求跟踪的跳过（`internal/httpapi/assistant_workspace_mr.go:162-176`）。

归属落点：优先复用会话已关联的未完成需求（`preferSession`），没有则以第一个 PR 的标题/描述新建需求——本地 `requirement`、`in_progress`、`AutomationState=ignored`（不会被自动派发 SOP）、责任人当前用户、`ConversationSessionID` 记来源会话（客户端不可改写该字段）、审计 detail 记「对话中识别为需求并创建」；工作区与需求的绑定一经建立不再改，SOP 运行的需求只在派发时确定（`internal/httpapi/assistant_conversation_issue.go:20-86, 88-123`、`internal/httpapi/issues.go:222-229`）。登记即写需求交付 MR（`SetDeliveryMRs` 追加、`EnsureMRDeliveryState` + `SetMRDeliveryRegisteredBy` 记登记人，后续轮询按登记人凭据查外部平台状态）、仓库 ID 并入需求仓库列表、状态转 `in_review`；PR 合入默认分支后由跟踪轮询把需求标为 `done`（`internal/httpapi/assistant_conversation_issue.go:125-181`、`internal/repo/delivery.go:108-148`）。每轮对话的模型用量随后归属到工作区并把会话关联到其需求（`internal/httpapi/assistant_conversation_issue.go:196-227`）。需求详情快照以 `RequirementConversation` 呈现来源会话可用性与工作分支（`internal/domain/requirement.go:60-88`、`internal/httpapi/issue_routes.go:236-249`）。

## 验收覆盖

`e2e/api/45-delivery-model.test.mjs:11-51` 用真实模型角色走完整交付链路验收：fixture → 计划 → 实现（真测试）→ 独立评审 → 脚本验证 → 人工验收关口（`waiting_approval`）→ 交付汇总 → 一致性确认，断言产物 sha256 贯穿不变、四个角色真实产生 Token 用量。本文描述的 mr 门禁/集成/归属机制由各自单元测试覆盖（`internal/engine/gate_mr_test.go`、`internal/engine/integrate_test.go`、`internal/httpapi/assistant_workspace_mr.go` 同目录测试）。
