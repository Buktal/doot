# LoopForge 能力地图

LoopForge 是腾讯开源（MIT）的可自主部署团队交付平台：编排 10 种编程 Agent CLI，在 Docker 沙箱里按 SOP DAG（Agent/脚本/人工关口/子 SOP/预览构建）交付软件，产物以 PR/MR 或直推共享分支落地。平台提供两种等价工作方式——与 Main Bot 对话（按需开沙箱工作区、把项目角色作为原生子 Agent 调用）与运行 SOP——两者改动都归属同一需求实体并计入交付与成本统计（`README.zh-CN.md:37-50`）。上游为腾讯内部工蜂平台的开源导出，保留 `agentflow` 模块名与 `AGENTFLOW_*` 环境变量以降低合并冲突（`docs/architecture.md:3`）。

本目录取代旧总览 `docs/research/loopforge-capabilities.md`（旧基线 `451d38c`），按能力域拆分为子文档；本文仅作索引。

## 源码基线

- commit：`6f606cf2a7354f05d1dbf2085f4eb832b7e89ccb`（2026-11-19，`fix(models): align CLI catalogs and reasoning choices (#1082)`）
- 位于旧调研基线 `451d38c`（v0.4.0 线）之后 5 个提交，主要变更：市场条目凭据认证（#1072）、Docker SOP 补装缺失 CLI（#1077）、工作区仓库上下文按需刷新（#1096）、README 表述调整。
- 源码路径：`D:\GitHub\LoopForge`（只读参考，不构建不运行）。

## 代码布局与技术栈

技术栈：Go 1.26.11 单二进制 + gin + gorm + MySQL 8.4（`go.mod:1-18`；sqlite 依赖仅用于测试存储 `internal/repo/opentest.go:16-32`）；管理界面为 Go embed 的原生 JS（含 vendored Monaco），聊天前端为 React + Vite 独立包，构建产物落到 `web/native-chat`（`web/embed.go:5-6` · `chatbot/vite.config.js:7` · `Dockerfile:7-15`）。

| 区域 | 路径（相对 LoopForge 根） | 说明 |
| --- | --- | --- |
| 服务二进制 | `cmd/agentflow` | 单进程，`-role api/worker/all` 三角色（`cmd/agentflow/main.go:93`） |
| 辅助二进制 | `cmd/agentflow-runner` `cmd/agentflow-mcp` `cmd/agentflow-gate-mcp` `cmd/loopforge-account` | 执行机器守护、公共 MCP、节点终态工具、命令行建号 |
| SOP 引擎 | `internal/engine`（53 个非测试 .go） | 图调度、租约、并行分支、返工、门禁、工作区生命周期与交付（`docs/architecture.md:10`） |
| 运行时/沙箱 | `internal/runtime`（77 个） | Provider 执行器协议、Agent CLI 凭据物化、沙箱、浏览器（CDP）工具、检查点 |
| 执行机器 | `internal/runner` | Runner 侧检出/执行/集成、任务租约续期、CLI 维护 |
| HTTP/MCP | `internal/httpapi`（156 个）+ `internal/mcpserver` + `internal/application` | 按域拆分的 handler；116 个操作 REST/MCP 双暴露（`internal/application/operations.go:15-18`） |
| 持久化 | `internal/repo`（90 个）+ `migrations/` | gorm + MySQL，按业务域一个 repository；43 个显式 SQL 迁移 + 启动 AutoMigrate |
| 领域模型 | `internal/domain`（56 个） | 需求、运行、角色、门禁、交付、统计等契约 |
| 外部集成 | `internal/tracker` `internal/gitwork` `internal/gitegress` `internal/gongfeng` | GitHub/工蜂/TAPD 适配、Git 操作与凭据、控制面出网控制、工蜂 OAuth |
| 支撑子系统 | `internal/schedule` `internal/cronexpr` `internal/knowledge` `internal/notification` `internal/botinteraction` `internal/runeval` `internal/preview` `internal/managedcli` `internal/observability` `internal/procwatch` | 定时任务、知识库、通知、Bot 卡片、运行评测、预览归档、CLI 托管、OTLP、进程组 |
| 前端 | `web/` + `chatbot/` | 原生 JS 管理界面（中英双语）+ React 聊天前端 |
| 测试 | `e2e/` + `webtest/` + 882 个 Go 测试文件 | 21 个 API e2e 套件、Playwright UI 套件、56 个前端回归（含覆盖率阈值 `webtest/coverage-threshold.json`） |
| 其他 | `local/`（Legacy Python CLI）`skills/`（平台自有 Skill 资产）`deploy/` `scripts/` `third_party/` | 旧版本地版、上报外部用量 Skill、CLI 绑定部署与工程脚本 |

