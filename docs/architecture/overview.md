# Pamu 目标架构

## 进程与传输

```mermaid
flowchart LR
    UI["React WebView"] <-->|"Tauri IPC"| Host["Tauri 桌面宿主"]
    Host <--> Runtime["Rust Agent Runtime"]
    Host <--> Secrets[("实例凭据存储 secrets/")]
    Host <--> Settings[("桌面设置 settings.json")]
    Host --> Installer["串行安装与升级引擎"]
    Host --> DiagBundle["离线脱敏诊断包 (<= 10 MiB .zip)"]
    Host <--> Updater["Tauri v2 自动更新 (Ed25519)"]
    External["外部 Agent"] <-->|"本地 MCP"| Runtime
    Runtime <--> Adapter["Provider 适配器（5 内置 + 通用 ACP）"]
    Adapter <--> Agent["外部 Agent CLI / 服务"]
    Runtime --> DB[("SQLite")]
    Host <--> WorkspaceFS["WorkspaceFilesService（路径边界、2 MiB 原子编辑与目录监听）"]
    Host <--> GitCLI["GitService（本机 git CLI、瞬时写租约守卫与元目录监听）"]
    Host <--> Terminal["TerminalManager（Rust 托管终端引擎 portable-pty）"]
    Host <--> Attachments["AttachmentService（受管附件暂存、预览与回收）"]
```

- Tauri 宿主进程经一次 `RuntimeServices::open_with_resolver` 装配会话核心 `AgentRuntime` 与同级子系统句柄（`TerminalManager`、`GitService`、`WorkspaceFilesService`、`AttachmentService`，共享统一的 `WorkspaceRoots` 与关闭钩子），以及桌面设置存储、受限实例凭据存储、串行安装引擎、离线脱敏诊断包导出入口与 Tauri v2 自动更新管理器，各窗口共享线程状态
- Tauri IPC 按领域分片直连会话核心与各同级子系统句柄；规划中的本地 MCP 复用同一套 `RuntimeServices` 句柄边界

## 目标目录

顶层布局与 `core/`、`src-tauri/`、`ui/` 已按此落地。

