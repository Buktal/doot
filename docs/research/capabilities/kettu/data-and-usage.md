# Kettu 数据持久化与用量成本

源码基线为 `f5fc36b7e820e79683c411b28f0f671fff3dd6a2`（2026-11-19）。本文写 Kettu 的存储层与用量统计：thread 的 patch 数据模型与 PatchBatch 批量下发、单一 SQLite 库的双 worker 并发、checkpoint 退避与损坏恢复、版本化 JSON 文件、搜索索引、usage 数据库（Kettu 自记 + 三家日志 reader + LiteLLM 价格表）、vendor plan limits 的读取分发、model-requests 面板对各 CLI 会话记录的直读，以及 prompt cache 统计。会话生命周期语义见 sessions-and-tasks.md，协议适配见 agent-protocol-adapters.md。

## Thread patch 数据模型与 PatchBatch

线程在内存中是规范化形态 `ThreadState{session, order, byId}`，单条 entry 变更不触碰其他 entry（src/shared/thread.ts:998-1003）。对线程的全部修改收敛为五类原语 `Patch`：`entry.add`、`entry.appendText`（agent/thought markdown 与 compaction summary 的流式追加）、`entry.update`（可变字段集 `EntryChanges`，`kind` 与 `id` 不可变）、`session.update`、`thread.reset`（session/load replay 前整段清空）（src/shared/thread.ts:915-923）。`applyPatches` 按序应用并做结构共享——未被 patch 触及的对象原样引用，组件级 selector 只为变更的 entry 重渲染；partial 模式下对不在窗口内的 entry 静默跳过而非抛错（src/shared/thread.ts:1081-1151）。host 自持的那份用 `applyPatchInPlace` 就地写入，避免 replay N 条 entry 时逐条复制造成 O(N²)（src/shared/thread.ts:1153-1182）。连续对同一 entry 的 `appendText` 由 `coalescePatches` 合并（src/shared/thread.ts:1494-1510）。从磁盘读回的 entry 逐条过 `isThreadEntry` 手写类型守卫，不认识的形状按 entry 记错误日志并整体丢弃（src/shared/thread.ts:1302-1492）；patch 指向不存在的 entry 抛 `UnknownEntryError`（src/shared/thread.ts:1005-1011）。

下发按会话节流：`flushMs = 16`，每次 flush 把队列经 coalesce 合并成一个 `PatchBatch{sessionId, seq, patches}`，`seq` 单调递增，仅投递给正在观看该会话的 port（src/agent-host/sessions.ts:347-348、2501-2525）。`PatchBatch.from` 在慢设备侧合并多个批次到 `seq` 时携带首批次 seq 对齐游标（src/shared/thread.ts:925-931）。首次读取给 `SessionSnapshot{session, entries, seq, older, plan}`，向上翻页用 `older` 游标读 `OlderPage`；声明 `TOOL_DIGESTS_FEATURE` 的设备拿到的是把超长工具输出替换为 `ToolContentDigest`（含字节数/行数）的摘要版（src/shared/thread.ts:933-996）。

## 单一 SQLite 双 worker 并发模型

所有会话的线程存于一个 `state/threads.db`（src/agent-host/host.ts:661）。`node:sqlite` 是同步 API，为不阻塞流式会话的事件循环，全部查询移入 worker_threads：**一个 writer** 承担全部写、全量 load，以及 artifacts/routine runs/workflow tasks/page runtime 的调用；**一个 reader** 在 writer 就绪后打开同库只做分页读（`PRAGMA query_only = ON`，schema 版本与当前不符即打开失败）（src/agent-host/threads/db.ts:1-2、661-680；src/agent-host/threads/protocol.ts:11-19；src/agent-host/threads/store.ts:103-129、173-193）。同会话的读等待且仅等待该会话在途的写（`writes` Map 按 sessionId 登记 Promise），全库扫描类读（search）等待全部在途写，因此读到的一定包含刚提交的变更；reader 回答失败（`unavailable`/`corrupt`）时回落给 writer 重答（src/agent-host/threads/store.ts:273-322）。writer 损坏恢复后广播 `recovered`，store 退休旧 reader 重开一个（src/agent-host/threads/store.ts:148-151、195-199；src/agent-host/threads/service.ts:70-74）。worker 自行退出时按 kind 重启，60 秒窗口内超过 3 次则不再启动、writer 停止时整个 store 拒绝后续请求（src/agent-host/threads/store.ts:86-88、207-229）。关闭顺序为先 reader 后 writer，让 writer 把整个 WAL 折叠进主文件；关闭等待上限默认 2 秒（src/agent-host/threads/store.ts:443-474）。

