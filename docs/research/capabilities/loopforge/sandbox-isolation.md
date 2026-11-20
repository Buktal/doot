# LoopForge 沙箱隔离与凭据边界

LoopForge 以「每运行一个沙箱」为执行前提：SOP 与对话工作区的所有 Agent CLI 命令都跑在隔离环境中，平台进程持有全部凭据、按命令生命周期借出。本文覆盖 Docker 容器参数与网络策略、bwrap/seatbelt native 沙箱、沙箱资产在容器内的生效机制、每运行 Agent 浏览器、Git HTTPS/SSH 凭据的按轮注入与清扫、凭据的来源与管理面、gitegress 出网白名单，以及明示的可信团队边界。基线 commit `6f606cf2a7354f05d1dbf2085f4eb832b7e89ccb`（2026-11-19）。

## 沙箱驱动与选择

驱动由沙箱 profile 的 `driver` 字段决定，`native` 在打开沙箱时按宿主 OS 解析：darwin → `seatbelt`，linux → `bwrap`，其余系统报错（`internal/domain/assets.go:186-201`）。可选值为空/`local`、`seatbelt`、`bwrap`、`docker`，其余驱动直接报不支持（`internal/runtime/sandbox_manager.go:473-486`）。部署可用 `AGENTFLOW_LOCAL_SANDBOX=docker` 把声明为 `local` 的 profile 强制改写为 Docker 驱动并套用内置 `IsolatedDockerfile`，使任何 SOP 命令都不会在能触达宿主 Docker 守护进程的平台容器内执行（`internal/runtime/sandbox_docker.go:980-993`）；Compose 部署默认启用该变量（`compose.yaml:44`）。

沙箱打开时先在宿主 `<root>/<runID>` 建 0700 工作区并持有 flock，process/local 驱动还会激活环境定义并把 overlay 叠进 profile 环境（`internal/runtime/sandbox_manager.go:73-110`）。Docker 沙箱延迟到首次 `Exec` 才 `docker create`，确保 bind mount 取在 git 检出替换工作区 inode 之后，规避 runc 的 126「cwd outside mount namespace」失败（`internal/runtime/sandbox_docker.go:560-569`）。

## Docker 容器创建参数

容器创建参数在 `internal/runtime/sandbox_docker.go:754-808` 逐项拼装：

- 基础：`docker create --name agentflow-<runID-nodeID> --init --cap-drop=ALL --security-opt no-new-privileges -v <workspace>:/workspace`（754）。容器名前缀 `agentflow-`，缓存镜像前缀 `agentflow-img-`，按运行丢弃的临时镜像前缀 `agentflow-tmp-`（571-577）。
- UID 降级：平台服务以非 root 运行时，检查镜像的 `Config.User`；为空、`root` 或 `0` 的镜像追加 `--user <euid>:<egid>` 运行，显式选择非 root 用户的镜像保留原身份（756-767）。这使 root 镜像在无 DAC capability（已被 cap-drop）时仍能访问同为该 UID 的 0700 私有工作区 bind（`docs/deployment.md:78`）。
- 网络：默认取 `AGENTFLOW_DOCKER_NETWORK`；当运行带对话工作区根（`ConversationRoot`）或 Runner 登录中继时，自动探测与平台同网的容器网络并追加 `--add-host host.docker.internal:host-gateway`（768-781；探测逻辑 `internal/runtime/conversation_network.go:17-76`，可被 `AGENTFLOW_CONVERSATION_RELAY_HOST`/`AGENTFLOW_CONVERSATION_DOCKER_NETWORK` 显式固定）。两者都为空则不传 `--network`，落到 Docker 默认网络。Compose 部署把 `AGENTFLOW_DOCKER_NETWORK` 设为 Compose 项目默认网络（`compose.yaml:43`）。沙箱容器不挂宿主 docker.sock——只有平台容器挂（`compose.yaml:57`、`docs/deployment.md:80`）。
- 对话工作区挂载：`-v <root>:<root>:ro`、`-v <root>/home:<root>/home`（可写 HOME）、`-v <workspace>:<root>/ws`，再追加审批钩子守卫挂载（782-789）。守卫把钩子文件的每个父目录以读写 bind 锚定、把钩子文件本身以只读 bind 固定，防止沙箱内改名替换（`internal/runtime/conversation_sandbox.go:66-117`；被守卫的固定路径包括 cursor/gemini 的 `hooks.json`、kimi 的 `config.toml`、opencode 的配置与审批插件、pi 的扩展、zcode 的 `config.json`）。
- Agent CLI 状态目录：仅当本次调用声明了 CLI 状态需求时，把操作者家目录下该 CLI 的状态目录（如 `~/.claude`）bind 到容器 `/root/<basename>`，声明的相邻文件逐个 bind 到 `/root/<文件名>`；命令节点与未知可执行文件不获得任何状态挂载。认证与会话状态留在操作者本机，不进工作区、定义或环境变量（`internal/runtime/sandbox_process.go:545-583`）。
- 运行时 CLI 目录：`RuntimeCLIDir()`（平台自带 Node/Python 工具链与按需 CLI 的共享目录）以只读 bind 挂到同路径（795-800）。
- 只读根文件系统：profile 勾选 `ReadOnlyRootFS` 时追加 `--read-only --tmpfs /tmp:rw,noexec,nosuid,size=256m`（801-803）。tmpfs 上限 256 MB，noexec/nosuid。
- 入口：统一 `sh -lc "trap : TERM INT; sleep infinity & wait"` 常驻（804-808）。

