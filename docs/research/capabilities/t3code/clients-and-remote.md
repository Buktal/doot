# T3Code 客户端工作台、连接与远端访问

T3Code 以「一台 server（environment）为唯一执行面、多端客户端经鉴权 RPC 连入」为核心形态：Web、桌面（Electron）、移动（Expo）三端共享 `packages/client-runtime` 的连接驱动与领域状态，经 WS RPC 控制同一组 thread；直连、LAN、Tailscale、SSH 与托管的 T3 Connect 只是到达该 server 的不同通道，不引入第二种执行模型（docs/internals/remote.md:3-6）。本文覆盖客户端形态、连接与鉴权、composer 上下文与发送路由（含多机负载均衡）、终端与进程、工作台功能面（预览/语音/SnapShot/访客/triage）、relay、SSH/Tailscale、peer 委派、`t3` CLI、桌面分发与 server 单实例所有权。源码基线 commit `6ef2c05410b43a06eea6493a0dc66c1c92f5592f`（2026-11-17），所有行号以该基线为准。对外 MCP 服务归 `mcp-tool-surface.md`。

## 三端客户端与共享 client-runtime

- 三端形态：`apps/web`（React 19 + Vite）、`apps/desktop`（Electron 主进程 + 预载脚本，打包内嵌 server）、`apps/mobile`（Expo / React Native）。桌面壳另有 WSL 后端三模块 `apps/desktop/src/wsl/`（`DesktopWslBackend/DesktopWslEnvironment/DesktopWslServerTree`，apps/desktop/src/main.ts:79-81）与 Linux 桌面集成。
- `packages/client-runtime/src/` 按职责分层：`connection/`（supervisor、driver、registry、routes、catalog）、`rpc/`（session、client、protocol）、`state/`（shell、threads、terminal 等 160+ 个领域状态模块）、`operations/`、`authorization/`、`voice-input/`、`relay/`、`environment/`。
- 每个环境一个连接持有者：传输重试只归 supervisor 所有，避免多个视图竞争重连（docs/internals/connection-runtime.md:3-7）；平台层只提供存储、凭据、网络信号与生命周期事件。
- 桌面额外挂一个 keep-alive 消费者：对每个启用环境中「starting/running」的 thread 挂载常驻订阅，打开运行中 thread 无需重放；Web 与移动不保持 thread 常驻（apps/web/src/state/threads.ts:93-101，docs/internals/connection-runtime.md:144-151）。
- 移动端读取 steady shell：列表行在连接快照到达、同步完成或断开前保持展示，避免冷启动逐行跳动（packages/client-runtime/src/state/steadyShells.ts，docs/internals/connection-runtime.md:88-107）；后台活动由 `apps/mobile/src/connection/background-activity.ts` 管理。
- Shell 快照可按能力裁剪：server 通告 `shellThreadFamilies` 时略去空闲 subagent 子线程；通告 `shellOlderSettled` 时只保留最新 25 条已结算顶层 thread，其余按需分页加载（packages/contracts/src/environment.ts:207-208，packages/client-runtime/src/state/olderSettledThreads.ts:26）。

## 连接路由与重试策略

- 路由类型六类外加 SSH：`relay | loopback | lan | tailnet | vpn | public | ssh`，按 base URL 主机名分类（loopback/tailnet 网段/共享地址段/私网/公网），`network: "tailscale"` 标记可将裸 100.64/10 地址判为 tailnet（packages/client-runtime/src/connection/routes.ts:17-25,84-112，catalog.ts:31）。
- 保存的环境是有序路由表：catalog entry 含 `target + profile + alternateRoutes`，连接目标四类 `Primary/Relay/Bearer/Ssh`（packages/client-runtime/src/connection/catalog.ts:7-13,51-65）。
- Driver 按「先探测后连接」走路由：多路由并发探测（单路由跳过），探测超时 2.5 s、直连路由共享 500 ms 抢跑（relay 不必等已离开的 LAN 满超时）；连接失败换下一条，仅「不兼容 server」终止遍历；连接成功后 supervisor 持续预检更早的路由，可用即替换会话（packages/client-runtime/src/connection/driver.ts:59-63,81-100，docs/internals/remote.md:32-45）。
- 重试退避：基数 1 s、上限 300 s（5 分钟）抖动指数退避，连续在线 30 s 才重置；离线与鉴权失败等待唤醒不耗尝试；会话丢失 250 ms 即重试；设备审批等待期以 4 s 固定节奏重试、10 分钟请求寿命内最多 150 次快试（packages/client-runtime/src/connection/supervisor.ts:44-50,71）。
- 建连与探活上界：建连总超时 15 s、初始配置同步 75 s、探针 15 s（LAN/环回与移动长挂起后 3 s）、长挂起恢复探针 1.5 s；静默 socket 500 ms 后改用新请求对照，每秒复查；非 LAN 静默判定 2.5 s（supervisor.ts:53-70）。
- 更优路由冷却与静默路由退避：更好的路由「应答但连不上」冷却 5 min；持续失败的路由检查间隔逐次倍增，上限 30 min，网络变化即复位（supervisor.ts:72-79）。
- 学习路由（learned routes）：连接中的 server 上报其 LAN/tailnet 地址，客户端存为学习路由并沿用学习时所用凭据（T3 Connect access token 或配对 bearer）；HTTPS 配对的 token 永不学习明文 HTTP 地址；server 不再上报的地址被淘汰，用户手存路由不动；学习路由仍须先通过「本环境应答」验证（docs/internals/remote.md:47-56）。
- 主机保持判定：仅 HTTPS 与 loopback 路由认定「地址必达同一台机器」，其余明文地址网络变化后可能换主机，不作长期信任（packages/client-runtime/src/connection/routes.ts:116-119）。
- Headless 后台服务：无 host 配置时监听全部 IPv4 接口，但只接受直连对端两端地址均为 loopback/私网/tailnet 的连接，VPS 公网地址（含 NAT 到私网网卡的云 VM）保持关闭（docs/internals/remote.md:59-65）。
- Registry 按环境划界：非自愿断开保留注册与缓存；显式移除关闭 scope 并清空凭据、投影与平台态（草稿等）；云账号变更只影响 relay 注册，不清直连配对环境（packages/client-runtime/src/connection/registry.ts:61-90，docs/internals/connection-runtime.md:37-41）。
- PR 路由信任覆盖整个路由表：增改路由即撤销信任，重排不撤销（docs/internals/remote.md:67-68）。

