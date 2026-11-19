# 腾讯 LoopForge 交付平台能力

源码基线为 `451d38c8016d5e6e225909d21cca8071baf10412`（2026-11-19，v0.4.0 线）。LoopForge 是腾讯开源（MIT）的可自主部署团队工作台，定位「self-hosted coding-agent delivery」：编排 10 种编程 Agent CLI，在 Docker 沙箱里按 SOP（Agent、脚本、人工关口、子 SOP、预览构建组成的 DAG）交付软件，产物以 PR/MR 或直推共享分支落地，全过程挂在「需求」上做留痕与成本统计。`README.zh-CN.md:37-39` · `docs/architecture.md:5-17`

## 能力总览

平台提供两种等价工作方式：与 Main Bot 对话（按需开沙箱工作区、把项目角色作为原生子 Agent 调用）与运行 SOP（引擎按 DAG 执行节点，每次运行独立沙箱），两者改动都归属同一需求实体并计入交付与成本统计。`README.zh-CN.md:41-50`。核心子系统：SOP 引擎（图调度、租约、打回返工、恢复）、执行器 Provider 层（10 种 CLI 的凭据与配置物化）、沙箱层（Docker / native bwrap / seatbelt，加执行机器 Runner）、对话工作台（审批模式、工作区、排队与引导）、HTTP/MCP API（116 个操作，OpenAPI 3.1 契约）、交付跟踪（GitHub PR / 工蜂 MR / TAPD 同步）。技术栈为 Go 1.26 + gin + gorm + MySQL 8.4，前端为 Go embed 的原生 JS 界面，外加 React/Vite 构建的 chatbot 聊天前端。`go.mod:1-18` · `compose.yaml:2-14` · `web/embed.go:6-8` · `Dockerfile:7-15`

## 执行器与 Agent CLI 接入

Provider 接口是执行器差异的唯一归属点：`Materialize`（往工作区物化文件）、`Prepare`（产出 CommandSpec argv）、`Protocol`（CLI 事件流适配器）、`SandboxRequirements`（沙箱需要的状态目录/私有 HOME）、`RunBuiltin`、`StartObservation`、`SystemHooks`（Provider 自有 hook 合并进角色 hook 前渲染）。`internal/runtime/provider.go:52-63`。注册表内置四家专门 Provider（claude-code、codebuddy、codex、mock），其余 7 种 Agent CLI 共用一个泛化 Provider；未知 kind 回落到 `generic-json-v1` 协议的 baseProvider。`internal/runtime/provider.go:148-166`

| CLI                       | Kind                   | 凭据与接入方式                                                                                                                                                               |
| ------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CodeBuddy                 | `codebuddy`            | 个人 Key 或管理员平台共享 Key；Docker 镜像内置。平台自有入口（澄清、通知、Bot 回复、运行评测）固定用 CodeBuddy，其他 CLI 的模型在这些入口直接 400。`README.zh-CN.md:114-124` |
| Codex                     | `codex`                | 个人 Key；连接的执行机器可用本机登录（runner login 写回）。镜像内置。`internal/runtime/runner_login_writeback_codex_probe_test.go`                                           |
| Claude Code               | `claude-code`          | 个人 Key 或执行机器本机登录；首次使用从 npm 安装并缓存。`internal/runtime/claude_install.go`                                                                                 |
| OpenCode / Kimi Code / Pi | `opencode` `kimi` `pi` | 仅个人 Key；SOP 沙箱内首次使用从 npm 安装。`internal/runtime/cli_ondemand.go`                                                                                                |
| DeepSeek Harness          | `dsh`                  | 仅个人 Key；镜像内置 `@deepseek-ai/dsh@0.2.2-rc.1`，用 launcher `--patch` 注入模型与 MCP 配置。`internal/runtime/agent_cli.go:526-600`                                       |
| Cursor CLI / Antigravity  | `cursor` `agy`         | 仅个人 Key；首次在对话中使用时经厂商脚本安装，不装进 SOP 沙箱。`README.zh-CN.md:123`                                                                                         |
| ZCode                     | `zcode`                | 仅个人 Key；不内置，需装到服务或执行机器 PATH。`internal/runtime/agent_cli_zcode.go`                                                                                         |