命令执行经 `docker exec`，环境变量只用 `-e` 逐项注入 profile 环境与命令环境（`internal/runtime/sandbox_docker.go:173-184`）——容器内进程不继承平台进程的任何宿主环境。argv 外层包 `sh -lc` 注入工作区 helper 与工具链 PATH 前置脚本（215-232）。`OwnProcessGroup` 的 CLI 进程以 PID 文件登记，命令结束后用独立 `docker exec` 停止整组子进程（191-203）。

## 容器归属判定与孤儿回收

容器归属由 `/workspace` bind 的源路径决定而非容器名：回收扫描 `docker ps -aq --filter name=^/agentflow-` 后逐个 `docker inspect`，只把 bind 源直接位于本沙箱根下一层的容器算作本机所有——共享宿主的 Runner 守护进程会为自己的工作区根创建同前缀容器并自行清理（`internal/runtime/sandbox_docker.go:478-558`）。

- 拆除按容器名进行而非内存 `started` 标志，worker 重启后继承的存活容器也能被释放；`rm -f` 与临时镜像 `rmi -f` 带 60 秒超时防止守护进程无响应时阻塞（48-84）。
- 引擎每 20 秒清扫一次（`internal/engine/workspace_cleanup.go:77-95`）：先按 live run 集合删除无主工作区目录（`ReclaimExcept`），再回收 live 集合之外的沙箱容器（`ReclaimDockerSandboxes`），回收前检查工作区 flock——被任何进程（包括同机其他进程）持有的工作区跳过（`internal/runtime/sandbox_manager.go:188-244`）。随后丢弃空闲容器：失败运行 30 分钟、waiting 运行 2 小时后仅弃容器保留工作区，重试时重建（`internal/engine/workspace_cleanup.go:404-411`）。
- 内容哈希缓存镜像（`agentflow-img-<sha256 前 16 hex>`）按「目录内 Dockerfile 仍会产生 + 无容器在用」回收，避免下次重建（`internal/runtime/sandbox_docker.go:590-718`、`internal/runtime/sandbox_manager.go:210-225`）。
- 复用路径：健康容器在 bind 匹配当前工作区时 `docker start` 复用；bind 指向别处则报错拒绝（732-747）；`docker exec` 报容器/exec 消失时先失效缓存再重验证，避免误删仍被绑定的工作区（332-382）。

## bwrap（Linux native 沙箱）

进程沙箱统一由 `processSandbox` 承载，bwrap 参数在 `internal/runtime/sandbox_process.go:493-543`：

- 基础：`--die-with-parent --new-session --unshare-user --unshare-pid --unshare-ipc --unshare-uts --ro-bind / / --bind <workspace> <workspace> --chdir <workspace> --tmpfs /tmp --proc /proc --dev-bind /dev /dev`。宿主文件系统整体只读，仅工作区可写；网络命名空间不隔离，宿主网络与 Docker 守护进程保持可达（可在沙箱内构建镜像、起容器）。
- 对话工作区追加与 Docker 一致的布局：`--bind <会话根>/home`、`--bind <工作区> <会话根>/ws`、`--ro-bind-try <会话根>/attachments`，审批钩子父目录 `--bind` 锚定、钩子文件 `--ro-bind` 只读（508-526）。
- Bun 编译的 CLI（Claude Code、CodeBuddy）需要 `/$bunfs` 虚拟根，条件允许时挂私有 tmpfs（527-529、447-465）。
- 声明的 CLI 状态目录按存在性 `--bind` 透传（530-540）；Runner 登录保护的宿主路径在所有 bind 之后以 `--tmpfs + --remount-ro`（目录）或 `--ro-bind /dev/null`（文件）遮蔽（164-177）；交互终端的私有目录（如 SSH agent 会话）以 `--bind` 在 `--` 前注入，仅对该进程可见（470-479）。
- 沙箱内 `TMPDIR/TMP/TEMP` 统一指 `/tmp`（211-213）。

bwrap 需要创建 user/PID 命名空间：默认权限的 Compose 平台容器做不到，平台镜像也不带 bwrap，因此 Compose 部署的对话工作区一律用 Docker 沙箱，native 沙箱只在原生安装或连接的执行机器上可用（`docs/conversation-workspaces.md:47`）。

## seatbelt（macOS native 沙箱）