## WS RPC 契约与连接生命周期

- 契约唯一事实源 `packages/contracts/src/rpc.ts`：`WS_METHODS` 常量表（rpc.ts:441 起）枚举约 200 个方法（projects/filesystem/provider auth/install/vcs/git/review/terminal/preview/terminal 等），编排域单独由 `ORCHESTRATION_V2_WS_METHODS`（rpc.ts:251）给出；客户端按能力通告选用（`CLIENT_CAPABILITIES_QUERY_PARAM`）。
- 编排协议版本 `ORCHESTRATION_PROTOCOL_VERSION = 2`（packages/contracts/src/environment.ts:13）：不兼容客户端在 WS 升级前收到 426 `orchestration_protocol_incompatible`（apps/server/src/ws.ts:3615-3624）。
- 升级即鉴权：upgrade 请求经 `authenticateWebSocketUpgrade(request, "rpc")`（apps/server/src/ws.ts:3628），凭据可来自 `wsTicket` 查询参数或浏览器 cookie（apps/server/src/auth/EnvironmentAuth.ts:651-655）。
- 会话生命周期由三个钩子框定：`markConnected` → 与 `awaitInvalidation` 竞速 → `markDisconnected`（apps/server/src/ws.ts:3737-3751）。server 在会话吊销或过期时关 socket；T3 Connect access token 有效期 1 小时，driver 在最后 1 分钟内对在线 socket 换发新 token，server 经 `SessionStore.awaitInvalidation` 将 socket 迁移到同 DPoP key/subject/scopes 的新会话；换发失败则到期关闭并由 supervisor 重连（docs/internals/connection-runtime.md:50-57）。
- 心跳与就绪：PING 超时 15 s（packages/client-runtime/src/rpc/protocol.ts:12），socket 打开超时 15 s（rpc/session.ts:52）；RPC 会话须等到初始 server config 才算 ready，shell 与 thread 数据另有各自同步态，传输健康与数据新鲜度分离（docs/internals/connection-runtime.md:64-86）。
- 大帧拆分：带 `frameParts` 查询参数的升级把大 socket 帧按 48 KiB 分片（packages/shared/src/socketFrameParts.ts:6,22,45）。
- 输出窗口：server 侧 `withOutputWindow` 对订阅流做窗口化——终端流按字节（64 KiB 未决窗口，apps/server/src/terminal/OutputProtocol.ts:17-25），其余流按条数，防止慢客户端拖垮广播（apps/server/src/ws.ts:3651）。
- 每条 RPC 声明所需 scope，`RpcScopeAuthorization` 中间件在任何 handler 前校验（apps/server/src/auth/RpcAuthorization.ts:312，docs/internals/environment-auth.md:90-92）；持久订阅跟随替换后的会话，传输失败等待 supervisor、域内失败可在同一健康会话上重订阅；重连不自动重放 mutation（docs/internals/connection-runtime.md:158-163）。
- 客户端元数据上界：appVersion/browser ≤64 字符、设备型号 ≤80 字符（apps/server/src/ws.ts:789-791）。

## 环境鉴权：会话、DPoP、配对与设备审批