```
Pamu/
├─ apps/
│  └─ desktop/                          # 桌面应用壳
│     ├─ ui/                            # 前端(React,WebView)
│     │  ├─ agent/                      # 前端唯一后端入口（详见 ADR 0010：单一 Tauri 适配器与结构化失败解码）
│     │  │  ├─ transport.ts             # 传输接口（AgentTransport / ShellTransport / DesktopTransport）与测试注入槽，仅依赖 @pamu/contracts
│     │  │  ├─ desktop.ts               # 一次绑定单一生产 Tauri 适配器并经实时委托绑定暴露为唯一后端入口（testing.ts 提供测试期窄注入 seam）
│     │  │  ├─ errors.ts / eventGuards.ts # CommandFailure 解码器（由 tauri/bridge.ts 单点调用）与事件载荷运行时类型守卫
│     │  │  ├─ client.ts / shell.ts / installer.ts / antigravityAuth.ts / startup.ts # 领域命令入口：纯转发直接解构绑定，仅保留语义默认值、外链校验与启动生命周期；shell.ts 另含约 220 行纯设置助手（applySettingsPatch、createDefaultBuiltinInstances、normalizePathInput 等）
│     │  │  ├─ tauri/                   # bridge.ts 为唯一 @tauri-apps/api 桥接；desktopAdapter.ts 汇总 agentCommands.ts / shellCommands.ts 为单一适配器，二者分别组合按职责划分的 *Commands.ts 命令分片（Runtime：provider / workspaceFile / thread / turn / attachment / git / terminal；宿主：settings / auth / installer / updater / dialog / window / hostSystem / appLifecycle）
│     │  │  └─ projection/              # 只读线程投影 reducer、LRU store 与内部历史动作
│     │  ├─ components/
│     │  │  ├─ ui/                      # shadcn CLI 生成的基础组件（不手改）
│     │  │  ├─ code-view/               # 深模块：统一 @pierre/diffs <CodeView> 与 highlights WASM WorkerPoolManager
│     │  │  └─ markdown/                # 深模块：MarkdownContent 门面及就近共存的渲染/安全/高亮实现
│     │  ├─ features/                   # 业务界面，按领域分子目录（terminal/workspace-pane/git/providers/composer/threads/shell/settings/updater…）
│     │  ├─ lib/                        # cn()、i18n 与快捷键等共享工具
│     │  ├─ App.css                     # 设计令牌唯一事实来源（含 Provider 色标、Git 状态与终端浅/深 16 ANSI 语义令牌）
│     │  ├─ App.tsx
│     │  └─ main.tsx
│     ├─ src-tauri/                     # Tauri 壳（Tauri CLI 约定命名）
│     │  ├─ src/
│     │  │  ├─ main.rs                  # 入口
│     │  │  ├─ lib.rs                   # Tauri 装配：状态注册与按域分片汇总的 IPC 命令表
│     │  │  ├─ command_entry.rs         # 统一宿主命令入口：MainWindow 主窗口守卫、结构化 HostCommandError / CommandFailureEnvelope 与按域分片注册
│     │  │  ├─ dialog_ipc.rs            # 原生文件/目录/保存对话框 IPC 命令
│     │  │  ├─ startup.rs / exit.rs     # 启动门禁、单实例接管、未保存缓冲同步与安全退出屏障
│     │  │  ├─ settings.rs              # 版本化桌面设置（v4，含可选 terminalShell / autoCheckUpdates 与 64 实例上限保护）
│     │  │  ├─ secrets.rs               # 受限实例凭据存储（<data_dir>/secrets/，原子写入与最小权限）
│     │  │  ├─ provider_instances/      # DesktopInstanceResolver 与实例 CRUD/克隆命令
│     │  │  ├─ antigravity_auth.rs      # Antigravity 应用内 OAuth 登录与模型刷新命令
│     │  │  ├─ installer/               # 五家内置串行一键安装、5 类原地升级、日志截断与进程树回收
│     │  │  ├─ diagnostics_bundle_ipc.rs # 离线脱敏诊断包预览与原生保存框原子导出 IPC 命令
│     │  │  ├─ updater/                 # Tauri v2 自动更新状态机、PAMU_UPDATE_ENDPOINT 校验、Linux .AppImage/.deb 检测、Ed25519 验签与安全退出交接
│     │  │  ├─ updater_ipc.rs           # 最小权限自动更新 IPC 命令（全部受 MainWindow 守卫保护）
│     │  │  ├─ workspace_files_ipc.rs   # 工作区文件检索、懒加载目录、8 MiB 只读预览、2 MiB CAS 原子写入与非递归目录监听 IPC 命令
│     │  │  ├─ git_ipc.rs               # 本地 Git 状态、8 MiB Diff、暂存/提交、分支与元目录监听 IPC 命令
│     │  │  ├─ terminal_ipc.rs          # 集成终端创建/列举/写入/缩放/停止/重启/清屏/关闭与 Channel 流式挂载 IPC 命令
│     │  │  └─ ipc.rs / shell_ipc.rs    # Runtime 与桌面壳 IPC 命令和事件转发
│     │  └─ tauri.conf.json
│     ├─ index.html
│     └─ vite.config.ts
│
├─ core/                                # 与宿主无关的 Rust 后端核心子系统
│  ├─ src/                              # 编排核心与同级深模块子系统（lib.rs 导出会话核心与同级服务）
│  │  ├─ runtime/                       # AgentRuntime 会话核心（线程/轮次/写租约/配额/目录/导出）、RuntimeServices 装配根与弱引用生命周期钩子
│  │  ├─ workspace_roots.rs             # 跨同级子系统共享的已登记本地工作区目录解析器（含测试用内存实现）
│  │  ├─ storage/                       # SQLite 独占持久化（schema v6，connection 私有）、迁移、分页、FTS5 检索及搜索 DTO
│  │  ├─ turn/                          # 活跃轮次流式缓冲、预览投影、ANSI 终端归一化与脱敏失败详情
│  │  ├─ attachments/                   # 同级 AttachmentService：轮次附件受管暂存、认领、回收与 DTO
│  │  ├─ workspace_files/               # 同级 WorkspaceFilesService：统一工作区路径边界校验、单层懒加载目录、路径搜索、8 MiB 只读预览（含版本指纹）、2 MiB CAS 原子写入、非递归目录 notify 监听与 DTO
│  │  ├─ git/                           # 同级 GitService：与宿主解耦的本机 git CLI 仓库服务、有界仓库几何缓存、按仓库写串行锁、瞬时写租约守卫、8 MiB Diff、临时索引提交、分支与元目录 notify 监听
│  │  ├─ terminal/                      # 同级 TerminalManager：与宿主解耦的 portable-pty 终端引擎、10,000 行/4 MiB 滚动缓冲、256 KiB 背压重同步与进程树回收
│  │  ├─ diagnostics_bundle/            # 与宿主解耦的离线脱敏诊断包引擎：10 MiB 严格上界、白名单装配、三层脱敏与 ERROR/WARN 优先裁剪
│  │  └─ export.rs / workspace.rs / model.rs / error.rs / diagnostics.rs
│  ├─ tests/                            # 经 AgentRuntime / RuntimeServices 与各同级子系统公共接口的黑盒集成测试
│  ├─ provider-api/                     # 适配器契约、多实例配置模型、凭据引用校验与共享交互类型
│  ├─ adapters/
│  │  ├─ src/catalog.rs                 # 五家内置精装驱动与单一通用 ACP 驱动注册
│  │  ├─ claude/                        # Rust 适配器、bridge/ 下的 Node SDK 桥、三项独立诊断与回放
│  │  ├─ codex/                         # app-server 协议、CODEX_HOME/shadowHomePath 隔离与回放
│  │  ├─ antigravity/                   # Antigravity 专属 ACP Flavor（依赖 acp 引擎）、版本指纹缓存、隔离 Profile、4 种认证与回放
│  │  ├─ opencode/                      # OpenCode 2.x 专属 HTTP/SSE 协议、1.x 显式拒收与回放
│  │  ├─ pi/                            # RPC、内嵌四档权限审批扩展、launchArgs 校验与回放
│  │  ├─ acp/                           # 通用 ACP v1 协议引擎（AcpFlavor 扩展点、动态能力协商与本地命令驱动）
│  │  └─ support/                       # 多适配器共用的 CLI 发现、进程树监管、失败脱敏与轮次骨架
│  ├─ testing/                          # 集成回放 harness：真实 Runtime 驱动适配器全流程验收
│  └─ bindings/                         # @pamu/contracts 包：Rust 单源生成的 provider.ts / runtime.ts / host.ts / constants.ts 与 export * 入口
│
├─ docs/                                # 架构、协作与调研文档
├─ AGENTS.md / CLAUDE.md / README.md
├─ GLOSSARY.md / DESIGN.md              # 领域术语 / 设计系统
├─ Cargo.toml                           # Rust workspace 根
└─ package.json / tsconfig.json / biome.json
```