macOS 无每进程挂载命名空间，seatbelt 以策略文件实现（`internal/runtime/sandbox_process.go:357-409`）：

- 策略为 `(version 1)(allow default)` + 全局 `(deny file-write*)`，再对运行工作区、可写临时目录、CLI 状态目录、`<会话根>/home` 逐个 `(allow file-write* (subpath …))` 放行；`/dev/null` 单独字面量放行。可写临时目录含 `/private/tmp`、`/private/var/folders`（macOS 框架需要）与 `os.TempDir()`（283-320）。
- 审批钩子文件及其全部父目录在所有放行规则之后追加 `(deny file-write* (literal …))`——seatbelt 按 last-match-wins 求值，后置拒绝保证钩子不可被改写或改名替换（394-407）。Runner 登录保护的路径同样追加读写双拒绝（149-155）。
- 每个路径同时给出原路径与符号链接解析后路径两个变体（含 `/var → /private/var` 这类祖先解析），两条规则都生成（411-445）。
- HOME 保持 `<会话根>/home`，cwd 直接指向运行工作区（不重映射到 `<会话根>/ws`）；网络与本机 Docker 保持可达，未显式设置 `DOCKER_HOST`/`DOCKER_CONFIG` 时自动解析宿主当前 Docker context 端点注入 `DOCKER_HOST`，只转发端点 URL 不带 registry 凭据（`docs/conversation-workspaces.md:48`、`internal/runtime/sandbox_process.go:215-281`）。

## local 驱动与宿主环境变量清洗

`local` 驱动无文件系统隔离，命令直接跑在宿主（`internal/runtime/sandbox_local.go:38-70`），仅以 `GIT_CEILING_DIRECTORIES` 限制 git 向工作区之上搜索（54）。隔离退化为环境清洗：local 与 process 沙箱都以 `controlledBaseEnvironment(os.Environ())` 为基底，按前缀剔除约 25 组宿主身份变量——各家模型 Key（`CODEBUDDY_API_KEY`、`OPENAI_API_KEY`、`ANTHROPIC_*`、`CLAUDE_CODE_OAUTH_TOKEN` 等）、CLI 配置目录（`CODEX_HOME`、`CLAUDE_CONFIG_DIR`）、云开关（`CLAUDE_CODE_USE_BEDROCK/VERTEX/FOUNDRY`）、平台令牌（`AGENTFLOW_GIT_TOKEN`、`GH_TOKEN`、`GITHUB_TOKEN`、`AGENTFLOW_MCP_CONFIG`、`AGENTFLOW_BIN`）与全部 Git 凭据通道（`GIT_CONFIG_COUNT/KEY_/VALUE_`、`GIT_ASKPASS`、`SSH_ASKPASS`、`SSH_AUTH_SOCK`、`GIT_SSH*`）（`internal/runtime/sandbox_process.go:54-91`）。Docker 驱动天然不继承宿主环境（`docker exec` 仅 `-e` 注入）。

在绑定层面，每条子命令无论绑定什么凭据，都先把 16 个凭据变量清空为显式空值（`AGENTFLOW_GIT_TOKEN`、`GH_TOKEN`/`GITHUB_TOKEN` 及企业变体、`GITLAB_TOKEN`、`GLAB_TOKEN`、`TEA_TOKEN`、`CNB_TOKEN`、`GIT_ASKPASS`、`SSH_ASKPASS`、`GIT_CONFIG_PARAMETERS` 等，`internal/runtime/run_git_credentials.go:99`、`internal/runtime/command_binding.go:44-53`）；不请求 Git 绑定的命令额外把 `credential.helper` 置空、`GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` 指向 `/dev/null`，切断一切存储型凭据来源（60-66）。

## 沙箱资产在沙箱内的生效机制

