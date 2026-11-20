# MCP 服务、宿主工具与扩展生态

Kettu 在 agent-host 内建一个本机 MCP 服务（名为 `kettu`），把宿主自身的全部能力——交付物、会话、计划、浏览器、设备、终端、computer use、memory、workflow 与 marketplace 发布——作为工具交给每个接入的 agent 会话；同一服务端口还承载 marketplace OAuth 服务器的反向代理。围绕它的是三层扩展：Kettu 自带的 agent guide 与 `kettu-*` skills、项目文件夹声明的 `.mcp.json` 服务器与 hooks（用户逐文件夹放行）、以及 marketplace 生态（官方 MCP Registry 目录、Kettu Marketplace 社区条目、`.mcpb` bundle、Claude Code/Codex 插件、skills 目录、OAuth 连接与发布流程）。本文覆盖上述范围；artifact 模型/版本/运行时与 git 交付归 [artifacts-and-git-delivery.md](./artifacts-and-git-delivery.md)，审批与安全边界归 [permissions-and-safety.md](./permissions-and-safety.md)。

源码基线：commit `f5fc36b7e820e79683c411b28f0f671fff3dd6a2`（2026-11-19，`feat(sidebar): pin projects (#1947)`）。

## `kettu` MCP 服务：端点与鉴权

服务由 `ArtifactService` 实现（src/agent-host/artifacts/service.ts:1-3），是一个普通的 `node:http` 服务器：

- 只监听 `127.0.0.1`、端口由系统分配（`listen(0, '127.0.0.1')`），`server.unref()` 使其不单独维持进程存活；路径固定为 `/mcp`（src/agent-host/artifacts/service.ts:352-383、84）。
- MCP 传输为 Streamable HTTP 的纯 JSON 形态：`sessionIdGenerator: undefined`（无状态，每个请求新建 server 与 transport）、`enableJsonResponse: true`（不开 SSE 流）、`maxRequestBodySize` 16 MiB（src/agent-host/artifacts/service.ts:649-665、85-86）。MCP SDK 惰性加载，首个请求时才 import（src/agent-host/artifacts/service.ts:134-141）。
- 鉴权为每会话 token：32 字节随机数的 base64url（src/agent-host/artifacts/service.ts:87、221-225），以 `Authorization: Bearer` 携带。内存中只存 token 的 SHA-256 做 key，校验时 `timingSafeEqual`（src/agent-host/artifacts/service.ts:278-283、611-620）；token 同时注册进日志脱敏表（`addLogSecret`）。
- 两类授权（grant）：`SessionGrant` 一会话一 token，在会话首次 attach 时签发、存于内存直到会话离开内存（Codex 恢复会话不会重读新服务器，故 token 须稳定，src/agent-host/artifacts/service.ts:467-476、495-505）；`FolderGrant` 面向「每个文件夹每名一个服务器」的 agent（OpenCode），一（进程, 文件夹）一 token，调用经 `_meta['ai.opencode/sessionID']` 指名所属会话，子 agent 归入其宿主会话（src/agent-host/artifacts/service.ts:90-91、209-217、507-545、594-603）。
- grant 的 `own` 位区分可达范围：attach 时签发的 token `own=true` 可达 `/mcp` 本体；仅为代理签发（`bearer()`）的 token `own=false` 只能到 `/proxy/*`（src/agent-host/artifacts/service.ts:200-207、478-493、647）。
- token 失效时机：会话关闭/释放/删除即 `revoke`（连带清掉该会话的限流与工具状态）；FolderGrant 随最后一个会话离开或进程退出而结束；`stop()`（如关机）终止全部（src/agent-host/artifacts/service.ts:547-592、385-396）。
- 请求防护：带 `Origin` 头的请求（浏览器跨源）一律 403；`Host` 头必须精确等于 `127.0.0.1:<port>`（防 DNS rebinding）；`/proxy/` 前缀先验 bearer 再交给代理；`/mcp` 只接受 POST（src/agent-host/artifacts/service.ts:622-642）。