## 模块边界

- React 组件只通过 `apps/desktop/ui/agent/` 单一桌面适配器入口调用后端，界面草稿由 WebView 内存持有；跨层契约（Runtime 与宿主 DTO、容量上限常量、事件名）、统一宿主命令守卫与端到端结构化失败协议遵循 [ADR 0010](../adr/0010-desktop-ipc-contracts-and-failure-protocol.md)
- `core/` 子系统独立于 Tauri 类型，通过 `ProviderInstanceResolver` 消费宿主解析的实例上下文，负责工作区、线程、轮次、附件、写租约、审批、工作区文件、本地 Git 与集成终端服务
- **统一 `工作区路径边界`、8 MiB 只读预览与 2 MiB CAS 原子编辑（`core/src/workspace_files/`）**：`@` 引用校验、单层懒加载目录（`WORKSPACE_DIR_MAX_ENTRIES = 2_000`）、路径搜索、只读文件预览、受控外部打开与文本编辑写入统一经 `validate.rs` 执行 `realpath` 归属校验，拦截 `..`、绝对/盘符路径、越界/悬空/成环符号链接与 `.git` 元数据（含 Windows NTFS 尾点/尾空格、ADS `:` 与 `GIT~1`）；单文件只读预览采用流式限量读取，精确 8 MiB 完整返回（并为未截断文本附加 SHA-256 `revision`、修改时间、`hasUtf8Bom` 与主换行符 `lf`/`crlf`），超出 8 MiB 时安全截断至 256 KiB 有效 UTF-8 前段（容忍多字节字符跨界，不误判为二进制）并提示外部打开。`write.rs` 负责 2 MiB 硬上界（`WORKSPACE_EDIT_MAX_BYTES`，超出返回 `workspace_file_too_large` 结构化命令失败码拒写）内的显式保存：按单文件细粒度互斥串行执行乐观锁（CAS）校验而不向整工作区 `写租约` 申请阻塞，返回 `Saved` / `Conflict`（附磁盘最新修订号与有界文本或二进制/超限说明） / `PathChanged`（删除或变为目录）；落盘时还原原 UTF-8 BOM、换行符与权限位，经同目录隐藏 `.tmp` 原子替换（Windows 针对杀软/索引占用 `EPERM`/`EBUSY`/`EACCES` 退避重试并清扫陈旧 `.tmp`，Unix 替换前复核防符号链接调包），覆盖已有文件不触发全量工作区索引重扫。`watcher.rs` 经 `notify` 对「已展开目录 ∪ 已打开/未保存文件父目录」注册非递归监听（上限 `MAX_WATCHED_DIRS = 64`，250ms 防抖叠加 1,000ms `maxWait` 防饿死兜底，重命名/移除事件复核目录身份并清理或重建失效句柄），折叠、切工作区或关闭时立即释放句柄
- **未保存编辑缓冲与安全退出/自动更新屏障联动（`apps/desktop/src-tauri/src/exit.rs` & `updater/`）**：前端经受 `MainWindow` 守卫保护的 `shell_sync_unsaved_buffers` 将当前各 `工作区` 未保存编辑缓冲摘要（按 `(workspaceId, relativePath)` 去重并受 `MAX_UNSAVED_EXIT_BUFFERS` 上界约束）同步至宿主 `ExitCoordinator`。无论是否存在活跃 `轮次` 或待处理 `交互请求`，只要注册了未保存文件缓冲，系统关窗、显式退出与自动更新重启安装都会先触发确认屏障，由前端执行「全部保存后继续 / 放弃未保存修改并继续 / 返回编辑」（批量保存遇冲突或错误即中止退出/更新并自动跳转至对应文件）
- **与宿主解耦的本机 `git` CLI 服务与 `写租约` 互斥（`core/src/git/`）**：所有 Git 读写通过同级 `GitService` 子进程调用本机 `git` CLI（清理继承的 `GIT_*` 环境变量并附加 `GIT_OPTIONAL_LOCKS=0`、`LANGUAGE=C`、`safe.bareRepository=explicit`、`core.longpaths=true` 与 `git diff` 护栏参数，并维护有界 64 项仓库几何 LRU 缓存以零子进程复核 `.git` 目录身份），缺 `git` 或普通目录返回结构化不可用状态且不影响文件浏览；单文件 Diff 同享 8 MiB 硬上界与超限 256 KiB UTF-8 前段截取；`stagedOnly` 子集提交经临时 `GIT_INDEX_FILE` 隔离，不污染工作区与其余暂存项；Git 写操作按物理仓库互斥串行（防 `index.lock` 竞争）且经 `GitWriteLeaseGate` + RAII `ExternalWriteLeaseGuard` 与活跃 Agent `写租约` 互斥——活跃写入轮次期间拒绝暂存、取消暂存、提交与切/建分支，同时放行全部文件与 Git 只读查询；`git/watcher.rs` 经 `notify` 监听活跃工作区的 `gitDir` / `gitCommonDir` 元目录（300ms 防抖，忽略 `objects/`、`logs/` 与 `*.lock`），外部切分支后自动广播 `GitChangedEvent`（决策依据见 [ADR 0007](../adr/0007-workspace-browser-and-local-git.md)）
- **Rust 托管 `终端会话` 引擎、有界滚动缓冲与背压重同步（`core/src/terminal/` & `apps/desktop/src-tauri/src/terminal_ipc.rs`）**：与 Tauri 解耦的 `TerminalManager` 基于 `portable-pty` 独占托管交互式 PTY 生命周期（状态机 `starting | running | exited(exitCode, exitSignal) | error`），按 `工作区` 归属隔离并经统一 `工作区路径边界` 校验启动 `cwd`，显式手动操作不受 Agent `写租约` 阻塞。强制显式并发上限（单工作区 4 个标签、全局 8 个活跃 PTY，超限拒收不自动终止旧终端）与 64 KiB 单次写入上限；每条会话在宿主纯内存中维护 10,000 行或 4 MiB UTF-8 滚动历史（不落 SQLite/磁盘，先到即淘汰最旧输出并保证 UTF-8 码点与 CSI/OSC 控制序列边界完整）；独立读线程按 4–8 ms 微批合并输出，单订阅者未决输出队列上限 256 KiB，慢消费溢出时清空积压并发出 `ResyncRequired` 通知前端拉取快照重同步，确保终端刷屏不阻塞主对话流。全部 PTY 子进程经 `ManagedProcessGuard` 纳入 OS 校验的进程树回收（Windows `KILL_ON_JOB_CLOSE` Job Object / Unix 独立进程组），关闭标签、`AgentRuntime::shutdown` 与宿主 15 秒退出看门狗均确保零孤儿进程。默认 Shell 遵循 `PAMU_TERMINAL_SHELL` > `settings.json` v4 可选 `terminalShell`（≤ 1,024 字符且无 NUL/CR/LF）> 平台自动探测（Windows `pwsh` → `powershell.exe` → `cmd.exe`；Unix `$SHELL` → `/bin/zsh` → `/bin/bash`）三级解析（决策依据见 [ADR 0008](../adr/0008-integrated-terminal-pty-and-backpressure.md)）
- **离线脱敏 `诊断包` 与原子 `.zip` 导出（`core/src/diagnostics_bundle/` & `apps/desktop/src-tauri/src/diagnostics_bundle_ipc.rs`）**：与宿主解耦的 `DiagnosticBundleBuilder` 纯离线（零网络请求）按严格白名单装配标准 `.zip` 归档，仅收录 `manifest.json`（含总字节、是否截断、纳入/省略事件数与时间范围、脱敏统计与排除清单）、`environment.json`、`settings.redacted.json`、`providers.redacted.json` 与本地轮转日志 `logs/*.jsonl`，硬排除 `secrets/`、`agent.sqlite3*`、工作区源码与终端滚动缓冲。三层脱敏管线瞬时读取宿主 `InstanceSecretStore` 真实密文值并复用 `redact_secrets_with_values` 清理已知凭据、Bearer/JWT/API Key/URL 密码与敏感键族（显式 allowlist 仅保留 `max_tokens`/`budget_tokens` 等无害计数键，严禁放行 `access_tokens`/`refresh_tokens`/`session_tokens`），并将用户主目录归一为 `~`、已登记工作区绝对路径按最长前缀归一为 `<workspace-N>`。压缩包严格遵守 **10 MiB（`DIAGNOSTIC_BUNDLE_MAX_BYTES`）** 上界：超限时优先保留全部 `ERROR`/`WARN` 记录，再按最新优先二分填充剩余配额的 `INFO` 记录，并在 `manifest.json` 准确标示截取范围。宿主经 `shell_preview_diagnostic_bundle` 先生成只读预览摘要，用户确认后再经 `shell_export_diagnostic_bundle` 调用原生保存对话框并通过 sibling `.tmp` → `sync_all` → `rename_with_retry` 原子落盘（取消或失败零残留，决策依据见 [ADR 0009](../adr/0009-diagnostic-bundle-signing-and-updater.md)）
- **Tauri v2 强验签自动更新与安全退出屏障交接（`apps/desktop/src-tauri/src/updater/` & `updater_ipc.rs`）**：基于官方 `tauri-plugin-updater` 与 `tauri-plugin-process` 实现单飞串行 `UpdateService`，全部更新逻辑收口于受 `MainWindow` 守卫保护的 Rust IPC 命令（`capabilities/default.json` 保持最小权限，不向 WebView 暴露裸 updater/process 权限）。维护确定性状态机 `disabled | idle | checking | up-to-date | available | downloading | downloaded | preparing | installing | error` 并通过 `pamu://updater-state` 广播至主窗口；默认消费 GitHub Releases 静态 `latest.json`，支持 `PAMU_UPDATE_ENDPOINT` 环境变量覆写（`endpoint.rs` 仅放行无内嵌凭据的 `https://` 或本机回环 `http://127.0.0.1` / `localhost` / `[::1]`，其余明文 HTTP 一律 fail-closed），并可用 `PAMU_DISABLE_AUTO_UPDATE=1` 显式禁用。下载载荷受 `MAX_UPDATE_PAYLOAD_BYTES`（512 MiB）上界保护且强制通过 `tauri.conf.json` 内置 Ed25519 minisign 公钥验签后才进入 `downloaded`（网络断链、超限或验签失败均 fail-closed 回退可重试态并记录可追踪 `Pamu 错误编号`）。`packaging.rs` 识别运行形态（`nsis` / `dmg` / `appimage` / `deb` / `dev`），Linux `.AppImage` 支持应用内升级，`.deb` 优雅降级为展示版本说明与官方下载外链。安装前必经第 09 步安全退出屏障：存在活跃轮次或待审批时返回 `NeedsConfirmation`，用户确认（或空闲）后转入 `preparing`、经 `ExitCoordinator` 与 `exit::settle_and_reclaim_host_resources` 完成结算并回收全部 Agent 与 PTY 子进程树，再转入 `installing` 交接安装并重启（安装前失败自动回滚退出协调器并保留已验签状态以供重试，决策依据见 [ADR 0009](../adr/0009-diagnostic-bundle-signing-and-updater.md)）
- Runtime 是 SQLite（`agent.sqlite3`）的唯一业务写入方；桌面宿主独占 `settings.json` 与受限 `secrets/`（[ADR 0003](../adr/0003-local-data-ownership.md)），明文凭据绝不落入设置文件、数据库、日志或前端状态
- Agent 接入模块负责协议转换与能力诚实声明，Runtime 核心和界面统一消费 `@pamu/contracts` 类型

## 模块文档

- [Agent Runtime 的 Provider 接入设计](agent-runtime.md)
- [桌面 UI 层架构](ui-layer.md)