- profile 环境：process/local 驱动把 profile 环境叠在清洗后的宿主环境之上（`internal/runtime/sandbox_process.go:187-195`）；Docker 驱动在每次 `docker exec` 时逐项 `-e` 注入（`internal/runtime/sandbox_docker.go:177-179`）。
- 环境定义（install.sh）：仅 process/local 驱动激活。目录内环境写入工作区 `.agentflow/environment/<id>`，`install.sh` 以内容哈希 stamp 幂等执行（沙箱内跑 `sh install.sh`，成功后写 `.install-stamp`），激活 overlay 注入 `AGENTFLOW_ENVIRONMENT`/`AGENTFLOW_ENVIRONMENT_ROOT`/`PREFIX` 并把环境 bin 目录前置到 PATH，同时写 `ZDOTDIR`/`BASH_ENV` 登录 shell 钩子防止登录 shell 重置 PATH（`internal/runtime/sandbox_environment.go:43-131,165-184`）。Docker 驱动不激活环境定义，一切依赖来自镜像（44-47）。
- Dockerfile 定义：构建上下文写入工作区 `.agentflow/docker/<id>`（附属文件经相对路径校验防逃逸），按「Dockerfile 内容 + 排序后的附属文件」内容哈希生成 `agentflow-img-*` 缓存标签，命中即不重建（`internal/runtime/sandbox_docker.go:864-924`）。构建无输出 10 分钟判停（`AGENTFLOW_DOCKER_BUILD_STALL_TIMEOUT`），默认无总时长上限（928-947）。内容恰好等于内置 `IsolatedDockerfile`（node:22-bookworm + git/openssh-client/python3/ripgrep/curl + npm 全局装 codex/claude-code/codebuddy）时不构建，直接要求 `AGENTFLOW_ISOLATED_IMAGE` 指向的镜像已存在（949-958）；平台启动时后台预热一次（30 分钟超时，962-978）。
- 按需 CLI 安装：沙箱镜像缺 CLI 时，先以任务用户 PATH 探测（exit 127 判缺失），再以 `docker exec --user 0:0` 在 `/opt/loopforge/conversation-cli` 安装并保持任务 UID 身份（含 `/etc/passwd` NSS 条目补写），最后以任务用户验证可执行；10 分钟超时，同容器并发安装串行化（`internal/runtime/conversation_sandbox.go:184-260`）。平台自带的 Node/npm/Python 工具链目录只读挂载、按 `.interp` ELF 解释器探测后追加到 PATH 尾部，镜像自带工具优先（`internal/runtime/toolchain.go:16-38`、`docs/deployment.md:18`）。

## 每运行 Agent 浏览器

每个运行默认附带一个专属 Agent 浏览器：平台按沙箱类型就地准备一份真实 Chromium，以保留 MCP server `agentflow-browser`（Transport http/stdio）挂进本次调用，Agent 经 Playwright MCP 工具（`mcp__agentflow-browser__*`）打开网页、点击、填表、截图（`internal/runtime/browser.go:32-38`、`131-138`）。任务面板实时查看并接管同一浏览器的视图与转发面归 conversation-workbench.md。`AGENTFLOW_BROWSER=off`（或 `0`/`false`/`no`）关闭默认开启（`internal/runtime/browser.go:42-48`）；进程内 mock provider 与 go test 下的执行器默认跳过，`AGENTFLOW_BROWSER=always` 强制开启（`internal/runtime/browser.go:52-60`）。

挂接点在 `ExecutorRunner.Run`：MCP 资产物化前发现 `options.BrowserMCP` 为空且执行器需要浏览器时调用 `EnsureSandboxBrowser`（`internal/runtime/runner.go:26-27`；SOP agent 节点经 `internal/engine/node_execute.go:806` 进入该路径，远程执行机器的 runner 守护进程同样挂接，`internal/runner/daemon.go:853-854`）。浏览器 MCP 在执行宿主上解析，不随调用定义发给 runner（`internal/runtime/runtime.go:95-96`）；解析成功即并入调用的 MCP server 列表，并在提示词尾部追加使用指引——这是真实浏览器、不要自行安装或启动浏览器、用户能在面板实时看到并接管、截图等输出写 `.agentflow/browser/`（`internal/runtime/materialize.go:170-175`）。

`EnsureSandboxBrowser` 按 unwrap 后的沙箱类型分派（`internal/runtime/browser.go:87-114`），失败只发 `browser.unavailable` warn 遥测、不阻断节点——本节点没有浏览器工具继续跑（107-112）：

- **Docker 沙箱 → sidecar 容器**：镜像由 embed 的 `browser_assets/{Dockerfile,entrypoint.sh,cdp-relay.mjs}` 构建，按资产内容哈希命名 `agentflow-browser-<sha256 前 16>`，可 `AGENTFLOW_BROWSER_IMAGE` 覆盖或预拉取（embed `internal/runtime/browser.go:29-30`、命名 156-177；构建 15 分钟超时，242-243）。镜像基于 node:22-bookworm-slim 安装 Chromium 与中文字体、npm 全局装官方 `@playwright/mcp@0.0.83`；entrypoint.sh 以崩溃重启循环跑 headless Chromium（CDP 监听 127.0.0.1:9222），经 cdp-relay.mjs 等待 CDP 就绪（最长 60 秒）后由 playwright-mcp 监听 8931（`internal/runtime/browser_assets/Dockerfile`、`internal/runtime/browser_assets/entrypoint.sh`）；cdp-relay 把浏览器级 CDP WebSocket 桥成 stdio 行分隔 JSON，控制面经 `docker exec` 到达 Chromium 而不暴露端口（`internal/runtime/browser_assets/cdp-relay.mjs`）。sidecar 容器名 `<沙箱容器名>-browser`，`--network container:<沙箱容器>` 共享沙箱网络命名空间（因此先 `ensureStarted` 起沙箱），`--cap-drop=ALL --security-opt no-new-privileges --shm-size 512m`，工作区以同路径 bind 进容器并注入 `AGENTFLOW_BROWSER_OUTPUT=/workspace/.agentflow/browser`（`internal/runtime/browser.go:229-260`）。就绪探测在容器内轮询 `127.0.0.1:8931/mcp`，上限 60 秒（261-264、268-284），返回 `URL = http://127.0.0.1:8931/mcp` 的 HTTP MCP（265）。
- **其余驱动（无沙箱、local、process/seatbelt/bwrap）→ 宿主 Chromium 子进程**：`FindChromium` 按 `AGENTFLOW_CHROMIUM` → PATH 常见二进制名（chromium/google-chrome/edge 等）→ macOS 应用路径 → Playwright 缓存目录定位（`internal/runtime/browser.go:492-521`）；Chromium 以独立进程组 `--headless=new --remote-debugging-port=0` 启动（root 下追加 `--no-sandbox --disable-dev-shm-usage`），profile 置于系统临时目录 `<tmp>/agentflow-browser/<runID清洗>/profile`，等待 `DevToolsActivePort` 最多 20 秒后把含 PID/属主/WS 地址的 endpoint.json 落盘（316-375）；`agentflow-browser` 以 stdio 形态返回 `npx -y @playwright/mcp@0.0.83 --cdp-endpoint http://127.0.0.1:<port> --shared-browser-context --output-dir <workspace>/.agentflow/browser`（本机有 `playwright-mcp` 二进制时直用，369-374）。

