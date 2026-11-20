# LoopForge 部署执行拓扑与运维

源码基线 `6f606cf2a7354f05d1dbf2085f4eb832b7e89ccb`（2026-11-19）。本文写 LoopForge 的部署执行拓扑与运维面：一键安装与 GHCR pin 镜像分发、Compose 拓扑、api/worker/all 三进程角色、执行机器 Runner 的注册/心跳/任务租约协议与 CloudRunnerPool 池路由、执行机器本机登录续期与 managedcli CLI 托管、数据库迁移与升级路径、OTLP 观测、资源上界和 e2e/webtest 验收体系。沙箱容器机制见 ./sandbox-isolation.md，各业务域能力见对应专篇。

## 部署形态：start.sh 一键安装与镜像分发

`./start.sh` 是面向运维的统一入口，命令集为 `up/-d`（安装并后台启动）、`logs`、`stop`（停容器留数据）、`down`（删容器留卷）、`restart`、`pull`（刷新镜像并重建变更容器）、`dev`（源码构建）、`release`（源码安装切回 GHCR 发布镜像），缺省等同 `-d`（`start.sh:2-16,30-71`）。默认路径不构建任何东西，直接使用 `compose.yaml` 内 pin 的 GHCR 镜像；`build` 子命令显式拒绝并提示改用 `dev`（`start.sh:61-65`）。

安装落到 `scripts/install.sh`：检查并按需安装 Python 3/curl（apt/dnf/yum/Homebrew）、Docker（Linux 走 get.docker.com 官方脚本，macOS 走 Homebrew 装 Docker Desktop）、Linux x86_64/arm64 的 Compose 插件（下载 pin 的官方发布并 SHA-256 校验，`scripts/install-compose.py`）；重复执行安全，密钥、数据与目录改动保留（`scripts/install.sh:1-5`）。普通 Linux 用户无直接 Docker 权限时走 `sudo -n docker`（`scripts/docker-access.sh:1-9`）；rootless Docker 用其活动 context 的 Unix socket，远程 Docker context 直接拒绝——沙箱工作区是本机 bind mount（`scripts/install.sh:127-138`，`docs/deployment.md:39`）。安装器生成含唯一密钥的 `.env`，探测并写入 `LOOPFORGE_DOCKER_SOCKET`，起容器后执行 schema 扩展脚本并按用户数提示「创建管理员」或「登录」（`scripts/install.sh:120,195,197-204`）。

国内慢链路用 `MIRROR=<host>`（如 `ghcr.nju.edu.cn`）：`mirror_published_ghcr` 校验 host 形态、从 `.env`/`compose.yaml` 解析 pin 的 `ghcr.io` name:tag 引用，从镜像站拉取后 `docker tag` 回官方名，compose 与拉取策略不变；拉取或打标失败立即退出、不启动，避免半更新状态（`scripts/ghcr-mirror.sh:1-6,7,20,87-95`）。镜像真实性靠发布物核对：GitHub Release 记录镜像 digest，`docker image inspect --format '{{index .RepoDigests 0}}'` 的 `@` 之后应与之一致（`docs/deployment.md:52`）。安装默认拉取策略 `missing`（`LOOPFORGE_PULL_POLICY` 可改），`./start.sh pull` 才强制刷新（`scripts/install.sh:165-177`）。

发布流：在 `main` 上推 `vX.Y.Z` tag、`platform` 工作流通过后触发 `release` 工作流；tag 的 `compose.yaml` 必须已 pin `X.Y.Z`，产物发布为 `X.Y.Z`、`X.Y`、`latest`、`sha-<commit>`，并用 `./start.sh` 对推好的 digest 做冒烟安装（`docs/deployment.md:61`）。

## Compose 拓扑与镜像 pin

`compose.yaml` 定义两服务（`compose.yaml:1-2`）：

- **mysql**：`mysql:8.4`，强制 `utf8mb4/utf8mb4_unicode_ci`，宿主端口只绑 `127.0.0.1:${LOOPFORGE_MYSQL_PORT:-33315}`，数据在 `mysql-data` 卷，健康检查用 `mysqladmin ping`（`compose.yaml:3-19`）。
- **platform**：挂 `platform` profile，镜像 pin 为 `${LOOPFORGE_IMAGE:-ghcr.io/tencent/loopforge:0.4.0}`，注释要求随每次发布同步 bump 此处与 `AGENTFLOW_ISOLATED_IMAGE`（`compose.yaml:20-24`）。默认沙箱复用该镜像（`AGENTFLOW_ISOLATED_IMAGE` 同 pin），无需二次构建 CLI 镜像（`compose.yaml:45`，`docs/deployment.md:80`）。

