# 配置、存储与可观测性

ZCode 的配置分五层装配（system 默认 → user `~/.zcode/cli/config.json` → project `zcode.json`/`.zcode/config.json` → env `ZCODE_*` → CLI 覆盖），设置目录协议以 `.zcode` 为唯一写入目标、`.agents` 为只读兼容 fallback（另保留 `.claude` hooks 兼容），外部 Agent 配置经 settings-sync 单向导入；存储层由两个 SQLite 库承担——CLI 会话库 `~/.zcode/cli/db/db.sqlite`（会话事实 + usage 事实永久保留）与桌面 tasks-index `~/.zcode/v2/tasks-index.sqlite`（任务行与组织态）；可观测性分六条独立通道：CLI OTel Trace/Metric（ARMS 后端）、CLI SQLite usage、App RUM（ARMS Electron）、`/event/report` 业务埋点、本地 TTFT 诊断与本地日志。基线：ZCode commit `fec975905a2abd4c07e35c40d51fa097a2258ec9`（2026-11-13，v3.18.2 sync），引用路径相对 ZCode 仓库根。会话恢复语义归 agent-session-runtime.md，usage 的 provider 侧归集归 model-provider-runtime.md；本文只写配置装配、存储层与统计/遥测。

## 配置层级与合并优先级

CLI 侧配置键与值类型由 contracts 单源定义：`ConfigKey` 覆盖 modelStream、permission、storage、network、features、memory、mcp、plugins、skills、logging、toolConcurrency、modelAnomalyGuard、hooks、ui 等组（apps/zcode-cli/packages/contracts/src/config/index.ts:12-80），每键经条件类型映射到具体值类型（同文件:88-151）。

优先级层级与数值在 `ConfigScopePriority` 固化：`system(0) < user(10) < project(20) < session(30) < env(40) < cli(50)`（apps/zcode-cli/packages/contracts/src/config/index.ts:157-175）。实际装配按五层顺序合并：system 默认 → user 文件 → project 文件（根到 cwd 逐级，再到显式 projectConfigPath）→ 环境变量 → CLI overrides（apps/zcode-cli/packages/adapters/src/config/config-factory.ts:215-227）。`session` 层在 scope 枚举中存在但装配链路未产生该层来源，会话级覆盖走 `RuntimeConfigPatch` 注入（apps/zcode-cli/packages/bootstrap/src/app/runtime-config.ts:130-201）。

- system 默认值集中在 `DefaultRuntimeConfig`：`storage.dir = ~/.zcode`、`storage.sessionDbPath = ~/.zcode/cli/db/db.sqlite`、`network.timeout = 180000ms`、modelStream 空闲超时 600000ms、skills.metadataBudget 20000、toolConcurrency.maxConcurrency 10、hooks 默认关闭、logging `info/text`（apps/zcode-cli/packages/contracts/src/config/index.ts:284-359）。
- user 层读取 `~/.zcode/cli/config.json`（`DEFAULT_BASE_DIR = "~/.zcode/cli"`，`DEFAULT_CONFIG_FILE = "config.json"`，apps/zcode-cli/packages/adapters/src/config/file-config.adapter.ts:62-63），解析失败产出 diagnostics 并继续装配（同文件:95-119）。
- project 层由 workspace hook 发现驱动：沿工作目录向上扫描到 `.git` 标记为止，每个目录考察 `zcode.json` 与 `.zcode/config.json` 两个候选（packages/shared/src/workspace-hook-config.ts:178-183,211-225,303-314），按规范化路径去重且保持 discoveryOrder（同文件:197-209）。
- MCP servers 有一条特例规则：user 配置遮蔽 project 配置（project 先应用、user 后应用），其余字段仍走全局优先级（apps/zcode-cli/packages/adapters/src/config/config-factory.ts:501-507）。project 来源的 MCP server 被标记为 workspace 来源并进入待信任集合（apps/zcode-cli/packages/bootstrap/src/app/runtime-config.ts:110-122）。
- env 层解析 `ZCODE_*` 环境变量；数据根可被 `ZCODE_DATA_BASE_DIR` 重定向，空值回落 homedir（apps/zcode-cli/packages/adapters/src/config/config-factory.ts:579-589）。
- 配置诊断（文件损坏、非法 MCP server、project hooks 待信任）统一以 warn 写入日志并携带 configScope/configPath（apps/zcode-cli/packages/adapters/src/config/config-factory.ts:511-539）。
- ConfigPort 提供 `get/getAll/has/set/observe/getSources/merge`，`set` 默认仅内存生效不落盘（apps/zcode-cli/packages/contracts/src/config/index.ts:391-410）。

