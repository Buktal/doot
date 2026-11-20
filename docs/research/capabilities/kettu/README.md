# Kettu 能力地图

Kettu（`KettuAI/Kettu`，AGPL-3.0）是 Electron 桌面 agent 工作台，在一个窗口并排运行多个终端 coding agent（README.md:19）。它自身不实现任何 agent：Claude Code 走 Claude Agent SDK、Codex 走用户自备的 `codex app-server`、其余 agent 全部走 ACP（AGENTS.md:9），内置 48 个 agent 声明（README.md:13、catalog.ts:308-360）。除桌面形态外，`kettu` daemon 在无 Electron 的机器上跑同一组宿主，浏览器 Web 客户端与 iOS 客户端经端到端加密的配对、直连或 relay 接入（README.md:92-96、vite.daemon.config.mts:1-3）。

本目录是 Kettu 能力调研的索引：每篇子文档覆盖一个能力域，关键论断以「证据起点」所指源码为准。本目录已取代旧调研 `agent-host.md`（基线 `63a7d8d`，只覆盖 agent host 架构一线，已删除）。

## 源码基线

- 仓库：`D:\GitHub\Kettu`（只读参考，不得修改）。
- Commit：`f5fc36b7e820e79683c411b28f0f671fff3dd6a2`（2026-11-19，`feat(sidebar): pin projects (#1947)`）。
- 位于旧调研基线 `63a7d8d`（2026-11-18）之后 30 个提交，主要变更：模型请求面板（新增 `src/agent-host/model-requests/`，#1925/#1931-1934，按 Claude/Codex/OpenCode/ACP 各自的会话记录列出每轮模型请求）、SSH 主机管理页（#1891/#1900）、npm CLI 按自身 prefix 更新（#1911）、更新卡一键全部更新（#1915）、侧栏 pin 项目（#1947）。
- `package.json` 版本号为 `0.0.0`（package.json:4），发布版本走 GitHub Releases；README 自述 early preview（README.md:28）。

## 代码布局与技术栈

技术栈：Electron 44 + electron-vite 6（Vite 8）+ React 19 + TypeScript 6 strict + Tailwind CSS v4 + pnpm 10（AGENTS.md:37）；SQLite 经 `node:sqlite`（threads/db.ts:2），ACP 经 `@agentclientprotocol/sdk` 2.7.0（package.json:52），artifacts 服务经 `@modelcontextprotocol/sdk`（package.json:70），终端经 `node-pty`（package.json:49）。四份构建目标：desktop、daemon、web、viewers（package.json:26）。

| 位置 | 职责 | 说明 |
| --- | --- | --- |
| `src/main` | 主进程：窗口、托盘与菜单栏面板、菜单、IPC、设置、主题、更新、通知、内置浏览器、账户、分享 | Electron 44；安全规则见 AGENTS.md:102-110 |
| `src/preload` | 沙箱桥：`window.kettu` 窄类型方法，面板与 overlay 各有独立通道白名单 | sandbox + contextIsolation |
| `src/agent-host` | agent 宿主 utility 进程：agent、会话、线程持久化、项目、git、worktrees、artifacts、MCP 服务、marketplace、memory、workflow、routines、用量 | 约 110k 行生产 TS；`sessions.ts` 单文件 11081 行 |
| `src/terminal-host` | 终端宿主：node-pty 壳、输出扫描、口令提问、重放 | 每会话专属终端 |
| `src/remote-host` | 远程宿主：Noise IK 应答、配对、direct/relay、转发、推送 | src/remote-host/server.ts:1-3 |
| `src/device-host` | 设备宿主：iOS 模拟器/真机、Android 模拟器/真机的发现、流送与输入 | 依赖 `agent-device`（package.json:46）与 native 辅助 |
| `src/daemon` | `kettu` CLI：无 Electron，在 Node 下 fork 同样四个宿主 | 命令：run/restart/status/update/login/logout/pair/ssh-setup/report/logs/verbose/devices/direct/terminal/service（daemon/args.ts:282-349）；daemon/hosts.ts:203-300 |
| `src/renderer/src` | React UI：app 引导/快捷键/命令面板、32 个 features、53 个 Zustand stores | 另出 Web 客户端两形态（vite.web.config.mts:1-5） |
| `src/shared` | 跨进程与跨客户端契约：IPC/host 契约、thread 模型、加密通道、host link | 独立 workspace 包（pnpm-workspace.yaml:1-2），浏览器与 Node 之外客户端也可运行（AGENTS.md:137） |
| `native/` | `ios-device`（Rust，iOS 27+ 经 CoreDevice 流屏幕并注入 HID 输入）与 `ios-usb-capture`（Swift，旧版 iOS USB 捕获） | native/ios-device/README.md:1-3 |
| `tools/` | fake-agent（剧本化 ACP 假 agent）、daemon 安装与 Docker、发布签名流程、cua-driver/device-helpers 安装、lint、价格与兼容清单更新 | AGENTS.md:89-91 |