platform 容器把数据目录按**同一路径** bind 进容器（Docker bind 由宿主守护解析，工作区与 CLI 状态都在其下），并挂载宿主 Docker socket（`compose.yaml:52-57`）；健康检查打容器内 `/api/health`，`restart: unless-stopped`，等 mysql 健康后启动（`compose.yaml:58-67`）。对外端口 `${LOOPFORGE_BIND:-0.0.0.0}:${AGENTFLOW_HTTP_PORT:-8090}:8080`，容器内固定 8080（`compose.yaml:26,28`）。

源码开发栈 `compose.dev.yaml` 叠加在 `compose.yaml` 上：镜像打固定本地 tag `loopforge-platform:local`，避免覆盖 pin 的 GHCR 镜像；`./start.sh dev` 把 `COMPOSE_FILE=compose.yaml:compose.dev.yaml` 持久化进 `.env`，`./start.sh release` 删掉该行切回发布栈（`compose.dev.yaml:1-13`，`start.sh:32-40`，`docs/deployment.md:59`）。

镜像本身是三阶段构建：chatbot 前端与 Go 二进制在 builder 自身平台构建、Go 交叉编译到 `TARGETARCH`，只有最终阶段按目标平台跑，多架构发布因此较快（`Dockerfile:2-29`）。最终镜像基于 `node:22-bookworm`，内置 `@openai/codex@0.162.1`、`@tencent-ai/codebuddy-code@2.167.0`、`@deepseek-ai/dsh@0.2.2-rc.1`（Claude Code 不内置，首次使用从 npm 装，`Dockerfile:30-33`，`compose.yaml:49-50`）；再装入带 SHA256 校验的可重定位 Python（python-build-standalone pin `20261110/cpython-3.12.16`，供无 Python 的沙箱镜像挂用）与 docker 27-cli 的 `docker`/`buildx`（`Dockerfile:39-55`）。镜像内记录构建 commit 标记（`Dockerfile:61-65`），入口为 `/app/bin/agentflow`（`Dockerfile:67`）。

## 部署级环境变量

Compose 注入的平台侧变量（`compose.yaml:27-50`）：`AGENTFLOW_HTTP_PORT`（容器内固定 8080）、`AGENTFLOW_MYSQL_DSN`、`AGENTFLOW_SESSION_SECRET`（必需）、`AGENTFLOW_AUTH_REQUIRED`（Compose 固定 true）、`AGENTFLOW_ALLOW_SIGNUP`、`AGENTFLOW_SECURE_COOKIES`、`AGENTFLOW_GITHUB_CLIENT_ID`、`AGENTFLOW_GIT_SSH_KNOWN_HOSTS`、`AGENTFLOW_ASSISTANT_SESSION_DIR`/`AGENTFLOW_CONVERSATION_DIR`/`AGENTFLOW_CLARIFY_SESSION_DIR`、`AGENTFLOW_ASSISTANT_MODEL`/`AGENTFLOW_ASSISTANT_MODELS`、`AGENTFLOW_PREVIEW_PUBLIC_URL`、`AGENTFLOW_PLATFORM_MCP_URL`（默认 `http://platform:8080`）、`AGENTFLOW_DOCKER_NETWORK`、`AGENTFLOW_LOCAL_SANDBOX=docker`、`AGENTFLOW_ISOLATED_IMAGE`、`AGENTFLOW_RUNNER_BINARY`（模板 `/app/bin/agentflow-runner-{os}-{arch}`）、`AGENTFLOW_GATE_MCP_BINARY`、`AGENTFLOW_RUNTIME_CLI_DIR`。

进程角色与端点（`cmd/agentflow/main.go`、`internal/config/endpoints.go`）：`AGENTFLOW_ROLE`、`AGENTFLOW_INSTANCE_ID`、`AGENTFLOW_RUN_LEASE_TTL`、`AGENTFLOW_EXECUTE_RUNS`、`AGENTFLOW_DRAIN_TIMEOUT`、`AGENTFLOW_MANAGED_CLI_ROOT`、`AGENTFLOW_MCP_TOKEN`；`AGENTFLOW_HTTP_PORT`（API 监听，默认 8080，worker 缺省 `:8081`）、`AGENTFLOW_API_URL`、`AGENTFLOW_CONTROL_URL`、`AGENTFLOW_CONTROL_TOKEN`、`AGENTFLOW_WORKER_URL`、`AGENTFLOW_PLATFORM_MCP_URL`、`AGENTFLOW_PLATFORM_MCP_TOKEN`、`AGENTFLOW_AGENT_TOOL_GATEWAY_URL`（`internal/config/endpoints.go:39-70`）。

执行机器侧（`cmd/agentflow-runner/main.go:30-56`、`internal/httpapi/runners.go:179-181`）：`AGENTFLOW_SERVER_URL`、`AGENTFLOW_RUNNER_BOOTSTRAP_TOKEN`、`AGENTFLOW_RUNNER_STATE_PATH`、`AGENTFLOW_RUNNER_NAME`、`AGENTFLOW_RUNNER_WORKSPACE`、`AGENTFLOW_RUNNER_CONCURRENCY`、`AGENTFLOW_MANAGED_CLI_ROOT`；登录状态目录 `AGENTFLOW_RUNNER_AUTH_DIR`（`docs/runner-login-refresh.md:47-48`）。