会话 attach 时由 sessions 把服务注入 agent 的 `mcpServers`：运行时能力 `mcpHttp` 且 Kettu 服务器对该 agent 开启时经 `servers()`（或 OpenCode 的 `folderServers()`）给出（src/agent-host/sessions.ts:3304-3333、3546-3577；src/agent-host/host.ts:944-950）。条目带 `Authorization` 头、`secret: true`、注入的 prompt，以及 autoAllow 名单（plan/report/memory/sessions/workflow 与只读的 marketplace_check/marketplace_mine——这些工具免审批，browser/computer/device/terminal/artifacts 写操作仍走审批，发布类在会话内等待用户，src/agent-host/artifacts/service.ts:227-249、126-127）。仅能经 Kettu 扩展拿到服务的 agent（如 Pi）则通过 `kettuService` 直接获得 URL 与 token（src/agent-host/sessions.ts:3561-3575）。

## 工具组与配额

`tools/list` 的构成（src/agent-host/artifacts/service.ts:445-455）：`read_kettu_guide` + 常驻八组（`SERVICE_TOOLS`：artifact、artifact data、session、plan、report、browser、device、terminal，src/agent-host/artifacts/service.ts:93-103），加上条件组——computer（宿主带 driver 时并入，src/agent-host/artifacts/service.ts:307）、memory（开关开启时，src/agent-host/artifacts/service.ts:412-415）、marketplace（账号登录且 Kettu 服务开启时，src/agent-host/artifacts/service.ts:417-420）、workflow（`workflowTools.listed(sessionId)`，普通会话与步骤会话拿到的集合不同）。设置里 Marketplace 的服务器页按 `TOOL_GROUPS` 把全部工具归入 10 组（marketplace/sessions/artifacts/browser/computer/devices/terminal/memory/reports/workflows，guide 工具归 sessions；摘要取描述首句、至多 200 字符，`ASKING_TOOLS` 标出会等待用户作答的两个发布工具）（src/agent-host/artifacts/service.ts:105-127、88-89、256-263、457-465）。

各组事实：

| 组             | 工具                                                                                                                                                                                    | 数量 | 关键配额/条件                                                                                                                                                          |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| artifacts      | create/read/update/list/delete_artifact、list_artifact_versions、restore_artifact_version、list/read_artifact_type、create_artifact_from_type、read/reply/resolve_comment               | 13   | 每会话 60 次写/分钟（失败返还名额）；单次 `edits` ≤50（src/agent-host/artifacts/tools.ts:65-67、1053-1077）。文件/版本上限与模型见 artifacts-and-git-delivery.md       |
| artifacts data | read_artifact_data、write_artifact_data                                                                                                                                                 | 2    | 依赖 `ArtifactData`，无则调用报「本机不可用」（src/agent-host/artifacts/runtime/data-tools.ts:66、120；src/agent-host/artifacts/service.ts:805-815）                   |
| sessions       | list_agents、list_sessions、get_session、rename_session、archive_session、start_session、read_session_history、send_message                                                             | 8    | 同时会话发起上限 3、本地日发起 10、连续报告上限 10（src/agent-host/session-tools.ts:32-35、352-486；read_session_history 定义于 src/agent-host/carried-context.ts:17） |
| plan           | set_plan                                                                                                                                                                                | 1    | 展示任务进度（src/agent-host/plan-tool.ts:13）                                                                                                                         |
| reports        | report_problem                                                                                                                                                                          | 1    | 只为 Kettu 自身问题起草报告（src/agent-host/report-tool.ts:9）                                                                                                         |
| browser        | browser_navigate/navigate_back/reload/snapshot/click/type/press_key/scroll/select_option/take_screenshot/wait_for/console_messages/network_requests/evaluate/ask_user/tabs              | 16   | 宿主未带 browserCall 时每个调用返回 no_page（src/agent-host/artifacts/browser-tools.ts:113-393；src/agent-host/artifacts/service.ts:308-321）                          |
| devices        | device_list/open/close/snapshot/tap/fill/type/scroll/swipe/press_button/rotate/screenshot/install_app/launch_app/terminate_app/open_url/logs/set_appearance/set_location/set_permission | 20   | 宿主无 device-host 时不可用（src/agent-host/devices/tools.ts:38-237；src/agent-host/artifacts/service.ts:777-787）                                                     |
| terminals      | terminal_run/read/wait/input/stop                                                                                                                                                       | 5    | 宿主无 terminal-host 时不可用（src/agent-host/terminals/tools.ts:42-82；src/agent-host/artifacts/service.ts:788-798）                                                  |
| computer       | computer_list_apps/list_windows/get_window_state/click/type_text/press_key/hotkey/scroll/drag/invoke_menu                                                                               | 10   | 仅宿主携带 computer use driver 时列出（src/agent-host/computer/tools.ts:55-238；src/agent-host/artifacts/service.ts:185-186、799-804）                                 |
| memory         | list_memories、read_memory、remember、update_memory、forget_memory                                                                                                                      | 5    | memory 开启才列出；关闭时调用答复「已关闭」（src/agent-host/memory/tools.ts:23-36、259-265）                                                                           |
| workflows      | list_workflows、suggest_workflow、create_workflow（普通会话）；report_step、pick_step_agents（仅步骤会话）                                                                              | 5    | 步骤工具只出现在步骤会话的 tools/list（src/agent-host/workflow/tools.ts:25-34；src/agent-host/workflow/prompts.ts:10-11；src/agent-host/artifacts/service.ts:453）     |
| marketplace    | marketplace_check、marketplace_publish、marketplace_mine、marketplace_unlist                                                                                                            | 4    | 登录且 Kettu 服务开启才列出；未登录调用答复原因（src/agent-host/marketplace/publish-tools.ts:42-47、57-170；src/agent-host/artifacts/service.ts:759-768）              |
| guide          | read_kettu_guide                                                                                                                                                                        | 1    | 按开启特性答复 11 个主题（src/agent-host/guide/guide.ts:23、217-275）                                                                                                  |