同一运行的浏览器只准备一份、后续调用复用：sidecar 按「容器存活 + 镜像一致 + run label 匹配」复用，否则删掉重建（249-260）；宿主浏览器按 runID 复用未退出的实例（324-331）。生命周期随沙箱：Docker sidecar 在沙箱容器拆除时一并删除（`internal/runtime/sandbox_docker.go:91`）；宿主浏览器按工作区关联，local/process 沙箱关闭时停止（`internal/runtime/sandbox_local.go:27`、`internal/runtime/sandbox_process.go:105`），另有每分钟一次的收割——工作区已消失或属主进程已死的实例按 endpoint.json 清理，覆盖无 Close 钩子的普通 runner 任务与属主崩溃场景（`internal/runtime/browser.go:437-484`）。渲染缩放 `AGENTFLOW_BROWSER_SCALE` 取 1–3、默认 2（144-150）。

## 私有 HOME 与符号链接逃逸防护

Agent CLI 与需要独立 HOME 的命令在 `<workspace>/.agentflow/private-home/<name>`（每 CLI×Agent 一份）中运行，TMPDIR 为 `<workspace>/.agentflow/tmp/<name>`；Docker 驱动下映射为容器内 `/workspace/.agentflow/...` 同路径（`internal/runtime/command_binding.go:77-105,237-255`）。控制面的一次性本地命令（如需求澄清）同样用 `os.MkdirTemp` 的临时私有 HOME，避免读写操作者的 CLI 状态（`internal/runtime/sandbox_local.go:72-121`）。

工作区可被沙箱内进程写入，因此控制面所有受管写入都以 `os.Root` 锚定：`openWorkspacePath` 校验目标相对工作区本地、逐级 `Lstat` 拒绝任何符号链接组件后才打开 root，`os.Root` 本身保证校验与使用之间组件被替换也无法逃逸（`internal/runtime/managed_files.go:13-56`）。`EnsureControlDirectory` 对 `.agentflow` 下每个控制目录逐级做同样校验并 fail-closed（`internal/runtime/materialize.go:357-387`）。受管文件写入永不截断既有 inode（沙箱可能硬链接它），而是临时文件 + rename 原子替换（`internal/runtime/managed_files.go:71-101`）。

## Git HTTPS 凭据按轮注入

`RunCredentials` 只存活于内存中的沙箱句柄，不序列化进任何 domain 对象、run-context 或工作区文件（`internal/runtime/runtime.go:53-56`）。凭据从哪里来、用户如何维护它们，见下文「凭据来源与管理面」。令牌出借有两条等价路径（SOP 的 `BindGit` 与对话工作区的 `BindGitWorkspace`），共同机制是「命令生命周期会话中继」：

