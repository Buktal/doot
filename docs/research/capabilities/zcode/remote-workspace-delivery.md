# 远程工作区与多端交付

ZCode 的远程能力让桌面窗口连接 SSH / WSL / Docker 远端或已运行的 zcode-server，把 workspace 文件、终端、任务与会话的权威放到远端 daemon，同时用同一套 workspaceKey / remoteSessionId 标识贯穿桌面、手机 Web 远控与会话分享。本文基于源码基线 commit `fec975905a2abd4c07e35c40d51fa097a2258ec9`（2026-11-13，v3.18.2 sync），描述当前事实；架构权威文档为 docs/architecture/r3-source-server-remote-architecture.md（下称 R3 规格）。桌面进程装配见 capabilities/zcode/desktop-host-process.md，通信协议与 V4 delivery profile 细节见 capabilities/zcode/communication-protocol-sdk.md。

## 工作区标识模型

- 连接目标抽象为 `RemoteTarget` 判别联合，四种 `kind`：`ssh`（host/port/username + 密码/私钥/凭据引用/资产安装模式）、`wsl`（distro/user）、`docker`（container）、`server`（已运行 zcode-server 的 url + 可选 token/name/workspacePath/serverId）（packages/shared/src/remoteTarget.ts:4-46）。`stripRemoteTargetSecrets` 在回包与长期内存态中剥离 password、privateKeyPassphrase 与 token（packages/shared/src/remoteTarget.ts:49-65）。
- 远程 workspace identity 的唯一构造/解析工具是 packages/shared/src/remote-workspace-identity.ts，格式契约：`remote:ssh:<host>:<port>:<username>:<posixPath>`、`remote:wsl:<distro>[:<user>]:<posixPath>`、`remote:docker:<container>:<posixPath>`、`remote:server:<serverId>:<posixPath>`（packages/shared/src/remote-workspace-identity.ts:1-12）；业务代码禁止手写拼接/拆解（packages/shared/src/remote-workspace-identity.ts:84-106、113-158）。path 段统一归一为以 `/` 开头的 posix 形态；serverId 归一为 `[^a-z0-9._-]` → `-` 的小写安全串（packages/shared/src/remote-workspace-identity.ts:39-43、57-67）。SSH 用户名可含冒号，解析器以 `:/` 收口第三段（packages/shared/src/remote-workspace-identity.ts:132-141）；WSL 兼容旧版无 user 段格式（packages/shared/src/remote-workspace-identity.ts:146-152）。
- `workspaceKey` 是 workspace 级身份键：远程优先使用 workspaceIdentity，本地回退 workspacePath，即 `workspaceIdentity?.trim() || workspacePath`（packages/services/src/paths.ts:210-213）；R3 后控制端远程 identity 统一收敛为 `remote:server:<sourceServerId>:<path>`，与线路（IP/域名/端口/transport）无关，换线路不换 key（docs/architecture/r3-source-server-remote-architecture.md:46、171-198）。远端 Server Core 另有 canonical key alias 层：wire 上只传 `{ workspacePath, legacyRouteHint? }`，Core 按 path 解析 canonical 存储键并在 `IChannelServer` 装饰层做 identity 值级映射（docs/architecture/r3-source-server-remote-architecture.md:171-223；映射器装配见 packages/server/src/http.ts:102-104，服务实现 packages/services/src/source-server-workspace/sourceServerWorkspaceService.ts:29-45）。
- `remoteSessionId` 是窗口内远程连接的逻辑会话句柄，由 Window Host 的 registry 分配，重连后换代，不进入全局身份；任务寻址用 `sourceServerId + workspaceKey + taskId` 稳定三元组，`remoteSessionId` 只负责把请求路由到当前活跃连接（docs/architecture/r3-source-server-remote-architecture.md:67-71、228-237）。Renderer 通过 `BindRemoteWorkspaceSessionContext` 换取权威 `{ sourceServerId, workspacePath, workspaceIdentity, workspacePurpose }`，桌面专用 rekey hint `previousWorkspaceIdentity` 随回包下发、手机 replayable 忽略（packages/shared/src/platform.ts:716-731）。
- 同一 target 还有两个派生键：窗口内连接复用键（`ssh:<hostKey>` / `wsl:<distro>\0<user>` / `docker:<container>` / `server:<serverId|url>`，packages/desktop/src/host/windowRemoteConnectionRegistry.ts:186-197）、Provider Provisioning 等 Environment 级状态的 `buildRemoteEnvironmentKey`（packages/shared/src/remoteEnvironmentKey.ts:5-19）。SSH 共享身份键 host 小写、含 auth kind 与归一化私钥路径，凭据不入键（packages/shared/src/remoteSshHostKey.ts:121-134）。