## 能力索引

| 文档 | 能力 | 覆盖范围 | 证据起点 |
| --- | --- | --- | --- |
| [./agent-protocol-adapters.md](./agent-protocol-adapters.md) | Agent 接入与协议适配 | 四种协议 driver（acp 45 家 / claude-sdk / codex-app-server / dsh-sdk，drivers.ts:11-16）与 `AgentConnection` 契约；48 个内置 agent 目录与 def 文件约 20 行接入一家；ACP 层（unstable 入口、能力协商、厂商怪癖：Antigravity agy-\*、pi select 问题卡、OpenCode Code Mode、MCP 工具命名表）与 pi-acp 单会话路由器；CLI 发现（installed-cli）、npm/archive/binary/uvx 安装、更新检查与签名兼容清单（harness-manifest）、登录与 API key | `src/agent-host/drivers.ts`、`catalog.ts`、`agents/`、`acp/`、`claude/`、`codex/`、`dsh/`、`registry.ts`、`harness-manifest.ts`、`installed-cli.ts` |
| [./host-architecture.md](./host-architecture.md) | 宿主进程架构与控制面 | Electron 多进程拓扑（main + agent/terminal/remote/device 四个 utility host）与 daemon 形态（Node fork 同四宿主）；宿主启动与 MessagePort 通道、设备端口路由（agent-host/index.ts:30-44）；进程树管理与 agent 进程随会话终止；终端宿主（PTY 输出批处理/回放/高低水位流控、口令等待检测、`terminal_*` 工具与终端面板）；崩溃接管（`state/prepared-sessions.json`，prepared.ts:38）；单实例锁与 control socket；宿主日志与诊断（轮转日志、脱敏、动作记录、debug inspector） | `src/agent-host/index.ts`、`start.ts`、`host.ts`、`src/main/utility-host.ts`、`src/main/index.ts`、`src/daemon/daemon.ts`、`src/daemon/hosts.ts`、`src/shared/host-control.ts`、`src/shared/port-channel.ts`、`src/agent-host/prepared.ts`、`src/terminal-host/`、`src/agent-host/terminals/tools.ts`、`src/shared/log/`、`src/main/app-log.ts` |
| [./sessions-and-tasks.md](./sessions-and-tasks.md) | 会话生命周期与任务编排 | 会话创建/load/resume/fork 与跨 agent 接管（takeover）；轮次模型（prompt Promise 判定完成、cancel 10 秒兜底、steer、排队）；子代理、hand-off、问题卡与 elicitation、plan 工具与档位；carried-context、outside-sessions、side-chat；workflow 引擎（按图推进、不跳步、不判内容）与库；routines 定时运行、每次留档为会话；任务板与 overview | `src/agent-host/sessions.ts`、`connection.ts`、`session-updates.ts`、`carried-context.ts`、`question-answers.ts`、`plan-tool.ts`、`src/agent-host/workflow/`、`src/agent-host/routines/`、`src/renderer/src/features/tasks/`、`src/renderer/src/features/board/` |
| [./permissions-and-safety.md](./permissions-and-safety.md) | 审批与安全边界 | ACP/Claude/Codex 审批流（先落线程再挂 PendingRequest、轮次结束 abort、未知会话一律拒绝）；command-safety 命令检查；computer/device/应用使用的用户审批；IPC 契约与 sender 校验、sandbox/contextIsolation/CSP 与导航封锁；artifact guards 与 origins；浏览器权限与 request-filter | `src/agent-host/command-safety.ts`、`src/main/permissions.ts`、`src/main/grant-requests.ts`、`src/main/ipc.ts`、`src/shared/ipc.ts`、`src/main/request-filter.ts`、`src/agent-host/computer/policy.ts`、`src/main/artifacts/guards.ts`、`src/main/browser/policy.ts`、`AGENTS.md` |
| [./mcp-service-and-extensions.md](./mcp-service-and-extensions.md) | MCP 服务、宿主工具与扩展生态 | 本机 `kettu` MCP 服务（127.0.0.1、每会话 token，artifacts/service.ts:1-5）与工具组（10 组，computer/marketplace 等按特性条件列出，service.ts:105-125）；memory（全局与项目层、MEMORY.md 索引、undo 记录）；agent guide 与技能文件；project-mcp 与 project-hooks；marketplace（MCP bundle 两段安装、mcpb、claude/codex 插件、社区目录、OAuth、发布草稿） | `src/agent-host/artifacts/service.ts`、`src/agent-host/artifacts/tools.ts`、`src/agent-host/memory/`、`src/agent-host/guide/`、`src/agent-host/project-mcp.ts`、`src/agent-host/project-hooks.ts`、`src/agent-host/marketplace/`、`src/main/market-api.ts`、`src/renderer/src/features/marketplace/` |
| [./artifacts-and-git-delivery.md](./artifacts-and-git-delivery.md) | 交付物：Artifacts 与 git 变更 | artifact 模型与类型系统（page/document/slides/canvas、类型注册与能力协商）；版本、评论、导入、live-canvas；运行时（dispatcher、data 能力）与 viewers 构建；导出 Word/Markdown/PowerPoint/PDF；发布到 kettu.page 或用户 Cloudflare（渲染端不见 URL 与 token）；git 服务（状态、分支、PR、gh、watch、引用）；worktree 创建/复制/清理；commit message 生成 | `src/agent-host/artifacts/`、`src/main/artifacts/`、`src/main/sharing/`、`src/renderer/src/viewers/`、`src/shared/artifact-*.ts`、`vite.viewers.config.mts`、`src/agent-host/git/`、`src/agent-host/worktrees/`、`src/agent-host/commit-message.ts` |
| [./browser-computer-devices.md](./browser-computer-devices.md) | 浏览器、Computer Use 与移动设备 | 内置浏览器（BrowserViews + CDP，快照取可访问性树、动作发真实输入事件、tab 簿记、站点图标、远程浏览）；登录带入（sign-ins import：Chrome/Edge/Brave/Arc/Firefox 站点登录 cookie 带入内置浏览器）；computer use（cua-driver 子进程、直连 MCP 模式、单会话持有、按应用审批、overlay 与截屏）；设备宿主（iOS 模拟器与真机、Android 模拟器与真机、scrcpy、native 辅助）与 `device_*` 工具、用户与 agent 双端操控及接管 | `src/main/browser/`、`src/shared/signins.ts`、`src/agent-host/browser-turns.ts`、`src/agent-host/computer/`、`src/main/computer-use.ts`、`tools/install/cua-driver.mjs`、`src/device-host/`、`native/ios-device/`、`native/ios-usb-capture/`、`src/agent-host/devices/` |
| [./remote-access-and-daemon.md](./remote-access-and-daemon.md) | 远程访问、daemon 与多端 | Noise IK 端到端加密通道与配对（QR、开放配对码）；direct/自有网络发现与 SSH 转发；relay 与 Kettu 账户（app.kettu.sh、区域选择、推送通知）；`kettu` CLI 全命令面（remote access 在 daemon 下常开，daemon/hosts.ts:3-4）；Docker 分发与数据卷；多宿主管理（SSH 开发机、kettu-hosts）；Web 客户端 direct/hosted 两形态 | `src/remote-host/`、`src/shared/remote/`、`src/daemon/`、`vite.web.config.mts`、`tools/daemon/`、`src/main/account/`、`src/main/remote-host.ts`、`src/shared/kettu-hosts.ts` |
| [./data-and-usage.md](./data-and-usage.md) | 数据持久化与用量成本 | thread 模型与 patch 原语、`PatchBatch`（16ms 合并、seq 单调，thread.ts:925）；单一 SQLite（WAL，writer/reader 双 worker，node:sqlite）；checkpoint 5 秒增量与写失败指数退避、关机 final checkpoint、损坏 rename `*.corrupt-<ts>` 重开（db.ts:730）；版本化 JSON 原子存储；会话搜索索引（派生数据）；usage 记录与 Claude/Codex/OpenCode reader、20+ 家 vendor-usage 读档、prices.json 定价与 plan limits 环；model-requests 请求面板（读各家自有会话记录）；prompt cache 时效 | `src/agent-host/threads/`、`src/shared/thread.ts`、`src/agent-host/storage.ts`、`src/agent-host/search/`、`src/agent-host/usage/`、`src/agent-host/vendor-usage/`、`src/agent-host/model-requests/`、`src/agent-host/prompt-cache.ts`、`src/shared/plan-limits.ts` |
| [./desktop-app-and-ui.md](./desktop-app-and-ui.md) | 桌面应用、UI 工作台与分发 | Electron 外壳（窗口与至多九窗格分屏、托盘与菜单栏面板、菜单、通知、badge、电源与退出）；设置 schema、主题（catalog/自定义/token 约束）与 i18n（en/zh-CN）；更新体系（签名更新源、多源回退、GitHub 兜底，update-sources.ts:1-3）与 electron-updater；打包（三平台、mac 签名公证、release workflow、native 辅助安装）；React 工作台（app 引导、快捷键、命令面板、composer、32 个 features、53 个 Zustand stores、shadcn/base-nova 组件体系与性能规则）；Files 面板（文件树/读取/搜索/编辑/diff 预览/外部编辑器打开）；问题报告（bundle 构建、复现录制、agent 起草 report_problem） | `src/main/window.ts`、`src/main/tray.ts`、`src/main/settings.ts`、`src/main/themes.ts`、`src/main/update-sources.ts`、`electron-builder.yml`、`tools/workflow/`、`src/renderer/src/app/`、`src/renderer/src/features/`、`src/renderer/src/stores/`、`src/agent-host/files.ts`、`src/main/editors.ts`、`src/shared/report.ts`、`src/main/report.ts` |
| [./ui-feature-tree.md](./ui-feature-tree.md) | 前端功能目录 | 按模块分树枚举用户可达的界面功能（24 个模块、526 个节点，2-4 层）：窗口框架、侧栏、分屏多窗格、新建会话、会话线程、Composer、审批卡片与 SurfaceControls、Board 与 Side chat、终端/文件/浏览器/设备面板、Computer use、Git 与 worktree、Artifacts、Tasks、Overview、Routines、Usage、Marketplace、更新与问题报告、托盘、首启引导、设置（20 分区逐区）；文末附 daemon CLI 交互面简表；机制细节归各能力域文档 | `src/renderer/src/features/`、`src/renderer/src/stores/`、`src/shared/ipc.ts` |

