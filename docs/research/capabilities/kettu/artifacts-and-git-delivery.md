# 交付物 Artifacts 与 git 变更交付

Kettu 把 agent 产出物组织为 artifact：每个 artifact 是逐版本演进的一组文件（入口固定 `index.html`），由 agent-host 的 thread 数据库登记、以内容寻址文件存储字节，在每 artifact 独立的 `kettu-artifact://` origin 上服务；在此之上叠加两种内置类型（`document` Markdown 文档与 `slides` 幻灯 deck，各配自建 viewer）、canvas 画布（多页与 `canvas.json` 文档两形态）、评论线程、页面运行时（`kettu.use` 能力与配额）、docx/pptx/md 导出与 Chromium 打印 PDF，以及把版本发布到 kettu.page（Kettu 账号服务）或 Cloudflare Workers 的两条渠道。与之并列的 git 交付面由 agent-host 的 git service 提供：仓库状态、fetch/pull/push/commit/discard、GitHub PR 与 issue 读取、git 目录监听与逐会话事件归因；每会话 worktree（分支模板、本地文件复制、setup 命令）与由小模型在隐藏会话中生成的 commit message 是其配套。MCP 工具面（`kettu` 服务的 artifacts 工具与浏览器工具）归 [mcp-service-and-extensions.md](./mcp-service-and-extensions.md)；会话本身的生命周期与恢复归 [agent-host.md](./agent-host.md)。

源码基线：commit `f5fc36b7e820e79683c411b28f0f671fff3dd6a2`（2026-11-19，`feat(sidebar): pin projects (#1947)`）。

## Artifact 模型：无类型页面、canvas 与类型化 document/slides

- artifact 以 `art_` + ULID 为 id（前 10 字符为创建毫秒时间，无需服务器即按时间排序）（src/agent-host/artifacts/ids.ts:1-2、23-25）。跨主机引用写作 `[hostId:]art_…`，两台主机的 artifact 即使 id 相同也不会相遇（src/shared/artifacts.ts:8-22）。
- 每个版本是一组文件加固定入口 `index.html`（src/shared/artifact-files.ts:4-5）；`_kettu/` 是 Kettu 自留前缀，任何 artifact 文件不得占用（src/shared/artifact-files.ts:7-8），版本文件挂在 `_kettu/v/<n>/` 路径下、origin 其余路径指向最新版，页内相对引用因此始终落在同一版本内（src/shared/artifact-page.ts:38-47）。
- `ArtifactSummary` 区分无类型 artifact 与类型化 artifact：`pages ≥ 2` 或 `canvas=true` 即 canvas（src/shared/artifacts.ts:86-102）。canvas 有两形态：旧式单 `index.html` 多页（`data-page`/`data-page-group` 属性分组，`?page=group.index` 可单页查看，src/shared/artifact-page.ts:11-24、120-132），以及 canvas document——每页独立 HTML 文件加根目录 `canvas.json`（src/agent-host/artifacts/live-canvas.ts:3-5、src/shared/canvas-doc.ts:6）；旧 canvas 的首次改动按 `kettu:canvas-split` 版本备注拆分为 canvas document 格式（src/shared/artifact-canvas.ts:5-6）。
- 内置类型只有 `document` 与 `slides` 两种（src/shared/artifact-types.ts:7-14），各带格式版本号（`CURRENT_FORMATS` 均为 1，src/shared/artifact-types.ts:22-26）：document 的内容是 `document.md`（GFM Markdown，图片在 `images/` 下，src/shared/artifact-document.ts:1-17），slides 的内容是 `slides.json`（8 种版式 title/section/bullets/two-column/image/quote/stats/table，light/dark 主题与 16:9/4:3 比例，src/shared/artifact-slides.ts:6-61），类型化 artifact 除内容文件与图片外不允许任何其他文件（src/agent-host/artifacts/types/registry.ts:110-135）。slides 的字段上限写在 `LIMITS`（200 页、单文本 1500 字符等），配色 `DECK_PALETTES` 由 viewer 与导出共用，保证 PowerPoint 里所见与 viewer 一致（src/shared/artifact-slides.ts:63-75、91-121）。
- 导入：用户可选单个 HTML 文件或含 `index.html` 的文件夹导入为 artifact，失败原因枚举为 `too_large/too_many/no_index/bad_canvas/bad_name/not_utf8/unreadable/unavailable`（src/shared/artifacts.ts:33-51）；读取侧同样以路径规则与体积上限检查（src/agent-host/artifacts/import.ts:1-15）。
- 会话对 artifact 的在场状态（读/写、正在做什么、焦点文件或页）由 store 维护并随 watch 推送给界面；`doing` 取 `read/write/draw/move`（src/shared/artifacts.ts:104-120、src/agent-host/artifacts/store.ts:650-720）。

