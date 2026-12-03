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
    Host <--> GitCLI["GitService（本机 git CLI、受控远端推送引擎、瞬时写租约守卫与元目录监听）"]
    Host <--> PullRequests["PullRequestService（可扩展 PR 端口、GitHub gh CLI、128 LRU 缓存与关联线程）"]
    Host <--> Worktrees["ManagedWorktreeService（受管 Worktree 引擎、同步删除闸门与安全拆除）"]
    Host <--> Checkpoints["CheckpointService（隐藏 Git Ref 检查点、冲突分级预览与原子文件恢复）"]
    Host <--> Terminal["TerminalManager（Rust 托管终端引擎 portable-pty）"]
    Host <--> Attachments["AttachmentService（受管附件暂存、预览与回收）"]
```

- Tauri 宿主进程经一次 `RuntimeServices::open_with_resolver` 装配会话核心 `AgentRuntime` 与同级子系统句柄（`TerminalManager`、`GitService`、`PullRequestService`、`ManagedWorktreeService`、`CheckpointService`、`WorkspaceFilesService`、`AttachmentService`，共享统一的 `WorkspaceRoots`、`ExecutionRoot` 归属解析与关闭钩子），以及桌面设置存储、受限实例凭据存储、串行安装引擎、离线脱敏诊断包导出入口与 Tauri v2 自动更新管理器，各窗口共享线程状态
- Tauri IPC 按领域分片直连会话核心与各同级子系统句柄；规划中的本地 MCP 复用同一套 `RuntimeServices` 句柄边界

## 目标目录

工作区顶层按四域平级组织（`apps/`、`packages/`、`core/`、`scripts/`），生产源码与测试目录物理隔离，并由 `scripts/check-structure.mjs` 纳入 `bun run check:ci` 静态守护。

```
Pamu/
├─ apps/
│  └─ desktop/                          # 桌面应用壳
│     ├─ ui/                            # 前端生产源码（React, WebView；零测试与测试桩文件）
│     │  ├─ agent/                      # 前端唯一后端入口（详见 ADR 0010：单一 Tauri 适配器与结构化失败解码）
│     │  │  ├─ transport.ts             # 传输接口（AgentTransport / ShellTransport / DesktopTransport）与测试注入槽，仅依赖 @pamu/contracts
│     │  │  ├─ desktop.ts               # 一次绑定单一生产 Tauri 适配器并经实时委托绑定暴露为唯一后端入口
│     │  │  ├─ desktopSettingsModel.ts  # 纯桌面设置助手（applySettingsPatch、createDefaultBuiltinInstances、normalizePathInput 等）
│     │  │  ├─ errors.ts / eventGuards.ts # CommandFailure 解码器（由 tauri/bridge.ts 单点调用）与事件载荷运行时类型守卫
│     │  │  ├─ client.ts / shell.ts / installer.ts / antigravityAuth.ts / startup.ts # 领域命令入口：纯转发直接解构绑定，仅保留语义默认值、外链校验与启动生命周期
│     │  │  ├─ tauri/                   # bridge.ts 为唯一 @tauri-apps/api 桥接；desktopAdapter.ts 组合 runtime/（provider / workspaceFile / thread / turn / attachment / git / pullRequest / worktree / checkpoint / terminal + terminalAckBatcher）与 host/（settings / auth / installer / updater / dialog / window / hostSystem / appLifecycle）命令分片
│     │  │  └─ projection/              # 只读线程投影 reducer、LRU store 与内部历史动作
│     │  ├─ components/
│     │  │  ├─ ui/                      # shadcn CLI 生成的基础组件（不手改）
│     │  │  ├─ code-view/               # 深模块（窄门面 index.ts）：统一 @pierre/diffs <CodeView> 与 highlights WASM WorkerPoolManager
│     │  │  ├─ file-icon/               # 深模块（窄门面 index.ts）：工作区文件图标与 material-icon-theme 映射
│     │  │  ├─ markdown/                # 深模块（窄门面 index.ts）：MarkdownContent 门面及就近共存的渲染/安全/高亮实现
│     │  │  └─ *.tsx                    # 平铺通用设计原语包装组件（Button、ConfirmDialog、Overlays、StatusAlert 等）
│     │  ├─ features/                   # 业务界面，按领域及独立子职责垂直划分子目录（单目录 <= 15 文件，嵌套 <= 2 层）
│     │  │  ├─ checkpoints/             # 轮次尾卡、单轮 Diff 弹窗、冲突分级恢复预览弹窗、中断回退横幅与工作台实时同步
│     │  │  ├─ composer/                # attachments/ · catalog/ · editor/ 及托盘/拖放路由/权限选择器
│     │  │  ├─ git/                     # workflow/（分支/提交/提交并推送/受控远端推送核对弹窗宿主）、ComposerGitChangesPill 及写租约与工作区 Git 状态
│     │  │  ├─ providers/               # config/ · dialogs/ · status/、首启引导与静态驱动元数据
│     │  │  ├─ pull-requests/           # PullRequestHost、按执行根目录隔离的 PR 状态 store、创建/复用 PR 弹窗、审查结论与分组 CI 检查弹层及关联会话导航
│     │  │  ├─ settings/                # 设置侧栏、关于页、归档管理与默认终端 Shell 配置
│     │  │  ├─ shell/                   # titlebar/ · sidebar/ · home/ · lifecycle/ · diagnostics/、布局与全局弹窗宿主
│     │  │  ├─ storage/                 # 历史存储配额横幅与配额卡片
│     │  │  ├─ terminal/                # 集成终端抽屉、纯视图视口与终端语义主题
│     │  │  ├─ threads/                 # interactions/ · submission/ · timeline/ · turn/、导出与会话主视图
│     │  │  ├─ updater/                 # 自动更新状态 store、顶栏胶囊、弹窗与启动延迟静默检查
│     │  │  ├─ workspace-pane/          # changes/ · file-tree/ · file-preview/ · file-editor/ · unsaved-guard/（按执行根目录隔离）
│     │  │  ├─ worktrees/               # creation/（首页 Worktree 开关与起点/复用选择器、创建进度与三路恢复、侧栏/顶栏标识、缺失重建）· manage/（受管 Worktree 管理弹窗与安全移除确认）
│     │  │  └─ workspaces/              # 无头工作区命令、路径边界辅助与外部变更监听中枢
│     │  ├─ i18n/                       # 顶层国际化模块：index.ts / bundle.ts / errors.ts（汇聚各域词条，切断 ui/lib 反向导入）
│     │  ├─ lib/                        # 通用基础工具（utils、executionRoot、shortcuts、queryClient、theme、format、externalUrl、useCopyFeedback；零业务层导入）
│     │  ├─ state/                      # 跨 feature 壳层领域 store（notice、navigation、settings、layout、dialog、draft、threadNavigation；零业务层导入）
│     │  ├─ App.css                     # 设计令牌唯一事实来源（含 Provider 色标、Git 状态与终端浅/深 16 ANSI 语义令牌）
│     │  ├─ App.tsx                     # 纯布局装配与视图挂载入口
│     │  └─ main.tsx
│     ├─ test/                          # 前端独立测试树（物理隔离全部单测/验收测试与测试桩）
│     │  ├─ support/                    # transportHarness.ts、fakeTauriBridge.ts、resetAppState.ts
│     │  └─ agent/ · components/ · features/ · i18n/ · lib/ · state/
│     ├─ src-tauri/                     # Tauri 桌面宿主壳（Tauri CLI 约定命名）
│     │  ├─ src/
│     │  │  ├─ main.rs                  # 入口
│     │  │  ├─ lib.rs                   # Tauri 装配：状态注册与按域分片汇总的 IPC 命令表
│     │  │  ├─ commands/                # 统一命令入口（MainWindow 守卫与结构化失败信封）及按域分片：runtime/{providers,workspaces,threads,turns,attachments}.rs、shell.rs、dialogs.rs、git.rs、pull_requests.rs、worktrees.rs、checkpoints.rs、workspace_files.rs、terminal.rs、diagnostics_bundle.rs、updater.rs、lifecycle.rs
│     │  │  ├─ lifecycle/               # 启动门禁与装配（startup.rs）、窗口/菜单与持久化（window.rs）、安全退出屏障（exit.rs）、本地日志与运行标记
│     │  │  ├─ host_store/              # 版本化桌面设置（settings.rs，v4，64 实例上限与可配置受管 Worktree 根目录/历史目录列表）与受限实例凭据存储（secrets.rs）
│     │  │  ├─ providers/               # DesktopInstanceResolver（instances.rs）、补丁校验、Antigravity OAuth（antigravity_auth.rs）、Codex 认证监听与串行安装引擎（installer/）
│     │  │  ├─ diagnostics_bundle.rs    # 离线脱敏诊断包宿主快照采集
│     │  │  └─ updater/                 # Tauri v2 自动更新状态机、PAMU_UPDATE_ENDPOINT 校验、Linux .AppImage/.deb 检测、Ed25519 验签与安全退出交接
│     │  └─ tauri.conf.json
│     ├─ index.html
│     └─ vite.config.ts
│
├─ packages/                            # 跨层共享前端包域
│  └─ contracts/                        # @pamu/contracts 包：Rust 单源生成的 provider.ts / runtime.ts / host.ts / constants.ts 与 index.ts 出口
│
├─ core/                                # 与宿主无关的平级 Rust 核心包容器
│  ├─ runtime/                          # pamu-agent-runtime 编排核心与同级深模块子系统
│  │  ├─ src/                           # 模块内单测统一收口于同目录单个 tests.rs（生产文件零内联测试块）
│  │  │  ├─ runtime/                    # AgentRuntime 会话核心（commands/ 拆分子域、线程/轮次/写租约/配额/目录/生命周期）、RuntimeServices 装配根与弱引用钩子
│  │  │  ├─ workspace/                  # 工作区规范化探测、`ExecutionRoot` 归属校验与跨同级子系统共享的 WorkspaceRoots
│  │  │  ├─ storage/                    # SQLite 独占持久化（schema v6，直接定义 threads.worktree_path/worktree_branch、turn_checkpoints、checkpoint_restore_txs 与 thread_pull_requests，connection 私有）、分页、FTS5 检索及搜索 DTO
│  │  │  ├─ turn/                       # 活跃轮次流式缓冲、预览投影、ANSI 终端归一化与脱敏失败详情
│  │  │  ├─ attachments/                # 同级 AttachmentService：轮次附件受管暂存、认领、回收与 DTO
│  │  │  ├─ checkpoints/                # 同级 CheckpointService：隐藏 Git Ref 捕获、可复用捕获索引、HEAD reflog 归因过滤、8 MiB Diff、逐文件冲突分级与 pre-restore 原子恢复
│  │  │  ├─ workspace_files/            # 同级 WorkspaceFilesService：按 ExecutionRoot 路径边界校验、单层懒加载目录、路径搜索、8 MiB 只读预览、2 MiB CAS 原子写入与非递归监听
│  │  │  ├─ git/                        # 同级 GitService：按 ExecutionRoot 寻址的本机 git CLI 仓库服务、远端状态扩展、受控非强推引擎（5 分钟/2 MiB 上界与进程树取消）、有界仓库几何缓存、按仓库写串行锁、瞬时写租约守卫、8 MiB Diff、临时索引提交与元目录监听
│  │  │  ├─ pull_requests/              # 同级 PullRequestService：可扩展 PullRequestProvider 端口、GitHub gh CLI 实现（并发 4/超时 30s）、128 LRU 缓存与指数退避、CI 检查去重归并、防重开建 PR、线程双向绑定（单线程 16 上界）与在途交付退出登记
│  │  │  ├─ worktrees/                  # 同级 ManagedWorktreeService：受管 Worktree 生命周期（16/64 上界、120s 超时回滚）、git porcelain 单源对账、同步删除闸门、Windows NTFS junction 安全 `.git`-last 拆除与分支重建恢复
│  │  │  ├─ terminal/                   # 同级 TerminalManager：按 ExecutionRoot 隔离的 portable-pty 终端引擎、10,000 行/4 MiB 滚动缓冲、256 KiB 背压重同步与进程树回收
│  │  │  ├─ diagnostics_bundle/         # 离线脱敏诊断包引擎：10 MiB 严格上界、白名单装配、三层脱敏与 ERROR/WARN 优先裁剪
│  │  │  ├─ host_contracts/             # 桌面宿主跨层契约（settings / shell / installer / antigravity / updater / errors）
│  │  │  ├─ redaction/                  # 凭据与路径脱敏管线
│  │  │  ├─ support/                    # 原子文件替换与时间格式化基础支撑
│  │  │  └─ lib.rs / model.rs / error.rs / export.rs / diagnostics.rs / contracts_export.rs
│  │  └─ tests/                         # 经 AgentRuntime / RuntimeServices 与各同级子系统公共接口的黑盒验收测试（按能力域命名）
│  ├─ provider-api/                     # 适配器契约、多实例配置模型、凭据引用校验与共享交互类型（零上游依赖）
│  ├─ adapters/
│  │  ├─ registry/                      # pamu-adapters：五家内置精装驱动与单一通用 ACP 驱动注册（catalog.rs）
│  │  ├─ claude/                        # Rust 适配器、bridge/ 下的 Node SDK 桥、三项独立诊断与回放
│  │  ├─ codex/                         # app-server 协议、CODEX_HOME/shadowHomePath 隔离与回放
│  │  ├─ antigravity/                   # Antigravity 专属 ACP Flavor（依赖 acp 引擎）、版本指纹缓存、隔离 Profile、4 种认证与回放
│  │  ├─ opencode/                      # OpenCode 2.x 专属 HTTP/SSE 协议、1.x 显式拒收与回放
│  │  ├─ pi/                            # RPC、内嵌四档权限审批扩展、launchArgs 校验与回放
│  │  ├─ acp/                           # 通用 ACP v1 协议引擎（AcpFlavor 扩展点、动态能力协商与本地命令驱动）
│  │  └─ support/                       # 多适配器共用的 CLI 发现、进程树监管、失败脱敏与轮次骨架
│  └─ testing/                          # 集成回放 harness：真实 Runtime 驱动适配器全流程验收
│
├─ scripts/                             # 工程门禁与跨平台发布脚本域
│  ├─ check-ci.mjs / check-design-tokens.mjs / check-structure.mjs # 本地/CI 流水线、设计令牌与静态架构门禁
│  ├─ release/                          # 发布说明生成、更新清单构建、签名校验、三平台产物收集与冒烟脚本
│  └─ test/                             # 工程脚本独立单测与文档对齐验收测试
│
├─ docs/                                # 架构、协作、调研、运维与用户指南文档（树形唯一父索引）
├─ AGENTS.md / CLAUDE.md / README.md
├─ GLOSSARY.md / DESIGN.md              # 领域术语 / 设计系统
├─ Cargo.toml                           # Rust workspace 根
└─ package.json / tsconfig.json / biome.json
```

## 模块边界

- React 组件只通过 `apps/desktop/ui/agent/` 单一桌面适配器入口调用后端，界面草稿由 WebView 内存持有；跨层契约（Runtime 与宿主 DTO、容量上限常量、事件名）、统一宿主命令守卫与端到端结构化失败协议遵循 [ADR 0010](../adr/0010-desktop-ipc-contracts-and-failure-protocol.md)
- `core/` 子系统独立于 Tauri 类型，通过 `ProviderInstanceResolver` 消费宿主解析的实例上下文，负责工作区、线程、轮次、附件、写租约、审批、工作区文件、本地 Git 与集成终端服务
- **统一 `工作区路径边界`、8 MiB 只读预览与 2 MiB CAS 原子编辑（`core/runtime/src/workspace_files/`）**：`@` 引用校验、单层懒加载目录（`WORKSPACE_DIR_MAX_ENTRIES = 2_000`）、路径搜索、只读文件预览、受控外部打开与文本编辑写入统一经 `validate.rs` 执行 `realpath` 归属校验，拦截 `..`、绝对/盘符路径、越界/悬空/成环符号链接与 `.git` 元数据（含 Windows NTFS 尾点/尾空格、ADS `:` 与 `GIT~1`）；单文件只读预览采用流式限量读取，精确 8 MiB 完整返回（并为未截断文本附加 SHA-256 `revision`、修改时间、`hasUtf8Bom` 与主换行符 `lf`/`crlf`），超出 8 MiB 时安全截断至 256 KiB 有效 UTF-8 前段（容忍多字节字符跨界，不误判为二进制）并提示外部打开。`write.rs` 负责 2 MiB 硬上界（`WORKSPACE_EDIT_MAX_BYTES`，超出返回 `workspace_file_too_large` 结构化命令失败码拒写）内的显式保存：按单文件细粒度互斥串行执行乐观锁（CAS）校验而不向整工作区 `写租约` 申请阻塞，返回 `Saved` / `Conflict`（附磁盘最新修订号与有界文本或二进制/超限说明） / `PathChanged`（删除或变为目录）；落盘时还原原 UTF-8 BOM、换行符与权限位，经同目录隐藏 `.tmp` 原子替换（Windows 针对杀软/索引占用 `EPERM`/`EBUSY`/`EACCES` 退避重试并清扫陈旧 `.tmp`，Unix 替换前复核防符号链接调包），覆盖已有文件不触发全量工作区索引重扫。`watcher.rs` 经 `notify` 对「已展开目录 ∪ 已打开/未保存文件父目录」注册非递归监听（上限 `MAX_WATCHED_DIRS = 64`，250ms 防抖叠加 1,000ms `maxWait` 防饿死兜底，重命名/移除事件复核目录身份并清理或重建失效句柄），折叠、切工作区或关闭时立即释放句柄
- **未保存编辑缓冲与安全退出/自动更新屏障联动（`apps/desktop/src-tauri/src/lifecycle/exit.rs` & `updater/`）**：前端经受 `MainWindow` 守卫保护的 `shell_sync_unsaved_buffers` 将当前各 `工作区` 下全部 `执行根目录` 的未保存编辑缓冲摘要（按 `(workspaceId, executionRootKey, relativePath)` 去重并受 `MAX_UNSAVED_EXIT_BUFFERS` 上界约束）同步至宿主 `ExitCoordinator`，并与 Runtime 报告的活跃 `轮次`、待处理 `交互请求`、在途受管 Worktree 创建任务（`activeWorktreeCreations`）、在途检查点文件恢复事务（`activeCheckpointRestores`）及在途 Git 远端推送/PR 创建交付任务（`activeGitDeliveries`）汇聚为统一退出摘要。只要存在未保存文件缓冲或在途创建/恢复/远端交付/活跃任务，系统关窗、显式退出与自动更新重启安装都会先触发确认屏障，由前端执行「全部保存后继续 / 放弃未保存修改并继续 / 返回编辑」（批量保存遇冲突或错误即中止退出/更新并自动跳转至对应文件）
- **工作区检查点、隐藏 Git Ref 捕获与安全文件恢复（`core/runtime/src/checkpoints/` & `apps/desktop/src-tauri/src/commands/checkpoints.rs`）**：同级 `CheckpointService` 为 `执行根目录` 内可能写入的轮次（`ask` / `auto_edit` / `full_access`）在进入 Provider 前（**5 秒**基线超时预算，超时记 `skipped_timeout` 放行启动）与到达终态后，经隔离的临时 `GIT_INDEX_FILE`、私有对象目录（`GIT_OBJECT_DIRECTORY` + `GIT_QUARANTINE_PATH` + alternates）、持久化 `core.fsync` 与固定身份（`Pamu Checkpoint <checkpoint@pamu.local>`）发布至隐藏引用 `refs/pamu/checkpoints/<threadId>/<turnId>/{before,after}`，绝不触碰用户真实 Git index、`HEAD`、分支或 reflog；普通非 Git 目录诚实记录为 `non_git`。`before → after` 归因扫描最多 **512** 条 `HEAD` reflog 剔除轮次中途 `git pull` / `checkout` / `rebase` 引入的上游提交文件，摘要保留上限 **500** 项（完整计数与 Git tree 恢复能力保留），单线程保留上限 **64** 个（FIFO 批删最旧 ref 并标 `pruned`），单仓库临时捕获索引上限 **16** 个且空闲 **14 天**过期，只读 Diff 上限 **8 MiB**（超限截断并追加 `\n\n[truncated]`）。恢复前必经 `agent_preview_checkpoint_restore`（宿主自动并入 `ExitCoordinator` 同执行根目录未保存缓冲清单）按单轮或累计范围逐文件分级为 `safe` / `external_modified` / `unsaved_in_editor` / `unavailable`；执行恢复前取得目标 `执行根目录` 的 `写租约` 并登记 `WorktreeRemovalGate` 与退出/更新屏障，服务端实时复核 TOCTOU（未显式确认覆盖冲突项拒收 `checkpoint_conflict_confirmation_required`），写盘前先捕获 `pre-restore` 隐藏 ref 并落库 SQLite v6 `checkpoint_restore_txs`（`applying`），仅对确认子集执行 `--worktree` 恢复（绝不带 `--staged`）与不跟随符号链接/NTFS junction 的安全删除；中途失败自动按 `pre-restore` 逆向回滚（跳过磁盘已匹配目标哈希的未改动文件避免锁冲突），崩溃重启经 `Store::open` 对账将 `capturing → error`、`applying → interrupted` 供前端一键回退或清除；删线程或移除工作区经 `git update-ref --no-deref -z --stdin` 批删全部隐藏 ref 与临时索引零残留（决策依据见 [ADR 0012](../adr/0012-workspace-checkpoints-and-file-restore.md)）
- **统一 `执行根目录` 寻址、受管 Worktree 生命周期与并发写隔离（`core/runtime/src/worktrees/` & `workspace/`）**：`WorkspaceRoots` 与全部同级子系统（`WorkspaceFilesService`、`GitService`、`TerminalManager`、`ExitCoordinator`）统一按经后端归属校验的 `ExecutionRoot = (workspaceId, worktreePath?)` 寻址（前端绝不以裸路径绕过 `工作区路径边界`），文件与 Git 监听事件均携带 `worktreePath` 与 `executionRootKey`。受管 Worktree 采用单一事实源持久化（SQLite v6 直接在 `threads` 表定义可空 `worktree_path` 与 `worktree_branch`，不建独立登记表；`relocate_workspace` 仅更新 `worktree_path IS NULL` 的主目录线程；实时健康状态以本机 `git worktree list --porcelain -z` 与受管布局校验为准，基准引用写入 Git 配置 `branch.<name>.pamu-merge-base`）。受管目录默认位于 `<Pamu 用户数据目录>/worktrees`，可在 `settings.json` 直接配置 `worktreesDirectory` 并自动沉淀 `previousWorktreesDirectories`（上限 16 项）确保迁移后历史目录持续可识别，布局采用 `<worktreesRoot>/<8-hex>/<repoName>` 两级短路径，仅纳管双向 `.git` ↔ `git-common-dir` 匹配的条目而绝不干涉外部手动 worktree。不同 `执行根目录` 拥有独立 `写租约` 与 `repo_root` 锁，允许同仓库多线程并行写入与独立本地 Git 提交，同一 `执行根目录` 仍遵守 FIFO `写租约` 串行保护，仅跨 Worktree 共享仓库元数据操作按 `git_common_dir` 串行加锁。显形容量上界为单工作区 **16** 个、全局 **64** 个（超限拒收不自动淘汰）及单次创建 **120 秒**超时（取消/超时回收子进程树并回滚半成品目录与新建临时分支）。移除经内存同步删除闸门串行复核阻塞项（创建中、在途/排队轮次、待审批、活跃终端与未保存编辑缓冲）及脏改动（强制 `-c status.showUntrackedFiles=normal` 防配置绕过）；Windows 平台采用绝不跟随 NTFS junction/符号链接的 `.git`-last 安全拆除（删根目录失败时回写 `.git` 保持可重试）；移除永不删除本地分支，关联线程保持只读历史并支持从分支显式重建（决策依据见 [ADR 0011](../adr/0011-managed-worktree-isolation-and-execution-root.md)）
- **与宿主解耦的本机 `git` CLI 服务、受控远端推送与 `写租约` 互斥（`core/runtime/src/git/`）**：所有 Git 读写通过同级 `GitService` 子进程调用本机 `git` CLI（清理继承的 `GIT_*` 环境变量并附加 `GIT_OPTIONAL_LOCKS=0`、`LANGUAGE=C`、`safe.bareRepository=explicit`、`core.longpaths=true` 与 `git diff` 护栏参数，并维护有界 64 项仓库几何 LRU 缓存以零子进程复核 `.git` 目录身份），缺 `git` 或普通目录返回结构化不可用状态且不影响文件浏览；只读 `GitStatusSummary` 零网络读取 `upstreamBranch`、`aheadCount`、`behindCount`、`defaultBranch` 与 `remotes`；单文件 Diff 同享 8 MiB 硬上界与超限 256 KiB UTF-8 前段截取；`stagedOnly` 子集提交经临时 `GIT_INDEX_FILE` 隔离，不污染工作区与其余暂存项；Git 写操作按物理仓库互斥串行（防 `index.lock` 竞争，不同受管 Worktree 并行推送互不阻塞）且经 `GitWriteLeaseGate` + RAII `ExternalWriteLeaseGuard` 与活跃 Agent `写租约` 互斥——活跃写入轮次期间拒绝暂存、取消暂存、提交、切/建分支与远端推送，同时放行全部文件与 Git 只读查询。受控远端推送（`git_preview_push`、`git_push_branch`、`git_cancel_push`）按 Git 标准优先级解析目标远端、预览最多 **50 条**待推提交并脱敏 URL 凭据，复用用户原生 Git/SSH 与 credential helper（绝不自存 token，严禁 `--force`/`--force-with-lease`，默认分支要求二次确认），强制 **5 分钟**超时与 **2 MiB** 单流输出上界（超限保留尾部诊断便于错误分类与凭据脱敏）、支持显式取消回收整棵子进程树并登记 `activeGitDeliveries` 退出屏障；`git/watcher.rs` 经 `notify` 监听活跃工作区的 `gitDir` / `gitCommonDir` 元目录（300ms 防抖，忽略 `objects/`、`logs/` 与 `*.lock`），外部切分支后自动广播 `GitChangedEvent`（决策依据见 [ADR 0007](../adr/0007-workspace-browser-and-local-git.md) 与 [ADR 0013](../adr/0013-git-remote-delivery-and-pull-request-review.md)）
- **可扩展 PR 交付、审查检查聚合与线程双向绑定（`core/runtime/src/pull_requests/` & `apps/desktop/src-tauri/src/commands/pull_requests.rs`）**：同级 `PullRequestService` 通过 `PullRequestProvider` 抽象托管平台差异，首期落地 `GitHubCliProvider`（复用本机 `gh` CLI 登录态，强制 `GH_PROMPT_DISABLED=1`，全局并发上限 **4**、单次超时 **30 秒**并回收子进程树，零自存 GitHub token），对非 GitHub 远端诚实返回 `unsupported_host` 与受控浏览器对比外链。暴露 5 个 IPC 命令（`pr_get_branch_status`、`pr_prepare_create`、`pr_create`、`pr_list_thread_links`、`pr_list_linked_threads`）：创建前优先检查已有开放 PR（命中返回 `opened_existing` 防重复建），默认 Base 优先继承第 19 步 `branch.<name>.pamu-merge-base` 并拦截 `head == base`；聚合审查结论、审阅人、合并冲突态及按 `(workflowName, name)` 去重并按「需关注 → 进行中 → 已完成」分组排序的 CI 检查；内存维护上限 **128 条** LRU 缓存与 **60 秒** TTL 及 **60 秒–15 分钟**指数失败退避（推送成功、建 PR 或手动刷新即时失效）；SQLite v6 就地并入 `thread_pull_requests` 表（单线程上限 **16 条**，超限优先淘汰最旧 `closed`/`merged`，全为 `open`/`draft` 时拒收 `thread_pull_request_limit_reached`）支持 PR 反查全部未删除关联线程并一键跳转定位（决策依据见 [ADR 0013](../adr/0013-git-remote-delivery-and-pull-request-review.md)）
- **Rust 托管 `终端会话` 引擎、有界滚动缓冲与背压重同步（`core/runtime/src/terminal/` & `apps/desktop/src-tauri/src/commands/terminal.rs`）**：与 Tauri 解耦的 `TerminalManager` 基于 `portable-pty` 独占托管交互式 PTY 生命周期（状态机 `starting | running | exited(exitCode, exitSignal) | error`），按 `工作区` 归属隔离并经统一 `工作区路径边界` 校验启动 `cwd`，显式手动操作不受 Agent `写租约` 阻塞。强制显式并发上限（单工作区 4 个标签、全局 8 个活跃 PTY，超限拒收不自动终止旧终端）与 64 KiB 单次写入上限；每条会话在宿主纯内存中维护 10,000 行或 4 MiB UTF-8 滚动历史（不落 SQLite/磁盘，先到即淘汰最旧输出并保证 UTF-8 码点与 CSI/OSC 控制序列边界完整）；独立读线程按 4–8 ms 微批合并输出，单订阅者未决输出队列上限 256 KiB，慢消费溢出时清空积压并发出 `ResyncRequired` 通知前端拉取快照重同步，确保终端刷屏不阻塞主对话流。全部 PTY 子进程经 `ManagedProcessGuard` 纳入 OS 校验的进程树回收（Windows `KILL_ON_JOB_CLOSE` Job Object / Unix 独立进程组），关闭标签、`AgentRuntime::shutdown` 与宿主 15 秒退出看门狗均确保零孤儿进程。默认 Shell 遵循 `PAMU_TERMINAL_SHELL` > `settings.json` v4 可选 `terminalShell`（≤ 1,024 字符且无 NUL/CR/LF）> 平台自动探测（Windows `pwsh` → `powershell.exe` → `cmd.exe`；Unix `$SHELL` → `/bin/zsh` → `/bin/bash`）三级解析（决策依据见 [ADR 0008](../adr/0008-integrated-terminal-pty-and-backpressure.md)）
- **离线脱敏 `诊断包` 与原子 `.zip` 导出（`core/runtime/src/diagnostics_bundle/` & `apps/desktop/src-tauri/src/commands/diagnostics_bundle.rs`）**：与宿主解耦的 `DiagnosticBundleBuilder` 纯离线（零网络请求）按严格白名单装配标准 `.zip` 归档，仅收录 `manifest.json`（含总字节、是否截断、纳入/省略事件数与时间范围、脱敏统计与排除清单）、`environment.json`、`settings.redacted.json`、`providers.redacted.json` 与本地轮转日志 `logs/*.jsonl`，硬排除 `secrets/`、`agent.sqlite3*`、工作区源码与终端滚动缓冲。三层脱敏管线瞬时读取宿主 `InstanceSecretStore` 真实密文值并复用 `redact_secrets_with_values` 清理已知凭据、Bearer/JWT/API Key/URL 密码与敏感键族（显式 allowlist 仅保留 `max_tokens`/`budget_tokens` 等无害计数键，严禁放行 `access_tokens`/`refresh_tokens`/`session_tokens`），并将用户主目录归一为 `~`、已登记工作区绝对路径按最长前缀归一为 `<workspace-N>`。压缩包严格遵守 **10 MiB（`DIAGNOSTIC_BUNDLE_MAX_BYTES`）** 上界：超限时优先保留全部 `ERROR`/`WARN` 记录，再按最新优先二分填充剩余配额的 `INFO` 记录，并在 `manifest.json` 准确标示截取范围。宿主经 `shell_preview_diagnostic_bundle` 先生成只读预览摘要，用户确认后再经 `shell_export_diagnostic_bundle` 调用原生保存对话框并通过 sibling `.tmp` → `sync_all` → `rename_with_retry` 原子落盘（取消或失败零残留，决策依据见 [ADR 0009](../adr/0009-diagnostic-bundle-signing-and-updater.md)）
- **Tauri v2 强验签自动更新与安全退出屏障交接（`apps/desktop/src-tauri/src/updater/` & `commands/updater.rs`）**：基于官方 `tauri-plugin-updater` 与 `tauri-plugin-process` 实现单飞串行 `UpdateService`，全部更新逻辑收口于受 `MainWindow` 守卫保护的 Rust IPC 命令（`capabilities/default.json` 保持最小权限，不向 WebView 暴露裸 updater/process 权限）。维护确定性状态机 `disabled | idle | checking | up-to-date | available | downloading | downloaded | preparing | installing | error` 并通过 `pamu://updater-state` 广播至主窗口；默认消费 GitHub Releases 静态 `latest.json`，支持 `PAMU_UPDATE_ENDPOINT` 环境变量覆写（`endpoint.rs` 仅放行无内嵌凭据的 `https://` 或本机回环 `http://127.0.0.1` / `localhost` / `[::1]`，其余明文 HTTP 一律 fail-closed），并可用 `PAMU_DISABLE_AUTO_UPDATE=1` 显式禁用。下载载荷受 `MAX_UPDATE_PAYLOAD_BYTES`（512 MiB）上界保护且强制通过 `tauri.conf.json` 内置 Ed25519 minisign 公钥验签后才进入 `downloaded`（网络断链、超限或验签失败均 fail-closed 回退可重试态并记录可追踪 `Pamu 错误编号`）。`packaging.rs` 识别运行形态（`nsis` / `dmg` / `appimage` / `deb` / `dev`），Linux `.AppImage` 支持应用内升级，`.deb` 优雅降级为展示版本说明与官方下载外链。安装前必经第 09 步安全退出屏障：存在活跃轮次或待审批时返回 `NeedsConfirmation`，用户确认（或空闲）后转入 `preparing`、经 `ExitCoordinator` 与 `exit::settle_and_reclaim_host_resources` 完成结算并回收全部 Agent 与 PTY 子进程树，再转入 `installing` 交接安装并重启（安装前失败自动回滚退出协调器并保留已验签状态以供重试，决策依据见 [ADR 0009](../adr/0009-diagnostic-bundle-signing-and-updater.md)）
- Runtime 是 SQLite（`agent.sqlite3`）的唯一业务写入方；桌面宿主独占 `settings.json` 与受限 `secrets/`（[ADR 0003](../adr/0003-local-data-ownership.md)），明文凭据绝不落入设置文件、数据库、日志或前端状态
- Agent 接入模块负责协议转换与能力诚实声明，Runtime 核心和界面统一消费 `@pamu/contracts` 类型
- **确定性静态架构门禁（`scripts/check-structure.mjs`）**：纳入 `bun run check:structure` 与 `bun run check:ci`，自动拦截生产目录测试混入（TS/JS 测试/测试桩与 Rust `src/` 内联测试块/嵌套 `tests/`/拆散 `*_tests.rs`）、跨层反向依赖（`ui/lib/`、`ui/state/` 与 `core/provider-api/Cargo.toml`）、手写生产单文件超 800 行以及单目录平铺手写生产文件超 15 个四类违规

## 模块文档

- [Agent Runtime 的 Provider 接入设计](agent-runtime.md)
- [桌面 UI 层架构](ui-layer.md)