7 种 Agent CLI 每次运行在私有 HOME（`<workspace>/.agentflow/private-home/<name>`）里生成模型与 MCP 配置，一律使用需求责任人个人配置的 Key/Base URL；宿主登录类环境变量（`CURSOR_API_KEY`、`DEEPSEEK_API_KEY`、`KIMI_*`、`OPENCODE_CONFIG` 等约 30 项）在子进程一律清除，防沙箱读到宿主身份。`internal/runtime/agent_cli.go:21-29,99-119,320-322`。凭据物化按各家原生格式写文件：OpenCode 写 `opencode.json` provider 段（按 chat/responses/messages 协议选 AI SDK 包）、Kimi 写 `config.toml`（含 PreToolUse 审批 hook）、Pi 写 `models.json`、Antigravity 写 `.gemini/antigravity-cli/settings.json` 或 LLM gateway 环境变量、dsh/ZCode 走各自 patch/配置入口，MCP server 分别渲染成各家自己的配置文件。`internal/runtime/agent_cli.go:374-516`。私有 HOME 用 `os.Root` 逐级 Lstat 校验防符号链接逃逸。`internal/runtime/agent_cli.go:327-367`。每家 CLI 有独立的思考强度取值表与可选协议集（OpenAI chat / OpenAI responses / Anthropic messages / Gemini）。`internal/domain/agent.go:12-28,36-49`

## SOP 编排模型

SOP 定义为节点 + 边的 DAG，节点类型五种：`agent`（角色执行）、`script`/`command`（shell/python 确定性步骤）、`approval`（人工关口）、`sop`（子流程）、预览构建（静态站点构建归档，实现为带固定产物契约的节点）。`internal/engine/workflow_graph.go:189-216` · `internal/domain/preview_build.go:70-89`。DAG 校验用 Kahn 拓扑排序拒环，返工必须走显式 `rejectTo` 边。`internal/engine/workflow_graph.go:242-274`。就绪调度按入边依赖全 succeeded 推进，ready 分支并行执行，取消后重跑单分支会恢复被取消的兄弟分支。`internal/engine/workflow_graph.go:11-32` · `docs/architecture.md:10`

节点失败策略 `onFailure ∈ {fail, reject, human, loop}`，重试策略 `retryStrategy ∈ {targeted_fix, full_redo}`，附带 `maxAttempts`/`maxReworks` 上限与 `executionScope`（run 工作区根或逐仓库检出）。`internal/engine/workflow_graph.go:217-225` · `internal/domain/workflow.go:70-77`。节点声明产物契约（`ArtifactOutputs`：名称、工作区相对路径、mediaType、required），引擎校验产物存在后节点才算完成。`internal/domain/workflow.go:94-101` · `internal/engine/workflow_graph.go:226-236`

角色（AgentDefinition）是可复用单元：提示词、规则、Skills、MCP server 绑定、平台 MCP 开关、KnowledgeBase 只读知识库、生命周期 Hook（编译进 Claude Code/Codex/CodeBuddy 原生 hook 配置）、执行器/模型/思考强度、自纠错 Loop 策略、人工介入点、产物契约与门禁；同一角色既能当 SOP 节点也能当对话子 Agent。`internal/domain/agent.go:64-135`。Loop 策略在单次调用内迭代：门禁不过带反馈重跑，`maxIterations` 至少 1，耗尽按 `fail/human` 收场。`internal/engine/node_execute.go:708,820-1006`。子 SOP 嵌套上限 6 层并做循环引用检测，子运行与父运行共享同一工作区检出，产物按契约按名交接（重跑取最新）。`internal/engine/sop_node.go:14,157-187,256-307`