- 环境自己签发会话并强制其能力；云身份与 relay 凭据属另一信任边界，relay token 永远不是环境登录（docs/internals/environment-auth.md:1-6）。
- EnvironmentAuth 服务面（apps/server/src/auth/EnvironmentAuth.ts:590-639）：`authenticateHttpRequest`、`authenticateWebSocketUpgrade`、`issueWebSocketTicket`、`issueStartupPairingUrl`、`authenticateMcpClient`、`issueMcpClientSession`、`consumeMcpApprovalCode`、`issueConnectCredential`（EnvironmentAuth.ts:1197）。
- 凭据三种适配同一 scoped session 模型：浏览器 cookie、bearer token、DPoP token（Authorization 前缀 `Bearer `/`DPoP `，EnvironmentAuth.ts:649-650）；无效 DPoP proof 必须失败，不回退 bearer（docs/internals/environment-auth.md:25-28）。
- 配对（pairing）委派 scope 集：bootstrap 凭据交换只可收窄不可扩权；默认授权含 access 与 relay 管理权（`terminal:operate` 即 server 用户 shell、`orchestration:operate` 可启动全权限 agent，故默认不收管理权不构成边界）；再建配对链需 `access:write` 加全部被委派 scope；配对链接的读取模型只含元数据，原始凭据仅创建响应返回一次；配对链接 30 天过期（docs/internals/environment-auth.md:9-23，EnvironmentAuth.ts:931）。
- WS ticket：bearer/DPoP 客户端经已鉴权 HTTP 换取短生命周期 ticket，避免长效 token 进入 socket URL；ticket 区分 `rpc` 与 media（device hub、preview stream，`<img>`/`EventSource`/多 socket 共用一张）；DPoP 客户端的 rpc ticket 绑定其 proof key，升级时在 `dpop` 查询参数携带新 proof（WS 无法设 header），jti 照常一次性消费；旧客户端铸造的不绑定 ticket 仍可开两类路由（docs/internals/environment-auth.md:79-89，EnvironmentAuth.ts:604-607）。
- DPoP 校验（apps/server/src/auth/dpop.ts:52-79）：验 method/URL/时间窗/access token hash/签名，`jti` 经 ServerSecretStore 以 `dpop-proof-` 前缀落库防重放（dpop.ts:20）；失败原因归一为 `time_window/key_mismatch/request_mismatch/token_mismatch/invalid_proof/replay`（dpop.ts:13-27），入口 `checkRequestDpopProof`（dpop.ts:57-79）。
- 设备审批（T3 Connect）：`requireConnectDeviceApproval` 开启后环境信任的是 T3 Connect 设备 key（DPoP thumbprint）而非 relay；未信任 key 的 mint 仍成功但凭证不可消费，直到持 `access:write` 者按 thumbprint 派生码批准；审批按 key 永久有效，吊销绑定会话即吊销 key、其全部会话与未消费凭证（docs/internals/t3-connect.md:67-83，EnvironmentAuth.ts:1197-1205）。
- 会话 TTL 与主体命名：MCP 客户端会话 30 天（EnvironmentAuth.ts:86）；mint 凭据 TTL 1 小时（EnvironmentAuth.ts:1076）；主体有 `cli-issued-session`（默认）、`administrative-bootstrap`、`cloud-connect`、`mcp-client`、`desktop-bootstrap`（EnvironmentAuth.ts:59-62，ws.ts:3640）；guest token 永不入 `SessionStore`（docs/internals/environment-auth.md:36-39）。
- 可复用开发凭据：`T3CODE_DEV_AUTH_TOKEN` 仅开发 server 接受，按值散列在环境自己的库中播种，授予管理权，cookie 30 天；被拒的正常凭据永不回退到开发凭据（docs/internals/environment-auth.md:114-131，apps/server/src/auth/ReusableDevAuth.ts:12）。
- 桌面重启凭据替换：桌面忘掉上次的本地 bearer token，可复用 bootstrap 授权按「同 subject+method」替换旧会话，吊销与插入同库事务，失败保留旧凭据可用；配对与浏览器会话不走该替换规则（docs/internals/environment-auth.md:107-112）。

## composer 上下文记录与引用

- 两个链接概念：**context record** 是载荷，存于 `message.context.records` 按 `contextId` 键入，永不携带字节（图像/文件 record 按 id 绑定既有 `ChatAttachment`）；**context reference** 是正文中的 canonical Markdown 链接，只携带 kind 与 `contextId`，一次出现一条（docs/internals/composer-context-references.md:13-18）。
- v1 record 种类 11 个：`image/file/terminal/element/preview-annotation/review-comment/mention/skill/thread/environment/response`（packages/contracts/src/composerContext.ts:102-239）；判别联合开放——未知 kind 解码为保留 payload 的 `UnknownContextRecord`，整体再经 `ForwardCompatibleArray` 使单条坏 record 只丢自身不毁消息（composerContext.ts:292,329）。
- canonical 引用语法 `[label](t3-context://v1/<kind>/<contextId>)`，仅接受 `t3-context:` scheme、`v1` host 与受限 kind/id 段；解析失败的链接按普通文本处理（packages/shared/src/composerContextReferences.ts:16,162）。
- provider 投影 `projectComposerContextForProvider`（composerContextReferences.ts:394）：每条引用就位替换为 `[Image: shot.png; ref=ctx_1]` 式标记，文末输出一个 `<t3_context version="1">` 信封，按首引用顺序收录被引用 record；捕获文本中的 `<` 被转义防止伪造 record；从未被引用的 record 不输出。server 在 turn start 投影，持久化消息保持 canonical 链接可读（docs/internals/composer-context-references.md:58-72,123-129）。
- 身份命名空间分离：`ComposerContextId`（载荷持久身份）、`ComposerContextReferenceId`（`ref_` 前缀，编辑器局部的出现位）、`ChatAttachmentId`（server 侧附件资源，绑定可被上传归一化重写而不必改引用）（docs/internals/composer-context-references.md:29-41）。
- 剪贴板：复制写出 canonical Markdown 与结构化片段（`web application/x-t3-context-fragment+json`，含 records 无字节）；粘贴时先解码片段，跨线程/环境粘贴经源环境 asset URL 重取字节，无 server 端克隆，源不可达则 chip 保持 unresolved（docs/internals/composer-context-references.md:171-192）。
- 持久化：records 存 `projection_thread_messages.context_json`，重启后 chip 保持可解析；prompt stash 携带 records 并经同一导入路径回填（docs/internals/composer-context-references.md:194-205）。

## composer 发送路由与多机负载均衡

- 客户端设置 `loadBalancingEnabled`（默认关）与 `loadBalancingWeights`（environmentId → 0-100 整数权重，缺省 50）控制发送侧路由：开启后自动环境的新草稿不再固定落单机，而是在候选机器间按权重与实时资源选取（packages/contracts/src/settings.ts:415-416,337-341）。
- 候选集为承载当前项目且已连接的环境，逐台过滤：权重 > 0、composer 引用的全部 thread 上下文在该机可读、所选 provider 已安装/启用/已认证/可用且实例与当前选择匹配（apps/web/src/components/chat/useDraftEnvironmentRouting.ts:111-141）。
- 打分逻辑在 client-runtime 共享模块：逐台取 `serverGetHostResources` 快照（新鲜窗 15 秒，用客户端接收时刻避免跨机时钟比较），剔除 cpuUtilization ≥ 0.95、可用内存占比 ≤ 5%、快照过期或来自未来的机器，score = weight × cpuCount × (1 − cpuUtilization) × 可用内存占比，取最高分（packages/client-runtime/src/load-balancing.ts:6-40；apps/web/src/hooks/useLoadBalancedEnvironment.ts:11-40）。仅未解析的自动草稿挂载该 hook，空闲客户端不轮询资源（useLoadBalancedEnvironment.ts:53-70）。
- 选中环境写入草稿的 `loadBalancedEnvironmentId`；发送前以 5 秒超时强制刷新各候选快照，并复核草稿、权重、候选集未变，变了则丢弃本次选择重选（useDraftEnvironmentRouting.ts:150-219）。无法自动选出时，发送给出「Checking machine resources」（仍在检查）或「Choose a machine to continue」警告——后者描述区分「没有机器能读全部附带线程」与「没有合格机器有可用资源」（apps/web/src/components/chat/composerSend.logic.ts:38-58）。