`config/default.json` 是另一个体系的"内置默认配置"：只承载帮助入口（feedback_url、feedback_use_external_form、community_urls），Desktop 从打包文件读取、Web 构建时导入，远端请求失败或缺字段时用内置值回退（config/README.md:3-4,18-23；config/default.json:1-8）。旧 CDN default.json 仅为旧版客户端兼容保留（config/README.md:25-26）。

## .agents Protocol 兼容与设置目录来源

`.zcode` 是唯一写入目标；`.agents` 作为只读兼容来源参与读取，各资源的读取顺序（docs/settings-directory-sources.md:7-16）：

- command/mcp：`<workspace>/.zcode` → `<workspace>/.agents`（同 scope 无有效条目时 fallback）→ `~/.zcode` → `~/.agents`（fallback）。不再读取 `.claude` 的 command/mcp。
- hooks 保留更宽兼容序：workspace `.zcode` → workspace `.agents`（`.agents/settings.json`）→ workspace `.claude` → user 三级同构（packages/services/src/hooks/hooksService.ts:70-84）。
- 禁用 override 统一写 `~/.zcode/cli/config.json`（command 按文件绝对路径、hook 按配置目录+签名、MCP 写回所在配置对象的 `enabled=false`）；新建/编辑只写 `.zcode`，兼容来源只读（docs/settings-directory-sources.md:23,35,47）。

各资源的落地实现：

- skills：workspace 与 user 各两根（`.zcode/skills` + `.agents/skills`，packages/services/src/skills/skillsService.ts:65-80）。`.agents` 与 `.zcode` 是合并扫描而非截断 fallback——同层 `.zcode` 有技能时仍扫描 `.agents`，避免"模型可执行但 UI 无法引用"的发现语义分裂（同文件:127,148-150,852-853）。
- commands：`.zcode/commands` 强优先，同 scope 读到有效命令后 `.agents/commands` 不再参与（packages/services/src/commands/commandsService.ts:56-74,1016）。
- MCP：双 descriptor——zcode 源（user `~/.zcode/cli/config.json` 的 `mcp.servers`，workspace `.zcode/config.json`）与 agents 源（`.agents/mcp.json` 的 `mcpServers`），停用态一律只认 `enabled` 字段，历史 `enable` 字段仅一次性迁移（packages/services/src/mcp-sync/mcpSyncService.ts:40-67）。

外部 Agent 配置导入（settings-sync）：skills/commands/plugins 各支持 16 个外部 agent 源（claudeCode、codexCli、openCode、openClaw、augment、continue、goose、qwenCode、qode、qodeCn、windsurf、trae、traeCn、kiroCli、roo、codeBuddy），每源带 project/global 两级路径（packages/services/src/settings-sync/settingsSyncService.ts:139-172,174-250,252-328）；MCP 源另含 `agents`（`.agents/mcp.json`，`mcpServers` JSON 格式）以及 codex TOML、openCode `mcp` 键等三种格式（同文件:113,330-403，agents 条目:397-402）。导入默认 symlink 模式：目录用 symlink（Windows 用 junction，packages/services/src/settings-sync/settingsSyncService.ts:543-568），Windows 命令文件因 symlink 需要管理员权限改用硬链接、失败（EXDEV/EACCES）回退复制（同文件:570-607）。去重按归一化 nameKey，跳过原因分 `targetExists`/`sameNameExists`（同文件:1168-1196）。写入 config.json（MCP servers、plugins.dirs）使用 `updateJsonObjectFile` 原子替换，避免损坏文件时整文件覆盖（同文件:1098-1120）。

