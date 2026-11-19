# LoopForge 统计业务域与成本

LoopForge 的统计域由三块组成：只读的用量分析（`/api/analytics`，一次扫描产出汇总、趋势、多维拆解、需求交付明细与外部执行追溯）、受权限控制的业务域归因报表（`/api/business-domain-report`，按业务域聚合项目用量与交付指标）、以及外部工作流用量接入（InsightSource 数据源凭据 + 幂等上报接口 + 平台自带 Skill）。所有成本数字不落库、查询时按版本化公开标准价重新测算，以人民币为展示币种，`costUsd` 仅作 7 汇率等值兼容字段。基线 commit `6f606cf2a7354f05d1dbf2085f4eb832b7e89ccb`（2026-11-19）。REST/MCP 操作完整面见 api-mcp-and-assets.md，定时任务域见 scheduled-tasks.md。

## 指标体系与计算口径

单次请求返回一张 `AnalyticsSnapshot`：汇总、趋势、WeekHour 热力、七个维度拆解（SOP/Agent/执行器/模型/节点/需求来源/受控分类）、失败原因、覆盖率、需求交付明细与汇总、MR 合并记录、SOP 版本对比、每用户每日与每项目用量、Loop 演示指标、执行追溯行（`internal/domain/analytics.go:500-533`）。入口 `AnalyticsRepo.Analytics` 是无厂商绑定的只读投影（`internal/repo/analytics.go:58-61`）。

筛选维度：执行来源（origin=all/internal/external）、服务端解析的项目范围（`ProjectIDs` 为 nil 表示不限、空切片表示无项目）、SOP、责任人（执行责任人或需求负责人匹配）、需求来源（local/gongfeng/tapd）、仅需求（排除 issue-fix 类执行）、时间窗与粒度（`internal/domain/analytics.go:9-30`）。时间窗按 Run 创建时间过滤（`internal/repo/analytics.go:845-854`），外部执行改按 `finishedAt`（`internal/repo/analytics.go:200,390-392`）。趋势粒度 day/week/month/all，`all` 落月桶且不设窗口（`internal/domain/analytics.go:25-26`；`internal/repo/analytics.go:812-822`）。星期×小时热力的时区缺省 `Asia/Shanghai`，未知时区同此兜底（`internal/domain/analytics.go:27-29`；`internal/repo/analytics.go:798-810`）。

汇总层核心口径：

- 状态计数与双成功率。`CompletionRate` = 成功 ÷ 全部终态（取消在分母内）；`SuccessRate` = 成功 ÷（成功+失败），把取消从成功率分母剔除并单独成列 `CancelRate`（`internal/domain/analytics.go:87-90`；`internal/repo/analytics.go:540-546,551-554`）。`FirstPassRate` = 无返工的成功执行 ÷ 平台终态执行，返工取节点 `ReworkCount` 求和（`internal/repo/analytics.go:261-265,296-301,542-544`）。
- 双口径耗时。执行耗时 = Σ(SOP 节点 FinishedAt−StartedAt)，不含审批/排队/恢复等待；`AverageDurationMs` 系列为端到端墙钟，两者都给出 P50/P95/P99；`WaitAverageDurationMs` = 平均墙钟 − 平均执行耗时（`internal/domain/analytics.go:92-99`；`internal/repo/analytics.go:266-289,545,547-549,561-563,569-574`）。
- Token 四分项与账单口径。输入/输出/缓存读/缓存写分项累计，`TotalTokens` 是账单口径、不等于四分项之和；缓存命中率 = ΣCacheRead ÷ Σ(Input+CacheRead)，分母只对平台执行追加缓存读（`internal/domain/analytics.go:78-85`；`internal/repo/analytics.go:228-237,555-557`）。
- 成本识别。`costStatus=reported/estimated` 视为已识别，`unknown` 计入 `CostUnknownRuns` 并以 `CostCoveragePct` 展示覆盖率，不把未知显示为 0（`internal/domain/analytics.go:101-105`；`internal/repo/analytics.go:894-904,558-560`）。
- 需求维度。去重需求数、单需求平均执行/失败次数、窗口结束未交付的 WIP 数、按需求聚合节点耗时的 P50/P95（`internal/domain/analytics.go:107-115`；`internal/repo/analytics.go:564-578,942-978`）。人均周吞吐 = 近 7 天唯一交付需求数 ÷ 近 7 天有交付成员数（`internal/repo/analytics.go:980-1002`）。
- MR 合并按真实 merge 时间归属时间窗，缺时间戳的计入 `MergedMRsMissingTime` 并随趋势输出合并计数（`internal/domain/analytics.go:122-125`；`internal/repo/analytics.go:598-602`）。