## assistant 引用、skills 菜单与 prompt links

- assistant citations：助手消息中的引用是正文里的 `[Assistant quote](t3-citation://v1/<environmentId>/<threadId>/<messageId>?text&start&end&prefix&suffix[&comment])` 链接，随消息文本携带；契约限 id ≤ 4,096 字符、引文 8,000、前后缀上下文各 32、UTF-16 偏移（packages/contracts/src/assistantCitations.ts:5-30；packages/shared/src/assistantCitations.ts:11-58,197-200）。回复某条较早回复时产生 `response` context record，只携带身份与开头引文，agent 按 itemId 经 `t3_thread_read` 取回全文——回复成本不随原回复长度增长（packages/contracts/src/composerContext.ts:236-259；packages/shared/src/composerContextReferences.ts:353-368）。发给 provider 前，共享 formatter 把链接替换为 `[assistant-quote-N]` 标记并在文末追加 `<assistant_citations>` JSON 信封（注明引文是参考材料而非指令），无引用的文本原样返回；Markdown 渲染管线按 `t3-citation` scheme 识别（packages/shared/src/assistantCitations.ts:148-171；packages/shared/src/composerContextReferences.ts:398-410；packages/shared/src/markdownPipeline.ts:235）。
- skills 侧边链：provider skills 经 `showSkillsInSlashMenu`（默认开）进入 slash 菜单，条目 `/skill:<name>` 与内置及 provider 斜杠命令并列；仅列 enabled 且 userInvocable 的 skill、按名去重，并与同名斜杠命令互斥（packages/contracts/src/settings.ts:528；apps/web/src/components/chat/useComposerMenuItems.ts:280-310；packages/client-runtime/src/providerSkills.ts:42-61）。skill 也是 v1 context record 的一个 kind（name 上限 255 字符，packages/contracts/src/composerContext.ts:205-210）；线程搜索文本把内联 skill 提及归一为 skill 显示名（packages/shared/src/threadFindText.ts:118,200-208）。
- prompt links：指向 app.t3.codes 的 prompt 深链由客户端解析落点——按 repository identity（github.com/git.cafe 双主机同名归一）匹配最近使用的项目、按 PR 键匹配最新关联线程（排除 side chat），打开为草稿或线程（packages/client-runtime/src/promptLinks.ts:15-52；docs/user/default-browser.md:14-15）。

## 终端与进程启动

- 所有权：environment server 拥有 PTY、会话寿命与保留输出，所有客户端（含桌面 renderer）一律经环境连接附加，客户端可重连或共享在跑会话；renderer 选择留在客户端本地（docs/internals/terminal-runtime.md:3-6）。
- TerminalManager 面向 WS：`open/attachStream/attachOutputStream/observeStream/write/resize/clear/close/closeOnSettle/closeIdle`（apps/server/src/terminal/Manager.ts:177-240），对应 `terminal.open/attach/observe/write/resize/clear/close` 方法（packages/contracts/src/rpc.ts:503-509）。
- 保留上界：server 端每终端 5,000 行 / 8 MiB UTF-8，超限淘汰最旧输出且不劈开 Unicode 码点，live 输出不受截断（Manager.ts:99-100，docs/internals/terminal-runtime.md:18-21）；客户端缓冲独立 512 KiB（`DEFAULT_MAX_TERMINAL_BUFFER_BYTES = 512 * 1024`，packages/contracts/src/terminal.ts:6），客户端分块上限 1,024 块、单块 16 KiB（packages/client-runtime/src/state/terminalOutput.ts:57-59）。
- 增量输出：PTY 回调追加 chunk，live 事件只携带新 chunk；快照与合并持久化是物化边界；clear/restart/close 先排空写再完成生命周期（docs/internals/terminal-runtime.md:8-16）。恢复只读有界尾部并跳过不完整 UTF-8 前缀；历史查询/应答流量从保留历史剥离，Web renderer 重放期脱开 PTY writer，防止历史设备查询在提示符处引发垃圾应答（docs/internals/terminal-runtime.md:25-44）。
- Renderer：Android 与 Web 共用 `libghostty-vt` C ABI（Web 每标签页一个 WASM 实例），上游 pin 在 `native/libghostty-vt/VERSION`，React 不进终端帧（docs/internals/terminal-runtime.md:32-38）。
- 进程启动服务（apps/server/src/process/）：`NonBlockingSpawner`（非阻塞子进程拉起）、`SpawnWorker`、`WindowsVerbatimSpawn`（detached + `windowsVerbatimArguments: true`，启动即 unref 并以 spawn 事件判成，apps/server/src/process/windowsVerbatimSpawn.ts:10-42）、`externalLauncher`（外部编辑器/工具）、`providerProcesses`、`agentScope`（agent 作用域进程组）、`windowsTcpListeners`。

## 预览浏览器与 HTML 渲染