跨端同步（data-sync）是另一条通道：技能、MCP、inline 插件各占一个通道，子智能体/命令/钩子共用 `user-config-sync` 通道按 category 分派（packages/services/src/data-sync/CONTRACT.md:3-7；packages/services/src/data-sync/userConfigSyncService.ts:19-26）。不变量：推送永不删除目标端独有条目；`overwrite` 必须带 `expectedTargetHash`，不一致返回 conflict 不写入；目录类覆盖走"临时目录解压 → 原目录改名备份 → 新目录改名到位"，覆盖前检查嵌套包含关系（packages/services/src/data-sync/CONTRACT.md:13-19）。命令同步合并 `~/.zcode/commands` 与 `~/.agents/commands`（`.zcode` 优先），统一写入 `~/.zcode/commands`（同文件:7）。设备同步状态记录在 `<appConfigDir>/data-sync-state.json`（同文件:10）。远端整类不能导入时（如目标端实际生效 `~/.agents/mcp.json`）以 `importBlockedReason` 拒绝推送（packages/shared/src/remote-sync.ts:24）。

## client-config 远端配置服务

窗口级公开配置经 `IClientConfigService.getSnapshot` 读取 `GET /api/v1/client/configs`（packages/services/src/client-config/clientConfig.ts:9-11）。服务行为：

- 请求带 `app_version` 与 `platform` 查询参数，endpoint 由设置中的 origin 解析（packages/services/src/client-config/clientConfigService.ts:79-84）。
- 缓存按 `(URL, authorization)` 二元组分桶，TTL 1 小时（`CACHE_TTL_MS = 60*60*1000`），请求超时 15 秒；登录/换号后不复用上一身份的响应，过期项清理时保留在飞请求防止并发重复发出（同文件:12-13,86-109）。
- 响应校验后只保留三个公开字段进入快照：`pluginStoreOrder`、`zsrcUrl`、`uiPluginRecommendations`，不透传账户或 Provider 配置（packages/shared/src/clientConfig.ts:5-9,31-56）；返回 `structuredClone` 防止调用方共享可变快照（clientConfigService.ts:95-109）。
- 帮助入口字段（feedbackUrl/community_urls）按语言回退到内置 default.json，不跨语言回退；成功响应仅 1 小时内存缓存且 `cache: no-store`，失败不缓存（config/README.md:8-16）。

## App settings 与个性化指令

桌面端 App settings 单文件持久化在 `~/.zcode/v2/setting.json`（packages/services/src/setting/settingService.ts:255），schema 由 shared 的 `appSettingsSchema` 校验（含 `dataBaseDir` 字段，packages/shared/src/validationAppSettings.ts:601,613）。

写入与一致性约束：

- 所有 update 经进程内 FIFO 写队列 + 文件锁串行化，事务在锁内重读-合并-提交，避免并发窗口互相抹除字段；写队列带代数（generation），超时的旧写提交前被作废，进入 rename 提交阶段后必须等待临界区收口（packages/services/src/setting/settingService.ts:289-315；packages/services/src/setting/settingsWriteQueue.ts:34-56）。队列超时默认 30 秒，可用 `ZCODE_SETTING_WRITE_QUEUE_TIMEOUT_MS` 覆盖（settingsWriteQueue.ts:1-14）。
- 坏文件隔离：JSON 解析先做 3 次 × 300ms 短重试（防读到半截写入），连续失败才把坏文件重命名为 `setting.json.corrupt-<timestamp>` 并回落默认值（settingService.ts:40-42,68-95,134-144）。
- 账号连接映射写入是 CAS：完整连接映射必须传原快照与操作版本，服务在锁内比较并递增 `providerFamilyDomainUpdatedAt`（setting.ts:13-22；settingService.ts:349-405）。
- `recentProjects` 去重后截断至上限 10 条（`MAX_RECENT_PROJECTS = 10`，settingService.ts:40,393-395）。
- 部分迁移（语言字段、账号连接、taskAutoArchive 等）在读到时立即落盘，避免回滚客户端读到不兼容值（settingService.ts:101-116）。
- 数据目录迁移 `updateDataBaseDir`：校验目标（禁止装进 Windows 安装目录）→ 复制旧数据目录 → 重新登记凭据密钥 → 才持久化新路径，失败则路径不变（settingService.ts:408-431）。

