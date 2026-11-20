# 参考项目能力地图

本目录收录 Doot 四个参考项目的完整能力调研：按项目建子目录，每个子目录内按能力域切分子文档。每篇子文档基于当前源码基线写成，关键论断引用 `源码相对路径:行号`；各项目子目录的 README 提供项目定位、基线与该目录的能力索引。

各子目录另含一篇 `ui-feature-tree.md` 前端功能目录：按功能模块分树（`##` 一节一树），枚举该平台用户可达的界面功能，与能力域文档互补——能力域文档写机制与行为，功能目录只写界面上有什么。

子目录（每目录先读其 README）：

- [T3Code](t3code/README.md) — 开源 coding agent 控制台，驱动用户已登录的 agent CLI（11 个内置 Driver + ACP）。
- [ZCode](zcode/README.md) — AI 编程工作台，含桌面端、Agent CLI、客户端 SDK、插件与技能体系。
- [Kettu](kettu/README.md) — Electron 桌面 agent 工作台，Claude Code/Codex 原生 + 45 家 ACP。
- [LoopForge](loopforge/README.md) — 腾讯开源自托管交付平台，Docker 沙箱内按 SOP DAG 编排 10 种 agent CLI。

## 源码基线

调研期间各仓库只读，未构建、未运行。引用行号以各自基线为准，源码前进后须按各子目录 README 重新核对。

| 项目 | 仓库 | 基线 commit | 基线日期 | 发行版本 |
| --- | --- | --- | --- | --- |
| T3Code | `D:\GitHub\T3Code` | `6ef2c05` | 2026-11-17 | 0.1.10 |
| ZCode | `D:\GitHub\ZCode` | `fec9759` | 2026-11-13 | 3.18.2 |
| Kettu | `D:\GitHub\Kettu` | `f5fc36b` | 2026-11-19 | early preview（GitHub Releases） |
| LoopForge | `D:\GitHub\LoopForge` | `6f606cf` | 2026-11-19 | 0.4.0 线 |

## 能力域对照

交叉矩阵按通用能力维度归纳四项目的对应子文档；「—」表示该项目无此能力域（各子目录 README 的边界备注说明归并或缺失原因）。