需求交付明细（`AnalyticsDelivery`）按需求聚合全部关联执行：执行次数/失败/返工、节点求和执行耗时、需求周期（首次执行开始 → 最后一次执行结束）、澄清/开发/测试分段耗时（分段带样本数与节点级证据，区分观察到 0 和未采集）、MR 状态（merged/integrated/opened/closed/none 等，单 MR 字段为兼容列、`MRs` 留全量）、责任人、SOP 受控标签 `metricCategory`、成本已知标志与角色链 Lanes（`internal/domain/analytics.go:253-331`）。交付汇总含按需求去重的成功数、节点求和口径周期分位数、按 `metricCategory` 去重的需求/Bug 计数（`internal/domain/analytics.go:333-363`）。会话工作区改代码的需求单独成组：其 Token 计入总量与趋势，但不进执行计数、状态与耗时口径，MR/交付数在概览态也输出（`internal/domain/analytics.go:58-72`；`internal/repo/analytics.go:1417-1478,501-510`）。

活动指标（`AnalyticsActivity`）独立于 Token 覆盖统计会话数、多人协作会话、创建需求、顶层需求 SOP 执行数；会话用量按回复时间归日，未注明日期的回复只进累计不进日桶，协作用量是会话用量的子集不重复计费（`internal/domain/analytics.go:470-498`；`internal/repo/analytics_activity.go:13-19`）。

Loop 演示指标用显式分母审计：工具成功率只统计已完结的工具观测（从 `run_telemetry` 的 tool.call/finish 事件按 JSON 字段判成功，MySQL 走 JSON 函数聚合，每批 500 个 Run）；人工干预只认五类显式决策事件（gate.approved、node.passed、gate.rejected、node.retry_requested、agent.turns.declined），排除 pause/resume（租约接管与服务恢复也会触发）；自动化率 = 无人工决策的成功执行占比；平均 Token/Run 剔除会话工作区 Token（`internal/repo/analytics.go:478-499,511-519,641-671,673-702`）。执行追溯行（`AnalyticsRunTrace`）是 TAPD/需求 → 工作流任务 → Run → Trace 的紧凑行，事件细节仍在 Run 端点游标分页（`internal/domain/analytics.go:439-468`；`internal/repo/analytics.go:311-345,520-525`）。

`Scope=overview` 的概览态跳过交付扫描与 Agent/执行器等重拆解，改用轻量需求列加当前 SOP 目录；SOP/模型/失败/用户每日/项目用量等轻量维度照常输出（`internal/domain/analytics.go:17-18`；`internal/repo/analytics.go:99-105,579-588,621-627`）。维度拆解统一回填成功率、取消率、返工率、耗时均值与 P95、Token 占比与成本占比（全局分母），节点维度另给重试/失败/返工节点数与比率、模型构成与节点类型画像；SOP 版本对比在 runs<5 时标注样本不足（`internal/domain/analytics.go:214-216,223-237`；`internal/repo/analytics.go:1096-1134,1175-1224,1226-1250,1313-1323`）。

## 业务域模型与归因规则

`BusinessDomain` 是独立于项目执行权限的受管报表维度：ID/名称/描述/启停/管理员/查看者（`internal/domain/business_domain.go:5-15`）。项目通过 `BusinessDomainID` 挂到业务域，归属变更有审计表（项目、原域、目标域、操作人、原因），领域行存 JSON payload、名称唯一（`internal/domain/business_domain.go:17-25`；`internal/repo/business_domains.go:11-32`）。

归因规则是「项目 → 业务域」单向归属：报表把每个项目的用量与交付计数归入其当前域，无域项目归入「未分类」组，不跨域分摊（`internal/repo/analytics_business_domains.go:44-49,68-78`）。归属写入走 `PUT /api/projects/:id/business-domain`：项目 Owner 只能设置首次归属，迁移或清除需平台管理员；原因 ≤500 字；GET 历史仅 Owner 与管理员可见（`internal/httpapi/projects.go:308-339`）。域维护走 `PUT /api/business-domains` upsert：ID 须匹配 1–64 位字母数字下划线短横线，保留字 `all`/`unclassified` 不可用；非管理员的域管理员可改名称、描述、查看者，但启停与管理员名单只有平台管理员能改；以 `UpdatedAt` 对比 payload 版本做乐观并发控制，冲突返回 409（`internal/httpapi/business_domains.go:27,54-105`；`internal/repo/business_domains.go:59-94`）。