- PreviewManager（apps/server/src/preview/Manager.ts:32-129）：`open` 返回会话快照，另有 `reportStatus/markHeadless/announce/requestReveal/resize/adjust/close`，会话按 thread+tab 键入；WS 方法含 `previewStopLocalServer`（packages/contracts/src/rpc.ts:511-519）。
- 无头浏览器：自动下载 pin 定版本的 chrome-headless-shell（chrome-for-testing，带逐平台大小与哈希校验，apps/server/src/preview/PreviewBrowser.ts:24-100），root 下拒绝沙箱视为沙箱失败处理（preview/PreviewBrowserHost.ts:96）；桌面自有浏览器经 CDP WebSocket 通道桥接（Playwright transport 走 bootstrap fds 的秘密环回端点，单 Playwright 连接，preview/DesktopBrowserChannel.ts:1-2,187）。
- 端口扫描发现本地 dev server（preview/PortScanner.ts，`PROC_FD_WALK_LIMIT = 50_000` 上界，PortScanner.ts:93）。
- HTML 渲染（apps/server/src/htmlRender/HtmlRender.ts）：headless Chrome 将 HTML 文件/字符串渲染为 thread 内图像；页面上界 25 MiB、内联本地图单文件 10 MiB（HtmlRender.ts:43-44）；拒绝视口高度单位以防自增长死循环（HtmlRender.ts:100）；另有 `headlessChrome.ts` 与 `publicProxy.ts`（公开代理通道）。
- 同域能力由 MCP preview 工具复用（自动化 broker），细节归 `mcp-tool-surface.md`。
- 浏览器 cookie 导入（登录态迁移）支持十源：Chrome、Edge、Brave、Vivaldi、Opera、Arc、Helium、Firefox、Zen、Safari，逐 profile 列举并可带 cookie 数；不可用原因含 notInstalled、macOS keychain 待批准/条目缺失、需要完全磁盘访问（Full Disk Access）、browserRunning、unsupportedPlatform，失败原因再补 keychainUnavailable、unknownSource/unknownSourceProfile、sessionUnavailable、profileNotSaved、profileLimitReached、readFailed（packages/contracts/src/browserImport.ts:5-50）。
- 导入受托管策略 `limits.browserCookieImport` 开关约束，并出现在客户端可见的策略摘要 limits 里（packages/contracts/src/managedPolicy.ts:83,97）。
- macOS 上桌面 app 可注册为系统默认浏览器：其它应用打开的 http/https 链接由 DesktopWebLinks 排队，renderer 就绪后经专用 IPC 通道投递到当前线程的浏览器面板（无线程则开无项目新线程并最大化面板）；连接项目的 PR 链接可改开 PR 视图；renderer 主框架导航离开即停止接收（docs/user/default-browser.md:3-16；apps/desktop/src/app/DesktopWebLinks.ts:10-15,27-86）。

## 语音输入

- 共享控制器在 `packages/client-runtime/src/voice-input/controller.ts`：转写只编辑 composer 草稿、绝不提交 agent turn；准备期绑定 transcriber 与 locale，插入前校验草稿归属与版本，防止迟到转写覆盖已编辑草稿（docs/internals/voice-input.md:3-13）。
- 授权面：移动端默认端上转写无需授权；环境与云端转写共用录音器、只上传成品录音；授权存设备绑定安全存储并在上传前复查；Web 授权独立于偏好快照防复活，且永不静默改道 fallback；传输拒绝重定向（docs/internals/voice-input.md:7-36）。
- server 端本地转写（apps/server/src/speech/）：模型目录 catalog.json 提供 Whisper GGUF 系列（small/medium/Large-v3-Turbo 等，catalog.json:176-180,1145-1149,1347-1349），Silero VAD 断句（SpeechService.ts:38），原生 GPU 设备列举与模型加载（speech/native.ts）；16 kHz PCM，最长 5 分钟（SpeechService.ts:45-49），一次一个原生请求（SpeechService.ts:200）。
- 云端转写（speech/CloudSpeech.ts）：仅 `openai`（`gpt-transcribe`）与 `xai` 两 provider，凭据经 SecretResolver 供给（CloudSpeech.ts:31,70）；WS 入口 `environment.voice.transcribe` 与 `transcribeCloud`（speech/http.ts:108-218）。
- 后处理：口头填充词删除与自定义词纠错（SpeechService.ts:26-27）；「清理转写」需独立默认关闭的授权，只发文本到草稿所属环境的文本生成模型（docs/internals/voice-input.md:39-41）。
- 听写语言与翻译：`speechLanguage`（默认 auto）选择口述语言，`speechTranslateToEnglish`（默认关）把非英语口述整句翻译为英文后插入草稿（packages/contracts/src/settings.ts:571-573）。

## SnapShot、访客链接与 triage