## 连接方式与连接池

### Transport Adapter 合同

SSH/WSL/Docker 三种连接统一走 `SourceServerTransportAdapter`（kind、`createFileTransfer`、`probe`、`installOrUpdate`、`ensureDaemon`、`openChannel`、`exec`、`cancel`/`dispose`），连接流程在其上执行与 `kind:"server"` 直连完全相同的握手链（packages/server/src/source-server/transportAdapter.ts:133-162；docs/architecture/r3-source-server-remote-architecture.md:283-323）。合同要求握手、服务集合、身份、错误语义对三种 transport 完全一致，禁止 kind 专属分支泄漏到 Manager 以上（docs/architecture/r3-source-server-remote-architecture.md:323）。

三种实现的通道差异（docs/architecture/r3-source-server-remote-architecture.md:350-357）：

- SSH：ssh2 Client，exec 强制 `/bin/sh`；通道优先 `forwardOut` direct-tcpip 到远端 `127.0.0.1:<port>`，sshd 禁用转发时回退 stdio 桥（packages/server/src/source-server/transportAdapter.ts:462-484）。同一 target 的 backend 按对象弱引用缓存复用，exec/sftp/forwardOut 共享一条连接（packages/server/src/source-server/transportAdapter.ts:184-190、534-546）。
- WSL：`wsl.exe -d <distro> -u <user>` 底座，UNC 直拷上传；通道一律 stdio 桥（`zcode server proxy-stdio`）。WSL/Docker 启动 daemon 时注入 `ZCODE_SERVER_SKIP_SERVICE_REGISTRATION=1` 强制 detached fallback（packages/server/src/source-server/transportAdapter.ts:494-505）。
- Docker：`docker exec -i` 底座，`docker cp` 上传；通道同为 stdio 桥。容器引用须匹配 `^[A-Za-z0-9][A-Za-z0-9_.-]*$`，探测失败时补一次 daemon 探测区分「daemon 不可用」与「远端环境失败」（docs/architecture/r3-source-server-remote-architecture.md:368-370）。
- Server：直连已运行 zcode-server 的 HTTP(S)/WS(S) 入口，不经 Adapter；R3 中仅保留为 dev-only 调试入口，不进产品面（docs/architecture/r3-source-server-remote-architecture.md:33、1317-1319）。

stdio 桥是远端 Server CLI 内部命令 `server proxy-stdio`：读本 root `status.json` 端口后做 stdin/stdout ↔ `127.0.0.1:<port>` 纯字节转发，daemon 未就绪输出结构化错误退出（packages/zcode-server-cli/src/server-core/proxyStdio.ts:35、51；docs/architecture/r3-source-server-remote-architecture.md:359）。

### 连接生命周期与重连预算