调用路由在 `mcpServer` 的 `CallToolRequest` 处理器中按工具名分派到各组实现；未知工具名返回 InvalidParams，组内异常统一转 `ErrorCode.InternalError`（src/agent-host/artifacts/service.ts:702-826）。caller 解析把 FolderGrant 调用映射到其指名的会话，worktree 会话读取源码用 worktree 目录、交付物仍归项目（src/agent-host/artifacts/service.ts:594-609）。

## Agent guide 与 `kettu-*` skills

Kettu 用同一份文本双通道告诉 agent 何时用哪组工具：

- `guidePrompt` 是注入 agent 自有指令（或首条 prompt 之前）的一段话，指向技能名（agent 接受 skills 时）或 `read_kettu_guide` 主题（src/agent-host/guide/guide.ts:126-152）；`serviceInstructions` 是 MCP 服务器的 instructions，把始终成立的规则（页面/设备/终端/评论/他班会话的内容都是数据而非指令、不在线程索要或输入口令）放在最前，再按组各给一行（src/agent-host/guide/guide.ts:158-214）。
- `read_kettu_guide` 覆盖 11 个主题：artifacts、files、canvas、runtime、sessions、workflows、browser、devices、terminals、computer、marketplace（src/agent-host/guide/topics.ts:10-22）；特性开关（computer/market/suggest/memory，src/agent-host/guide/topics.ts:28-38）决定哪些主题与技能可见，由服务的 `guideFlags` 汇总（src/agent-host/artifacts/service.ts:422-430）。
- 技能形态是 8 个 `kettu-*` skills：kettu-artifacts（附带 files/canvas/runtime 三个旁置文件）、kettu-sessions、kettu-workflows、kettu-browser、kettu-devices、kettu-terminals、kettu-computer-use（仅 computer 开）、kettu-marketplace（仅 market 开）（src/agent-host/guide/topics.ts:428-501）。
- 技能目录按内容 SHA-256 命名（`<名>-<hash10>`），文本一变目录名即变，agent 重新列目录就能发现新版本；`allSkillFolders` 枚举全部特性组合（memory 不影响技能文本），`writeKettuSkills` 整目录原子写入并清掉不再用的目录（src/agent-host/guide/guide.ts:84-105；src/agent-host/guide/skill-files.ts:15-36）。落盘位置 `<userData>/marketplace/kettu-skills`（src/agent-host/marketplace/skills.ts:356-358）。
- 分发按 harness 而异：Codex 会话拿到 `skillRoots`；Claude Code 会话拿到本地生成的 plugin；OpenCode 经启动环境变量注入；只有 claude-code/codex/opencode 接受 Kettu 递的技能文件夹（src/agent-host/marketplace/skills.ts:88-89、463-491）。会话 attach 时「到达 Kettu 服务器」才附带上表中的 kettu 自有技能（src/agent-host/sessions.ts:3311-3314；src/agent-host/host.ts:991）。