- SnapShot（apps/desktop/src/snapShot/DesktopSnapShot.ts:189-194）：桌面截图服务，`initialize/configure/requestPermissions`，操作分 `capture` 与 `setup-required` 两类错误（DesktopSnapShot.ts:135-186）；macOS 窗口捕获与 Windows 区域捕获各有原生实现（DesktopSnapShot.ts:47,72）；Linux Wayland 每次捕获只选一个后端（Hyprland helper、Niri IPC、KDE helper、Screenshot portal、GNOME 扩展、Electron picker），失败不回退（docs/internals/linux-snap-shot.md:3-6）；全局 Shift 快捷键由独立 worker 进程承载（snapShot/GlobalShiftShortcutWorker.ts），各合成器分别做快捷键冲突检查（snapShot/CaptureShortcutConfig.ts:114-202）。
- 访客链接（apps/server/src/guest/GuestShareService.ts）：单线程只读加提议消息；token 是 share id 在 server key 下的截断 HMAC（128 位签名保持链接短小，GuestShareService.ts:233-251），邀请为 `<shareId>.<signature>`、会话 token 为签名 claims；库中不存任何秘密，thread 投影中的 share 被替换/关闭/归档即吊销全部 token（GuestShareService.ts:240-248，docs/internals/environment-auth.md:30-40）。
- 访客路由挂 `/api/guest` 前缀（packages/contracts/src/guestShare.ts:119），服务面覆盖 redeem/check/submit/stream/render/item/history/commandOutput/attachment/media（GuestShareService.ts:142-198）；请求体上界 64 KiB JSON（guest/http.ts:128）与访客消息附件数量/字节上限（guest/http.ts:10-11）；访客路由要求 T3 Connect 仍在服务链接主机名（docs/internals/environment-auth.md:39-40）。
- triage（apps/server/src/triage/TriageService.ts:19-40）：应用内 triage 会话与 `t3 triage` 写同样的会话文件并附源码克隆（pingdotgg/t3code）；git 环境禁 tty/askpass 防凭据提示挂起（TriageService.ts:21-27）；客户端元数据（label/版本/OS/浏览器/hosted 部署）进入 triage prompt。

## T3 Connect relay

- 云身份用 Clerk；relay 管理环境链接、到达凭证与托管隧道分配；bootstrap 之后应用流量直连环境隧道主机名，relay Worker 不代理 HTTP/WS 会话，唯一例外是自动化 webhook 转发 `/v1/hooks/:endpointKey/:hookId/:token`，`endpointKey` 是托管隧道名的 16 位十六进制散列后缀（docs/internals/t3-connect.md:3-12，infra/relay/src/hooks/HookForwarder.ts）。
- 离线 webhook 暂存（可选 `hold_webhooks_while_offline`）：每托管链接一个 Durable Object（SQLite），请求体上限 1 MiB、保存 24 小时、按 hook 内最旧优先回放、busy 跳过；每条转发携带 `x-t3-relay-delivery-id` 保证至少一次且实际单次（docs/internals/t3-connect.md:14-39，HookInboxObject.ts）。
- relay 是受信 broker：已认证云用户仍须有活跃环境链接；relay 请求环境 mint 一枚绑定客户端 DPoP key 的一次性 bootstrap 凭据，客户端与环境直接交换出环境会话，relay 永远拿不到该会话 token；双方互验签名的 proof/响应并绑定 nonce；mint 签名权在 relay，属显式信任假设（docs/internals/t3-connect.md:44-65；环境侧 apps/server/src/cloud/CloudLink.ts:414-468 的 `linkProof/linkState/unlink/mintCredential`，relay 侧 infra/relay/src/environments/EnvironmentConnector.ts）。
- 链接长于连接器进程：CLI 授权、期望暴露与在跑连接器寿命分离，启动对账意图；托管分配按用户/环境对持有，正常关机释放隧道但保留主机名预留，仅「客户端安装的链接」与「更新交接」两类关机保留隧道；释放与 unlink 先取分配 generation 锁再删外部资源（docs/internals/t3-connect.md:92-117）。
- 空闲隧道回收：`RELAY_TUNNEL_CLEANUP_MODE` 默认 off（部署期读取）；候选为同阶段 down 超 5 分钟或从未连接超 1 小时的隧道，且只删已注册恢复的；每次清扫至多 10 次列表请求、100 次删除、2 分钟期限、限速即停（docs/internals/t3-connect.md:119-140，infra/relay/src/environments/ManagedEndpointReaper.ts）。
- 恢复注册与替换：host 启动以环境 key 短签名上报隧道 ID 与环回 origin；连接器退出或 cloudflared 反复被拒时向 relay 要替换隧道，至少间隔 2 分钟，同分配重供，主机名与 DNS 存续；分配每次变更加 `generation`（docs/internals/t3-connect.md:142-158）。
- 隧道数上界与升格：默认每账号隧道上限，T3 Chat 付费计划经 `T3CHAT_LINK_SECRET` 链接后升格；已达上限的既有环境重启不重问，降级或 T3 Chat 故障只挡新环境（docs/internals/t3-connect.md:160-173，ManagedTunnelLimits.ts）。
- cloudflared 由 `CLOUDFLARED_VERSION` pin（packages/shared/src/relayClient.ts）；按 pin 升级走「旧连接器继续服务→后台装新→新连接器注册后才停旧」，PATH 上的用户自装 cloudflared 永不替换（docs/internals/t3-connect.md:175-198）。
- 环境侧云栈（apps/server/src/cloud/）：`CloudLink`（链接状态机）、`CliTokenManager`、`ManagedEndpointRuntime`、`ConnectReachability`、`bootService`、`serviceLauncher*`、`npmRelease`；apps/server/src/relay/ 有 `AgentAwarenessRelay`（agent 活动发布）与 `HeldHooksWaker`（隧道重连即催收暂存 webhook）。
- 移动通知经 relay：agent 活动发布 + APNs/FCM 客户端与投递队列（infra/relay/src/agentActivity/ApnsClient.ts、FcmClient.ts）；后台推送必须经 T3 Connect，直连/Tailscale 不产生推送（docs/user/mobile-notifications.md:15）；iOS Live Activity、Android 16 Live Update 与主屏 Agent Activity widget 由移动端 widgets 承载（apps/mobile/src/widgets/AgentActivity.tsx、SubscriptionUsage.tsx）。
- 移动遥测：relay 收移动端 OTLP 崩溃日志（infra/relay/src/mobileTelemetry/otlpLogs.ts:174）。
- relay OAuth 面：hosted 客户端用 session-template JWT、CLI 用 PKCE 公共客户端 OAuth token，两者同一 Clerk application；loopback CLI 授权从 hosted `/connect` 页起步以保住 sign-in 中的 authorize 参数；SSH/headless 场景走 Clerk device authorization grant（docs/internals/t3-connect.md:200-218）。