## 能力索引

| 文档 | 能力 | 覆盖范围 | 证据起点 |
| --- | --- | --- | --- |
| [./executor-providers.md](./executor-providers.md) | 执行器与 Agent CLI 接入 | Provider 接口（Materialize/Prepare/Protocol/SandboxRequirements 等，`internal/runtime/provider.go:52-63`）与注册表；10 种 CLI 的凭据物化到私有 HOME 原生配置（`internal/domain/agent.go:28`）；各家模型与思考强度目录；按需安装与执行机器本机登录写回 | internal/runtime/provider.go · internal/runtime/agent_cli.go · internal/runtime/agent_cli_zcode.go · internal/runtime/claude_install.go · internal/runtime/cli_ondemand.go · internal/runtime/runner_login_manager.go · internal/domain/agent.go · internal/httpapi/executor_models.go |
| [./sop-orchestration.md](./sop-orchestration.md) | SOP 编排模型 | 节点+边 DAG 的 Kahn 校验与 rejectTo 返工边（`internal/engine/workflow_graph.go:191-271`）；五类节点、onFailure/retryStrategy、产物契约；角色 AgentDefinition 与自纠错 Loop；子 SOP 嵌套上限；command/manual/mr 三类门禁与 `submit_gate_result` 结构化终态；运行评测（runeval）与建议回写；预览构建节点与 tar.zst 归档 | internal/engine/workflow_graph.go · internal/engine/node_execute.go · internal/engine/sop_node.go · internal/engine/gate_submit.go · internal/engine/gate_mr.go · internal/domain/workflow.go · internal/domain/verification.go · internal/gatemcp/server.go · internal/runeval/ · internal/preview/ |
| [./run-approval-recovery.md](./run-approval-recovery.md) | 审批与可恢复运行 | 人工关口操作集 Approve/Reject/Retry/Pass/Pause/ResumePaused/Cancel/RefreshRunSOP（`internal/engine/run_ops.go:47-924`）与 decision 留痕；运行租约 + Generation 写栅栏（`internal/engine/node_outcome.go:36-42`）；中断恢复 ResumeInterruptedRuns；工作区检查点/恢复与空闲回收上界 | internal/engine/run_ops.go · internal/engine/node_outcome.go · internal/engine/run_recovery.go · internal/engine/run_start.go · internal/engine/workspace_checkpoint_stream.go · internal/engine/workspace_restore.go · internal/engine/workspace_cleanup.go · internal/domain/approval_reason.go |
| [./sandbox-isolation.md](./sandbox-isolation.md) | 沙箱隔离与凭据边界 | Docker 容器参数（`--init --cap-drop=ALL --security-opt no-new-privileges`、可选只读 rootfs+tmpfs、显式网络，`internal/runtime/sandbox_docker.go:754-802`）；Linux bwrap / macOS seatbelt native 沙箱；沙箱 profile/Dockerfile/环境安装资产；Git 凭据按轮注入（HTTPS 走多主机 credential helper + 会话中继、SSH 用内存临时 ssh-agent）；宿主环境变量清洗；控制面 Git 出网白名单（gitegress）；可信团队权限边界 | internal/runtime/sandbox_docker.go · internal/runtime/sandbox_local.go · internal/runtime/git_ssh.go · internal/runtime/git_credential_helper.go · internal/runtime/run_git_credentials.go · internal/gitwork/ · internal/gitegress/ · docs/conversation-workspaces.md · docs/deployment.md |
| [./delivery-loop.md](./delivery-loop.md) | 需求与交付闭环 | 需求/issue 模型与 AI 澄清（chat-clarify）；SOP 派发；「发起 MR」节点与 mr 门禁；工作分支集成（未配置工蜂 MR 自动合并时直推共享分支，或经 MR 自动合并）；GitHub PR 与工蜂 MR/TAPD 状态跟踪；需求完结/重开；对话交付自动归属需求 | internal/domain/issue.go · internal/domain/clarification.go · internal/domain/mr.go · internal/domain/work_branch.go · internal/engine/integrate.go · internal/engine/clarify_workspace.go · internal/tracker/ · internal/httpapi/issues.go · internal/httpapi/dispatch.go · e2e/api/45-delivery-model.test.mjs |
| [./conversation-workbench.md](./conversation-workbench.md) | 对话工作台与前端 | Main Bot 会话与排队/引导打断；Space（会话+版本化产物+派生 SOP 运行，`internal/domain/space.go:7-11`）与群聊房间；角色原生子 Agent；三档确认模式 confirm/assisted/auto 与 PreToolUse 审批网关（`internal/httpapi/assistant_approval.go:18-26` · `internal/runtime/conversation_approval.go:14-26`）；对话工作区（执行机器本机 CLI、接管运行中 SOP）；Bot 卡片交互与通知；React chatbot 与原生 JS 管理界面 | internal/httpapi/assistant_approval.go · internal/httpapi/assistant_subagents.go · internal/httpapi/assistant_workspace.go · internal/engine/conversation_workspace.go · internal/domain/assistant.go · internal/domain/space.go · internal/domain/room.go · internal/botinteraction/ · internal/notification/ · chatbot/src |
| [./scheduled-tasks.md](./scheduled-tasks.md) | AI 定时任务 | cron 表达式调度；会话模式与按保存者凭据执行；执行历史每任务上限 200 条（`internal/repo/schedule_job_executions.go:14`）；共享任务市场（版本化模板与参数）；新需求自动派发 SOP | internal/schedule/service.go · internal/cronexpr/cron.go · internal/domain/schedule_execution.go · internal/domain/shared_schedule.go · internal/repo/schedule_job_executions.go · internal/httpapi/schedule.go · internal/httpapi/shared_schedules.go · docs/ai-scheduled-task-capabilities.md · docs/api/shared-schedules.md |
| [./analytics-and-cost.md](./analytics-and-cost.md) | 统计业务域与成本 | 研发效能指标与工作流运营指标；业务域归因报表与查看权限；报表导出自包含静态 HTML 与逐表 CSV；Token 按公开标准价核算（`internal/domain/token_pricing.go:8-10`）；洞察数据源与外部工作流用量接入（InsightSource Token + 平台 Skill 上报） | internal/repo/analytics.go · internal/repo/analytics_insights.go · internal/domain/analytics.go · internal/domain/insights.go · internal/domain/business_domain.go · internal/domain/token_pricing.go · internal/httpapi/insights.go · internal/httpapi/business_domains.go · docs/token-pricing.md · docs/external-workflow-usage.md · skills/report-workflow-usage/ |
| [./api-mcp-and-assets.md](./api-mcp-and-assets.md) | HTTP/MCP API 与资产扩展面 | 116 个操作 REST 与 MCP 工具双暴露、Streamable HTTP `/mcp`、OpenAPI 3.1 契约与 `capabilities_get` 自描述；认证为密码 Cookie 会话或个人 Bearer Token（`afp_` 前缀，`internal/httpapi/auth_tokens.go:307`）；角色资产（规则/Skills/MCP server/Dockerfile/环境安装/沙箱 profile）与市场导入；平台保留 MCP server（agentflow-platform）；知识库只读 MCP | internal/application/operations.go · internal/mcpserver/server.go · internal/httpapi/server.go · internal/httpapi/auth_tokens.go · internal/domain/assets.go · internal/httpapi/mcp_market.go · internal/httpapi/skillhub_market.go · internal/runtime/platform_mcp.go · internal/knowledge/ · docs/api/README.md |
| [./deployment-and-operations.md](./deployment-and-operations.md) | 部署执行拓扑与运维 | `./start.sh` + Compose 拉 GHCR pin 镜像（MIRROR 镜像站 + digest 核对）；api/worker/all 进程角色与 worker 并发上限；执行机器 Runner 与 CloudRunnerPool 标签路由（Required 模式控制面不执行节点，`internal/engine/cloud_pool.go:12-25`）；本机登录写回与自动续期、CLI 托管维护（managedcli）；43 个 SQL 迁移与升级路径；OTLP 观测与脱敏；资源上界（容器回收、日志截断、慢网超时）；e2e/webtest 验收与发布评审 | start.sh · compose.yaml · Dockerfile · cmd/agentflow/main.go · cmd/agentflow-runner/ · internal/runner/ · internal/engine/cloud_pool.go · internal/managedcli/ · internal/observability/ · migrations/ · docs/deployment.md · docs/runner-login-refresh.md · e2e/ · webtest/ |
| [./ui-feature-tree.md](./ui-feature-tree.md) | 前端功能目录 | 按模块分树枚举用户可达的界面功能（32 个模块、427 个节点，2-4 层）：对话工作区 13 模块（首页与快速接入、会话侧边栏、消息列表、消息输入框、执行上下文与对话设置、审批与运行提醒、产物面板、SOP 运行视图、改动面板、Agent 浏览器、工作区 IDE、会话头栏、关联需求）与管理页面集 19 模块（全局外壳与导航、需求列表、待我确认、统计、SOP 流程、SOP 设计器、角色定义、能力资产、环境资产、运行记录、定时任务、通道管理、AI 助手、项目配置、执行机器、个人配置、平台管理、访问密钥、登录与独立页面）；机制细节归各能力域文档 | chatbot/src/ · web/app/ |