个性化指令（`~/.zcode/AGENTS.md`）：上限 100 KiB（`USER_INSTRUCTIONS_MAX_BYTES = 100*1024`，packages/shared/src/userInstructions.ts:5），保存走独立 FIFO 写队列 + 文件锁 + 固定 0600 权限的原子私有写入（settingService.ts:262-267,453-476）。

## CLI SQLite 会话库与迁移

会话库路径 `~/.zcode/cli/db/db.sqlite`（apps/zcode-cli/packages/adapters/src/storage/session-store/paths.ts:4-6；contracts/src/config/index.ts:301-304），由 `node:sqlite` 的同步 `DatabaseSync` 打开，运行时共用一个连接，事务必须从 BEGIN 到 COMMIT/ROLLBACK 在同一次同步调用内完成（docs/v4-refactor/07-persistence.md:24-29）。

表结构基线（apps/zcode-cli/packages/adapters/src/storage/session-store/schema.baseline.sql，26 张表）：

- 会话事实：`session`（:162-184，含 task_type/title_source/trace_id/time_deleted/last_outcome）、`message`/`part`（索引列 + JSON data，:93-99,144-151）、`session_entry`（:186-193）、`todo`（:259-268）、`session_input`（durable 输入账本，admitted→promoted/cancelled/discarded/failed，:195-208）、`session_target`（目标与预算，:227-237）、`session_task_link`（父子会话链，:239-257）、`input_history`（:72-79）、`permission`/`local_setting`（:153-158,81-91）。
- usage 事实：`model_usage`（:101-142，含 logical_request_id/attempt_index/trace_id/time_to_first_token_ms/cache 四列/retry/cancelled/context_exceeded/error 维度/raw_usage_json）、`turn_usage`（:300-328，PK (session_id, turn_id)）、`tool_usage`（:270-298，unique (session_id, tool_call_id)、TTFO/output bytes）。
- 工作流：`workflow_definition/run/activity/event` + `session_task_link`（:330-417,239-257）与 dynamic-workflow journal 独立四表 `dwf_run/actor/node/event`（:1-70，parent_session_id 刻意不加外键，:847-849 注释）。
- 基础设施：`schema_migration` 迁移账本（:160）、`zcode_database_identity`（:419-422）、`session_purge`（删除凭据，:210-218）、`session_runtime_presence`（:220-225）。
- 一致性设施：message/part 的 NULL sequence AFTER INSERT 自动补齐触发器（:543-567）；session_purge 全表写入守卫触发器，删除中的会话及引用其 `zcode-artifact://` URI 的行一律 abort `session-data.deleting`（:569-907）。

迁移策略（apps/zcode-cli/packages/adapters/src/storage/session-store/migrations.ts:9-1104，共 24 条，id 0001–0025）：

- append-only + checksum 记账：已应用迁移按 SHA-256 checksum 记入 `schema_migration`，历史迁移不可修改，改动即 `checksum_mismatch` 启动失败，只能追加新迁移（apps/zcode-cli/packages/adapters/src/storage/session-store/migration-runner.ts:193-212；错误分类:117-119）。
- 启动流程：强制 WAL journal mode（busy 重试退避 10ms→200ms，migration-runner.ts:22-24,72-96）→ `begin immediate` 事务内执行迁移（:99-113）→ 备份目录 `<dataRoot>/backup`（:103-110，跳过备份发进程警告）→ 失败回滚并保留首个错误（:115-123）。
- 锁等待上界：同步入口默认 5 秒（`DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS`，migration-runner.ts:20），异步路径默认 60 分钟（`DEFAULT_SQLITE_MIGRATION_WAIT_MS`，:51），超时报 `lock_timeout`。
- 迁移种类判定（none/initialize/upgrade）只读账本不扫消息表：有账本且全部命中为 none，有数据表但缺账本记 upgrade（migration-runner.ts:214-233）。
- 演进模式：message/part 走"索引列 + JSON data"加性演进（docs/v4-refactor/07-persistence.md:21-22）；0010 一次性建齐三张 usage 表（migrations.ts:417-543）；0016-0018 建立 session_input 账本并两次重建 CHECK（:713-829）；0019_dwf_journal 把开发期 0019–0030 十二条迁移压成单一基线，发布后不可再改（:831-844 注释）；0023 软删除、0024 库身份、0025 永久删除触发器矩阵（:965-1103；packages/shared/src/sqlite-migrations/legacy.ts:59-70）。