## SSH 与 Tailscale 连接方式

- SSH 可启动远端 server 也可只转发端口；生命周期归桌面主进程（能 spawn SSH 并处理认证交互），renderer 经共享连接运行时使用转发端点；清理只在「本 launcher 拥有」时停远端 server，发现已在跑的必须存活；重连先恢复转发再开应用传输（docs/internals/remote.md:168-174）。
- 远端启动（packages/ssh/src/tunnel.ts）：`launchOrReuseRemoteServer` 返回远端端口与 `serverKind: "external" | "managed" | null`（tunnel.ts:1157-1232）；launcher ID 仅接受 32 位十六进制并插入远端 shell 命令（tunnel.ts:1184-1187）；远端 runner 脚本探测 Volta/FNM/NVM 并补 PATH（tunnel.ts:405-455）；按远端 shell 选择 login-shell exec 包装（tunnel.ts:1195-1201）；`issueRemotePairingToken` 在远端签发配对凭证（tunnel.ts:1232）。
- Tailscale 包（packages/tailscale/src/tailscale.ts）：包装 `tailscale status/serve/debug`，Serve 默认端口 443（tailscale.ts:13），命令超时按 Windows 实测 1.8-2.6 s 上界设定（tailscale.ts:15-16）；Tailscale 只提供普通配对端点，不需要独立环境类型，认证仍是环境的责任（docs/internals/remote.md:162-166）。

## peer 环境与远程委派

- peer link 让一个环境的 agent 在另一个环境工作：linking 环境以外部 MCP 客户端身份带配对码登录目标 `/mcp`，token 存自己 secret store；目标环境只是多了一个 OAuth client，可在 Sharing & access 撤销；linking 侧 unlink 只忘 token（docs/internals/remote.md:72-77）。
- 双侧由 `linkedEnvironmentsEnabled` beta 门控（默认 false，packages/contracts/src/settings.ts:1484；apps/server/src/peer/PeerLinks.ts:232）：linking 侧关闭则 `PeerLinks.link`、链接请求与 `PeerForwarding.call/links` 拒绝，但 `readThread/waitForThread/interruptThread` 不拦，已在跑的远端任务仍可完成与取消；接收侧关闭则链接注册拒绝、链接会话 403 并按可重试上报（docs/internals/remote.md:79-85）。
- 转发机制：参数带 `OrchestratorMcpEnvironmentTarget`（`environmentId`）的工具经 `McpToolAccess.toLayer` 发往目标环境，调用方准入在发送前检查；每次转发携带 `T3-Mode-Limit`，接收侧只能收窄不能放宽（plan-mode agent 无法经全权链接启动全权工作）；一条链接上所有调用方共享同一会话，幂等键离境前以调用方命名空间做 SHA-256 混合（docs/internals/remote.md:87-108；apps/server/src/peer/PeerForwarding.ts:122-123）。
- 转发等待分片：远端等待单次至多 45 s（`MAX_WAIT_TIMEOUT_MS = 45_000`，apps/server/src/mcp/OrchestratorMcpService.ts:144），避开 T3 Connect 边缘约 100 s 的空闲请求丢弃（docs/internals/remote.md:109-111）。
- linkOrigin 围栏：接收侧以 `t3code-peer-link` software id 标记会话并签入会话；链接启动的 thread、subagent、fork 均携带不可变 `linkOrigin`（含配对时的访问级别）；低于 full access 配对的链接其产物被围栏——只能改同源 thread，不能改 projects/设置/定时任务、不能用接收环境自己的链接、项目 setup 脚本被跳过；full access 链接不围栏（围栏只挡 T3 自己的工具）；读不设栏，客户端自己的 `thread.create` 永远带不上 `linkOrigin`（docs/internals/remote.md:113-146；apps/server/src/mcp/linkOrigin.ts:12-55）。
- 地址信任：descriptor 的 environment id 只过滤地址不证明身份；token 只发给「报告该 id」的地址且永不发给 loopback；agent 提供的地址单独记录，仅当客户端在该地址恰好只达一台机器时才命名它；未过期链接不会因裸地址迁移（docs/internals/remote.md:97-105）。
- 远程委派（apps/server/src/peer/RemoteDelegation.ts）：`delegate` 把任务的子 thread 落在链接环境，父环境只记 `remoteChild` 不建本地子 thread；follower 在远端等待并以 `delegated_task.remote.complete` 完成任务（复用本地 finalize 的父半段）；每次等待上限 10 分钟（`FOLLOW_WAIT_MS`，RemoteDelegation.ts:54）、远端运行 `runLimit: 50`（RemoteDelegation.ts:628）；启动时重新跟踪全部未决远端任务，重启恢复因此不把它们当废弃 provider 工作（docs/internals/remote.md:133-140，RemoteDelegation.ts:85-136）。

## t3 CLI 命令面