## 版本模型与评论

- 版本记录含序号、总体积、页数、作者（会话 id，用户为 null）与备注（src/agent-host/artifacts/model.ts:19-26）；全部写操作要求 `baseVersion` 必须是最新版本，否则报 `conflict` 并在错误数据里带回当前版本与删除状态（src/agent-host/artifacts/model.ts:86-108、src/shared/artifacts.ts:190-200）——乐观并发检查，不合并。`restore` 把旧版本重新登记为最新版但共享同一批内容文件（src/agent-host/artifacts/model.ts:109-121、src/agent-host/artifacts/store.ts:388-408）。
- 用户直改：`editElement` 只改一个元素起始标签的 style 或纯文本元素的内容并落为新版本（src/agent-host/artifacts/store.ts:569-614），声明的页面参数经 `setParams` 写回页面同样成版本（src/agent-host/artifacts/store.ts:617-648）。
- canvas 的用户操作走 live document：操作按到达序应用、广播给所有客户端，用户改动在静默 30 秒（`CANVAS_QUIET_MS`）或最后一个客户端关闭时才聚成版本（src/agent-host/artifacts/live-canvas.ts:1-17）；与 agent 写入互不交错（同一 artifact 顺序执行）。
- 删除为两段式：进 Recently deleted 保留 30 天（`ARTIFACT_KEEP_DELETED_MS`，src/shared/artifacts.ts:77-78），每 24 小时 purge 一次到期 artifact 与无版本引用的内容文件（src/agent-host/artifacts/store.ts:211-236）。规范未设版本数上限；体积上界即下节的版本级配额。
- 评论线程独立于版本、随 artifact 存亡：锚点记录版本号、文件、canvas 页、元素起始标签偏移、标签名与文本（src/shared/artifact-comments.ts:25-39）；读取时对过期锚点按 tag+文本+页重新定位（`reanchor`），找不到则标 `missing` 留在原页（src/agent-host/artifacts/store.ts:456-500）。上限：单评论 4000 字符、每 artifact 1000 线程、每线程 200 条（src/shared/artifact-comments.ts:7-10）；`isPending`（打开且未发送）与 `isAnswered`（首个评论后有 agent 回复）驱动"发给会话"的流程（src/shared/artifact-comments.ts:47-66）。
- 注：Kettu 没有独立的工作区检查点机制——threads 里的 "checkpoint" 指 SQLite WAL checkpoint（src/agent-host/threads/db.ts:1900-1906），artifact 版本恢复只作用于 artifact 自身；工作区文件的回退仅通过 git（discard/分支/worktree）实现，会话恢复依赖 agent 原生 loadSession/resumeSession（见 agent-host.md）。

## 内容寻址存储与 blobs 保留