- 窗口级状态机：`absent → bootstrapping → online / failed`；`needs-upgrade`/`needs-install`/`identity-change-pending` 为用户动作终态；在线断连按 2s/4s/8s 重试 3 次，耗尽后 offline 并每 2 分钟静默探测，探测可达且凭据可静默取得时走无交互 bootstrap（docs/architecture/r3-source-server-remote-architecture.md:707-726；常量 packages/desktop/src/host/sourceServerConnectionManager.ts:272-273）。
- 启动静默重连：候选按 `lastOnlineAt` 最近在线排序，不设 7 天门禁（保存的连接不因七天未使用失去资格）；整个批次受设置项 `remoteStartupAutoReconnectEnabled` 门禁（packages/desktop/src/host/sourceServerDirectory.ts:317-338；packages/desktop/src/host/sourceServerStartupReconnect.ts:10-18）。批次预算：单 Source 超时 10s、全局并发 3、Docker 单独串行（并发 1）、首个候选独占启动窗口后其余并发（packages/desktop/src/host/sourceServerConnectionManager.ts:541-610）。装配侧以 SQLite 成员表过滤候选，只有本机登记过入口的线路参与启动重连（packages/desktop/src/host/index.ts:4508-4525）。
- 窗口 registry（`windowRemoteConnectionRegistry`）是 connection handle、logical session、`remoteSessionId`、generation 与 `sourceAvailability` 的唯一恢复 owner：握手取得 `sourceServerId` 后，managed entry 的 canonical owner key 收敛为 `source:<sourceServerId>`，竞争失败的 provisional entry 必须在发布 online 前把 waiter/session 转交 canonical entry（packages/desktop/src/host/windowRemoteConnectionRegistry.ts:368-406；docs/architecture/r3-source-server-remote-architecture.md:755-766）。Source 身份确认后 logical session 的 workspaceIdentity/workspaceKey 只允许 `remote:server:<sourceServerId>:<path>`，调用方传入的 route identity 降级为 `legacyWorkspaceIdentity`（packages/desktop/src/host/windowRemoteConnectionRegistry.ts:299-317）。logical replacement 重试有界（默认 500ms/1s/2s），跨 `await` 用单调 `transitionEpoch` fail-closed（packages/desktop/src/host/windowRemoteConnectionRegistry.ts:114-120、259-260）。
- remoteSessionId 换代 seam：物理 transport 断开 → Manager 只负责 2/4/8s 重连 flight → Registry 保留同一 entry 并把旧 logical session 标 offline → 新 handle 发布后按 entry+generation CAS 为仍打开的 workspace 换代 `remoteSessionId`，Desktop attachment 重建、手机 bridge 以新 identity 重建 replayable attachment（docs/architecture/r3-source-server-remote-architecture.md:739-753）。
- 本机远端项目目录（`remote-projects` 服务）：本机 SQLite 是「用户添加了哪些远端连接」的权威，hosts 行存 target 快照与 `membership_id`（显式移除/重加换代），entries 缓存远端项目名/roots/删除态；保存量不设上限，连接并发仍由连接管理器控制（packages/services/src/remote-projects/index.ts:55-81、158-170；packages/services/src/remote-projects/CONTRACT.md:7）。首连在 probe 前由 admission 按线路地址写本机成员行，握手成功后 `bindHost` 把它改名为 `remote:server:<sourceServerId>`；`prepareRemoteServerConnection` 负责 server token 的凭据键（`remote-server:<id>:token`）与握手后 commit（packages/services/src/remote-projects/connection-membership.ts:41-90、116-139；packages/services/src/remote-projects/index.ts:174-258）。entry 刷新用 `lastSyncedAt` CAS 防迟到响应覆盖（packages/services/src/remote-projects/index.ts:308-363）。
- 移动语义：窗口关闭/App 退出只断开 attachment 与传输通道，不停止远端 daemon；断连期间保留最后可信 task 投影并 fail-closed，重连后由新 source snapshot 原子替换（docs/architecture/r3-source-server-remote-architecture.md:278、728-729）。

## source-server 安装与版本管理