- 包名与 bin：`apps/server` 发布 npm 包，bin 为 `t3`（apps/server/package.json:10-12）；npm launcher 与安装脚本共享 `<T3 home>/runtime/versions/<version>/t3` 布局（apps/server/src/cli/install.ts:33-46）。
- 顶层命令树（apps/server/src/binCli.ts:71-121）：`start`、`serve`、`app`、`pair`、`auth`、`environment`、`browser`、`project`、`thread`、`up`、`status`、`service`、`update`、`install`、`uninstall`、`theme`、`trace`、`doctor`、`policy`、`triage`、`connect`（编译期云开关 `cloudEnabled` 决定可用性）、`acp-mcp-bridge`、`acp-mcp-call`；隐藏内部命令 `__claude-history`、`__speech-worker`、`__ssh-helper`、`__service-preflight`、`__service-launcher`（binCli.ts:105-111）。
- `auth` 子命令（apps/server/src/cli/auth.ts:91-328）：`pairing create/list/revoke`（配对链接）、`connect-device list/approve/revoke`（T3 Connect 设备审批）、`session issue/list/revoke`（会话铸造与吊销）。
- `connect` 子命令（apps/server/src/cli/connect.ts:637-824）：`login/link/status/publish/unlink/logout`，覆盖云登录、链接环境、查询状态、发布暴露与解绑。
- `up`（apps/server/src/cli/up.ts:458-470）：交互式就绪向导，`--connect/--lan`（及 `--no-*` 反向）选择暴露面，完成后打印本机 setup 与后续步骤。
- `t3 app`（apps/server/src/cli/app.ts:23-56）：经本机控制地址唤起/激活桌面 app，仅限同机，跨 SSH 拒绝；CLI 与 server 的本地响应超时 17 s、响应体上限 64 KiB（app.ts:23-24）。
- `pair`（apps/server/src/cli/pair.ts:531）：非交互环境签发配对凭证；`t3 triage` 与应用内 triage 共享会话文件（apps/server/src/triage/TriageService.ts:24）。

## 桌面分发与更新

- 打包目标（scripts/build-desktop-artifact.ts:164-174,2840,2912）：macOS dmg（附 zip 供 electron-updater）、Linux AppImage（pin 静态 runtime，免 libfuse2）、Windows NSIS；AUR 另有 `packaging/aur/t3code-bin` 与 `t3code-nightly-bin`。
- `t3code://` 协议（生产）与 `t3code-dev`（开发）从磁盘服务打包客户端，renderer 不由后端 HTTP 服务，API 流量永远走环境自身 URL——这是「桌面可关闭本地环境」的前提（apps/desktop/src/electron/ElectronProtocol.ts:16-17，docs/internals/remote.md:190-192）。
- 更新双轨：桌面壳走 electron-updater（feed URL + 频道，AppImage 重启前关闭继承的描述符防挂留，apps/desktop/src/electron/ElectronUpdater.ts:12-20,176）；内嵌 server 走 WS `serverUpdateServer`/`serverUpdateServerWithProgress`/`serverCommitDesktopUpdate`（packages/contracts/src/rpc.ts:841-854），进程替换属于 launcher 的 update protocol，连接运行时只处理随后的断开（docs/internals/remote.md:176-180）；更新交接期隧道保留以免路由传播延迟（docs/internals/t3-connect.md:106-110）。
- 无本地环境的桌面：设置 `localEnvironmentEnabled=false` 后重启，主进程跳过端口选择、server 暴露与 primary/WSL 后端，renderer 仅连保存的环境（配对/relay/SSH）（apps/desktop/src/settings/DesktopAppSettings.ts，docs/internals/remote.md:182-192）。

## server 单实例所有权与 launcher 监督

- 一个 T3 home（state 目录）至多一个 server：所有权锁是 state 目录下 `server-owner.sqlite` 上的 SQLite `BEGIN EXCLUSIVE` 事务——库本身永不存数据、server 运行期绝不可删除；OS 在进程退出（含 SIGKILL）时释放锁，崩溃的 owner 不会阻塞下次启动。拿不到锁（SQLITE_BUSY）即 `ServerAlreadyRunningError`，以专用退出码退出让监督者停止重启（apps/server/src/serverOwnership.ts:167-201,28-42）。
- 取得所有权时生成 ownerId 写入持久化运行时状态，释放时若是自己的记录则清除（serverOwnership.ts:203-233）。两道共存探测：pre-lock 旧版 owner 要求「进程存活且进程启动时间早于记录时间」的实证才判在跑（防 PID 复用误判，:96-122）；旧版 boot service（launchd plist 或 systemd 用户单元指向同一 home、服务版本早于 0.1.0，或有延期更新待重启）拒绝启动并给出 `t3 update`/`t3 service restart`/重装指引（:44-57,125-166）。空闲 service launcher 只短暂探测锁，锁的 busy_timeout 250 ms 容忍这种探测（:182-184）。
- 运行期监督：每 5 秒 stat 锁文件，发现被删除或替换（dev/ino 变化——关闭另一进程的描述符即释放 SQLite POSIX 锁，故只按路径 stat）即记错误日志「另一 server 可能已共享本 home」（serverOwnership.ts:236-287）。
- desktop launcher 失联监督：内嵌 server 后端启动时捕获父 PID，每 2 秒轮询 ppid，任何父变化（含被 Linux subreaper 收养）即判定 launcher 失联并关停后端——否则孤儿后端会继续握住所有权锁、阻塞替换启动；Windows（保留已退出父进程的 id）与 init 直启（ppid ≤ 1）跳过监督（apps/server/src/launcherWatch.ts:5-32）。

## 发现清单外的内容

写作中发现但按主题边界未展开、可供后续文档取舍：

- `apps/web/src/cloud/` 与 `apps/web/src/browser*`（内置浏览器历史/favicon 状态）属工作台功能细节，本文从简。
- relay 侧 `previewTunnelSweep`（infra/relay/src/previewTunnelSweep.ts）与 preview 隧道清扫未深挖，可能属于预览能力的云端面。
- `apps/server/src/cli/consoleStdin.ts`（`t3 thread send` 类命令的 stdin 管道）与 `home-owned`、`keep-server`、`pick-port` 等子命令细节未逐个展开。
- `packages/client-runtime/src/mcpApps/` 与 `handoff.ts` 等领域模块与本文交叠较浅，未覆盖；`promptLinks.ts` 的深链落点解析已并入上文「assistant 引用、skills 菜单与 prompt links」。