库结构：`threads`（session_id 主键，存 session_json 与 next_pos）、`entries`（PRIMARY KEY `(session_id, pos)`，WITHOUT ROWID；`turn` 列记该 entry 所属轮次起始 pos，使"从轮次开始的一页"是主键上的单一区间；UNIQUE `(session_id, entry_id)` 索引定位变更）、`blobs`（会话媒体字节，`(session_id, hash)` 主键）（src/agent-host/threads/db.ts:74-105；src/agent-host/threads/model.ts:297-313）。artifacts、artifact_versions/files/types/comments、routine_runs、outline_titles、workflow_tasks 等同库建表，`SCHEMA_VERSION = 9` 的迁移链按版本逐步执行，新库一次建成（src/agent-host/threads/db.ts:107-247）。打开时 `auto_vacuum = INCREMENTAL`（仅建库前生效）+ `journal_mode = WAL` + `synchronous = NORMAL` + `foreign_keys = ON`；删除会话线程后执行 `PRAGMA incremental_vacuum` 归还空间（src/agent-host/threads/db.ts:682-720、1215-1223）。

写入语义：一次 `write` 一个事务。新 entry 按 `pos` 插入；已存 entry（按 entry_id 查得）若 pos 不符则整个事务失败返回 `conflict`（写入方转整段重写）；`replace` 先删整个线程但保留新 entry 仍引用的 blobs 与标题行（src/agent-host/threads/db.ts:1131-1197）。超过 `INLINE_MEDIA_LIMIT = 32` KB base64 的 image/audio/video 内容被移入 blobs 表，entry 内只留 sha256 引用（src/agent-host/threads/model.ts:21-22；src/agent-host/threads/db.ts:1111-1129）。分页读取至少回溯 `PAGE_ENTRIES = 60` 条 entry 再扩到轮次起点，最多 `PAGE_LIMIT = 500` 条截断（src/agent-host/threads/model.ts:17-20；src/agent-host/threads/db.ts:930-956）。

## checkpoint 退避与损坏恢复

live 线程与磁盘经 checkpoint 解耦。patch 进入 live 线程时 `track` 同步记账：`entry.add` 分配 `pos`（`nextPos++`）并记入 dirty 集，`session.update` 只在改动落储字段（title/config/usage/sideChat 等）时置 sessionDirty，`thread.reset` 清空位置表并置 `rewrite`，下次 checkpoint 整段替换（src/agent-host/sessions.ts:2470-2491；src/agent-host/threads/model.ts:69-81）。checkpoint 默认 `checkpointMs = 5` 秒调度一次，条件是会话已有 acpSessionId、已保存过且非 replay 中途（src/agent-host/sessions.ts:347-350、2537-2545）。执行时把 dirty entry（或 rewrite 时的全序）组成一个 `ThreadWrite` 提交 worker，成功即清账（src/agent-host/sessions.ts:2552-2595）。

写失败按指数退避：下一次等待 `min(checkpointMs × 2^连续失败数, 5 分钟)`（`MAX_RETRY_MS`），失败条目重新入 dirty；若是 replace 写、已被后续写越过、`conflict` 或 `corrupt`，则改为 `rewrite` 整段重写；`full`（磁盘满，SQLite FULL 或剩余空间 < 64 MB 的 IOERR）只发一次 notice（src/agent-host/sessions.ts:344-345、2601-2640；src/agent-host/threads/db.ts:299-313）。关机与移出内存时执行 final checkpoint，不再受退避约束（src/agent-host/sessions.ts:4812、10248、10732）。