- `sourceServerId` 直接采用远端安装的 `install.json.installationId`（UUID），表示「Server 环境 + 登录账号」；换 IP/端口/连接方式不换 id，保留数据的卸载重装沿用原 id，连接到独立数据环境才进入身份确认（docs/architecture/r3-source-server-remote-architecture.md:44-45、136-153）。server-info 匿名降级形态只暴露版本与兼容字段；`identity.osUser` 仅展示（缺 passwd 条目时回退 `uid:<euid>`），不参与身份（docs/architecture/r3-source-server-remote-architecture.md:490-523；实现 packages/server/src/http.ts:182-203）。
- 探测：`probeSourceServer` 是三种 Adapter 共用的校验边界（uname/arch/root/installed/END 标记缺一不可），远端要求 POSIX（linux/darwin × x64/arm64），win32 与 musl 拒绝，Linux glibc 下限 2.28 仅告警放行（packages/server/src/source-server/sourceServerProbe.ts；docs/architecture/r3-source-server-remote-architecture.md:325-346）。
- 安装/升级链：probe → 用户确认 → 上传（或远端直下）平台发行包 archive → 远端 `zcode update --from-archive --json`（immutable promote）→ `serve --daemon`。首装与升级共用同一条链；release 描述文件 `source-server-release.json` 记录 version/fileName/sha256/sizeBytes/urls，两条获取路径安装前都校验 SHA-256（docs/architecture/r3-source-server-remote-architecture.md:429-449）。实现细节：bootstrap staging 放在 Server root 内的 `.bootstrap-<pid>-<ts>` 临时目录规避 `/tmp` noexec，超过 30 分钟的陈旧 staging 顺带回收（packages/server/src/source-server/transportAdapter.ts:168-171、255-284、357-364）；`remote-download` 仅对 SSH 且无本地 archive 时生效（packages/server/src/source-server/transportAdapter.ts:288-293）；进度经 `onLog` 结构化上报（verify-archive/extract/verify/restart/download/upload/install）（packages/server/src/source-server/transportAdapter.ts:172-177、366-393）。
- daemon 常驻：`serve --daemon` 优先注册 launchd/systemd --user（`serviceRegistered=true`），服务管理器不可访问或 systemd 装载阶段失败时 detached fallback（启动阶段失败、launchd/Task Scheduler 注册失败不 fallback，直接报错）；每次冷启动重新选择，不持久化（docs/architecture/r3-source-server-remote-architecture.md:374-427）。probe 的 ready 只是磁盘快照；复用后握手失败回退执行一次 `serve --daemon --json` 再握手一次（docs/architecture/r3-source-server-remote-architecture.md:400-410；复用短路 packages/server/src/source-server/transportAdapter.ts:423-433）。ingress token 从 `<serverRoot>/run/ingress-token`（0600，每次 daemon 启动轮换）以目标用户身份读取，只在 Host 内存（packages/server/src/source-server/transportAdapter.ts:450-459；docs/architecture/r3-source-server-remote-architecture.md:453-462）。
- 版本兼容：双端内嵌 `CompatibilityManifest {schemaVersion, productVersion, minCompatibleVersion}`，较新端 manifest 判旧端；默认 `minCompatibleVersion = productVersion`（只承诺同版本兼容）。不兼容时连接停在 `needs-upgrade`，显式更新统一走 `SourceServerManagementService.updateSource`：本机阶段（probe/release 解析/下载，带 `updateCancelable` 与下载进度日志，可取消）→ 远端阶段（installOrUpdate，不可取消）→ 内部重新握手；running-task guard 以 `source-server-update-running-tasks` 拒绝后须用户确认 `force:true`；Desktop 较旧时提供用户确认的 `allowDowngrade` 显式切换（docs/architecture/r3-source-server-remote-architecture.md:531-647）。更新期间同一 Profile/Source 的新连接以 `source-server-update-in-progress` 拒绝（docs/architecture/r3-source-server-remote-architecture.md:542-556）。
- 管理服务面（`ISourceServerManagementService`，仅桌面 Renderer）：快照/单调 generation 增量、connect/disconnect/update/rename/preferred profile/remove、迁移报告导出与 retry/abandon、`cancelSourceUpdate`、`stopSource`/`restartSource`/`getSourceRunningTasks`（stop/restart 互斥矩阵见 R3 §8.4.5，版本门禁 `SOURCE_SERVER_LIFECYCLE_CONTROL_MIN_VERSION = 3.17.0`）（packages/services/src/source-server-management/sourceServerManagement.ts:24-92；docs/architecture/r3-source-server-remote-architecture.md:1099-1145）。`declaredWorkspaces`（远端已知目录）随握手整体替换，每设备最多 20 条（docs/architecture/r3-source-server-remote-architecture.md:1064-1068）。
- 数据迁移：R3 不做远端破坏性 key 重写——Core 维护 `workspace_alias(path, canonical_key)` 表按 workspace 打开惰性解析，单线路历史零改动；多线路变体一次性合并进 canonical（备份 + ledger + 冲突 fail-closed），合并可按整目录「保守放弃」；迁移报告计数经管理服务暴露（docs/architecture/r3-source-server-remote-architecture.md:1206-1319）。

## server 包 HTTP/WS 入口与远端 stdio

packages/server 是可嵌入的 HTTP/WS 服务壳（`@zcode/server`），两个入口：