| 能力域 | T3Code | ZCode | Kettu | LoopForge |
| --- | --- | --- | --- | --- |
| Agent/Provider 接入与协议适配 | [provider-adapters](t3code/provider-adapters.md) | [model-provider-runtime](zcode/model-provider-runtime.md) | [agent-protocol-adapters](kettu/agent-protocol-adapters.md) | [executor-providers](loopforge/executor-providers.md) |
| Provider 安装/授权/凭据 | [provider-lifecycle](t3code/provider-lifecycle.md) | —（内置 Provider 配置，见 model-provider-runtime） | —（agent 安装/登录生命周期并入 [agent-protocol-adapters](kettu/agent-protocol-adapters.md)） | （并入 executor-providers） |
| 会话运行时与编排 | [thread-management](t3code/thread-management.md)、[orchestration-core](t3code/orchestration-core.md) | [agent-session-runtime](zcode/agent-session-runtime.md) | [sessions-and-tasks](kettu/sessions-and-tasks.md) | [sop-orchestration](loopforge/sop-orchestration.md) |
| 宿主/进程架构 | —（server 单进程，见 orchestration-core） | [desktop-host-process](zcode/desktop-host-process.md) | [host-architecture](kettu/host-architecture.md) | [deployment-and-operations](loopforge/deployment-and-operations.md) |
| 权限、审批与安全 | [permissions-approvals](t3code/permissions-approvals.md) | [permission-mode-approval](zcode/permission-mode-approval.md) | [permissions-and-safety](kettu/permissions-and-safety.md) | [run-approval-recovery](loopforge/run-approval-recovery.md) |
| 沙箱与隔离 | —（无容器沙箱，见 permissions-approvals 边界） | —（进程隔离，见 desktop-host-process） | —（无容器沙箱，见 permissions-and-safety 边界） | [sandbox-isolation](loopforge/sandbox-isolation.md) |
| MCP/hooks/命令扩展 | [mcp-tool-surface](t3code/mcp-tool-surface.md) | [mcp-hooks-commands](zcode/mcp-hooks-commands.md) | [mcp-service-and-extensions](kettu/mcp-service-and-extensions.md) | [api-mcp-and-assets](loopforge/api-mcp-and-assets.md) |
| 插件与技能体系 | —（无插件体系） | [plugins-skills](zcode/plugins-skills.md) | —（marketplace 见 mcp-service-and-extensions） | —（角色资产见 api-mcp-and-assets） |
| 内置工具与子代理 | （并入 provider-adapters/thread-management） | [tools-subagents-workflow](zcode/tools-subagents-workflow.md)（含 App Control 产品会话控制） | （会话工具与 hand-off 见 sessions-and-tasks；终端工具见 host-architecture「终端宿主」，browser/computer/device 见 browser-computer-devices，Kettu MCP 服务工具组见 mcp-service-and-extensions） | （角色即子代理，见 sop-orchestration/conversation-workbench） |
| 工作区、检查点与回滚 | [workspace-checkpoints](t3code/workspace-checkpoints.md) | （fork/rewind 见 agent-session-runtime） | （worktree 见 artifacts-and-git-delivery） | （工作区生命周期见 run-approval-recovery） |
| Git/PR 交付闭环 | [source-control-delivery](t3code/source-control-delivery.md) | （Git 面板见 ui-workbench-rendering） | [artifacts-and-git-delivery](kettu/artifacts-and-git-delivery.md) | [delivery-loop](loopforge/delivery-loop.md) |
| 自动化调度与渠道 | （定时任务见 thread-management） | [automation-bots-channels](zcode/automation-bots-channels.md) | （routines 见 sessions-and-tasks） | [scheduled-tasks](loopforge/scheduled-tasks.md) |
| 对话工作台/UI | [clients-and-remote](t3code/clients-and-remote.md) | [ui-workbench-rendering](zcode/ui-workbench-rendering.md) | [desktop-app-and-ui](kettu/desktop-app-and-ui.md) | [conversation-workbench](loopforge/conversation-workbench.md) |
| 远程访问与多端 | （T3 Connect/SSH/Tailscale，见 clients-and-remote） | [remote-workspace-delivery](zcode/remote-workspace-delivery.md) | [remote-access-and-daemon](kettu/remote-access-and-daemon.md) | （Runner 拓扑见 deployment-and-operations） |
| 浏览器/设备操控 | （Device Manager 见 mcp-tool-surface） | （browser-use 见 tools-subagents-workflow） | [browser-computer-devices](kettu/browser-computer-devices.md) | （每运行 Agent 浏览器见 [sandbox-isolation](loopforge/sandbox-isolation.md)；运行面板实时视图见 [conversation-workbench](loopforge/conversation-workbench.md)） |
| 数据、用量与成本 | [usage-observability](t3code/usage-observability.md) | [config-storage-telemetry](zcode/config-storage-telemetry.md) | [data-and-usage](kettu/data-and-usage.md) | [analytics-and-cost](loopforge/analytics-and-cost.md) |
| API/SDK 面 | —（对外 MCP + t3 CLI，见 mcp-tool-surface/clients-and-remote） | [communication-protocol-sdk](zcode/communication-protocol-sdk.md) | —（kettu MCP 服务见 mcp-service-and-extensions） | [api-mcp-and-assets](loopforge/api-mcp-and-assets.md) |
| 部署与运维 | —（桌面分发见 clients-and-remote） | [release-and-quality-engineering](zcode/release-and-quality-engineering.md)（CI/构建/发布流水线、打包签名公证、E2E 平台与质量数据） | （更新/打包见 desktop-app-and-ui） | [deployment-and-operations](loopforge/deployment-and-operations.md) |

## 使用约定

- 本目录只写参考项目的技术事实，不写 Doot 选型结论；对照评估归 Doot 的架构与选型文档（`docs/architecture/`、`docs/research/` 其他篇目）。
- 每篇子文档文首注明源码基线；引用行号仅在基线下有效，源码更新后须对照各子目录 README 复核再引用。
- 沿用各项目自身术语（如 T3Code 的 Driver/Thread、ZCode 的 Window Host/delivery profile、Kettu 的 host/artifact、LoopForge 的 SOP/Provider/租约）。
- 术语在跨项目对照时可能同名异义（如四家的「session」粒度不同），跨篇引用以各篇定义为准。