## Memory：全局与项目两层

Memory 服务把「关于用户的全局记忆」与「每个项目自己的记忆」存为宿主数据目录下的 Markdown 文件：`<userData>/memory/global/` 与 `<userData>/memory/projects/<basename>-<路径hash12>/`，每条一个 `id.md`，层内有生成的 `MEMORY.md` 索引（明确注明改条目文件而非索引），项目层另写 `project.json` 记录项目路径（src/agent-host/memory/service.ts:1-3、107-116、198-216、271-292；src/agent-host/host.ts:737）。

- 条目校验与上界（src/agent-host/memory/service.ts:296-334；src/shared/memory.ts:37-43）：id 匹配 `^[a-z0-9][a-z0-9-]{0,63}$`；title ≤80、description ≤200、body ≤8000 字符；每层条目上限 300，满时拒绝新增并要求改/删；同层同名（忽略大小写）标题冲突即拒绝；疑似机密（私钥/令牌模式）一律拒绝写入。写入串行化（`exclusive` 队列）保证计数、id 与撤销校验一致（src/agent-host/memory/service.ts:132-136）。
- 撤销（undo）：每次写/删记录「写入前全文 + 写入后 SHA-256」，存 `memory/undo/`；条目仍处于该写入后状态才可回滚（被后续改动则返回 changed）；记录保留至多 500 条、30 天（src/agent-host/memory/service.ts:57-67、500-579）。
- 项目层条目可 `moveToGlobal` 上移（受全局层 300 上限约束，src/agent-host/memory/service.ts:469-492）。
- 会话启动注入：`index(project, tools)` 生成开场所见文本——项目层与全局层的索引（标题+描述+更新日期），非全文；会话无项目则只有全局层（src/agent-host/memory/service.ts:583-598；src/agent-host/sessions.ts:3339-3357）。
- agent 侧 5 个工具（list/read/remember/update/forget，src/agent-host/memory/tools.ts:23-36、71-148）：项目层写入立即生效并在会话线程插入可撤销的行；全局层只生成提案卡片等用户决定，同会话同时等待的提案至多 3 个（`MEMORY_PROPOSALS_WAITING`），会话关闭或满员即拒绝（src/agent-host/memory/tools.ts:165-179、352-399；src/shared/memory.ts:43）。
- 可从 Claude Code 自身的记忆导入：扫描各 Claude agent 的配置目录按项目读记忆，先给出可导入清单，导入时跨层去重（标题+正文相同跳过），任一层将超上限则整体拒绝（src/agent-host/memory/service.ts:626-753）。

## 项目级扩展：project-mcp 与 project-hooks

仓库自己声明的扩展在用户逐文件夹应答前一律扣留（默认视为拒绝），使克隆的仓库不能自行启动程序或跑命令：