角色门禁（VerificationGate）三种模式：`command`（在声明作用域跑 shell，git 类命令自动改写为仓库作用域）、`manual`（人工）、`mr`（无命令；引擎查询托管平台，要求每个有新提交的仓库都存在携带推送 tip 的开放或已合入 MR，查不到就转人工）。`internal/domain/verification.go:10-20,73-108` · `internal/engine/gate_mr.go`。Agent 节点还必须通过 MCP 工具 `submit_gate_result` 提交结构化终态（pass/rework/fail/human + reason + findings），提示词由引擎强制注入，只有工具调用成功节点才算完成；这是随命令分发的 `agentflow-gate-mcp` 二进制提供的。`internal/engine/gate_submit.go:107-128` · `cmd/agentflow-gate-mcp/main.go` · `internal/gatemcp/server.go`

## 审批与可恢复运行

人工关口：节点进入 `waiting_approval`，运行转 waiting；操作面有 Approve（放行并落 decision.md 产物）、Reject（打回 `rejectTo` 指定环节）、Retry（带原因重试当前节点）、Pass（仅失败脚本节点可人工标记通过不重跑）、Pause/ResumePaused、Cancel、RefreshRunSOP（运行中换流程定义）。`internal/engine/run_ops.go:109-268,271,359,637,818`。所有决策写入 decision 产物与控制遥测，人工附言可追溯。`internal/engine/run_ops.go:169-176`

多实例安全用「运行租约 + Generation 写栅栏」：节点结果提交时校验运行 Generation 与节点存活状态，租约被接管后旧实例的迟到结果既不覆盖重置也不重复调度；服务重启后 `ResumeInterruptedRuns` 恢复中断运行，部署/暂停类中断只停车不消耗 MaxAttempts。`internal/engine/node_outcome.go:27-42` · `internal/engine/run_recovery.go:66-107,254` · `internal/engine/run_start.go`。工作区有检查点/恢复链路：对话工作区按轮次持有租约、轮末或切换前保存快照，已回收工作区可从快照原地恢复。`docs/conversation-workspaces.md:26-34` · `internal/runtime/workspace_checkpoint.go`

对话（Main Bot）侧是另一套审批面：平台写入与沙箱外写入走三档确认模式——`confirm`（默认，草稿卡片由用户确认）、`assisted`（独立模型审查操作与对话授权后代批，不过则降级人工）、`auto`（自动执行）；危险工具（`_delete/_publish/_dispatch/_start/_cancel/_reject/_run/_restore/_pass/_retry/_pause/_resume/_reopen` 结尾）在 assisted 下被网关拦截转草稿，带依赖警告的草稿任何模式都不自动执行。`internal/httpapi/assistant_approval.go:17-60,74-90`。CLI 进程内注入 PreToolUse hook（Python 脚本回调平台网关）审批沙箱外写入：网关重试 120 秒、硬上限 570 秒（低于各家 CLI 的 hook 超时下限），CodeBuddy/Claude Code 走 `--settings`，ZCode/Kimi/dsh 各自写进原生 hook 配置。`internal/runtime/conversation_approval.go:16-26,28-124` · `internal/runtime/agent_cli.go:486-491`

## 沙箱隔离与权限模型

Docker 沙箱容器创建参数：`--init --cap-drop=ALL --security-opt no-new-privileges`，工作区目录 bind 到 `/workspace`；可选 `ReadOnlyRootFS` 加 `--read-only --tmpfs /tmp:rw,noexec,nosuid,size=256m`；网络由 `AGENTFLOW_DOCKER_NETWORK` 显式指定（Compose 默认项目网络），无该变量时不附加网络；宿主服务为非 root 时默认 root 镜像降级为该 UID/GID 运行。`internal/runtime/sandbox_docker.go:706-760`。命令经 `docker exec` 进容器，`sh -lc` 包一层注入 helper/工具链 PATH；容器按名字与 bind 源路径判断所有权回收，孤儿容器与镜像缓存由 20 秒级清扫循环回收。`internal/runtime/sandbox_docker.go:133-219,430-499` · `internal/engine/workspace_cleanup.go:371-399`