- HTTP 入口（entry-http）：默认端口 3030（`PORT`），可选 `ZCODE_SERVER_HOST`、`ZCODE_WEB_STATIC_ROOT`（托管 Web 静态资源 + SPA fallback）、`ZCODE_SERVER_AUTH_TOKEN`（启用鉴权；同时决定 `providerProvisioningTargetEnabled`）（packages/server/src/entry-http.ts:17-40）。路由（Hono + @hono/node-ws）：
  - `GET /api/server-info`：版本、protocolVersion、compatibility manifest、migration.failedPathCount、identity、capabilities（desktopContinuous/websocketRpc/virtualProjects 等）（packages/server/src/http.ts:182-203、366）。
  - `POST /api/rpc-host-capability`：签发一次性 host capability ticket（packages/server/src/http.ts:367、396-403）。
  - `GET /ws`：普通 WebSocket，固定 `clientMode: "web-remote-replayable"`、role `terminal-client`；旧 mode header 不能升格（packages/server/src/http.ts:371-383、106-117）。
  - `GET /ws/host`：须先消费一次性 capability ticket，`clientMode: "desktop-continuous"`、role `trusted-host-relay`，另挂 topic resource peers 反向通道（packages/server/src/http.ts:385-403、106-110）。
  - 非 desktop-continuous 连接对 `provider-provisioning-target` 频道注入抛错 stub，跨 Environment 凭据只允许受信 Desktop Host 写入（packages/server/src/http.ts:118-133）。
  - `POST /api/bots/:provider[/:botId]` webhook 回调；配置 `staticRoot` 时托管静态资源（盘符路径与越界解析防护、immutable 缓存）（packages/server/src/http.ts:405-450、455-470）。
  - 旧 `POST /api/connect-remote` + `/ws/remote/:id` 临时 stdio 主链已删除并以 404 锁定（packages/server/src/http.ts:452-454；docs/architecture/r3-source-server-remote-architecture.md:1393）。
  - token 鉴权覆盖 `/ws`、`/ws/*`、`/api/*`，支持 Bearer、`?token=`（换发 HttpOnly cookie）与 cookie 三形态（packages/server/src/http.ts:205-266、353-364）。
- stdio 入口（entry-stdio）：远端被 Host 拉起的一次性服务进程。stdout 专用于协议帧，普通 console 全部重定向 stderr；先发 `zcode-hello`（version/platform/arch/pid）并等待 10s 内的 hello-ack；确保远端 deviceMid 存在后初始化服务并以 `createStdioServer` 暴露 ChannelServer（clientMode `desktop-continuous`、role `trusted-host-relay`）；`desktop-attached-remote` 权威模式下经反向 ChannelClient 取 Desktop 的 topic resource relay 通道；退出遵守异步资源回收契约（packages/server/src/entry-stdio.ts:29-36、44-108；packages/server/src/stdio.ts:21-109；hello-ack 超时 packages/server/src/entry-stdio.ts:111-149）。R3 主链已不再由连接流程部署临时 stdio server，entry-stdio 属于保留源码、生产不可达的迁移窗口路径（docs/architecture/r3-source-server-remote-architecture.md:1399-1408）。

握手链（Host 侧视角）：`/api/server-info`（版本兼容 + 身份回填）→ `POST /api/rpc-host-capability` → WS `/ws/host` → `assertRemoteWorkspaceRpcContract` 校验远端 channel 完整性（合同 v1 清单含 file/git/terminal/zcode-task/zcode-agent/zcode-session/setting/credential/skills/MCP/plugins/hooks/subagents/memory/provider-settings/model-selection 等约 30 个 channel）（docs/architecture/r3-source-server-remote-architecture.md:466-508、870-883；清单定义 packages/desktop/src/host/remoteWorkspaceRpcContract.ts）。三种 transport 与 server 直连共用同一 Host 侧握手实现（server-info/capability/upgrade 复用同一条 duplex transport，packages/desktop/src/host/serverRemoteConnection.ts:102-108、serverRemoteDuplexTransport.ts:37）。

## Web 客户端能力面

packages/web 是浏览器端单页应用（React），按入口分为三块（packages/web/src/）：

- `/remote/v4` 手机远控页：V2 relay 登录与二维码直连入口，窄屏首页/聊天两页 shell、宽屏侧栏布局；无本地项目服务时以 home-only `ProxyChannel` 呈现工作区列表与重连入口（docs/web-remote-control/web-remote-control-architecture.md:12-33、438-462）。
- `/cn/share/:code` 与 `/share/:code` 会话分享落地页：独立静态构建（`build:web-share`，Vite `base=/cn/share/`，独立 Docker/nginx 镜像），中英文跟随路径前缀；复用 packages/ui 只读 presentation 层渲染公开投影（docs/conversation-share-v1.md:41-59；页面装配 packages/web/src/main.tsx:315-380）。
- 认证：Web OAuth 登录（`packages/web/src/auth/`），凭据写入同源 `BrowserOAuthCredentialRepo`，`/remote` 与 share 页共享同一 Web session（docs/conversation-share-v1.md:57-60）。