报表 `BusinessDomainReport` 复用底层样本：一次取全量 run 摘要（不裁时间窗，两条路径共用后由 Go 侧按各自谓词过滤），组装汇总+交付+趋势（与 `/api/analytics` 同源）、按域分组的项目用量、交付指标与交付趋势，`Attribution` 固定 `current`（`internal/repo/analytics_business_domains.go:10-63`；`internal/domain/business_domain.go:84-98`）。已交付计数按需求归属项目后归域，每需求只计一次（`internal/repo/analytics_business_domains.go:94-127`）。

业务域交付指标独立于 Run 创建时间，用完成与合并两个时钟：完成时间优先 `CompletedAt`，其次 complete/close 操作时间，最后回退最近一次成功顶层 Run 的结束时间并显式标记 `EstimatedCompletionIssues`；明确不用 `UpdatedAt`/`DeliveryUpdatedAt`（编辑与 MR 轮询会移动它们）（`internal/repo/analytics_business_delivery.go:78-116`）。周期 = 澄清开始（缺省取最早顶层 Run 创建）→ 完成时间；执行耗时 = 全部尝试与并行 Run 的节点执行区间并集，SOP 包装节点替换为其子 Run 证据以免子级审批/排队计入父级执行，子 Run 计时或事件缺失时整条判未知而非按 0 计（`internal/repo/analytics_business_delivery.go:165-256,292-330,360-370`）。完成→合并延迟单独采样，缺失/先于完成的样本分列计数；基线晋升议题排除在合并统计外（`internal/repo/analytics_business_delivery.go:376-448`；`internal/domain/business_domain.go:50-73`）。交付趋势按完成/合并时间的时区分桶（`internal/repo/analytics_business_delivery.go:337-343,456-460`）。查询参数：时区默认 UTC 且须为 IANA 时区，粒度 day/week/month，from/to 为 RFC3339 且不可倒序（`internal/httpapi/business_domains.go:177-208`）。

报表结果有进程内缓存：TTL 10 秒、上限 128 条，仅用于合并同瞬间的重复打开；key 由查询参数 + 可见项目集合 + 业务域/项目目录（名称、启停、归属）哈希组成，域改名或项目改归属立即失效，失败不缓存，并发同口径请求共享一次计算且 panic 时释放等待者（`internal/httpapi/business_domains.go:210-321`）。

## 报表权限边界

- 身份取会话或个人 API Token；鉴权关闭的开发模式授予管理权限（`internal/httpapi/business_permissions.go:5-19`）。
- 域可见性 `canView` = 平台管理员 ∨ 域管理员 ∨ 域查看者；域列表对每个域返回 canManage/canView（`internal/httpapi/business_domains.go:29-47`）。
- 报表按 `businessDomainId` 取 `all`/`unclassified`/指定域；指定域须存在且对请求者可见，否则 403；项目入选条件是「被请求域选中 ∧ 被允许」——允许 = 管理员 ∨ 项目归属域可见 ∨（未分类项目且请求者是 Owner）。`all` 即全部允许项目的并集，不同权限的可见项目集合进缓存 key 互不复用（`internal/httpapi/business_domains.go:125-163,262-263`）。
- 聚合边界：业务域访问不授予 run/日志/用户明细访问，报表只回聚合值，SQL 限定在已授权项目 ID 内（`internal/repo/analytics_business_domains.go:8-9`；`internal/repo/analytics_business_delivery.go:118-119`）。
- 外部数据源的管理权限独立成闸：平台管理员、项目 Owner 或 maintainer 可创建/查看/撤销（`internal/httpapi/insights.go:25-46`）。
- `/api/analytics` 本身经全局用户鉴权中间件，项目范围由服务端解析进 filter（`internal/httpapi/server.go:221,492`；`internal/httpapi/runs.go:27-65`；`internal/domain/analytics.go:10-12`）。

## 导出物形态

统计页（用量分析）三类出口：