## usage 事实表与 App Usage 聚合

口径：model_usage/turn_usage/tool_usage 是本地事实表，永久保留，"查询时间范围只负责筛选，写入时不能清理历史统计"（apps/zcode-cli/packages/adapters/src/storage/session-store/repositories/usage.ts:17）。因此不存在 30 天保留上界——`7d/30d` 是 App Usage 的查询窗口参数（`APP_USAGE_RANGES = ["all","7d","30d"]`，packages/shared/src/usage-stats.ts:176-177；`APP_USAGE_RANGE_DAYS = {"7d":7,"30d":30}`，apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server-operations.ts:2032），窗口只决定 `since = until - rangeDays*86400000`（`all` 时 since=0），不触发任何删除（server-operations.ts:2037-2048）。存储体积的上界实际由会话数据删除流程间接约束（usage 行随 `session` 级联删除，schema.baseline.sql:105,272,301 的 ON DELETE CASCADE）。

App Usage 链路：Host `getAppUsageStats` 经 ZCode Protocol `v4/usage/stats` 调 CLI（usage 表在全局 session 库，复用任意已连接 workspace client 即得全应用数据，packages/services/src/zcode-agent/zcodeAgentService.ts:4913-4926；CLI 分派见 apps/zcode-cli/packages/bootstrap/src/zcode-protocol/server.ts:771-773）→ `queryAppUsage` 在三张事实表上按 `started_at` 窗口聚合 totals/models/tools/days（repositories/usage.ts:364-489）→ `buildAppUsageSnapshot` 生成快照（apps/zcode-cli/packages/bootstrap/src/zcode-protocol/usage-stats-builder.ts:83-241）。

聚合口径要点：

- 按日归桶用固定时区偏移 `dayIndex = floor((started_at + tzOffsetMs)/DAY)`，DST 跨日边界最多 1 小时误差，明确接受（repositories/usage.ts:362-363）。
- 缓存命中率分母是 `inputTokens`（已是 total input，cache 列只是 breakdown），不再叠加 cacheRead/cacheCreation（usage-stats-builder.ts:89-95）。
- 快照含 summary（tokens/命中率/会话与轮次数/错误率/avg TTFT/activeDays/streak/peakDay/favoriteModel）、GitHub 式 heatmap（7 天一周切片，token 分位 0-4 级）、dailyModelUsage、模型排行（share 按总 token）与工具排行（usage-stats-builder.ts:139-207,209-240）。
- `source: "agent-db"` 标记数据源；usage store 缺失时返回空快照而非抛错（server-operations.ts:2050-2085；usage-stats-builder.ts:213）。

UsageStats 服务把两条数据源隔离：App Usage 只读 agent 数据库（`getAppUsageSnapshot` 经 zcodeAgentService，packages/services/src/usage-stats/usageStatsService.ts:84-91）；Coding Plan monitor 只读远端配额 API（`BigModelUsageQuotaProvider`），任何 monitor 失败不回退本地数据（同文件:95-100,159-163）；Coding Plan regular TPS 按 provider+accountAccess+timeZone 缓存 5 分钟（同文件:51,102-128）。

## tasks-index

桌面端持久任务库 `~/.zcode/v2/tasks-index.sqlite`（packages/services/src/paths.ts:205-207），承载任务行存在性与组织态。表结构（packages/services/src/session/tasksDatabase/schema-v1.ts:3-187）：

- `tasks`：PK `(workspace_key, task_id)`，workspace_identity/标题/状态/provider/mode/model/meta_json/unread/pinned/archived/deleted 列（:3-25）；pinned/archived 查询走 `WHERE deleted = 0` 部分索引（:27-33）。
- 组织态：`task_groups`、`task_group_members`（PK 同为 workspace_key+task_id，级联删除）、`task_group_view_node_orders`、`task_group_workspace_bootstraps`（:35-78）。
- 自动化与闲时任务同库：`automations`（cron 表达式、调度/认领/派发状态机，:81-125）、`automation_runs`（:127-145）、`off_peak_tasks`（:147-187）。
- 永久删除：`task_purge` 表 + restore/insert 守卫触发器（packages/services/src/session/tasksDatabase/migrations.ts:122-136）。