- 平台进程起一个本地 HTTP 中继（docker 沙箱时监听 `0.0.0.0` 并解析同网可达地址），URL 路径含 24 字节随机 hex token：`<base>/internal/agent-tools/<token>/mcp`，注入为 `AGENTFLOW_SESSION_GATEWAY`（`internal/runtime/run_git_credentials.go:49-77`、`internal/runtime/conversation_process.go:788-832`）。中继只应答 `agentflow/gitCredential` 方法、`protocol=https` 且主机经 `HTTPSHostScope` 规整后与快照完全匹配的请求，请求体上限 4 MB（`internal/runtime/run_git_credentials.go:54-72`、`internal/runtime/conversation_process.go:797-818`）。`HTTPSHostScope` 拒绝 IP 字面量、通配符、userinfo、非 443 端口省略等一切非精确主机名形式，一份凭据只能匹配一个命名主机（`internal/gitwork/https_host.go:23-67`）。
- 沙箱内安装平台二进制为 `agentflow-helper`，Git 侧以 `GIT_CONFIG_COUNT` 注入两条 `credential.helper`：先空条目清除 system/global/仓库级全部既有 helper，再 `!<helper> git-credential`（`internal/runtime/command_binding.go:345-365`）。helper 只应答 `get`，`store`/`erase` 接受并忽略；无凭据主机不输出，Git 走默认行为（`internal/runtime/git_credential_helper.go:62-89`）。helper 经 `AGENTFLOW_SESSION_GATEWAY` 用无代理 HTTP 客户端请求中继（109-146）。`AGENTFLOW_GIT_HOSTS` 只携带 `host=platform` 信息列表，不含令牌（`internal/runtime/run_git_credentials.go:23-31`、`internal/runtime/command_binding.go:377-394`）。
- gh/glab 以工作区 `bin/` 下的 wrapper 脚本替换：wrapper 转调 `agentflow-helper cli-shim`，后者按「CLI host 变量 → `--hostname` → host 限定 `--repo` → origin 远端 → CLI 公共默认值」定位目标主机，向中继取该主机令牌，只写进本进程环境（`GH_TOKEN`/`GH_ENTERPRISE_TOKEN`/`GITLAB_TOKEN`，替换继承值）后 `syscall.Exec` 替换自身执行真实 CLI——令牌不落配置文件、后台进程不继承（`internal/runtime/command_binding.go:353-358`、`internal/runtime/git_credential_helper.go:148-315`）。
- 提交身份以 `GIT_CONFIG_SYSTEM` 指向工作区受管的 `gitconfig-system`（发言人登录名 + `<login>@users.noreply.loopforge.invalid`），作为最低优先级默认，Agent 可自行覆盖；`GH_CONFIG_DIR`/`GLAB_CONFIG_DIR` 每轮重置为空目录，避免上一轮登录残留（`internal/runtime/command_binding.go:317-333`）。
- 平台自身克隆/推送走进程内凭据：作用域 helper 只在请求主机恰好等于 `AGENTFLOW_GIT_HTTP_HOST` 时应答 `AGENTFLOW_GIT_HTTP_USER/PASSWORD`，防止重定向、子模块把令牌发给别的主机（`internal/gitwork/http_credentials.go:59-73`）；控制面 git 子进程以一次性 `loopforge-git-home-*` HOME 运行（75-81）。历史遗留的 `GIT_ASKPASS` 注入机制已无调用方：`gitAskPassScript` 仅存定义（`internal/runtime/command_binding.go:429-444`），且 `GIT_ASKPASS` 在所有绑定路径都被显式清空（`internal/runtime/run_git_credentials.go:99`）。

## Git SSH 凭据（内存 ssh-agent）

SSH 私钥按 `host:port` 端点绑定到用户个人配置，格式限 OpenSSH/PEM、≤16 KiB、拒绝带口令私钥（无法无人值守）（`internal/gitwork/ssh.go:28-54`）。绑定时：

- 平台进程在内存 keyring 中加载私钥并起临时 ssh-agent，文件系统只落 agent socket、公钥与 ssh config，随后 `GIT_SSH_COMMAND` 指向该目录执行 `ssh -F ./config`（`internal/gitwork/ssh.go:199-277`）。每仓库/每主机一个 `lf-<hash>` 别名经 `url.<别名>.insteadOf` 重写克隆地址，别名绑定该端点选定的密钥（121-152、173-197）。
- 主机公钥必须固定：平台内置 GitHub 官方公布的 `github.com:22` 与 `ssh.github.com:443` 三种算法公钥，其余主机由管理员经 `AGENTFLOW_GIT_SSH_KNOWN_HOSTS` 提供，两者合并（配置文件的 `@revoked` 行先生效）；未固定端点直接报错，GitHub 之外的主机拿不到 SSH（`internal/gitwork/ssh.go:56-107`、`docs/deployment.md:103`）。
- 生成的 ssh config 末尾 `Host *` 兜底块设 `ProxyCommand /bin/false`（未匹配任何绑定的主机一律拒连）、`IdentityAgent none`、`UserKnownHostsFile /dev/null`、`GlobalKnownHostsFile /dev/null`、`StrictHostKeyChecking yes`、`CheckHostIP no`、`UpdateHostKeys no`、`BatchMode yes`、`PreferredAuthentications publickey`、`IdentitiesOnly yes`、`ForwardAgent no`、`ClearAllForwardings yes`、`ControlMaster no`、`ConnectTimeout 15`；每绑定自己的 `Match` 块用 `./known_hosts` 与 `./<alias>.pub` 精确限定（`internal/gitwork/ssh.go:213-247`）。
- Unix socket 路径超 100 字节时经 `/tmp` 短别名 symlink 绑定（`internal/gitwork/ssh.go:288-304`）。SOP 的 SSH 凭据按冻结的远端 URL 键控、对话工作区按 `host:port` 键控（`internal/runtime/git_ssh.go:14-64`）。交互终端仅在 bwrap（会话目录私有 bind 进该终端）与 local（0700 目录置于工作区之外）提供个人 SSH 身份；Docker/seatbelt 的工作区所有进程共享一个文件系统视图，socket 会暴露给同工作区全部终端，因此不提供，终端内 SSH 直接失败并提示改用平台提交/推送（`internal/runtime/git_ssh.go:70-121`、`docs/deployment.md:107`）。