- 逐表 CSV：明细卡自带导出按钮，输出带 BOM 的 CRLF CSV，单元格做引号转义并以 `'` 前缀防御公式注入，文件名清洗后拼接项目与日期（`web/app/observability.js:884-918,609`）。
- 静态 HTML 报告：导出时若无完整扫描缓存则先拉一次非概览快照，然后前端拼装自包含 HTML——内联 CSS、零脚本、零外部依赖；内容为 KPI 卡（会话/需求/SOP 执行/成功率/一次通过/Token 四分项/成本/缓存命中/P95 执行/对话改代码/交付/PR 合入）加九张表（SOP 一览、各模型用量、成员汇总、每人每日用量、需求类型分布、SOP 版本对比、趋势、各项目用量、交付明细），页脚注明日志与 Trace 需回运行记录查看；文件名 `LoopForge用量报告-{项目}-{范围}-{日期}.html`（`web/app/observability.js:1509-1528,1529-1595`）。
- 页面内图表为 SVG 与 ECharts 双轨：趋势图是手绘内联 SVG（面积+折线+可点击时段圆点），迷你趋势 `obs-spark` 同为内联 SVG；交互大图按需加载 vendored ECharts 6.1.0，加载超时 8 秒、失败在同一次渲染内不重试、下次整页挂载时重试（`web/app/observability.js:247-275,665-671`；`web/app/obs-charts.js:4-6,18,23-40`）。导出的 HTML 不含这些图表，纯表格。

外部数据源管理界面复用后端同款权限判定（平台管理员/Owner/maintainer），Token 仅创建响应展示一次并提示保存（`web/app/observability.js:1598-1651`）。

## Token 公开标准价核算

计费是查询期只读投影：原始 Run、节点与外部上报金额不被覆盖，无需历史迁移，历史数据查询时按当前口径重算（`docs/token-pricing.md:3`）。价表版本常量 `public-standard-2026-11-05`（核价日 2026-11-05）与固定汇率 `AnalyticsUSDToCNY = 7.0` 定义在 `internal/domain/token_pricing.go:8-9`；快照响应回填 `CostCurrency/USDToCNY/CostPricingVersion` 三个字段标记核算依据（`internal/domain/analytics.go:74-76`；`internal/repo/analytics_pricing.go:61-95`）。

- 价表是内置的公开标准短上下文每百万 Token 单价映射，覆盖 GPT/Codex、Claude、DeepSeek、GLM、Kimi、MiniMax、MiMo、千问、Gemini 等约 60 个模型；每项带原生币种（USD 或 CNY），人民币单价直接采用、不从美元价折算（`internal/domain/token_pricing.go:11-18,20-76`）。官方价格来源逐模型登记在 `docs/token-pricing.md:20-31`。
- 模型名归一化 `pricingModel`：小写去空白、剥 `custom-local:` 前缀（用户自带 key 直连按同名公开价）、剥 `-internal-ioa`/`-ioa`/`-1m` 后缀、Claude 点号版本改短横线、剥 `YYYYMMDD` 或 `YYYY-MM-DD` 日期快照后缀，再做少量别名映射；未知型号不用模糊前缀套价，直接判未识别（`internal/domain/token_pricing.go:78-99`；`docs/token-pricing.md:16`）。
- Hy/Hunyuan 系列（含 `hy3-ioa`、`hy4std` 等 CodeBuddy 版本 id）是平台免费模型，一律 0 元计入已知费用，忽略适配器上报金额（`internal/domain/token_pricing.go:101-105,113-117`；`docs/token-pricing.md:7`）。
- 核算公式：`(input×Input + output×Output + cacheRead×CacheRead + cacheWrite×CacheWrite) / 1e6`；推理 Token 含在输出内不另计费；输入含缓存的口径（Codex/OpenAI 及外部上报）先扣除缓存分项，负数即判未识别；CNY 价结果 ÷7 折成 USD 等值（`internal/domain/token_pricing.go:107-144`）。平台节点判含缓存输入的规则是 provider 为 codex/openai 或模型名 gpt- 前缀（`internal/repo/analytics_pricing.go:10-50`）。
- 边界：这是公开标准价测算而非供应商结算账单，不还原长上下文阶梯、缓存 TTL、区域、加速档与峰谷时段（DeepSeek 取高峰标准价），不叠加订阅/赠送/批处理折扣；未记录模型、未收录价格、只有总量无分项均不能推算完整费用，保留可识别部分并显示覆盖率，未知不显示为免费（`docs/token-pricing.md:18`；`internal/domain/token_pricing.go:118-130`）。零用量脚本节点判 `estimated` 但无账单费用（`internal/domain/token_pricing.go:121-124`）。
- Run 级成本 = 逐节点计价求和；节点与 Run 分项对不上时整 Run 判未识别；多模型分别计价后求和，统计页总额/趋势/项目/责任人/SOP/模型/需求明细共用同一投影；小额求和前不取整（`internal/repo/analytics_pricing.go:10-50`；`docs/token-pricing.md:11-12`）。
- 对话工作区无节点，其用量在写入时逐轮按当轮模型计价累加（`AddConversationRunUsage`，gpt- 前缀按含缓存输入扣减），总额的成本可信度取各轮中最未知的一轮；分析投影直接跳过工作区 Run 不再重算（`internal/repo/runs_conversation.go:64-95`；`internal/repo/analytics_pricing.go:10-15`）。