迁移（packages/services/src/session/tasksDatabase/migrations.ts:64-136）：`0001_adopt_task_schema` 接管分散建表，历史列声明冻结以保证 checksum 稳定（同文件:11-56 注释），后续 0002-0007 追加；控制器/源服务器两端专属表（0004 controller_remote_identity、0005 source_server workspace schema）按 scope 与基座共用同一账本协调（同文件:150-183）。TS 迁移禁用 function.toString 哈希，checksum 基于 `checksumInput` 内容序列化（同文件:58-60,173-179）。

与 sessions-index 的关系：sessions-index 是 CLI 权威、客户端只读的会话活性 topic，只含纯会话状态；pin/archive/groups/unread 等组织态由 tasks-index 持有，侧栏在客户端做 join——task-index row 做左表，summary 命中补实时字段，缺失保留持久行（docs/v4-refactor/14-sessions-index.md:5-8,33-39,198-209）。任务创建后 Host 在 task row 提交后发出 `task_created`，驱动 renderer 换代 membership 读取（同文件:211-215）。SSH/WSL 历史会话归属迁移用 host 提供的 taskId allowlist 做一次性原子 claim，禁止按路径猜测（同文件:77-101）。

## 存储管理（扫描与清理）

「存储管理」的服务端是 packages/services 的 storage 模块：扫描本机 `.zcode` 数据根、按类别聚合、按类别清理（`packages/services/src/storage/CONTRACT.md:3`）。UI 落位在资源管理器窗口「存储」tab（2026-09-10 从设置页「数据与统计」迁入，与 CPU/内存并列，设置页不再有入口；`docs/settings-storage-management.md:7-8`）；Bash 输出写入系统 tmp 的部分暂不计入占用统计（同文件:3-5）。

- 数据根：由注入的 `RootsResolverPort` 提供，desktop 传 `homedir()` 与 `getDataBaseDir()`，模块内不读环境变量、不读设置文件（`storage/CONTRACT.md:11`）。实际扫描两个根：`~/.zcode` 永远存在（cli/、agents/、computer-use/ 等），`{dataBaseDir}/.zcode` 仅设置了数据存储路径且 ≠ HOME 时存在（v2/、workspace/ 等）——只有 app 侧 v2 跟随数据存储路径、agent 侧留在 home 的分裂本期如实展示、不修复（`docs/settings-storage-management.md:39-43`）。
- 单 running job 状态机：同一时刻至多一个 running job，`startScan` 隐式取消旧 job，`cancelScan(jobId)` 对非当前 job 是 no-op；同一 job 内进度快照 `bytes` 只增不减，`status` 只能从 `scanning` 到 `complete | cancelled | failed`（`storage/CONTRACT.md:7-8`）。
- 聚合与清理上界：`entries` 只聚合到规则命中路径的下一级并有数量上限，快照体积与文件总数无关（`storage/CONTRACT.md:10`）；`clean` 只删除 catalog 显式匹配且通过 `cleanPlan` 校验的路径，受保护白名单在任何类别下都不删，失败逐路径记入 `failures` 不抛整体异常（同文件:9）。只做桌面端，不进入 task realtime 链路（同文件:12）。

## settings 同步

ZCode 的"settings 同步"由三块组成，语义不同：

1. 外部 Agent 导入（settings-sync）：见上文「.agents Protocol 兼容」，单向发现-导入，目标始终是 `~/.zcode`（与 workspace `.zcode`），不回写外部源（packages/services/src/settings-sync/settingsSyncService.ts:455-536）。
2. 跨端 data-sync：设备间按类别同步（技能/MCP/inline 插件 + user-config-sync 的子智能体/命令/钩子），比较在 Renderer 纯函数完成，两端实现同一组 `listSyncItems/getSyncContentHashes/checkSyncWriteAccess/exportSyncItems/importSyncItems`（packages/services/src/data-sync/CONTRACT.md:3-12）。
3. 桌面 App settings（setting.json）不跨设备同步，仅本机持久化（见上文「App settings」）。