损坏恢复：任何操作中捕获 `SQLITE_CORRUPT`/`SQLITE_NOTADB`，writer 把 db/-wal/-shm 三个文件 rename 为 `*.corrupt-<ISO 时间戳>`（时间戳分隔符替换为 `-`），artifacts 内容目录一并挪走（挪不动则本轮禁用 purge 扫描以免误删文件），`recoveries` 计数后从空库重连，原数据全部放弃（src/agent-host/threads/db.ts:722-756）。reader 遇损坏只抛 `corrupt` 错误，把恢复留给 writer（src/agent-host/threads/db.ts:784-792）。schema 版本高于当前应用时标记 `newer`，本轮不读不写（src/agent-host/threads/db.ts:682-694）。usage.db 有完全相同的 rename-aside 恢复流程（src/agent-host/usage/db.ts:367-385）。单写者由每数据目录单宿主进程保证，无应用级锁文件。

## 版本化 JSON 存储

宿主的 JSON 状态文件统一走 `JsonFile`：每个文件带 `version` 字段与逐版纯函数迁移表（`Migration`，可单测），加载时从文件版本逐级迁到当前版本；文件版本更新于应用则 `readOnly` 只读不覆盖；JSON 解析失败、迁移缺失或校验不过则 rename 为 `*.corrupt-<ISO>.json` 后从空态启动（src/agent-host/storage.ts:36-65、119-123、144-194）。写入先落 `<file>.tmp` 并 `fsync` 再 rename，Windows 上遇 EPERM/EACCES/EBUSY（杀软占用）最多重试 4 次、间隔 50ms 递增（src/agent-host/storage.ts:67-94）。日常写入按 `debounceMs`（默认 500ms）合并；写失败保留待写数据按 `retryMs × 2^失败数` 重试，上限 60 秒（src/agent-host/storage.ts:107-117、196-204、238-247）。

`state/` 下的文件与口径：`projects.json`、`sessions.json`（全量重写，2 秒合并、紧凑无缩进）、`returned.json`、`project-mcp.json`、`project-hooks.json`、`agents.json`、`agent-processes.json`、`routines.json`、`acp-registry.json`、`harness-manifest.json`、`agent-updates.json`；其中 returned/project-mcp/project-hooks/agent-processes 写 debounce 为 0（丢失一次拒绝答案或进程记录的代价不可接受）（src/agent-host/storage.ts:1229-1376）。`sessions.json` 的 `SessionRecord` 除标题/时间戳外还保存队列、prompt cache（`cache` 字段）、当前 model、pin/archive、PR 列表（上限 20）、takeover 前任 agent 链、worktree 记录、agent 自身会话的 outside 值等（src/agent-host/storage.ts:288-392）。逐字段手写守卫解析，单条坏记录按策略丢弃单条或整文件挪走（src/agent-host/storage.ts:643-951）。

## 搜索索引

搜索索引是 `state/search-1.db` 独立 SQLite 文件（文件名内嵌格式号 `INDEX_FORMAT = 1`，格式升级换文件名），只索引已完成的 user 消息与 agent 回复文本；它是纯派生数据，删掉可重建（src/agent-host/search/index.ts:1-14）。表结构为 `message`（session_id、pos、entry_id、role、原文 text、折叠文本 folded）加 FTS5 trigram 虚拟表，由 INSERT/DELETE/UPDATE 触发器维护；构建 FTS 失败时降级为 `instr` 全扫描（meta 表记 `fts` 位）（src/agent-host/search/index.ts:25-54、174-200）。词长 ≥ 3 走 FTS MATCH 短语，短词一律 `instr(folded, ?)` 兜底（src/agent-host/search/index.ts:346-379）。文件损坏或格式不符直接删除连同 wal/shm 后重建（src/agent-host/search/index.ts:98-133）。