权限边界明示为「可信团队，不是多租户隔离」：Compose 把宿主 Docker socket 挂进平台容器，等价于宿主 root；平台强制 `AGENTFLOW_LOCAL_SANDBOX=docker` 让所有任务（含 local profile）都进沙箱容器；仓库内容里的 `AGENTS.md`/`.claude/settings.json`/`.mcp.json` 等原生配置会在沙箱内生效，只绑定可信仓库；不用 socket 时可拆掉挂载、改连独立 worker 或执行机器。`docs/deployment.md:84-88` · `README.zh-CN.md:129`

Git 凭据按轮注入：HTTPS 走 `GIT_ASKPASS` 脚本（脚本不含令牌，按提示里的主机精确匹配 `github.com` 才应答 `x-access-token`），`GH_TOKEN` 供 `gh`；SSH 私钥按 `host:port` 绑定、只存在于平台进程内存的临时 ssh-agent，宿主公钥必须固定（GitHub 内置公钥 + 管理员 `AGENTFLOW_GIT_SSH_KNOWN_HOSTS`）；提交身份自动生成；令牌在工具结果与回复中脱敏。`docs/conversation-workspaces.md:15-24`。执行机器（Runner）以租约协议领任务，支持个人执行机器与平台池（CloudRunnerPool 按标签/项目路由，Required 模式下控制面不执行任何节点）。`internal/repo/runners.go:527-561` · `internal/engine/cloud_pool.go:12-25`

Native 沙箱用于执行机器本地：Linux 用 bwrap（布局同 Docker：HOME 私有、cwd 挂工作区、宿主其余只读、Docker 守护可达），macOS 用 seatbelt 策略（运行工作区/临时目录/HOME 可写，审批 hook 文件拒绝篡改，其余只读）。`docs/conversation-workspaces.md:45-50` · `internal/runtime/conversation_seatbelt_test.go`

## 交付与需求闭环

内置后端/前端/缺陷修复 SOP 在人工验收与交付汇总之间有「发起 MR」节点：提交工作分支、推送、开 MR/PR，链接/分支/SHA 写入 `mr-body.md`；其 command 门禁检查每个可写仓库的干净检出与远端分支同步，另有 `mr` 模式门禁核验 MR 存在且携带推送 tip。`CHANGELOG.md:13-15` · `internal/engine/gate_mr.go`。未配置 PR 合入集成时直推合入共享分支（`mode=direct` 语义）：集成例程按锁串行，把工作分支合入集成分支并直推，或经工蜂 MR 自动合并。`internal/engine/integrate.go:53-180`。交付跟踪轮询 GitHub PR（`findPull`/`refreshDelivery`）与工蜂 MR 状态，合入默认分支后需求转完成；对话工作区里 Agent 自己推的 PR 由平台按「作者 + 时间 + 头提交匹配本地分支 + 未被跟踪」自动登记到需求。`internal/tracker/github.go:161-310` · `docs/conversation-workspaces.md:62-66`

## 架构分层与技术栈

| 层          | 位置                                                               | 职责与技术                                                                                                                                                                                                                                                      |
| ----------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 服务进程    | `cmd/agentflow`                                                    | Go 单二进制，`-role api/worker/all` 三角色；包含 `cmd/agentflow-runner`（执行机器守护）、`cmd/agentflow-mcp`（公共 MCP）、`cmd/agentflow-gate-mcp`（节点终态工具）、`cmd/loopforge-account`（命令行建号）。`docs/architecture.md:5-9` · `cmd/agentflow/main.go` |
| SOP 引擎    | `internal/engine`                                                  | 图调度、租约、并行分支、打回返工、门禁执行、工作区生命周期与交付。`docs/architecture.md:10`                                                                                                                                                                     |
| 持久化      | `internal/repo` + `migrations/`                                    | gorm + MySQL，按业务域一个 repository；44 个显式 SQL 迁移 + 启动 AutoMigrate。`docs/architecture.md:11` · `migrations/`                                                                                                                                         |
| HTTP/MCP    | `internal/httpapi` + `internal/mcpserver` + `internal/application` | gin handler 按域拆分（157 个非测试文件）；116 个操作同时暴露为 REST 与 MCP 工具（Streamable HTTP `/mcp`），有 OpenAPI 3.1 契约。`internal/application/operations.go:19-78` · `internal/mcpserver/server.go:168-176,283`                                         |
| 运行时/沙箱 | `internal/runtime` + `internal/runner`                             | 执行器协议、凭据、隔离、产物、浏览器（CDP）工具、检查点；Runner 负责执行机器上的检出/执行/集成。`docs/architecture.md:13`                                                                                                                                       |
| 前端        | `web/`（embed）+ `chatbot/`（React+Vite 构建到 `web/native-chat`） | 管理界面为无框架原生 JS + vendored Monaco，中英双语；聊天前端独立 React 包。`web/embed.go:6-8` · `Dockerfile:7-15`                                                                                                                                              |
| 旧版 Local  | `local/`                                                           | Python CLI（Classic/Portable 工作流），已标 Legacy。`README.zh-CN.md:192-204` · `local/pyproject.toml`                                                                                                                                                          |