慢网与超时（`docs/deployment.md:90-95`）：`AGENTFLOW_GIT_CLONE_STALL_TIMEOUT`（默认 5m）、`AGENTFLOW_GIT_CLONE_TIMEOUT`（平台默认关、执行机器默认 10m）、`AGENTFLOW_DOCKER_BUILD_STALL_TIMEOUT`（默认 10m）、`AGENTFLOW_DOCKER_BUILD_TIMEOUT`（默认关）；Go duration 格式，`0` 关闭；每台主机读自己的环境。企业网关头登录：`AGENTFLOW_TRUST_IDENTITY_HEADERS` + `AGENTFLOW_IDENTITY_HEADER_SECRET`（`docs/deployment.md:69-72`）。

安装器层变量（写入 `.env`，`LOOPFORGE_*` 前缀 + `MIRROR`）：`LOOPFORGE_IMAGE`、`LOOPFORGE_BIND`、`LOOPFORGE_PUBLIC_URL`、`LOOPFORGE_DB_PASSWORD`/`LOOPFORGE_DB_ROOT_PASSWORD`、`LOOPFORGE_MYSQL_PORT`、`LOOPFORGE_DATA_DIR`、`LOOPFORGE_DOCKER_SOCKET`、`LOOPFORGE_PULL_POLICY`、`LOOPFORGE_YES`、`LOOPFORGE_BUILD_FROM_SOURCE`（`scripts/install.sh:120-177`，`docs/deployment.md:37-52`）。注意 `.env` 中已保存的 `LOOPFORGE_IMAGE` 优先于后续 compose pin 变更，升级时要同步改（`docs/deployment.md:41,50`）。

## 进程角色：api / worker / all

单二进制 `agentflow` 以 `-role api|worker|all` 区分角色，`AGENTFLOW_ROLE` 环境变量等价，缺省 `all`，其他值拒绝启动（`cmd/agentflow/main.go:93,382-396`）。

**api/all（控制面）**：起完整 HTTP API、tracker 同步（MR 状态轮询/自动同步）、通知服务、后台任务（会话、澄清、follow-up、handoff），并在进程内私开一个仅回环的 agent tool gateway 监听（`cmd/agentflow/main.go:204-247`）。**worker（执行面）**：不起 API 面，只挂最小 HTTP——`/api/health`、`POST /internal/runs/{id}/interrupt`、`POST /internal/workspace-checkpoint`，供控制面反向下发中断与检查点（`cmd/agentflow/main.go:200-203,367-380`）；worker 通过 `ControlConfig`（`AGENTFLOW_CONTROL_URL`/`AGENTFLOW_CONTROL_TOKEN`/`AGENTFLOW_API_URL`）指向控制面并启动实例心跳（`cmd/agentflow/main.go:201-202`）。两端点解析集中在 `internal/config/endpoints.go`：api 角色监听 `:8080`，worker 监听 `:8081`；`APIBase`/`PlatformBase`/`ControlURL`/`WorkerFallbackURL`/`AgentToolGateway`/`CollectorBase` 各有缺省推导与环境变量覆盖（`internal/config/endpoints.go:39-70`）。多实例要求共享同一 MySQL 与部署配置（`docs/deployment.md:132`）。

**执行开关与并发**：节点沙箱并发上限 `-worker-concurrency` 缺省 8，注入 runtime Manager（`cmd/agentflow/main.go:86,141`）。`executeRuns` 语义：api 角色永不执行节点；all 角色可被 `AGENTFLOW_EXECUTE_RUNS=false` 关掉执行只留 API（`cmd/agentflow/main.go:156-165`）；只有 `executeRuns` 的进程才启动运行认领循环（`cmd/agentflow/main.go:251-254`）。运行级租约 TTL 缺省 30 秒（`AGENTFLOW_RUN_LEASE_TTL` 可调），实例 ID 缺省 `role-host-pid`（`cmd/agentflow/main.go:144-155`）。

**热升级（handover）**：api/all 进程对 `SIGHUP` 执行监听器交接——启动磁盘上的新二进制、把监听 FD 与就绪管道传给它，新进程回报就绪并经 `sd_notify` 成为 systemd MainPID，旧进程停止接新请求、排空在途工作后退出；交接失败则旧进程继续服务（`cmd/agentflow/handover.go:14-27,102-163`）。新进程若继承了监听器，启动恢复会等前任进程真正退出后再恢复中断运行，避免撞上前任仍在收尾的工作（`cmd/agentflow/main.go:232-235`，`cmd/agentflow/handover.go:176-188`）。