## 边界备注

- 术语沿用 Kettu 自身词汇：host（agent/terminal/remote/device host 与 daemon）、session、thread、agent、driver、artifact、viewer、routine、workflow、marketplace、sharing、relay、pairing、direct、daemon、plan limits。
- 「沙箱与隔离」无独立篇：Kettu 不提供容器沙箱，隔离事实是 utility/独立进程拓扑（host-architecture）、审批与安全规则（permissions-and-safety）及 CSP/IPC 边界。
- 「数据与存储」与「遥测与成本」合并为 `data-and-usage`：thread 库、usage 库、搜索索引同为本机 SQLite/文件数据层，成本与 plan limits 是其对上面的解读。
- 「git/交付」并入 `artifacts-and-git-delivery`：worktree/commit/PR 与 artifacts 同为 agent 的交付物面。
- 「配置与分发」并入 `desktop-app-and-ui`：设置、主题、更新签名与打包均属应用外壳生命周期。
- 旧 `agent-host.md`（已删除）的内容分入 `agent-protocol-adapters`（driver/ACP 层）、`host-architecture`（进程拓扑/崩溃接管）、`sessions-and-tasks`（会话生命周期）、`data-and-usage`（线程持久化）与 `permissions-and-safety`（审批流）；其「对 Doot 的启示」属 Doot 侧判断，未迁入本目录。