上游是腾讯内部「工蜂」（gongfeng）平台的开源导出：模块名保留 `agentflow`、环境变量 `AGENTFLOW_*`、目录 `internal/gongfeng`/`internal/tracker`（工蜂/TAPD 适配）以降低上游合并冲突；开源评审记录显示 1718 个源 blob 做过来源核对。`docs/architecture.md:3,19` · `docs/validation.md` · `docs/upstream-sync.md`

## 扩展与集成面

- REST + MCP 双暴露：全部 116 个操作（项目/仓库/需求/任务/角色资产/运行与审批/统计/定时任务/同步）既走 HTTP 也作为 MCP 工具，`capabilities_get` 与 `/api/openapi.yaml` 自描述；认证为密码 Cookie 会话或个人 Bearer Token（`afp_`），请求体上限 2 MiB。`internal/application/operations.go:19-21` · `docs/api/README.md`
- 角色资产可插拔：规则、Skills（SKILL.md 前置元数据检测）、外部 MCP server（JSON 导入）、自定义 Dockerfile、环境安装脚本、沙箱 profile 均为平台内资产，按项目共享或私有。`internal/application/operations.go:61-78` · `internal/runtime/skill_frontmatter_detect_test.go`
- 平台自身以保留 MCP server（`agentflow-platform`）把业务操作作为工具给角色；KnowledgeBase 走只读 MCP + 短时效项目级 token。`internal/domain/agent.go:59-87` · `internal/runtime/platform_mcp.go`
- 新增第三方 CLI 不是纯配置面：Provider 注册表与 `AgentCLIExecutorKinds` 在代码里固定，新 CLI 需要改 Go 代码（Provider、凭据物化、MCP 配置路径、effort 表）；ExecutorDefinition 只能在已注册 kind 上配 binary/args/模型。`internal/runtime/provider.go:148-166` · `internal/domain/agent.go:25-28,137-147`
- AI 定时任务带独立执行历史（每任务上限 200 条）、会话模式、共享任务市场（版本化模板）；统计数据可导出静态 HTML/SVG，Token 成本按公开标准价核算。`internal/repo/schedule_job_executions.go:12-14` · `docs/token-pricing.md`

## 部署与运维

`./start.sh` 直接拉 GHCR pin 镜像（当前 `ghcr.io/tencent/loopforge:0.4.0`），Compose 起 MySQL 8.4 + 平台容器，无需本地 Go/Node；数据目录 bind 到容器内同一路径（Docker bind 由宿主守护解析）；国内可 `MIRROR=<host>` 走镜像站并按 digest 核对。`compose.yaml:17-60` · `README.zh-CN.md:75-89`。默认监听 `0.0.0.0:8090`，首个账号成为管理员，`AGENTFLOW_ALLOW_SIGNUP=false` 关自助注册；明确面向可信团队：登录用户可读实例内全部项目数据。`docs/deployment.md:109-127`

上界设计（有界资源，超限策略显式）：