## 遥测通道

观测设施分六条边界独立的通道（docs/trace/cli-agent-telemetry.md:65-74）：CLI OTel Trace（单次执行链路）、CLI OTel Metric（流量/成功率/分位数/Token）、CLI SQLite Usage（本地明细与对账）、App RUM（ARMS Electron）、`/event/report` 业务埋点、本地日志。Trace 不写入本地日志、不经 RUM 上报。

### CLI OTel（Trace + Metric）

- 开关与 endpoint：启用条件是存在 OTLP endpoint（`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` 优先，否则 `OTEL_EXPORTER_OTLP_ENDPOINT` + `/v1/traces`）且 `ZCODE_MODEL_TELEMETRY_ENABLED` 不为 `0/false/off/disabled`（apps/zcode-cli/packages/telemetry/src/bootstrap.ts:75-100,124,414-416）。disabled 路径不 import OTel SDK，返回 No-op Writer，遥测初始化失败不改变业务返回值（docs/trace/cli-agent-telemetry.md:140-145；apps/zcode-cli/packages/telemetry/src/bootstrap.ts:39-64）。
- Trace：10% 确定性 head sampling（`ParentBasedSampler(TraceIdRatioBasedSampler(0.10))`，子 Span 继承父决策；docs/trace/reference/runtime-and-operations.md:444-452；apps/zcode-cli/packages/telemetry/src/otlp-exporter.ts:32,158-162）。BatchSpanProcessor 上界：batch 100、queue 2000、5 秒调度延迟、3 秒超时，GZIP 压缩（otlp-exporter.ts:56-68）。
- Metric：不跟随 Trace 采样；导出周期 5 分钟（`AGENT_METRIC_EXPORT_INTERVAL_MS = 300_000`），DELTA temporality（CLI 每次启动生成新实例 ID，累计型 Counter 会在后端重置冲突），Histogram 关闭 recordMinMax，桶边界与基数上限 250 按 instrument 固化（otlp-exporter.ts:31,77-95,164-207；runtime-and-operations.md:458-466）。
- Resource：Trace 携带 installation_id 与 service.instance.id，Metric 刻意剔除二者避免无界基数；schema_version 当前为 6（otlp-exporter.ts:209-257；docs/trace/cli-agent-telemetry.md:5）。service.name 默认 `zcode-cli-agent`（telemetry/src/bootstrap.ts:173）。
- 设备身份：`~/.zcode/v2/telemetry-state.json` 存 deviceMid（锁文件陈旧阈值 5 分钟），读写失败只缺少匿名关联不阻断主链路（telemetry/src/bootstrap.ts:18,223-262）；身份态分 authenticated/anonymous/unknown，由 `ZCODE_TELEMETRY_USER_SUBJECT_ID`/`ZCODE_TELEMETRY_IDENTITY_STATE` 推导（同文件:198-212）。
- 隐私：Prompt/模型输入输出/Reasoning 正文/工具输入输出/文件内容/完整命令/HTTP Header/Body/URL Query 默认禁止上报（docs/trace/cli-agent-telemetry.md:146-148）；错误正文经 sanitizer 截断至 2048 字符、链深 8，且同一源异常只记录在最靠近来源的 Span（apps/zcode-cli/packages/telemetry/src/error-sanitizer.ts:3-5,16-42）；provider endpoint 只保留脱敏 origin/route，路径段归一为 `{email}/{uuid}/{id}/{hash}/{token}`（apps/zcode-cli/packages/telemetry/src/provider-endpoint.ts:10-15,55-86）。

### ARMS App RUM 与 /event/report