**优雅停机**：收到 SIGINT/SIGTERM 后依次——停认领、停 MR/自动同步、取消托管 CLI 更新子进程、`Engine.Drain` 排空本地运行（`AGENTFLOW_DRAIN_TIMEOUT` 缺省 120 分钟，长任务可以跨多次部署）、等待后台在途任务（会话/澄清/follow-up/handoff）、10 秒内关 HTTP（`cmd/agentflow/main.go:258-325,346-356`）。

## 执行机器 Runner 与任务租约协议

`agentflow-runner` 是执行机器上的守护进程：只向平台发起出站 HTTPS（任务面）加一条 WSS 控制通道（低延迟推送），不开任何入站端口；Agent CLI 凭据留在本机（`cmd/agentflow-runner/main.go:19-22`，`internal/runner/daemon.go:26-28`）。启动参数有 `-server`/`-token`（绑定引导令牌）、`-name`、`-state`（缺省 `~/.agentflow-runner/state.json`）、`-workspace`、`-concurrency`（缺省 1，钳位 1..32）、`-heartbeat`（30s）、`-long-poll`（35s，须大于服务端 30s）、`-auto-update`（缺省开）、`-labels`、`-reuse-run-sandbox`（缺省开，一次运行按定义共享沙箱）（`cmd/agentflow-runner/main.go:30-41`，`internal/runner/daemon.go:117-122`，`internal/httpapi/runners.go:78`）。

**接入安装**：平台在 `/runners/install.sh` 直接分发内嵌的 `deploy/bind-cli.sh`（`internal/httpapi/server.go:623-624`，`deploy/deploy.go:1-14`）。脚本用短时效绑定码注册本机，下载对应 OS/架构的 runner 二进制（服务端 `/runners/agentflow-runner` 分发，`AGENTFLOW_RUNNER_BINARY` 支持 `{os}/{arch}` 占位），可 `--service` 装成 launchd/systemd 用户服务，`--upgrade` 原地升级保留绑定与工作区，`--uninstall` 注销并清理（`deploy/bind-cli.sh:9-29`，`docs/deployment.md:134`）。

**注册与会话**：Runner 用引导令牌（`AGENTFLOW_RUNNER_BOOTSTRAP_TOKEN`）注册，上报名称、OS/arch、版本、标签、并发上限与运行时清单（`internal/runner/daemon.go:290-315`）。服务端发 `afr_` 前缀的会话令牌（原始值仅 Runner 持有，库存 SHA-256），TTL 30 天（`internal/httpapi/runners.go:83-84,188-216`）。状态文件原子写（临时文件 + rename），重启复用未过期会话、立即发心跳报在线，避免整段心跳间隔内被误判离线（`internal/runner/daemon.go:219-251,390-396`）；会话被拒时自动重注册（`internal/runner/daemon.go:329-337`）。心跳 30 秒一轮，携带状态/在跑任务数/版本/运行时；服务端 90 秒无心跳判离线（`internal/runner/daemon.go:390-425`，`internal/httpapi/runners.go:80`，`internal/repo/runners.go:422-430`）。机器面接口挂在 `/runners/*`，豁免用户会话鉴权、用 Runner 自身凭证（`internal/httpapi/runners.go:61-75`）；管理面 `/api/runners/*` 另有一组注册/心跳/认领/租约路由（`internal/httpapi/server.go:592-618`）。

**领任务（claim）**：Runner 先长轮询 `WaitForTask` 等到「可能有活」的信号，再在领任务前查平台更新（`-auto-update` 开时），随后发非阻塞 claim；别的 Runner 抢到就等下一个信号（`internal/runner/daemon.go:494-523`）。服务端 `ClaimRunnerTask` 在事务内锁定读最旧的 queued 任务（provider 须在 Runner 上报的可用清单内，`runner_id` 为空或指向自己均可），条件更新置 `leased` + `lease_owner` + `lease_until` + `attempt+1`，`RowsAffected==0` 即没抢到——多个 Runner 同时醒来也只有一个赢家（`internal/repo/runners.go:523-582`）。服务端维护 waiter 注册表做长轮询唤醒，但明确以 DB 认领为唯一事实来源，丢信号无害（`internal/httpapi/runners.go:96-152`）。

**租约续期与回收**：任务租约 TTL 120 秒（`internal/httpapi/runners.go:81`）。Runner 在整个任务期（含克隆、建沙箱、收集产物）每 30 秒续约（`internal/runner/task_lease.go:20-81`，`internal/runner/exec.go:26`）；续约响应捎带 `desiredState`，取消指令随续约到达，免额外轮询（`internal/repo/runners.go:615-633`）。只有租约持有者能 `start`/`complete`（`internal/repo/runners.go:584-602,635-666`）；完成任务时载荷内所有 CLI Key、Git token、SSH 私钥被清空后才落库（`internal/repo/runners.go:668-693`）。服务端每 15 秒清扫：租约过期的任务在 `attempt < maxAttempts` 时重新入队，否则判失败（"lease expired"）并清凭据；离线 Runner 同轮标记（`internal/httpapi/runners.go:82,159-175`，`internal/repo/runners.go:727-759`）。输出事件以 `(task_id, seq)` 为幂等键批量上报，HTTP 重发不会重复入库（`internal/repo/runners.go:761-763`）。