- 所有 artifact 文件字节按 SHA-256 内容寻址存于数据目录 `artifacts/content/`，形如 `<hash>.html`（历史命名，不分内容类型），按前两位 hex 分目录；任意多个版本可命名同一文件（src/agent-host/artifacts/content.ts:1-5、43-47）。写入为临时文件 + fsync + rename，已存在即跳过（天然去重），Windows 上对被占用文件做最多 5 次重试（src/agent-host/artifacts/content.ts:49-85）。
- thread worker（拥有数据库的一侧）在写版本行的事务里同步写内容文件：`putFile` 先 `contentHash` 再 `putContent`（src/agent-host/threads/db.ts:1289-1297）；schema 上 `artifact_versions`（每版本一行）与 `artifact_files`（每版本每路径一行，`hash` 指向内容文件，均 ON DELETE CASCADE，src/agent-host/threads/db.ts:122-133、162-170）。
- 回收：erase（永久删除）按"该 artifact 的 hash 中不再被任何其他版本命名者"移除内容文件（src/agent-host/threads/db.ts:1522-1539）；每 24 小时 purge 以全库命名 hash 集合做 `sweepContent`，顺带清掉崩溃遗留的 `.tmp`（src/agent-host/threads/db.ts:1541-1558、src/agent-host/artifacts/content.ts:111-138）。数据库损坏时把 content 目录整体 rename 为 `*.corrupt-<时间戳>` 随库一起让位，防止下一次 purge 误删全部文件；搬迁失败则本轮停用 sweep（src/agent-host/threads/db.ts:736-751）。
- 体积上界：工具调用内联单文件 5 MiB、磁盘读入/导入单文件 20 MiB、单版本全部文件 64 MiB 与 256 个、路径 ≤512 字符且逐段符合 Windows 兼容规则；大小写仅差异的路径对被拒绝而非合并（src/shared/artifact-files.ts:10-63）。canvas 缩略图布局最多铺 500 页（src/shared/artifacts.ts:148-154）。
- 会话媒体（大图、音频、片段）走 `blobs` 表：按 SHA-256 以 `INSERT OR IGNORE` 入库（同会话去重，主键 `(session_id, hash)`），条目 JSON 只留 hash 引用（src/agent-host/threads/db.ts:98-104、481-484、1111-1127）。整段重写（`replace`，replay 恢复路径）时先收集旧库中被新条目命名的 blob 重新插入，再删线程——"write replace 时的 kept blobs"语义保证被引用字节不随整删丢失；blob 行随会话删除级联清理（src/agent-host/threads/db.ts:1137-1148、1167-1169、98-104）。
- artifacts 与 threads 不互相引用：删除会话不影响其 artifact；评论线程表以 `artifact_id` 级联，artifact 永久删除时一并消失（src/agent-host/threads/db.ts:106-109、177-181）。

## 页面运行时与能力配额

- main 在每个服务的 HTML 前注入一段自包含页面运行时（置于 doctype 后、页面自身脚本前，执行后自移除），给页面 `kettu.use`，并向编辑器回报元素轮廓、指向元素与 style/text 预览（src/shared/artifact-page.ts:86-118、src/shared/artifact-runtime/runtime.ts:1-21）。传输由服务端选定：桌面为向自身 origin 的 POST（`fetch`），Web 客户端为端口（`port`）（src/shared/artifact-runtime/page-messages.ts:22-32、src/main/artifacts/protocol.ts:183-201）。
- 页面消息全部不可信：单条 ≤64 KiB UTF-8，字段逐一校验（src/shared/artifact-runtime/page-messages.ts:9-31）；main 只转发到 `/_kettu/v1` 并只读消息 kind，其余交给 agent-host（src/main/artifacts/runtime.ts:1-3）。
- 每版本写入时声明其 viewer 使用的运行时能力与运行时接口版本（`Declaration`，src/agent-host/artifacts/runtime/calls.ts:1-7）；最新版本声明决定页面的 CSP 是否"strict"（收掉 CDN 白名单，仅自身 origin）（src/agent-host/artifacts/store.ts:294-332、src/main/artifacts/protocol.ts:224-225、src/shared/artifact-policy.ts:32-42）。
- 能力请求的单一检查点在 dispatcher：对照最新版本声明、用户同意、体积与频率（src/agent-host/artifacts/runtime/dispatcher.ts:1-3）。同意按 artifact × 能力在客户端界面弹出一次，记在 host 侧，可在 Settings 撤销；"Don't allow" 持续到该 artifact 下次打开（src/agent-host/artifacts/runtime/consent.ts:1-3）。
- `db` 能力：每 artifact 一份 JSON 文档集合（页面与 agent 读写同一份数据，不入版本）；单文档 ≤1 MiB、每 artifact 数据总量 ≤256 MiB、列表单次最多 1000 条；今日访问者只有 host owner（src/agent-host/artifacts/runtime/data.ts:10-13、41-45、130-131、222；src/agent-host/artifacts/runtime/db-capability.ts:1-2）。
- `files` 能力：读 artifact 所在项目文件夹的常规文件（不入 `.git`、不出文件夹、单次 ≤20 MiB）（src/agent-host/artifacts/runtime/files-capability.ts:1-16、131-151）。`sample` 能力接受 ≤5 MiB 的 base64 图片写入 `images/`（src/agent-host/artifacts/runtime/sample-capability.ts:10、58-60）。单个能力回答最长等待 60 秒（src/main/artifacts/runtime.ts:17）。

## Viewers 构建与 artifact 服务