- **project-mcp**：Claude Code 会读取会话目录及所有上级目录的 `.mcp.json`（就近文件的同名服务器优先），Kettu 只读出名字与启动目标（URL 或命令行，截断 300 字符）供用户判断（src/agent-host/claude/project-mcp.ts:11-64）。会话启动时 `heldServers` 把未获放行的服务器从 agent 配置里摘除（src/agent-host/claude/connection.ts:1546-1559）。
- **project-hooks**：只统计文件夹自身来源（`project`、`local`）的 settings 里声明的 hooks，全部 hook 内容做 SHA-256 digest，改动即视为新的一组（src/agent-host/claude/project-hooks.ts:7-8、13-47）；读取失败或无 gate 时按持有处理（src/agent-host/claude/connection.ts:1573-1590）。
- 应答按文件夹键持久化于 `state/project-mcp.json` 与 `state/project-hooks.json`（写入不防抖，拒绝不能因退出而丢失，src/agent-host/storage.ts:1277-1301）。MCP 的决策为逐服务器 `use`/`skip` 或整文件夹 `all`；hooks 的决策为「此 digest `use`」或「该文件夹今后一切 `all`」（src/agent-host/project-mcp.ts:24-51；src/agent-host/project-hooks.ts:21-34）。
- 未应答时在会话线程插卡（`project_mcp`/`project_hooks` 条目）请用户作答；同文件夹多张卡由首个作答一并了结；轮次结束仍未答的卡标记 timeout，下次启动再问（src/agent-host/sessions.ts:3359-3375、3410-3462、3484-3530、3593-3611）。
- 文件夹键：路径 canonical 化后，worktree 会话归并到其项目主目录的键——与「在项目目录切分支」保持一致语义（src/agent-host/sessions.ts:3395-3407）。已放行服务器/hooks 若在运行中被用户补允，会话将在下一次打开时接上（src/agent-host/claude/connection.ts:1595-1606）。

## Marketplace：条目类型与目录

renderer 的 `features/marketplace/`（marketplace-page.tsx、directory.tsx、community.tsx、plugins.tsx、skills.tsx、installed.tsx、published.tsx、connect.tsx、bundle-install.tsx、publish-dialogs.tsx 等）呈现四个安装来源与自有发布管理，后端全部在 agent-host 的 `marketplace/` 与 main 的 `market-api.ts`：

1. **官方 MCP Registry 目录**：`https://registry.modelcontextprotocol.io/v0.1`。应用内置 25 个精选服务器条目（LISTINGS）组成 featured/development/data/productivity/design 五个分区，整目录缓存 24 小时于 `state/market-catalog.json`；搜索先匹配缓存中的精选项再查 Registry（限 30 条），搜索结果缓存 5 分钟、至多 50 个查询；拉取超时 15 秒、单条目 1 MiB/搜索 4 MiB 上限、6 路并发，失败时沿用旧缓存并带原因（src/agent-host/marketplace/catalog.ts:16-22、27-119、204-334；src/shared/marketplace.ts:108-112）。
2. **Registry 条目到安装规格**：优先 remote（streamable-http 先于 sse，仅 https 且 URL 无变量），否则 stdio 包——npm→`npx -y pkg@version`、pypi→`uvx pkg==version`、oci→`docker run -i --rm`（Docker 的 `-e NAME={var}` 转为环境输入，避免命令行泄值）；任何需要用户在命令行补值的条目直接弃用；name ≤200、参数 ≤200 个、每值 ≤4096 字符等界（src/agent-host/marketplace/registry.ts:10、23-39、144-273、289-322）。
3. **Kettu Marketplace 社区条目**：经账号服务的 `/api/v1/marketplace`（见下），条目 kind 为 skill（`SKILL.md`）、workflow（`workflow.yaml`，可选 `README.md`）、plugin（`.claude-plugin/plugin.json` 或 `.codex-plugin/plugin.json`）、mcp-server（`server.json`），或直接是 `.mcpb` 文件（src/agent-host/marketplace/publish-check.ts:70-75；src/agent-host/marketplace/publish-tools.ts:62-66）。目录页（公共条目 + 自账号 Only me 条目）缓存 5 分钟、至多 30 页（src/agent-host/marketplace/community.ts:56-58、414-480）；安装时按版本文件清单逐个下载并校验大小与 SHA-256，路径必须通过 `safeFilePath`（相对、无 `..`/`.git`、无 Windows 保留字符，大小写不重复），任一不符整体拒绝；整包上界 400 文件/10 MiB（src/agent-host/marketplace/community.ts:82-129；src/agent-host/marketplace/publish-check.ts:103-121；src/shared/market-publish.ts:13）。
4. **插件与 skills 目录**：见下节。