## InsightSource 数据源与 Token 机制

外部系统自行执行工作流后上报一次完整汇总，数据独立存放于 `insight_sources`/`insight_executions`，不创建平台 Run、不触发执行/恢复/交付（`docs/external-workflow-usage.md:3,114`）。

- 凭据实体 `InsightSource` 绑定唯一项目：名称、责任人映射（外部账号 → 平台用户 ID）、Token 显示前缀、过期与撤销时间（`internal/domain/insights.go:5-16`）。责任人映射由项目维护者配置，上报客户端不可指定归属（`internal/domain/insights.go:5-7`）。
- Token 生成复用个人 API Token 随机源，前缀换为 `afi_`；服务端只存 SHA-256 摘要（`token_hash` 唯一索引）与显示前缀，明文仅在创建响应出现一次并附 `Cache-Control: no-store`（`internal/httpapi/insights.go:99-112,133-136`；`internal/repo/insights.go:17-24`）。
- 生命周期约束：有效期缺省 90 天、限 1–365 天；撤销阻止后续写入但保留既有统计；过期或轮换需建新数据源，旧执行的重试仍属原数据源（`internal/httpapi/insights.go:91-98`；`docs/external-workflow-usage.md:12`）。上报鉴权按摘要查「未撤销且未过期」的数据源（`internal/repo/insights.go:74-80`）。
- 管理接口：`POST/GET /api/insights/v1/sources` 与 `DELETE /api/insights/v1/sources/{id}`；名称限 1–256 字节、映射 ≤500 项、每个外部账号须映射到本项目现存成员或 Owner（逐项校验用户存在与成员身份），未知字段拒绝、请求体上限 1 MiB（`internal/httpapi/insights.go:47-113,137-158`）。

## 外部用量上报接口与幂等

`POST /api/insights/v1/ingest`（常量 `insightIngestPath`），Bearer 数据源 Token 鉴权（`internal/httpapi/insights.go:23,159-168`）。请求体是单条 `InsightExecution` 终态汇总：

- 结构校验：`type` 必为 `workflow_execution`；记录 ID/执行 ID/工作流 ID/名称必填且 ≤256 字节；`externalUserId` ≤128；状态只收 `succeeded/failed/cancelled`；时间 RFC3339、服务端归一 UTC 毫秒、结束不早于开始且不晚于当前时间 5 分钟；`executionDurationMs` 上限 365 天值域；`url` 仅无凭据 HTTP(S) 且 ≤2048（`internal/httpapi/insights.go:211-258`）。
- 用量校验：1–64 项，每项 provider+model 必填 ≤128 字节且同组去重（多次调用须先合并）；各计数 0–10^12；缓存读写之和 ≤输入、推理 ≤输出（子集口径，`InsightUsage` 注释明确 cache/reasoning 是子集不是额外计费）；成本 `unknown` 必须为 null，`reported/estimated` 须为 0–10^9 的有限非负 USD（`internal/domain/insights.go:23-35`；`internal/httpapi/insights.go:243-285`）。
- 归属防线：`externalUserId` 未配置映射即拒绝（无责任人时须省略，统计归「未分配」）；`projectId/sourceId` 等归属字段不在请求结构中，配合 DisallowUnknownFields 使客户端无法伪造（`internal/httpapi/insights.go:186-189,137-158`；`docs/external-workflow-usage.md:71`）。
- 幂等：行主键 = SHA256(sourceId+记录 ID)，`execution_key` 唯一索引 = SHA256(sourceId+执行 ID)，另存 payload 内容哈希；事务内先复验凭据未撤销，再查重——同键同内容返回 `duplicate`（HTTP 200），同键不同内容或执行 ID 被他记录占用返回 409 `ErrInsightConflict`，不覆盖旧事实；新纪录插入，响应 `accepted`（HTTP 201）（`internal/repo/insights.go:13,28-39,87-115`；`internal/httpapi/insights.go:190-209`；`migrations/003_external_workflow_usage.sql:14-27`）。
- 迁移 003 建两表并带 token_hash 唯一索引、execution_key 唯一索引与 (project_id, finished_at) 复合索引，由运维手动执行（`migrations/003_external_workflow_usage.sql:3-27`；`docs/external-workflow-usage.md:114`）。读取侧按项目/用户/finishedAt 窗口过滤（`internal/repo/insights.go:117-140`）。
- 第一版不支持覆盖更正、实时快照、调用明细与跨来源自动去重；同一次执行只应指定一个权威来源（`docs/external-workflow-usage.md:106`）。