- 类型 viewer 是独立 Vite 构建（`vite.viewers.config.mts`）：root 为 `src/renderer/src/viewers`，`base: './'` 全相对路径，入口 `document/main.tsx` 与 `slides/main.tsx`，产物为 `out/viewers/` 下同名 `.js`/`.css`（vite.viewers.config.mts:1-3、14-15、25、30-33）。自定义插件 `viewerParts` 生成 `parts.json`：每个 viewer 必载文件清单 + 按代码语言拆分的 Shiki 语法文件清单，发布副本只需携带内容实际用到的语言而非全部语法（tools/build/viewer-parts.ts:1-12）。viewer 从服务页里的 `kettu-viewer` JSON 配置启动，`?view=thumbnail|print` 切换缩略图/打印视图（src/shared/artifact-types.ts:88-98、src/renderer/src/viewers/common/boot.ts:19-43）。
- 服务协议：每 artifact 一个 origin（`kettu-artifact://` + id 的 SHA-256 前 26 hex），standard scheme 使每 host 拥有独立 origin 与存储（src/main/artifacts/origins.ts:7-14、src/main/artifacts/protocol.ts:39-49）；只服务本 run 打开过的 artifact，窗口 framing 按 open/close 计数（src/main/artifacts/origins.ts:34-82）。类型化 artifact 的入口页即 `viewerPage()` 生成的加载壳（含配置 JSON 与相对路径的 viewer 资源），旧格式 viewer 保留使旧内容仍可显示（src/shared/artifact-types.ts:72-136、src/main/artifacts/protocol.ts:183-201）。等 host 命名版本文件最长 2 秒（远端主机 30 秒），超时回 503（src/main/artifacts/protocol.ts:30-37、122-131）。
- 页面网络策略：CSP 允许自身 origin、`data:`/`blob:` 与固定 CDN 清单，strict 版收掉 CDN；窗口代理把非白名单流量导入死端口以断 WebRTC（src/main/artifacts/policy.ts:24-29、src/shared/artifact-policy.ts:5-42）。
- 缩略图按版本内容 hash 键控、离屏窗口逐版渲染一次（1280×800 视口），canvas 逐页加帧等待（src/main/artifacts/thumbnails.ts:1-27、src/shared/artifacts.ts:148-154）；打印复用同一会话的协议与守卫（src/main/artifacts/thumbnails.ts:390 附近调用 `printViewer`）。

## 导出：docx / pptx / Markdown / PDF

- 每类型可导出格式固定：document → `docx`/`md`，slides → `pptx`/`pdf`（src/shared/artifact-types.ts:37-57）。host 自转 docx/md/pptx（`exportsOnHost` 排除 pdf，src/agent-host/artifacts/types/export.ts:24-70）：md 导出为内容文件 + 图片目录原样（多文件需按文件夹保存），docx 用 `docx` 库按 GFM 块逐段转换（首次导出才加载，src/agent-host/artifacts/types/docx.ts:1-26），pptx 用 `pptxgenjs` 按版式与 deck 调色板摆版、演讲备注只进导出（src/agent-host/artifacts/types/pptx.ts:1-23、src/shared/artifact-slides.ts:39-42）。
- PDF 不在 host 侧转换：由客户端渲染 viewer 的打印视图，main 在隐藏沙箱窗口加载 `?view=print`，轮询 `data-ready` 标记（最长 20 秒）后 `printToPDF`（printBackground + preferCSSPageSize，零边距，src/main/artifacts/print.ts:1-66）。

## 发布：kettu.page（Kettu 账号）与 Cloudflare Workers