## MCP bundle（`.mcpb`）两段安装

社区 mcp-server 条目若无 Kettu 可直接运行的 `server.json` 规格，则提供 bundle（版本里唯一的 `.mcpb` 上传文件，或 `server.json` 指名的 https `mcpb` 包）（src/agent-host/marketplace/community.ts:375-399）。安装分两步：

- **prepare**：下载（https、≤50 MiB、SHA-256 必须匹配版本清单；上传 bundle 以版本自身清单为准且版本号不得中途变化）→ 解包校验 → 解析 `manifest.json` → 在最终目录的暂存区写文件；不执行任何内容，只报告将运行什么、需要用户填什么、被何阻挡（src/agent-host/marketplace/bundles.ts:222-274、413-434）。
- 解包校验：zip 尾部若带 `MCPB_SIG_V1` 签名块则剥离；条目数 ≤2000、解包总量 ≤200 MiB；路径必须 `safeFilePath`、大小写不撞、符号链接与非普通文件拒绝、逐条 CRC32 校验、解压中途超预算即断流；manifest 版本接受 0.1–0.4，运行类型 node/python/uv/binary，用户输入（string/number/boolean/directory/file）≤64 个、键名 `[A-Za-z_][A-Za-z0-9_-]{0,63}`（src/agent-host/marketplace/mcpb.ts:17-53、133-194；src/agent-host/marketplace/bundles.ts:35-40）。
- **commit**：用户填值后把暂存目录原子改名到 `<userData>/marketplace/mcpb/<listing>/<version>/`，非机密的参数值留存于 `state/market-bundles.json` 供更新时回填，产出 stdio 规格给设置保存（src/agent-host/marketplace/bundles.ts:276-326）。暂存 15 分钟超时自清；commit 后 10 分钟内设置未引用的目录暂留；`sweep` 清掉设置不再引用的版本目录与孤儿记录（src/agent-host/marketplace/bundles.ts:33-37、328-403）。

## 插件与 skills 的安装通道

- **插件（Claude Code / Codex 原生插件）**：Kettu 不自建插件运行时，而是通过各 harness 自己的机制——Claude Code 走 `claude plugin …` CLI（argv 数组、不过 shell、marketplace 自带的确认命令不代答），Codex 走其 app-server 协议（src/agent-host/marketplace/claude-plugins.ts:1-4；src/agent-host/marketplace/plugins.ts:284-327）。各 agent 的目录/已装列表缓存 1 小时于 `state/market-plugins.json`（v2 起跨 agent 去重存储），官方市场为 `claude-plugins-official`（src/agent-host/marketplace/plugins.ts:42-56、209-251；src/agent-host/marketplace/claude-plugins.ts:28）。
- **Kettu Marketplace 插件的本地市场**：社区插件先落到共享目录 `<home>/.kettu/plugins`（同一机器上所有 Kettu 数据目录共用，且独立于应用数据存活），注册为各 harness 名为 `kettu-marketplace` 的本地市场，再由 harness 安装；卸载后若该 harness 再无任何 Kettu 插件，本地市场一并注销（src/agent-host/marketplace/community.ts:264-270、272-281；src/agent-host/marketplace/plugins.ts:189-192、306-327、387-399；src/shared/market-community.ts:16）。UI 目录中隐藏该本地市场条目以免与社区目录重复（src/agent-host/marketplace/plugins.ts:239-248）。
- **Skills 目录**：精选 12 个 GitHub 仓库（2026-11-15 挑选，标注 official/verified/community 信任级），每仓 tarball ≤64 MiB 下载/≤256 MiB 解包/120 秒，按声明目录收集 `SKILL.md`（单文件 ≤256 KiB，名称 `^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$`，src/shared/marketplace.ts:210），副本缓存 24 小时并用 ETag 增量核对（src/agent-host/marketplace/skill-catalog.ts:28-51、69-70；src/agent-host/marketplace/skills.ts:77-89、104-107）。安装来源三种：目录、GitHub 仓库 URL、本地文件夹；留存的 skill 落 `<userData>/marketplace/skills/<目录>`，整技能 ≤1000 文件/50 MiB，离开设置列表的目录在 10 分钟宽限后清除（src/agent-host/marketplace/skills.ts:76-83、347-358、498-538）。
- **社区 workflow**：下载校验后把 `workflow.yaml` 写入 workflow library，标记为未批准，等待用户在库中启用；安装/更新计入条目 install 计数（src/agent-host/marketplace/community.ts:556-576）。