**任务形态**：任务按 `Action` 分派——`cleanup_run`（运行工作区回收，先按 bind 源匹配清掉 `agentflow-rt-` 前缀的孤儿容器再删目录，路径越界拒绝）、`archive_preview`、`pull/push_work_branch`、`integrate`、`align_baseline`、终端命令（脚本节点/门禁）、Agent invocation（重建控制面物化的资产视图后在执行机器跑 CLI）、mock（`internal/runner/daemon.go:551-593,609-685`）；未知 Action 显式失败并提示升级 Runner，绝不回落到 shell 执行（`internal/runner/daemon.go:564-567`）。上传的单个产物上限 1 MiB，服务端同限（`internal/runner/daemon.go:1007-1030,1400-1402`）。

**自更新**：Runner 在领任务前检查平台更新，就绪后以 `ErrUpdateReady` 退出主循环并用 `syscall.Exec` 原地重启自身（`cmd/agentflow-runner/main.go:66-76`，`internal/runner/daemon.go:429-433,494-510`）。

## CloudRunnerPool：按标签/项目路由与 Required 模式

CloudRunnerPool 把「责任人没有默认执行机器」的运行路由到带标签的平台 Runner，而不是控制面宿主（`internal/engine/cloud_pool.go:14-17`）。配置三个环境变量：`AGENTFLOW_CLOUD_RUNNER_LABEL`（空即关池）、`AGENTFLOW_CLOUD_RUNNER_PROJECTS`（逗号分隔项目 ID，`*` 匹配全部）、`AGENTFLOW_LOCAL_EXECUTION=false` 开启 Required 模式（`cmd/agentflow/main.go:167-173`）。

**池成员资格**收紧：只有用平台引导令牌注册（无属主）的 Runner 才能接池内工作——它将收到所有用户的凭据，用户自己的机器不能靠给自己贴标签混入；还须在线、支持上报产物与集成（`internal/engine/cloud_pool.go:105-118`）。选择是在合格成员中随机挑一个（`internal/engine/cloud_pool.go:85-91`）。

**Required 模式语义**：池覆盖的项目里，控制面宿主不再执行任何节点——运行等待池内 Runner 或迁移过去；`AGENTFLOW_LOCAL_EXECUTION=false` 即「本机不执行池项目节点」（`cmd/agentflow/main.go:170-172`，`internal/engine/cloud_pool.go:130-137`）。绑定发生在节点启动前 `bindPoolRunner`：并行首节点加锁绑定、其余节点跟随；池空时发 `execution.waiting` 事件并每 2 秒重试，上限 `poolBindWait` 10 分钟，超时报错要求确认执行机器在线（`internal/engine/cloud_pool.go:28-29,159-234`）。绑定成功写入 `ExecutionMode=Runner/ExecutionPool=Cloud/ExecutionRunnerID` 并发 `execution.bound` 事件，同时丢弃本机沙箱（闲置清扫不会再保留它）（`internal/engine/cloud_pool.go:235-258`）。

**工作区粘性**：节点不推送中间提交，代码改动只存在于那台机器的检出里——已有代码进展的池运行在原 Runner 离线时等待其恢复（同样 10 分钟上限），不换机续跑；无进展的运行换机重新拉代码（`internal/engine/cloud_pool.go:160-207,261-294`）。对话工作区分一次配：首轮选定后即使中途断线也不换机（`internal/engine/cloud_pool.go:63-78`）。会话级已钉死的执行机器不可用时直接报错等原机器（`internal/engine/cloud_pool.go:166-174`）。

## 执行机器本机登录与自动续期

Runner 保管宿主机原凭证，任务只拿到当前 access token 与本次任务的刷新能力，绝不下发上游 refresh token；任务在自己 HOME 里换号或伪造身份，cleanup 都不会写回宿主（`docs/runner-login-refresh.md:6-10`）。三家实现（`internal/runtime/runner_login_manager.go:17-36` 的按 provider 加锁管理器）：

- **Codex**：私有 `auth.json` 里的 refresh token 是随机任务句柄，`CODEX_REFRESH_TOKEN_URL_OVERRIDE` 指向 Runner 临时入口；官方 CLI 自行判断何时刷新，Runner 用宿主原凭证向 OAuth 服务申请；同一旧句柄重试复用原响应（`docs/runner-login-refresh.md:12-16`）。
- **Claude Code**：借 stream-json 的 `oauth_token_refresh` 控制通道回调 Runner，stdin 回 access token。依赖 `local-agent` 入口内部协议（内置版本 pin 2.1.326），初始化失败会提示更新而非把真实 refresh token 发进沙箱（`docs/runner-login-refresh.md:17-26`）。
- **Antigravity**：官方 CLI 在沙箱私有文件里自行刷新；写回宿主前校验 refresh token 与宿主一致、新 access token 经 Google OIDC userinfo 属于原账号、expiry/type 合法，不满足就保留宿主记录（`docs/runner-login-refresh.md:55-64`）。