ARMS Electron SDK 只接在桌面 main 进程入口，不进 `packages/ui`，Web/手机远控端不接入；监控范围为主进程+Renderer 的 JS Error/Promise rejection、XHR/fetch 成功率、longTask/LoAF、原生崩溃与启动事件；Agent 非预期退出不依赖 SDK，由 Host lifecycle bridge 发送脱敏的 `perf_agent_crash`/`perf_agent_spawn_error` 自定义事件；main 进程 `beforeReport` 统一过滤（docs/monitoring/arms-browser-monitoring.md:3-17,44-46）。`/event/report` 隐私边界：所有事件的 `error_msg` 非空统一 `[redacted]`，`login_url` 只发送小写 hostname；已知自动化错误归因为固定枚举（limit/timeout/network/auth/validation/unknown），不回传匹配内容（docs/monitoring/event-report-privacy.md:9-13）。

### 本地 TTFT

桌面本地 continuous 发送默认记录本地 TTFT 分阶段诊断，不依赖灰度、OTLP 配置或上传成功；新增日志只写本机（docs/monitoring/ttft-stage-telemetry.md:7-11）。云端灰度开关是 client configs 的 `rendererActionTrace.localTtftEnabled` 布尔值（缺省 false，packages/shared/src/rendererActionTrace.ts:18-23），本机诊断可用 `ZCODE_LOCAL_TTFT_ENABLED=1`（docs/monitoring/local-ttft-queries.md:11）。

数值上界：Renderer 最多 128 个在途观测；CLI 分别保留最多 128 个活跃事实与 128 个末态事实、每个最多 6 个主阶段、5 分钟过期（记 expired）；每批最多 32 条、出口队列最多 32 批（Main exporter `MAX_QUEUE = 32`）、网络超时 3 秒；超限丢弃并计数，不阻断发送（docs/monitoring/ttft-stage-telemetry.md:287；packages/desktop/src/main/localTtftExporter.ts:20）。专用 Metric `zcode.local_ttft.duration/.stage.duration/.first_text.duration` 为毫秒 Histogram，桶边界 1ms–300000ms 共 15 档 + Inf，provider/model 组合每 exporter 最多 16 种（其余归 other），每 instrument 基数上限 256；高基数关联只进 Trace（docs/monitoring/local-ttft-queries.md:13,45）。quality 标记分 complete/missing/clock_invalid，看板默认只取 complete（同文件:13）。ARMS 平台侧保留期（7 天 Trace / 30 天 Metric）截至文档更新仍未完成核验（同文件:7,75）。

## 日志与诊断包

CLI 日志为按日 JSONL（`zcode-YYYY-MM-DD.jsonl`），保留 7 天（`LOG_RETENTION_DAYS = 7`），启动 60 秒延迟后调度清理，按文件名日期删除过期文件（apps/zcode-cli/packages/adapters/src/logging/retention.ts:6-7,29-75）。

桌面日志导出与反馈全量日志包共享同一边界（docs/desktop/log-export-retention.md:45,101）：

- 保留窗口：运行时日志类文件按 mtime 只导出最近 3 天（`logs/**`、`.zcode/cli/log/**`）（同文件:7-11）。
- 整体排除：`sessions/**`、`session-bindings/**`、`checkpoints/**`（旧会话状态）；`credentials.json`/`.credentials.json`（凭据按文件名排除）；`~/.zcode/v2` 顶层的 `agent-config/**`、`certs/**`；按路径段的 `debug/**`；退役的 `acp-*` 目录；缓存与生成物（`Library/Caches/**`、cli 的 node_modules/tmp/skills/plugins）（同文件:18-82）。
- 保留例外：配置文件不受 3 天窗口过滤（`.claude.json`、`.zcode/cli/settings.json`），仍走红acting 管道（同文件:84-90）。
- 脱敏 allowlist 显式维护：保留 `max_tokens` 与 `thinking.budget_tokens` 及其变体拼写；`access_tokens`/`refresh_tokens`/`session_tokens` 等凭据名保持脱敏，任意 `*_tokens` 不得加白（同文件:93-101）。

进程内存诊断有独立本地日志通道（`~/.zcode` 下按进程采样的内存诊断日志，docs/monitoring/memory-diagnostics-log.md）。TTFT 本地诊断复用原日志目录、日期切分与保留期，日志只含关联 ID/阶段/计时/状态/版本/模型标识，不含正文、附件、原始路径、Header/Body 或凭据（docs/monitoring/ttft-stage-telemetry.md:36-40）。