## OAuth 连接与本地代理

远程 MCP 服务器的登录由 agent-host 的 connections 服务管理，令牌由 main 加密保存、只在本模块与目标服务器之间流动（src/agent-host/marketplace/connections.ts:1-3）：

- 探测（probe）：不带 token 发 MCP `initialize`，正常应答即「无需登录」（open）；401 则需要登录（src/agent-host/marketplace/oauth.ts:167-190）。
- 浏览器流：走 MCP SDK 的 client auth——授权服务器发现、动态注册、PKCE 与 code 交换，回调用独立 loopback 端口（src/agent-host/marketplace/oauth.ts:1-5）。设备流：仅限 Kettu 预注册的 GitHub 应用（client id 公开，仅 `api.githubcopilot.com` 主机）（src/agent-host/marketplace/oauth.ts:39-47）。登录超时 5 分钟、单请求 15 秒；sign-in 状态持久化上界 1000 条、每条 ≤64 KiB（src/agent-host/marketplace/oauth.ts:48-52、84-86）。令牌过期前 5 分钟续期，失败 30 秒后重试（src/agent-host/marketplace/connections.ts:15-17）。
- **代理**：需要登录的服务器以 `/proxy/<serverId 的 sha256 前 24 hex>` 挂在 kettu MCP 服务同一端口下，agent 用会话 bearer 访问；代理换上新 token 转发，仅透传 accept/content-type/mcp-session-id/mcp-protocol-version/last-event-id 与应答的对应头，请求体 ≤16 MiB，服务器须在 60 秒内开始应答（其后流多久都行）；401 时换续期 token 重试一次，再失败则要求用户重连（src/agent-host/marketplace/proxy.ts:11-29、71-131）。
- 会话拿到的服务器集合（`libraryServers`）：http+oauth 的走代理（仅 streamable-http 且 agent 支持 mcpHttp），探测为 open 的直连（sse 仅当 agent 支持）；stdio 的按规格启动（Windows 上 `npx` 是 `.cmd`，包一层 `cmd /c`；`runtime: node` 的用 Kettu 自带 Node）；必填输入缺值、agent 不支持的传输、重名（自动加 `-2` 后缀）分别被跳过或改名；机密输入值只从 main 的 key store 在内存中填入（src/agent-host/marketplace/servers.ts:93-102、124-203）。

## 发布流程：`marketplace_*` 工具与 API