Web 页面不启动 Host 或 Agent runtime；服务和工具能力由桌面侧 attachment allowlist 决定，终端、任务首页、时间线等能力边界见下节与 docs/web-remote-control/ 专题文档。

## ZCode Lite 静态分发

ZCode Lite 是「不安装 Desktop App 的本地 Web 形态」：内网下载源只托管静态发布资源（`install.sh`、`latest.json`、按版本 tarball + `sha256.txt`），用户机器自己运行 Node.js、本地 HTTP server、ZCode services 与 agent runtime（docs/zcode-lite-static-distribution.md:5-14）。

- 运行形态：`zcode-lite serve` 起一个 Node 本地 server——托管 `packages/web/dist` 静态资源、同源 `/ws` RPC、`createLocalServices()` 与捆绑的 `zcode.cjs` app-server `--stdio` 子进程，浏览器直接访问该 server。它与手机远控是两条链路：Lite 是 browser → local server → local services → local runtime，不经 relay，也不改变 `/remote` 的 replayable 恢复语义（docs/zcode-lite-static-distribution.md:31-69）。
- 命令行为与安全边界：`--host` 缺省 `127.0.0.1`、`--port` 缺省随机可用端口、本机绑定默认自动打开浏览器；显式 `--host 0.0.0.0` 时不自动开浏览器且默认生成访问 token。token 校验覆盖 `/api/*` 与 `/ws`；静态资源可被局域网读取，真正能读写文件、执行命令、访问 agent 的 RPC 入口必须受 token 保护；浏览器首次以 `?token=...` 访问时 server 写同源 cookie（docs/zcode-lite-static-distribution.md:21-22、101-127）。HEAD 已落地的 server 侧事实：token 中间件接受 Bearer、query `?token=`（换发 `zcode_lite_token` HttpOnly cookie）与 cookie 三形态，token 保护路径判定 `/ws`、`/ws/*`、`/api/*`，其余路径放行静态回退（packages/server/src/http.ts:205、245-270、353-364）；静态托管复用 `ZCODE_WEB_STATIC_ROOT` + SPA fallback 与盘符/越界防护（见上文「server 包 HTTP/WS 入口与远端 stdio」节）。
- 当前支持边界：普通 Web / Lite 没有桌面窗口级 Local Host 进程，因此没有 Window Host Controller——依赖 Controller 聚合本地与远端 source 的左侧全局任务列表暂不支持，且不在 renderer 另做 fallback；其余 `/ws` 能力（静态页面、文件、终端、会话等）不受此限制（docs/zcode-lite-static-distribution.md:71-99）。
- 演进方向：docs/architecture/unified-zcode-lite-server-multi-server-plan.md 定义「Browser Web → Lite Controller Runtime → Local/Remote Server sources」的统一多端目标架构（Lite 可管理本机与多个远端 Server、Lite 之间可互连、手机 Remote Controller 可附着已有 Desktop 或 Lite 控制端），文档状态为「产品边界已确认，等待分阶段实施」——Controller Runtime 是目标架构而非当前实现。
- 分发物现状：设计文档引用的 `zcode-lite serve` 入口与 `scripts/build-zcode-lite.mjs` 构建脚本在本基线源码树中无对应实现；当前可确认的只有上述 server 侧静态托管与 token 鉴权事实，引用分发流程时须注明出自设计文档而非已落地代码。

## 手机远控：relay 与 replayable