一致性由双通道维护：writer worker 内的 `Indexer` 在每次线程 write 提交后立即按 pos upsert/删除并推进 `source` 表的 updated_at 水位（CAS 式 `WHERE updated_at = from` 防止越过中间变更）（src/agent-host/search/indexer.ts:62-76；src/agent-host/search/index.ts:239-266）；另有一个对账 reconcile——启动延迟 3 秒，比对线程库 `threadMarks` 与索引水位找落后会话， newest-first 逐会话按 100 pos 的窗口重读、窗口间让步 2ms，失败 30 秒后重试；落后会话 ≥ 5 个才把构建进度写入 meta 广播 `indexing` 状态（src/agent-host/search/indexer.ts:21-25、46-53、97-115、151-197）。线程库损坏恢复后索引强制重新对账（src/agent-host/search/indexer.ts:83-86）。reader worker 通过 `IndexReads` 只读打开索引，按 `dev:ino:birthtimeMs` 识别文件被重建则重开（src/agent-host/search/reads.ts:32-41、92-107）。

## usage 记录、三家 reader 与价格

usage 存于独立的 `state/usage.db`，跑在自己的 usage worker（单 worker，无 reader 分工；自行退出重启上限 2 次，之后置 `unavailable`），由 `UsageManager` 调度：启动 8 秒后首扫、每 10 分钟增量扫描一次，"从本电脑计数"设置可开关，关闭即中止在途扫描（src/agent-host/host.ts:824；src/agent-host/usage/store.ts:54-55、76-123；src/agent-host/usage/manager.ts:23-29、86-130、155-190）。行源 `UsageSource` 分 `'kettu'`（Kettu 自记）与 `'log'`（导入 CLI 日志）：computer 范围下、日志被找到的 agent 计 log 源，否则计 kettu 源，同一请求不双计（src/shared/usage.ts:5-8；src/agent-host/usage/manager.ts:259-279）。

表结构：`usage` 行级明细（key 唯一，重复导入同一请求不变更）、`buckets` 按 15 分钟刻度（`QUARTER_MS = 900_000`，兼容任意时区的本地日/小时切分）预聚合（source/agent/model/project 维度），`cursors` 记每个日志文件的增量游标（size、mtimeNs、已读 offset、offset 前 4KB 的 32 位哈希 `tail` 用于识别文件被改写），`SCHEMA_VERSION = 2`（src/agent-host/usage/db.ts:19-94）。`UsageRow` 口径：日志源每请求一行；Kettu 源每轮每模型一行，key 为 `ob:<Kettu sessionId>:<turn_end entryId>:<model>`，优先取轮次响应的 `_meta.quota.model_usage`（覆盖 Claude Code 子代理用量），无则退回轮次 tokens；每轮仅首行 `turn = 1` 供计轮数；OpenCode 上报的 reasoning 与 output 分列，其余 agent 计入 output（src/agent-host/usage/model.ts:11-35；src/agent-host/usage/record.ts:7-67）。记录调用点为轮次结束与侧问回答两处（src/agent-host/sessions.ts:7923-7940、8721-8735）。

三家 `LogReader`（src/agent-host/usage/readers/index.ts:8）均移植自 cc-switch（MIT）：

- **claude-code**：读配置目录 `projects/` 下按项目文件夹存放的 `*.jsonl` 会话日志，遍历 subagents 与 workflows 子目录深度；每条含 `"usage"` 的 assistant 行产出一行，含 5m/1h cache 写入拆分（src/agent-host/usage/readers/claude.ts:1-4、20-22、59-117）。
- **codex**：读 rollout 日志。Codex 写累计值，reader 做差得到单请求用量，并剔除 fork/subagent rollout 从父线程重放的历史事件；跨扫描状态（线程 id、cutoff、高水位、每 rate_limits 快照）序列化进 cursor 的 `state` 字段；文件压缩为 zst 后按去 `.zst` 的文件名续读（src/agent-host/usage/readers/codex.ts:1-5、40-62、64-75）。
- **opencode**：只读打开 OpenCode 自身 SQLite（busy timeout 1 秒），自动识别 v2（`session_v2`/`session_message`，type 列）与 1.x（`session`/`message`，role 在 data 内）两套布局；`OPENCODE_DB`/`XDG_DATA_HOME` 环境变量按 OpenCode 的规则解析（src/agent-host/usage/readers/opencode.ts:1-4、21-37、52-64）。