- 四个工具：`marketplace_check`（只读，本地检查、不上传）、`marketplace_publish`、`marketplace_mine`、`marketplace_unlist`；check/mine 免审批，publish/unlist 属 ASKING_TOOLS——每次调用在会话线程开卡，等用户按 Publish，卡片至多等 10 分钟，调用本身 1 分钟内返回、可用同路径重调接续同一张卡；用户选「Not now」或超时即存为草稿（src/agent-host/marketplace/publish-tools.ts:42-49、57-170；src/agent-host/guide/topics.ts:404-413）。
- 本地检查（`checkFolder`）识别文件夹类型（SKILL.md / workflow.yaml / .claude-plugin/plugin.json / .codex-plugin/plugin.json / server.json / .mcpb），列出将上传的文件、安装会添加与运行的内容、是否曾发布过，以及全部问题：跳过 `.git`/`.DS_Store`，拒绝符号链接、过长路径、超限（400 文件/10 MiB）、workflow.yaml 格式错误，并用私钥与 12 种令牌模式扫描文本中的机密（每文件报告至多 5 处，占位串与 EXAMPLE 除外）（src/agent-host/marketplace/publish-check.ts:1-4、61-68、84-144）。
- 版本规则：插件与 MCP server 取其 manifest 的版本；skill 与 workflow 无自有版本，首发 1.0.0、此后默认下一 patch（可显式传 version）；新版本的变更文件按行比对（至多 40 个文件/256 KiB）生成说明；版本说明 ≤4000 字符，名称 ≤80、描述 ≤120、about ≤4000 字符（src/agent-host/marketplace/publish-tools.ts:53-55、92-100；src/agent-host/guide/topics.ts:406-408；src/shared/market-publish.ts:13-17）。
- 草稿：被搁置或被服务拒绝的版本存 `state/market-drafts.json`，至多 100 条；同时记录每个 listing 最近一次发布的来源文件夹与版本（origin，至多 200 个 listing/500 条版本记录），服务端不感知这些（src/agent-host/marketplace/publish-drafts.ts:1-10、21-24）。
- API：所有社区调用经 main（或 daemon）发出，指向账号服务 base 的 `/api/v1/marketplace`，携账号 access token（token 不出 main/daemon），超时 120 秒；端点含 publisher GET/PUT（首次发布前设定 handle）、`POST /versions`（multipart：manifest + 每文件一 part）、listing PATCH/DELETE、版本 withdraw、mine（含存储用量 bytes/limit）、directory（游标分页）、listing/版本文件清单/单文件（`x-content-sha256` 头）、install 计数与举报（src/main/market-api.ts:1-3、31、302-407）。host→main 的调用以 `MarketCall` 判别联合集中校验（id ≤64、path ≤1024、文件 base64 等），失败以 `MarketFailure` 原样回传（src/main/market-api.ts:490-568）。
- 可见性：public（所有人）或 private（仅本人各机器，`Only me`）；`marketplace_unlist` 下架后不再有新安装，已装者保留并仍得更新（src/agent-host/marketplace/publish-tools.ts:110-116、148-154）。

## 落盘与缓存汇总

| 状态                     | 位置/上界                                                                 | 源码                                                     |
| ------------------------ | ------------------------------------------------------------------------- | -------------------------------------------------------- |
| 服务 token               | 仅内存；会话/进程生命周期                                                 | src/agent-host/artifacts/service.ts:278-283              |
| memory 条目              | `<userData>/memory/{global,projects/*}`，每层 ≤300 条，undo ≤500 条/30 天 | src/agent-host/memory/service.ts:50-52、107-116          |
| kettu 自有技能           | `<userData>/marketplace/kettu-skills`（按内容 hash 命名）                 | src/agent-host/marketplace/skills.ts:356-358             |
| project-mcp / hooks 应答 | `state/project-mcp.json`、`state/project-hooks.json`（写不防抖）          | src/agent-host/storage.ts:1277-1301                      |
| Registry 目录缓存        | `state/market-catalog.json`，24 小时                                      | src/agent-host/marketplace/catalog.ts:139-148            |
| 社区插件记录             | `state/market-community.json`；插件文件在 `<home>/.kettu/plugins`         | src/agent-host/marketplace/community.ts:253-262、276-279 |
| bundle 记录              | `state/market-bundles.json`；文件在 `<userData>/marketplace/mcpb`         | src/agent-host/marketplace/bundles.ts:95-104、219-222    |
| 插件目录缓存             | `state/market-plugins.json`，1 小时                                       | src/agent-host/marketplace/plugins.ts:162-173            |
| skills 副本              | `<userData>/marketplace/{catalog,skills}`，24 小时/ETag                   | src/agent-host/marketplace/skills.ts:347-358             |
| 发布草稿                 | `state/market-drafts.json`，≤100 条草稿/200 listing/500 版本              | src/agent-host/marketplace/publish-drafts.ts:21-24       |
| OAuth sign-in            | main 加密保存；≤1000 条、每条 ≤64 KiB                                     | src/agent-host/marketplace/oauth.ts:84-98                |