- 拓扑：手机浏览器 → 外部 relay（`/api/v1/remote/ws2`，鉴权、配对、心跳、`data.payload` 透传，不解析业务）→ Desktop main（attachment 调度）→ 目标窗口 Window Host 的 workspace scope；同一 task 的 runtime owner 唯一，桌面 `desktop-continuous`、手机 `web-remote-replayable`（docs/web-remote-control/web-remote-control-architecture.md:7-43、64-70）。
- Relay V2：桌面 main 用账号 JWT 懒注册设备，每次建连前申请一次性 role=device token 连 `ws2?token&mid`；心跳为 4~6s 抽样 pair_status_query + 15s ACK watchdog，首次重连随机等待 0~1.5s（须小于桌面 3 秒手机断连宽限）；二维码 `/remote/v4?app_version&sid&mid&name`，不含凭据（docs/web-remote-control/web-remote-control-architecture.md:97-103）。
- Attachment 语义：desktop main 收到 `workspace-bridge-open` 后为目标窗口创建新 MessagePort attachment，挂到该窗口 Window Host 的 local/remote workspace scope；远程 bridge 只允许 attach 到已存在且未关闭的 `remoteSessionId`，Host 校验 session 绑定的 `workspacePath + workspaceIdentity` 后创建，身份不符以 `REMOTE_WORKSPACE_IDENTITY_MISMATCH` 拒绝；手机不能新建 SSH/WSL/Docker 连接或跨 session 访问 workspace（docs/web-remote-control/web-remote-control-architecture.md:327-405）。
- 传输预算：raw `rpc-frame` 切片为带 `messageSeq/fragmentIndex/fragmentCount/messageBytes/CRC32` 的物理片，单片与整帧未压缩 JSON ≤1 MiB，单逻辑消息上限 16 MiB/64 片；接收侧 `1,024 wires / 32 MiB` staging 上限；重放缓存默认与硬上限由 `2 * maxMessageBytes` 推导（当前 32 MiB，每 bridge 每方向），45s deadline、cumulative ACK 重放（docs/web-remote-control/web-remote-control-architecture.md:117-158）。
- replayable 恢复：replayable 不是 relay 级重放；topic seq、snapshot、gap/resync 由 Host facade 与 CLI publisher 维护。手机 gap/重建后的恢复顺序：attach bridge → 按活跃 topic 重订阅（有 `{logEpoch, seq}` 则 resume，否则 snapshot）→ snapshot 整体替换 → gap 只触发一次 resync → 从 projection 恢复 permission/queue/command（docs/web-remote-control/web-remote-control-architecture.md:412-432）。
- bridge-degraded：Source logical session 换代或 transport fault 后，main 持有 invalidation latch 并在每次 send-ready 补发，直到手机以新 `bridgeSessionId + bridgeGeneration + recoveryId` 完成重建；重建按 1s/2s/5s 有界退避，预算耗尽进入 `connection-recovery-timeout` 终态（docs/web-remote-control/web-remote-control-architecture.md:174-182、236-246）。
- 断开的远程工作区可从手机首页触发桌面已有重连流程（`workspace-reconnect-request`），连接成功前不能打开或新建其中任务；客户端重连超时预算 120s、出站 payload 缓冲 5s（packages/shared/src/web-remote-control.ts:28-29、474-493；docs/web-remote-control/web-remote-control-architecture.md:19-20）。
- 手机终端：allowlist 显式含 `terminal` 频道；PTY owner 由 main 分配 `terminalOwnerId`、Window Host 唯一持有，同页 bridge 换代保留 PTY，失联超过 3 秒宽限后回收（docs/web-remote-control/web-remote-control-architecture.md:510-617）。
- 远控启用状态可跨应用重启恢复（「上次是否开启」解释为用户意图），但 `remoteSessionId` 属进程内身份，禁止持久化；重启后由窗口快照重新同步（docs/web-remote-control/web-remote-control-architecture.md:260-294）。

### Android 原生壳应用

`packages/android` 是手机远控的 Android 原生壳（Kotlin + Jetpack Compose，applicationId `com.example.zcode_mobile`，minSdk 24 / target & compile SDK 36，packages/android/app/build.gradle.kts:6-25）。第一版不重写 Agent、relay 或 RPC 协议，用原生入口承载现有 `/remote` 手机 Web 远控页面（docs/mobile-remote-control-android.md:3-4）：

- 入口四种：粘贴/分享 `https://zcode.z.ai/remote?...` 链接、扫描桌面端生成的远控二维码、`zcode://remote?...` deep link（manifest 同时注册 `zcode://remote` 与 `https://zcode.z.ai/remote` 两个 VIEW intent filter，packages/android/app/src/main/AndroidManifest.xml）、首页最近 5 条成功打开过的链接（只展示设备名/host/时间，完整链接存 App 私有 SharedPreferences）（docs/mobile-remote-control-android.md:8-12）。
- URL 准入：生产包只允许打开 `https://zcode.z.ai/remote`（BuildConfig `REMOTE_CONTROL_DEFAULT_URL`，build.gradle.kts:24、30）；debug 包额外放开 localhost/局域网 http(s) 真机调试，但路径仍必须以 `/remote` 开头，避免壳退化为任意浏览器（packages/android/app/src/main/java/com/example/zcode_mobile/remote/RemoteControlUrlPolicy.kt:35-64）。扫码结果同样先经 `RemoteControlUrlPolicy` 校验才进 WebView（docs/mobile-remote-control-android.md:19-20）。
- 扫码实现：CameraX 预览 + ML Kit Barcode Scanning，只识别 QR Code（docs/mobile-remote-control-android.md:17-20；依赖声明 packages/android/app/build.gradle.kts:60-63）。
- 后台稳定性：远控页打开后启动前台服务（`foregroundServiceType="dataSync"` 的 `RemoteControlKeepAliveService`）并保持屏幕常亮，降低 Android 后台回收进程或收紧网络的概率；它不改变业务事实源——断线与恢复仍依赖 Web 远控的 `web-remote-replayable` 语义、bridge 重建和 task snapshot 对齐（docs/mobile-remote-control-android.md:22-26；packages/android/app/src/main/AndroidManifest.xml）。
- 壳不创建独立 Agent runtime、local host 或 SSH/WSL/Docker session，手机端仍只能 attach 到桌面窗口已存在的 host（docs/mobile-remote-control-android.md:28-29）。