## 凭据来源与管理面

上文注入机制消费的 Git 凭据全部来自每用户个人配置，存储与维护面在 HTTP API（路由 `internal/httpapi/server.go:280-289`）；管理面只负责来源与维护，进沙箱的注入与清扫仍走上文两节。

- **HTTPS 访问凭据**：`GET/PUT /api/users/:id/git-http-credentials` 与 `DELETE /api/users/:id/git-http-credentials/:credID` 维护「每用户 × 每主机」一条凭据，host 经 `HTTPSHostScope` 归一（`internal/httpapi/git_http_credentials.go:28-45,100-132`）；迁移 `migrations/036_git_http_credentials.sql` 以 host 的 SHA-256 为行 ID 保证幂等，token 永不经设置 API 回读。名称 ≤80 字符、平台限 github/gitlab/other、username ≤128 且无冒号/控制字符、token ≤4096 且无空白（100-132）。`POST .../verify` 用该凭据请求对应平台的 `/user` 端点做连通性校验（经 gitegress 出网），工蜂 managed 凭据改走工蜂校验；凭据存在时恒以 200 + 结构化结论应答（`internal/httpapi/git_http_credentials.go:26,137-192`）。
- **GitHub OAuth App device flow（免 PAT）**：`GET /api/auth/github`、`PUT /api/auth/github/config`、`POST /api/auth/github/device`、`POST /api/auth/github/poll`、`GET /api/auth/github/repositories`（`internal/httpapi/server.go:248-252`）。status 报 enabled/canConfigure/managed，Client ID 取 `AGENTFLOW_GITHUB_CLIENT_ID` 环境变量或库内配置，缺省内置 OAuth App（`internal/httpapi/github_auth.go:31,61-83`）；管理员只能配置 Client ID（显式拒绝 Secret/令牌形态），环境变量托管的实例拒绝改动（85-120）。device 流程按用户在内存登记 grant：`start` 向 `github.com/login/device/code` 请求 scope=repo 的设备码（校验 expires ≤30 分钟、verification_uri 必须是官方端点），`poll` 以 device_code 换 token 并请求 `/user` 核对身份，`slow_down` 按规范加 5 秒间隔，拒绝会过期的 token，成功即落为 github.com 的 HTTPS 凭据（用户名 `x-access-token`）（`internal/httpapi/github_auth.go:153-322`）；`repositories` 用该凭据分页列出用户可访问仓库（324-352）。Web 端 `web/app/github-connect.js` 引导连接——文案明示「无需复制令牌」（`web/app/github-connect.js:1-3`），展示设备码并轮询 poll 直至 connected。
- **工蜂 OAuth 用户级仓库凭据**：`GET /api/auth/gongfeng`、`/start`、`/callback`（`internal/httpapi/server.go:245-247`）发起浏览器授权：state 用会话 secret HMAC 签名（无内置兜底密钥）、TTL 10 分钟，回调必须与当前登录名一致，成功页经 BroadcastChannel 通知发起者标签页（`internal/httpapi/gongfeng_oauth.go:24,89-93,116-119,138-148,150-155`）。授权所得是**用户级**仓库凭据：access token 以 `private:` basic-auth 密码形态供 Git 使用，scope 固定 `read_repository write_repository`，生命周期缺省 2 小时（`internal/gongfeng/oauth.go:1-3,23-25`）。刷新由每用户互斥 gate 串行化：距过期不足 10 分钟才刷、单次刷新 20 秒超时、失败后 1 分钟内直接复用旧值（`internal/repo/gongfeng_credential.go:14-38,59-71`）。
- **Git SSH 密钥**：`GET/PUT/DELETE /api/users/:id/git-ssh-keys` 只能管理本人；每 `host[:port]` 一条（迁移 `migrations/028_git_ssh_credentials.sql`），名称 ≤80 字符，私钥经 `NormalizeSSHPrivateKey` 归一后落库、API 回读只给描述不给私钥（`internal/httpapi/git_ssh_keys.go:17-86`）。
- **plain git_token 已退役**：迁移 036 把存量明文个人 token 搬入 `user_git_http_credentials`（github.com），迁移 037 清空 `user_configs.git_token` 并删除 `expose_to_workspace` 开关——执行不再回落旧字段；部署适配器的 `oauth2:`/`private:` 刷新型授权保留在 user_configs，以只读 managed 凭据形态经主机凭据解析器暴露（`migrations/036_git_http_credentials.sql:19-27` · `migrations/037_retire_plain_git_token.sql:1-20`）。工蜂 PAT 校验端点 `GET/POST /api/users/:id/git-token/verify`（GET 校验已存令牌、POST 校验未保存的输入）目标固定为工蜂 v3 API，要求 `read_repository write_repository` 两个 scope（`internal/httpapi/git_token_verify.go:16-24,41-80`）。