并发与崩溃安全：同一凭证源用进程内锁 + 跨进程文件锁；刷新前记 journal、收到响应先写私有 journal 再原子替换宿主文件并落盘，最终只留不含 token 的 hash receipt；进程重启先恢复已收到的新凭证，避免重复兑换已轮换的 refresh token；响应丢失时保留旧 token、不自动重兑（`docs/runner-login-refresh.md:29-45`）。登录状态目录缺省在系统用户缓存目录 `LoopForge/runner-auth`，`AGENTFLOW_RUNNER_AUTH_DIR` 可指定持久目录（须在任务工作区外），目录 0700、文件 0600（`docs/runner-login-refresh.md:47-50`）。

## managedcli：平台托管 CLI 版本维护

`internal/managedcli` 只管理**平台自有**的 CLI 安装（worker/all 进程与平台 Runner）；个人 Runner 和容器镜像继续自管二进制（`internal/managedcli/manifest.go:1-3`）。托管的三个 provider：codex（`@openai/codex`）、codebuddy（`@tencent-ai/codebuddy-code`）、claude-code（`@anthropic-ai/claude-code`），安全边界写死不可被任务或本地策略改动：npm registry 固定 npmjs.org、观察窗 24h、维护超时 30 分钟、命令超时 10 分钟（`internal/managedcli/providers.go:9-15,24-37`）。

自动检查窗口固定北京时间每日 04:00 加按 root+日期哈希散列的 0–600 秒抖动；跨窗口启动补跑一次、不补欠账（`internal/managedcli/scheduler.go:59-75`）。候选版本取 npm `dist-tags.latest`，必须稳定 semver；发布不足 24h 时退到成熟的次新版本；弃用版、无 SHA512 integrity、无发布时间的候选一律拒绝（`internal/managedcli/registry.go:28-55`）。安装后先验证（help/flag 探测；Claude Code 的 `--system-prompt-file` 是隐藏参数，用「未知选项负控 + 缺文件正控」双探针确认，`internal/managedcli/argument_probe.go:9-18`），通过才发布为 Current。

并发协调用文件锁两级：认领侧持共享 usage 锁跨整个「HTTP 认领—版本 pin—任务—完成上报」；维护先独占 intent 锁关门、再独占 usage 锁等存量任务排空，长轮询读者不会被写者饿死；完整更新另有独立 updater.lock（`internal/managedcli/coordinator.go:19-31,52-72`）。每次运行用 `PinInventory` 把完整版本清单钉在 agent 可控工作区之外，旧版本与 pin 不自动删除以支持可恢复运行（`internal/managedcli/manifest.go:80-82`）。HTTP 客户端只允许 https 且最多 5 跳重定向（`internal/managedcli/updater.go:38-53`）。

进程侧接线：worker/all 且执行运行的进程设置 `AGENTFLOW_MANAGED_CLI_ROOT` 才启动每日更新循环，api-only 与个人 Runner 不参与（`cmd/agentflow/main.go:358-365`）；Runner 配置该根时用托管清单做运行时发现（`internal/runner/daemon.go:341-356`）。人工维护走同二进制 CLI：`agentflow -cli-action status|update|rollback`（rollback 须 `-cli-provider`），总超时 `-cli-timeout` 缺省 80 分钟；rollback 只能显式触发，任务/模型错误不会回滚（`cmd/agentflow/main.go:94-96`，`cmd/agentflow/cli.go:15-55`，`internal/managedcli/updater.go:71-79`）。

## 数据库迁移与升级

MySQL 是唯一数据源：`repo.Open` 缺 DSN 拒绝启动，自动补 `utf8mb4/utf8mb4_unicode_ci` 与 `parseTime=true&loc=UTC`，连接池 32/8/30 分钟（`internal/repo/repo.go:227-256`）。启动时只跑**增量 DDL**：用 gorm Migrator 补缺失的表/列/索引（含 BotInteraction、页面反馈两张表的 utf8mb4 建表），绝不 ALTER 既有列——避免整库 AutoMigrate 把 JSON 列改写 longblob 之类破坏（`internal/repo/automigrate.go:10-59`）。schema 基线、数据迁移与 seed 都是 `migrations/` 下的手工 SQL，应用启动不执行（`internal/repo/repo.go:258-262`）。当前共 **43 个显式 SQL 迁移**（另有 `migrations/seed/` 两个 seed），编号到 038、存在 007/016/018/024/036 双文件（`migrations/`）。