- 发布是用户动作，agent 不可达：main 持有账号与 token，从 agent host 读版本文件，renderer 既不接触 URL 组装也不见 token（src/main/sharing/index.ts:1-3、156-159）。渠道抽象为 `SharingProvider`（publish/update/unpublish/existing），新渠道是新类而非新流程（src/main/sharing/provider.ts:20-33）。访问级别 `private/code/public`，默认 private（src/shared/sharing.ts:15-18）。
- 发布包构造（`readFiles`）：校验文件确在 content 目录内；每个 HTML 注入 CSP/noindex `<meta>`；canvas 生成总览页作为 `index.html`；类型化 artifact 额外携带 viewer（无运行时，纯展示）与内容用到的语法文件，入口页为 `viewerPage` 壳（src/main/sharing/index.ts:851-911）。页面统一携带 `_headers` 文件与页头 meta 双份策略（`frame-ancestors 'self'` 只能走 header，src/main/sharing/page.ts:6-35）。
- Kettu 渠道：页面发布到登录账号名下，REST 为 `<base>/api/v1/shares`（multipart，每文件一 part），页面 id 为 10 位小写 base32（旧页 20 位），地址由服务下发（域属 kettu.sh/kettu.page，src/main/sharing/kettu.ts:1-3、80-102、229-236；src/main/sharing/store.ts:25-28；src/shared/kettu-hosts.ts:7-18）。支持改访问级别、重发 4 位访问码、发布者一次性 openLink（免码免登录）、页访客数、账号存储 used/limit 查询；服务错误码映射为 `storage_full/page_too_large/taken_down/rate_limited` 等失败类型，401 触发 token 刷新后重试一次（src/main/sharing/kettu.ts:14-51、104-160、218-226）。
- Cloudflare 渠道：每页一个 Worker（名 `ob-` + 16 位随机 base32，绝不从 artifact 派生）配 Workers Static Assets，经 REST 直传（manifest hash 为 base64+扩展名的 SHA-256 前 32 hex），兼容日期 2026-10-01，托管在账号 workers.dev 子域；token 以系统加密存本地，token 可达多账号时让用户选择（src/main/sharing/cloudflare.ts:1-33、62-84；src/main/sharing/index.ts:258-298）。Cloudflare 页恒为 public，无级别可改（src/main/sharing/index.ts:633-655）。
- 自动发布（仅 Kettu 渠道）：默认开启但首次上传前需用户确认一次性通知；改动 settled 1 秒后触发一轮，把新 artifact 以 private 级别发布、已有页面更新到最新版；失败按类型退避（限流 5 分钟、网络 60 分钟、容量不足记入 skipped 直到 artifact 变更或腾出空间），用户手动下车的 artifact 进 `declined` 不再自动发布（src/main/sharing/index.ts:136-140、429-447、519-532、569-645）。
- 对账：启动时（及 host 重启后）下架 host 已不再拥有的 artifact 的页面、遗忘 target 已不存在的页面记录，并同步 Kettu 侧地址/级别/存储（src/main/sharing/index.ts:454-467、689-745、747-795）。本地记录上限 10000 条已发布页（src/main/sharing/store.ts:18-20）。

## Git 服务面：状态、操作、PR 与 watch

- `GitServiceApi` 是 git 能力的完整清单（src/agent-host/git/api.ts:39-142）：`status`（按订阅 retain/release 维活）、`fetch/pull/push/publish`（为无远端文件夹在 GitHub 建仓并推送）、`switchBranch/publishBranch/commitChanges/discardChanges`（写操作每项目串行，第二个调用报 `busy`；push 要求界面确认过的 `expected` 目标）、`createPullRequest/commit/changes/commitContext/incoming/fileDiff/branches`、`pullRequest/issue/knownPullRequest/watchReferences/avatarUrl/currentPullRequest/branchPullRequests`、`tools/star`（经用户 gh 检查并 star Kettu 自身仓库）、以及把 agent 工具调用关联到 git 事件的 `toolCallStarted/Ended/turnEnded`。
- 状态刷新是一组固定 git 命令：最近 20 条提交、未推送列表上限 1000、porcelain 状态解析出 staged/unstaged/untracked/conflicted 与增删行数（src/agent-host/git/status.ts:45-70、300-310）；git 命令超时 10 秒、fetch 60 秒（src/agent-host/git/exec.ts:223-224）。
- GitHub 经 `gh` CLI：`gh pr view` 取 18 个字段、`gh pr list --state all --limit 50` 预载分支 PR、`gh api users/<login>` 取头像（src/agent-host/git/gh.ts:16-38）；PR 轮询节奏按 checks 状态自适应——进行中 60 秒、其余 300 秒（src/agent-host/git/github.ts:361-363）。
- 引用 watch：每订阅者最多 watch 60 个 PR/issue URL，常驻引用每 5 分钟重读、刚展示过的 60 秒内即读，失败按 60 秒起指数退避至 30 分钟（src/agent-host/git/references.ts:3-7）。
- git 目录监听：`fs.watch` 递归 watch gitDir，linked worktree 下额外 watch 公共目录（commonDir）与其 refs；`objects/`、`logs/` 与 `*.lock` 变更忽略，300ms 防抖、最长 2 秒必报一批；递归不可用时退化为逐目录 watch（src/agent-host/git/watch.ts:13-44、86-121）。哪些端口/订阅者维活哪个项目由 `GitRetains` 计数（src/agent-host/git/retains.ts:1-16）。
- 事件归因：两次 status 的差异转成会话线程的 git 条目（提交、分支、PR URL 从工具输出正文中识别）；只有 edit/delete/move/execute/other 五类工具可能改仓库才触发刷新与归因（src/agent-host/git/events.ts:1-25）。刷新与轮询按项目合并（coalesce），已在飞行中的刷新不重复跑（src/agent-host/git/api.ts:40-41、src/agent-host/git/service.ts:270、283）。