- 沙箱容器：失败运行空闲容器 30 分钟、waiting 运行 2 小时后丢弃；空闲对话工作区按扫描周期保存快照后回收。`internal/engine/workspace_cleanup.go:405-411`
- 定时任务执行历史每任务最多 200 条，插入时修剪；统计明细按保留窗口删除。`internal/repo/schedule_job_executions.go:14,60-75`
- 日志与流：运行日志按字节截断、流式输出按 UTF-8 字符边界双侧截断；以 `_API_KEY/_TOKEN/_SECRET/_PASSWORD` 结尾的环境变量在日志与遥测全量脱敏。`internal/engine/run_events.go:207,281` · `CHANGELOG.md:25`
- 提示词超过 96 KiB（低于 Linux MAX_ARG_STRLEN）转 stdin 发送；gate result 字段各 4 KB、findings ≤50 条。`internal/runtime/provider.go:99-130` · `internal/engine/gate_submit.go:71-78`
- 慢网超时：clone 停滞 5 分钟/总量执行机器默认 10 分钟、docker build 停滞 10 分钟，均可用环境变量调。`docs/deployment.md:84-96`
- 磁盘治理有已知未收口项：每次平台构建的工具链目录约 200 MB 不自动删除，升级后需手删旧 `cli/toolchain/<build>/`；CodeBuddy 插件市场已从每会话 72 MB 降为不下载。`CHANGELOG.md:22-28`
- 升级路径明确：`./start.sh pull` 复用安装脚本、重放 AutoMigrate 建不了的生成列与 seed；需要手工执行的迁移在部署文档分级列出。`CHANGELOG.md:29-30` · `docs/deployment.md:144-153`

## 成熟度评估

- 版本与节奏：CHANGELOG 记录 0.3.0（platform edition）到 0.4.0 共 10 个平台版本，另有 `local-vX.Y.Z` 独立线；0.4.0（2026-11 前后）仍在密集迭代，条目粒度到具体缺陷与迁移说明，发布说明附镜像 digest。`CHANGELOG.md:5-187`。GitHub star 数无法从本地 clone 验证（未验证）。
- 测试：881 个 Go 测试文件、3626 个测试函数；`e2e/api` 21 个 Node 测试套件（含 45-delivery-model 四角色真实交付链路验收）；`webtest` 前端回归带覆盖率阈值；docs/validation.md 记录了源出处核对（1718 blob）、托管 CI、gitleaks、govulncheck（0 漏洞）与 license 审查。`e2e/api/` · `webtest/coverage-threshold.json` · `docs/validation.md` · `README.zh-CN.md:169`
- 文档：`docs/` 按主题分篇（部署、对话工作区、定时任务、Token 口径、API 五篇、验收矩阵、发布就绪、开源范围、上游同步），含中英双语 README/安全政策/贡献指南；管理界面中英双语、聊天前端当前中文。`README.zh-CN.md:225-235`
- 已知边界写得直白：可信团队假设、Docker socket 风险、沙箱非多租户隔离、Local 版 Legacy 化。`docs/deployment.md:84-127` · `README.zh-CN.md:192-204`

## 对 Doot 的启示

对 Doot（Tauri 桌面 agent 工作台）最有参考价值的是四件事：一是「结构化节点终态」——LoopForge 不解析 Agent 文本，而是强制其调用 `submit_gate_result` MCP 工具提交 pass/rework/fail/human，把工作流状态机与 LLM 输出解耦（`internal/engine/gate_submit.go:107`）；二是多 CLI 凭据物化模式——每家 CLI 在私有 HOME 里渲染原生配置文件（`agent_cli.go:374-516`），比逐家做 SDK 适配轻得多，与 Doot 双轨 Provider 思路可互补；三是三档确认模式（confirm/assisted/auto）加 PreToolUse 网关 hook 的「外部写入才审批」边界（`assistant_approval.go:17-38`）；四是运行租约 + Generation 写栅栏与显式产物契约支撑的可恢复多节点工作流（`node_outcome.go:27-42`）。沙箱参数（cap-drop=ALL、no-new-privileges、只读 rootfs+tmpfs）与定时任务历史 200 条/任务这类上界声明也符合 Doot 的上界显形规范。LoopForge 是服务端团队平台，Doot 是桌面单用户，直接平移的是机制而非形态。