## 会话分享

- 模型：workspace-scoped `ConversationShareService` 走 prepare → upload → confirm 产出 share URL；公开投影从正式 `ConversationRow[]` 构建（allow-list 行类型、确定性重建 ID、descriptor 不含 original_path）。分享以 `productTurnId` 选择已完成 product turn，运行中 turn 可展示不可选（docs/conversation-share-v1.md:20-24、143-152、247-259）。
- 权限：`private`（需 owner OAuth）、`public_readonly`、`public_importable`（默认，凭链接可导入继续）；匿名请求 private 时 401/404 均不泄漏存在性（docs/conversation-share-v1.md:22-24、63-66）。
- 多端边界：V1 支持桌面本地与 SSH/WSL/Docker workspace 发起分享；手机 `/remote` 与普通 Web 不得发起，Desktop Server Remote（`kind:"server"` 直连）首期不支持。R3 权威：远程分享由目标 Source Server 以远端 OAuth/JWT/HTTP/Rows/File 执行，Desktop 只转发请求并提供可信 attachment 上下文，本地账号不得改变分享所有者、远端退出不回落本地账号；Share RPC 只接受 desktop-continuous 下游上下文（docs/conversation-share-v1.md:15-24、185-214）。
- 跨版本兼容：发布端/Share API/落地页/导入端四部件独立升级，公开投影是跨版本数据交换格式——响应宽容、请求严格；rows 只能 additive；新 row kind 老客户端逐行降级并出软提示；`schema_version` 仅不可跳过破坏时 bump；`projection_sha256`/`artifact_set_sha256` 对服务端原值校验（docs/conversation-share-v1.md:153-181）。
- 有效期与管理：发布时从预检 `ttlOptions`（1 小时/1 天/7 天/30 天 ∩ 服务端 [min,max]，默认当前 7 天）选 `ttlMs`；撤销为 HTTP 410/业务码 3218。Web 管理页 `/share/manage`（列表/改可见范围/改有效期/撤销/恢复/删除，每页 20 条）；桌面设置页分享管理只读 + 停止/恢复/删除/跳转对话（`source_session_id` 仅管理 API 返回，只上传不透明会话 ID）（docs/conversation-share-v1.md:493-613）。
- 导入：落地页 CTA 走 `zcode://share/import?code=` deep link 唤起 Desktop，在当前本地 workspace 新建 task/session 并附 `shared_context` 与全部产物（docs/conversation-share-v1.md:34-39）。
- 公开页防御：渲染侧把远程图片语法降级为普通链接（防 tracking pixel）+ 传输侧 CSP（`img-src 'self' data: blob:`、`script-src 'wasm-unsafe-eval'`）（docs/conversation-share-v1.md:218-245）。

## 与相邻能力的边界

- 远端任务/会话的权威与投影、canonical key 迁移细节属 agent-session-runtime 与 R3 规格；本文只覆盖连接、标识与交付面。
- V4 协议帧、snapshot/delta、两种 delivery profile 的协议细节归 communication-protocol-sdk.md。
- 窗口 Host 进程模型、attachment 端口分发归 desktop-host-process.md。
- 模型配置的跨端下发（Provider Provisioning）随 R3 主链运行（首连屏障 + 重连重注册，lane 按 `buildRemoteEnvironmentKey` 派生），细节归 model-provider-runtime.md（docs/architecture/r3-source-server-remote-architecture.md:913-980）。