## 凭据清扫与脱敏

每条借出凭据的命令结束后（defer）执行工作区清扫：删除各私有 HOME 下的凭据文件（`.git-credentials`、`.netrc`、`_netrc`、`.config/gh`、`.config/glab-cli`、`.config/tea`），从 HOME 的 `.gitconfig`/`.config/git/config` 与工作区内每个 git 检出的 `.git/config` 中去掉 HTTPS URL userinfo、删除携带 userinfo 的 `url.*` 段、unset `Authorization` extraheader——这些配置会随工作区快照传给下一节点（`internal/runtime/run_git_credentials.go:101-111`、`internal/runtime/git_workspace_scrub.go:21-65`）。清扫以 `os.OpenRoot` 锚定 HOME 防符号链接父目录把删除引向别处，git 配置编辑用 `--file` 且 `GIT_CONFIG_NOSYSTEM=1`、全局配置指 `/dev/null`，被清理的配置文件本身无法让 git 执行程序（71-118、142-146）。

输出侧对令牌原始值、URL query/path 转义值、`base64(user:token)` 三种形态全部替换为 `[redacted]`，工具事件流经同一过滤（`internal/runtime/run_git_credentials.go:123-143`）。Docker 沙箱内的 HOME 路径先映射回宿主再清扫（101-108）。

## gitegress 出网白名单与 SSRF 防护

`internal/gitegress` 是控制面对「用户可任意命名主机」的 HTTP 出网通道——Git Token 验证（`internal/httpapi/git_http_credentials.go:26`）、对话工作区 MR 直开（`internal/httpapi/assistant_workspace_mr.go:39`）、外部 MR 状态跟踪（`internal/tracker/external_mr.go:81`）；沙箱/工作区流量不经此（包注释 `internal/gitegress/gitegress.go:1-5`）。防护要点（39-100）：

- 每条连接在 DNS 解析后的实际拨号地址上以 `Dialer.Control` 钩子校验，杜绝「域名解析到已审地址、再连别处」。
- 默认只允许公网单播地址：拒绝私网、回环、链路本地，并显式拒绝 0.0.0.0/8、100.64.0.0/10（CGN）、192.0.0.0/24、198.18.0.0/15（基准测试段）、64:ff9b::/96、2001:db8::/32 等非全局前缀。私网 GitLab 等内网主机须由操作者列入 `AGENTFLOW_GIT_EGRESS_ALLOW_CIDRS`。
- 重定向不自动跟随（返回 `http.ErrUseLastResponse`），不用代理（`Proxy: nil`，代理会代替客户端连接从而绕过校验），禁用 keep-alive 使每次调用都按当前允许表重查。

## 仓库原生配置的风险面与权限边界

绑定仓库的内容在沙箱内按各 Agent CLI 原生规则生效：`AGENTS.md`/`CLAUDE.md` 指令、`.codebuddy/`、`.claude/settings.json`（hooks 与环境变量）、`.mcp.json` 都能在无人值守的 SOP 运行中启动命令或 MCP server，平台明示只绑定内容可信的仓库（`docs/deployment.md:84`）。早期版本曾把 `AGENTS.md`、`.mcp.json` 等加入 `.git/info/exclude` 屏蔽，该 mask 已退役，现仅清理旧安装的遗留条目；当前运行时排除的只有 `.agentflow/` 自身（`internal/runtime/git_isolation.go:21-36,109-149`）。MCP 资产经 `PrepareMCPCall` 物化到工作区 `.agentflow/runtime/mcp-servers.json`（0600，含 HTTP MCP 的认证 headers），由 helper 二进制按文件读取，不经环境变量（`internal/runtime/mcp_call.go:57-107`）。

权限边界为明示的可信团队模型：Compose 把宿主 docker.sock 挂进平台容器，等价于宿主 root；能跑 SOP 的账号就能在本机容器内执行代码，因此「只给信任的人开账号、不暴露到不可信网络」，不用于隔离互不信任的租户——登录用户可列出实例内全部项目、需求与运行（`docs/deployment.md:84,117`）。不挂 socket 的部署可移除 `docker.sock` 卷与 `AGENTFLOW_LOCAL_SANDBOX`，改连独立 worker 或执行机器（`docs/deployment.md:84`）。Runner/CloudRunnerPool 的执行拓扑见 deployment-and-operations.md，沙箱 profile 与 Dockerfile 资产的管理面见 api-mcp-and-assets.md。