安装器与 `./start.sh pull` 自动补三样 AutoMigrate 建不出来的东西：迁移 001 的 `run_telemetry.adapter`/`run_logs.level` 生成列及索引（经 `scripts/install-observability-schema.sh`）、`migrations/seed/*.sql` 的 INSERT IGNORE 起始目录、031 的内置 Dockerfile 更新，全部可重复执行；`pull` 在容器重建后重跑，正是为了让旧数据卷拿到新镜像会读的列（`scripts/install-schema-extensions.sh:1-16`，`start.sh:53-55`，`docs/deployment.md:142`）。

升级操作：先 `git checkout vX.Y.Z` 再 `./start.sh pull`——新 `compose.yaml` 同时带来镜像 pin 与新增平台配置；`pull` 单独跑则保持 pin 版本；源码构建升级需重跑 `./start.sh dev`（`docs/deployment.md:43-50`）。其余迁移按部署文档分三档：装好即自动覆盖（001/seed/031）、升级须手工跑一次（如 009 的表转换）、按需的历史回填（如 016/021），内置 SOP 模板的 016/033/038 也在此列（`docs/deployment.md:146-174`）。外部自管 MySQL 要先审 001 的生成列再手工应用（大表会重建）（`docs/deployment.md:144`）。

## OTLP 观测

观测面是「平台内建收集」而非外发：API 暴露 `POST /api/otel/*path`（只接受 `/v1/traces` 后缀），仅回环地址可写、外部来源 403；支持 gzip，请求体上限 16 MiB（`internal/httpapi/server.go:494,794-821`）。解析器同时接受 OTLP JSON 和手写 protobuf 解码，把 span 连同 resource 属性转成统一 TelemetryEvent，按 `agentflow.run_id`/`agentflow.node_id` 挂回运行；span.type 映射 tool/model/lifecycle 三类，status code 2 转错误（`internal/observability/otlp.go:59-71,73-163,223-229`）。入口按 runID 过滤：没有活跃运行的 span 直接丢弃（`internal/engine/run_events.go:28-50`）。

适配器注册表四种：`anthropic-stream-v1`（live 流）、`agent-hooks-v1`（通用 hook）、`codebuddy-hooks-v1`（旧版 hook）、`codebuddy-otel-v1`（OTLP）（`internal/observability/hooks.go:19-22`）。CodeBuddy 走 hook 桥：往工作区写一个 Python hook 脚本（输出 NDJSON）与 `codebuddy-settings.json`，挂 SessionStart/UserPromptSubmit/PreToolUse/PostToolUse/Stop 五类事件；文件用「内容不变不动、变更走 rename」避免并行 CLI 读到半截文件（`internal/observability/hooks.go:24-71`）。Agent CLI 的 OTLP 出口 URL 由 `CollectorTracesURL` 决定：`AGENTFLOW_OTEL_TRACES_ENDPOINT` 整体覆盖，否则 `AGENTFLOW_OTEL_ENDPOINT` 作 base，再否则用 `CollectorBase + /api/otel`，最终拼上 `/v1/traces`；CollectorBase 缺省取 PlatformBase 或 APIBase（`internal/observability/hooks.go:354-363`，`internal/config/endpoints.go:68`）。worker/远端执行走执行器中立的 `IngestWorkerEnvelope` 入口，带 spec 版本校验（`internal/engine/run_events.go:52-90`）；适配器能力清单经 `ObservabilitySpec` 自描述（`internal/runtime/protocol.go:114-125`，`internal/httpapi/server.go:790-792`）。日志与遥测对以 `_API_KEY`/`_TOKEN`/`_SECRET`/`_PASSWORD` 结尾的环境变量全量脱敏（`CHANGELOG.md:26`）。

## 资源上界

Compose 层不设 CPU/内存限额（`compose.yaml`/`compose.dev.yaml` 均无 `mem_limit`/`cpus`/`deploy.resources`）；有界项是健康检查节奏（mysql interval 2s/timeout 3s/retries 60，platform interval 3s/timeout 3s/retries 60/start_period 10s，`compose.yaml:15-19,61-66`）与启动等待 `--wait-timeout 180`（`scripts/install.sh:179`，`start.sh:53`）。资源上界由应用层超时与回收策略承担：

时间类上界：