## 外部用量在统计中的投影与边界

分析读取时把外部执行仅在内存投影成 Run 形状，与平台执行共用同一套累加算术：`origin=internal`、需求筛选（RequirementsOnly/IssueSource）时整体跳过；工作流 key 为 `external:{sourceId}:{workflowId}`；Run 带来源项目与映射后的责任人；逐 usage 按 `AnalyticsPricedUsage`（含缓存输入口径）重算价，任一项未知则整执行成本状态降为 unknown，`TotalTokens` = 输入+输出（缓存/推理为子集不重复累加）（`internal/repo/analytics_insights.go:13-55`）。模型维度拆解按 usage 逐项累计，工作流终态不推断单模型成功（`internal/repo/analytics_insights.go:57-64`）。

统计边界（`docs/external-workflow-usage.md:108-116`）：外部数据缺需求关联，不计需求数、MR 交付数、需求来源与分类；人工干预、自动完成率、一次通过率只用平台执行事件；追溯行的 origin=external、链接原系统 URL 而非平台 Run（`internal/repo/analytics.go:334-343,496-499`）。执行来源筛选与项目、责任人、时间、业务域权限范围同时生效。

## 平台 Skill report-workflow-usage

平台自带可移植 Skill `skills/report-workflow-usage/`（`SKILL.md`、`scripts/report_usage.py`、`references/contract.md` 与 `references/workflow-integration.md`、`agents/openai.yaml`），外部 Agent 工作流可直接引用。

- 宿主输入三元组：`AGENTFLOW_URL`（平台地址）、`AGENTFLOW_INSIGHT_TOKEN`（密钥注入的数据源 Token，不进提示词/参数/日志）、`AGENTFLOW_USAGE_FILE`（终态汇总 JSON 路径，可显式传文件参数）；脚本仅依赖 Python 3 标准库（`skills/report-workflow-usage/SKILL.md:10-17`）。
- 脚本行为：先本地校验再上传，校验规则与服务端逐条镜像（字段白名单、类型/终态/时间窗/URL/usage 1–64 项/去重/子集关系/成本三态）；文件上限 1 MiB；`--check` 离线校验不联网不要 Token；拒绝重定向；凭据只放 Authorization 头；对网络错误、429、5xx 有界重试（默认 5 次、可用 `--attempts` 1–10，指数退避封顶 30 秒并尊重 Retry-After 至多 60 秒），400/401/403/409/413 不重试；只认 `accepted/duplicate` 为已持久化回执；JSON 文件永不删除以便同 ID 重试（`skills/report-workflow-usage/scripts/report_usage.py:16-18,22-95,109-149`）。
- 挂载路径：外部宿主把文件夹放入其 Skill 目录并挂到收尾 Agent，收尾指令形如「使用 $report-workflow-usage 上报 AGENTFLOW_USAGE_FILE 指定的汇总」；在 AgentFlow 平台内走既有继承链「工作流节点 → 角色定义 → Skills → 执行环境内的 Skill 文件」——技能管理上传文件夹/ZIP、收尾节点对应角色勾选该技能、执行器配环境变量；未引入工作流级 skills 字段或自动安装，无需迁移 schema 或 seed（`skills/report-workflow-usage/references/workflow-integration.md:3-17,41-50`）。
- 边界约定：Skill 不自动获得执行器统计或继承进程环境，宿主必须提供最终文件与环境变量；平台原生 Run 已原生计入分析，禁止把同一 Run 再作为外部执行上报、禁止把 Skill 挂到每个业务节点重复上报；若要计入最后一个 Agent 自身消耗，须由宿主在其退出后调用脚本（`skills/report-workflow-usage/SKILL.md:34-40`；`skills/report-workflow-usage/references/workflow-integration.md:52`）。
- 仓库根 `scripts/report-workflow-usage.py` 是兼容入口，经 `runpy` 委托给 Skill 内同一份脚本，避免两份实现漂移（`scripts/report-workflow-usage.py:1-8`；`docs/external-workflow-usage.md:96`）。