日志文件按行增量读：只消费到完整换行行，尾行留待下次；zstd 流式解压上限 1 GiB（`MAX_INFLATED`），超限视为损坏跳过（src/agent-host/usage/lines.ts:1-18）。

成本核算在 SQL 内联完成：prices.json 载入连接级 TEMP 表与 buckets join，cost = input×input价 + (output+reasoning)×output价 + cacheRead×读价 + (cacheWrite−cacheWrite1h)×5m 写价 + cacheWrite1h×1h 写价（1h 价缺省回落 5m 价）；无价模型的行累计进 `unpriced_tokens`、cost 保持 NULL；`cache_saved` 记 cacheRead×(input 价−cache 读价) 的节省额（src/agent-host/usage/db.ts:96-119、176-209）。价格快照 `prices.json` 取自 LiteLLM `model_prices_and_context_window.json`，由 `tools/usage/update-prices.mjs` 在 Release 流程中裁剪为 1595 个 normalize 后的 chat 模型（快照日期 2026-10-25），应用自身绝不联网取价（src/agent-host/usage/model.ts:99-116；tools/usage/update-prices.mjs:1-11）。模型名先经 `normalizeModel` 归一：小写、去 provider 前缀、去 reasoning effort 后缀（`/high` 等）、去上下文标记（`[1m]`）、去日期后缀（`-20250929`、`-2026-03-05`），存量行带日期的由 join 的第二分支兜底（src/agent-host/usage/model.ts:84-97、118-122；src/agent-host/usage/db.ts:176-189）。

## vendor plan limits

会话内 agent 的订阅限额走 `vendor-usage/` 目录，当前 14 个厂商解析模块：antigravity、auggie、cline、copilot、cursor、devin、droid（Factory）、grok、junie、kimi-code、kilo、minimax-code、mistral-vibe、qoder（覆盖 qoder 与 qoder-cn 两个 agent id），外加 common（`VendorUsage{tier, limits, balances}` 构造器与 64 KB 响应体上限）、readers、stdio-rpc、stored-sign-in 四个公共模块（src/agent-host/vendor-usage/ 目录；src/agent-host/vendor-usage/common.ts:3-7、71-99）。读取按四条通道分发（src/agent-host/agents.ts:3570-3641）：

1. **存储凭据直读**（无需启动 agent）：kimi、minimax、droid、cline、devin、cursor 六家，各绑定验证过的 harness 版本门控（src/agent-host/vendor-usage/readers.ts:10-26）。
2. **厂商私有 API**：antigravity 自答 `/usage`、`/credits`（src/agent-host/antigravity-usage.ts:1-15）；grok 专用流程；mistral-vibe 在隐藏会话里发 `account/read` 请求（版本 ≥ 3.1.0）。
3. **短命 stdio JSON-RPC 子进程**：copilot（`--stdio`）、qoder/qoder-cn（`--sdk`）、kilo、auggie，复用 `requestOverStdio` 的 Content-Length 组帧，超时 20 秒，读完即杀进程（src/agent-host/vendor-usage/stdio-rpc.ts:8-15；src/agent-host/agents.ts:3605-3625）。
4. **报告解析**：junie 与 fake-agent 在隐藏会话里运行 `/usage` 命令并解析 markdown 报告，超时 60 秒（src/agent-host/reports.ts:40-49）。

`limitsForModel` 按当前模型过滤窗口：`seven_day_<model>` 形态的按模型周窗只约束点名的模型（用尽的 Fable 周不影响 Opus），带 `models` 清单的窗口只约束清单内模型（src/shared/plan-limits.ts:18-42）。各 agent 最近一次上报的 account 与 limits 缓存进 `agents.json`，逐条守卫解析、坏条目丢弃不废文件（src/agent-host/storage.ts:394-416、1014-1079）。

## model-requests 面板