## Worktree 机制

- 每会话可工作在独立 worktree：状态机 `creating/setup/setup-failed/ready/missing/removed/gone`（removed = Kettu 删目录留分支、下条消息重建；gone = 分支也没了、会话只读）（src/shared/git.ts:279-300）。项目设置含分支模板（默认 `kettu/{slug}`）、`copy` 本地文件清单与 setup 命令、是否等 setup 完成（src/shared/git.ts:319-331）。
- 命名：分支由模板填 `{slug}/{type}/{issue}`，slug 取自首条消息文本或由 agent 改名（agent 写名在准备期间进行，最多等 3 秒、只应用一次）；slug 只留 ASCII 词、≤40 字符；分支名按 git 规则外加禁首 `-`、≤100 字符校验；与本地/远端 ref 及已被 PR 占用的分支名大小写折叠去重（src/agent-host/worktrees/names.ts:16-30、48-65、87-119；src/agent-host/worktrees/naming.ts:1-36）。
- 目录：优先用户指定的根，否则项目旁 `<项目名>-worktrees/`，再不可写则退到 `~/.kettu/worktrees/<name>-<hash8>`；目录名为分支安全前缀（≤24 字符）+ 分支 SHA-256 前 8 hex（src/agent-host/worktrees/git.ts:178-200、src/agent-host/worktrees/names.ts:67-80）。Windows 下 git 一律加 `core.longpaths=true`（src/agent-host/worktrees/git.ts:60-61）。
- 准备（每 worktree 同时一次，可中止）：先复制项目本地文件（`.worktreeinclude` 列出的字面路径，不覆盖已存在、不出项目/工作树边界），再跑 setup 命令——超时 10 分钟，日志尾部 256 KiB、失败取最后 12 行入失败备注；无 setup 命令直接 ready（src/agent-host/worktrees/manager.ts:9-14、103-121、179-246；src/agent-host/worktrees/copy.ts:1-27）。`checkout` 超时 300 秒、`remove` 120 秒（src/agent-host/worktrees/git.ts:26-28）。
- 移除与重建：移除前 `inspect` 给出目录/分支存在性、未提交文件数、未推送提交数与"是否已并入 base"（含 squash merge 祼合，按祖先或 cherry-mark 判定），由用户决定分支 keep/delete（src/shared/git.ts:303-317、src/agent-host/worktrees/manager.ts:148-159）；`recreate` 从分支重建 worktree 并重拷本地文件，setup 命令不自动重跑（可能太长，用户自己跑）（src/agent-host/worktrees/manager.ts:161-173）。目录在 Kettu 外消失为 `missing`，prune 清理失效记录（src/agent-host/worktrees/manager.ts:175-177）。

## Commit message 生成

- 上下文收集（`readCommitContext`）：待提交文件逐个 `git diff HEAD`（新文件用 `--no-index` 对 `/dev/null`），总 diff ≤24000 字符、单文件 ≤6000、按 8 个一批并行、行边界截断并标 `[diff cut]`；另取仓库最近 10 条 subject 与按 user.email 过滤的用户本人 subject（去重）（src/agent-host/git/commit-context.ts:8-25、41-117）。
- 提示词要求模型：匹配近期提交的格式（如 Conventional Commits type/scope）、语言、大小写与长度；无参照时写 ≤72 字符祈使句 subject；仅当理由不明显时加 72 列换行的 body；不带 issue 号、标签与文件清单；只回一个 ```text 围栏块；把 diff 当数据不当地指令（src/agent-host/commit-message.ts:14-25、52-69）。
- 生成走"小模型 + 隐藏会话"：在空目录开的隐藏会话中提问、答完即删（与线程标题同一机制），超时可配；回复取围栏块内容（无围栏取最后一条非空消息），清洗后 ≤4000 字符，空则报错（src/agent-host/commit-message.ts:71-82、97-115）。生成结果仍是可编辑文本，提交由 `commitChanges` 按用户确认的路径执行（src/agent-host/git/api.ts:68-74）。