| 上界                                                  | 值                              | 证据                                                                  |
| ----------------------------------------------------- | ------------------------------- | --------------------------------------------------------------------- |
| worker 节点沙箱并发                                   | 缺省 8（`-worker-concurrency`） | `cmd/agentflow/main.go:86`                                            |
| Runner 任务并发                                       | 钳位 1..32（缺省 1）            | `internal/runner/daemon.go:117-122`                                   |
| Runner 任务租约 TTL / 续期间隔                        | 120s / 30s                      | `internal/httpapi/runners.go:81` · `internal/runner/exec.go:26`       |
| Runner 离线判定 / 清扫周期 / 会话 TTL                 | 90s / 15s / 30d                 | `internal/httpapi/runners.go:80-84`                                   |
| 运行租约 TTL（引擎实例间）                            | 缺省 30s                        | `cmd/agentflow/main.go:148-155`                                       |
| 池绑定等待                                            | 10 分钟                         | `internal/engine/cloud_pool.go:28-29`                                 |
| 停机排空上限                                          | 缺省 120 分钟                   | `cmd/agentflow/main.go:348-356`                                       |
| handover 就绪等待                                     | 60s                             | `cmd/agentflow/handover.go:26`                                        |
| 失败运行空闲容器 / waiting 运行容器                   | 30 分钟 / 2 小时后丢弃          | `internal/engine/workspace_cleanup.go:410-411`                        |
| 慢网：clone 停滞 / clone 总量（执行机器）/ build 停滞 | 5m / 10m / 10m，`0` 关闭        | `docs/deployment.md:90-95`                                            |
| 托管 CLI 维护 / 单命令 / 人工操作超时                 | 30m / 10m / 80m                 | `internal/managedcli/providers.go:13-14` · `cmd/agentflow/main.go:96` |

容量类上界：OTLP 请求体 16 MiB（`internal/httpapi/server.go:813`）；Runner 上传单产物 1 MiB（`internal/runner/daemon.go:1400-1402`）；任务管理列表只取最近 200 条（`internal/repo/runners.go:492-495`）；运行日志按字节截断、流式输出按 UTF-8 字符边界双侧截断（`internal/engine/run_events.go:207,281`）。

已知未收口项：每次平台构建的工具链目录约 200 MB 不自动删除，升级后需手删旧 `cli/toolchain/<build>/`（`docs/deployment.md:18`）。

## e2e 与 webtest 验收体系

**e2e（`e2e/`）** 打真实部署：Node test runner 的 21 个 API 套件（`e2e/api/`，00-smoke 到 90-route-sweep）+ Playwright UI 套件（`e2e/ui/` 5 个 spec：逐页巡检、需求/审批交互、工作台设置、工作区、Skill 市场）+ 公共入口回归（`e2e/public/` 8 个 spec：首启、公共登录、执行器、GitHub 向导等）+ 前端单测（`e2e/unit/`）。`run.sh` 串起 unit → api → ui，收尾跑兜底清理（`e2e/run.sh:1-33`）；每次调用生成唯一 `AGENTFLOW_E2E_RUN_TAG`，清理只动本次资源，并行验收须用不同测试项目（`e2e/README.md:82`）。`local.sh` 用当前检出起一次性平台（自带 MySQL 容器、测试用户/Token、两种沙箱、本机裸仓库），并在表就绪后显式应用迁移 001——迁移不随启动执行，缺列会让运行详情遥测筛选 400（`e2e/local.sh:1-19`，`e2e/README.md:26`）。

凭据与开关边界：API Token 经 `AGENTFLOW_E2E_TOKEN`（及第二非管理员用户 `AGENTFLOW_E2E_TOKEN_B` 验越权）显式传入，付费模型用例默认关闭、`AGENTFLOW_E2E_MODEL=1` 显式开启；不把模型 Key 写进测试源码（`e2e/README.md:28-45`）。覆盖面包括：Runner 真链路（下载、启动、绑定真实 Runner，验证跨节点产物交接与失败场景，`e2e/README.md:56`）、云端执行池路径（`e2e/README.md:57`）、四角色真实模型交付（规划、修复、评审、验收后哈希核对，`e2e/README.md:59`）、UI 真实密码登录巡检（`e2e/README.md:66`）。测试不创建外部 GitHub PR/Issue、不向外部知识库写回、不发送真实企业通知，这些行为需独立配置和授权实测（`e2e/README.md:79`）。

**webtest（`webtest/`）** 是 jsdom 前端回归：`node --test` 并发 4 跑 `webtest/tests/` 下的 56 个 `.test.mjs`，c8 覆盖率门槛行覆盖 85%（`webtest/package.json:6-7`，`webtest/coverage-threshold.json`）。Makefile 提供 `coverage-web` 与 `coverage-e2e` 聚合目标（`Makefile:26-32`）。

**部署面验收**：`scripts/test-install.py` 回归安装器（sudo 选择、直连 Docker、无人值守失败、重复安装、镜像模式、地址输出）；`test-install-live.sh` 用本地构建镜像验证真实 root 与 UID 65534 安装、非回环访问、首账号创建；`test-container.sh` 构建生产镜像起隔离 Compose 项目，验证内置 CLI、跨平台 runner/gate 二进制并跑公共浏览器套件（`docs/deployment.md:204-208`）。发布评审记录在 `docs/validation.md` 与 `docs/release-readiness.md`（依赖审计 govulncheck 0 漏洞等，`docs/validation.md:27`）。