Requests 面板按需直读 agent 自身的会话记录，Kettu 既不落盘也不记日志这些内容（src/shared/model-requests.ts:1-2）。数据模型 `ModelRequest`（tokens 含 input/cacheRead/cacheWrite/cacheWrite1h/output/reasoning、动作摘要、收发 part、Raw 句柄）按 `RequestTurn` 分组，页大小 `REQUESTS_PAGE = 50`，概览 `ModelRequestsOverview` 给请求数、API 价成本、总 tokens 与 system prompt/工具清单；Raw 默认把超过 4096 字符的字符串折叠为字节数占位，全量读取单次上限 64 MB（src/shared/model-requests.ts:7-12、58-140；src/agent-host/model-requests/reader.ts:30-31）。读取器按 harness 分派，四条来源（src/agent-host/host.ts:1005-1024）：

- **claude**（Claude Code transcript）：复用 prompt-cache 的 transcript 定位，从文件尾倒读分页，识别 `api-request`/`api-request-shape`/`cost-state` 行；翻页回溯到轮首的距离上限 8 MB，超限在不切断请求处截断（src/agent-host/model-requests/claude.ts:1-2、36-41；src/agent-host/model-requests/pages.ts:7-9、35-81）。
- **codex**（rollout 文件）：按 UUIDv7 thread id 推出建日目录定位 rollout，`.zst` 压缩文件整体解压一次后内存分页（src/agent-host/model-requests/codex.ts:1-3、27-45）。
- **opencode**：经 OpenCode 自身 API 取消息（每条 assistant 消息即一次模型请求），newest-first 分页，单次读取最多取 8 页寻找轮首（src/agent-host/model-requests/opencode.ts:1-4、20-37）。
- **acp**（其余全部 agent）：ACP 只有轮次语义、无 agent 外部记录，故记录 host 与每个 ACP 会话自启动以来交换的 JSON-RPC 消息，纯内存环形缓冲——每会话 2000 条或 8 MB 先到为准，最多 50 个会话（LRU 淘汰），超过 256K 字符的消息折叠保存，永不写盘（src/agent-host/model-requests/acp-messages.ts:1-3、13-21）。

流式侧另有 `LastRequest`（进行中请求的实时 token 计数与耗时），仅存于打开会话的 SessionView，不入库（src/shared/model-requests.ts:149-159）。

## prompt cache 统计

`SessionUsage.cache` 携带 `PromptCache{lastRequestAt, ttl}`：`lastRequestAt` 是主线程最近一次请求的时间，`ttl` 是缓存存活时长（src/shared/thread.ts:216-227）。ttl 只对 Claude Code 会话可确知：从 agent 自己的 transcript 里读 assistant 行 `cache_creation.ephemeral_5m_input_tokens`/`ephemeral_1h_input_tokens`，两者都写时取较短者（5 或 60 分钟），从文件尾倒扫、最多回读 1 MB、无 `ephemeral_` 子串的行不解析，长会话与短会话读取成本相同；会话 id 严格校验、项目文件夹名复刻 Claude Code 的 200 字符加路径哈希规则，最近 1000 个文件路径缓存复用（src/agent-host/prompt-cache.ts:1-21、48-70、81-113、132-143、179-204）。轮次结束（含 `lastRequest` 流式上报）后延迟 1 秒调度读取，读得新 ttl 即更新 usage 并持久化（src/agent-host/sessions.ts:353-354、3789-3824）。transcript 未说明时默认 ttl 5 分钟（`CACHE_TTL_MS`），过期时刻 = lastRequestAt + ttl（src/agent-host/sessions.ts:794-805）。轮次结束时若 agent 只在响应里报 tokens，则视 lastRequestAt 为轮次结束时刻（非请求驱动或被取消的轮次除外）（src/agent-host/sessions.ts:7908-7918）。缓存状态随会话记录持久化到 sessions.json 的 `cache` 字段供侧栏显示，Claude Code 会话还结合 outside 读取器给出"会话正被外部程序持有"与最近请求状态（src/agent-host/storage.ts:315-316；src/agent-host/sessions.ts:10523-10554）。
