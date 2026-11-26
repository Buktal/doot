# Doot 目标架构

## 进程与传输

```mermaid
flowchart LR
    UI["React WebView"] <-->|"Tauri IPC"| Host["Tauri 桌面宿主"]
    Host <--> Runtime["Rust Agent Runtime"]
    Host <--> Secrets[("实例凭据存储 secrets/")]
    Host <--> Settings[("桌面设置 settings.json")]
    Host --> Installer["串行安装与升级引擎"]
    External["外部 Agent"] <-->|"本地 MCP"| Runtime
    Runtime <--> Adapter["Provider 适配器（5 内置 + 通用 ACP）"]
    Adapter <--> Agent["外部 Agent CLI / 服务"]
    Runtime --> DB[("SQLite")]
```

- Tauri 宿主进程持有一个 Runtime 实例、桌面设置存储、受限实例凭据存储与串行安装引擎，各窗口共享线程状态
- Tauri IPC 与本地 MCP（规划）共用 Runtime 的命令入口

## 目标目录

顶层布局与 `core/`、`src-tauri/`、`ui/` 已按此落地。

```
Doot/
├─ apps/
│  └─ desktop/                          # 桌面应用壳
│     ├─ ui/                            # 前端(React,WebView)
│     │  ├─ agent/                      # 前端唯一后端入口
│     │  │  ├─ client.ts                # Runtime 命令与订阅门面（经 transport seam 分发）
│     │  │  ├─ shell.ts                 # 桌面壳/多实例设置/对话框/退出门面（经 transport seam 分发）
│     │  │  ├─ installer.ts             # 内置一键安装/升级命令与进度事件订阅门面
│     │  │  ├─ antigravityAuth.ts       # Antigravity 登录/取消/登出/模型刷新门面
│     │  │  ├─ startup.ts               # 启动就绪与未捕获故障上报
│     │  │  ├─ transport.ts             # AgentTransport / ShellTransport 适配器契约
│     │  │  ├─ runtimeConstants.ts      # Rust 运行时容量与错误摘要镜像常量
│     │  │  ├─ types.ts                 # DTO 类型（重导出 @doot/contracts）
│     │  │  ├─ tauri/                   # Tauri IPC 具体适配器（唯一 @tauri-apps/api 调用层）
│     │  │  ├─ preview/                 # 浏览器预览与单测适配器及测试控台
│     │  │  └─ projection/              # 只读线程投影 reducer、LRU store 与内部历史动作
│     │  ├─ components/
│     │  │  ├─ ui/                      # shadcn CLI 生成的基础组件（不手改）
│     │  │  └─ markdown/                # 深模块：MarkdownContent 门面及就近共存的渲染/安全/高亮实现
│     │  ├─ features/                   # 业务界面，按领域分子目录（providers/composer/threads/shell/settings…）
│     │  ├─ lib/                        # cn()、i18n 与快捷键等共享工具
│     │  ├─ App.css                     # 设计令牌唯一事实来源（含 Provider 语义色标令牌）
│     │  ├─ App.tsx
│     │  └─ main.tsx
│     ├─ src-tauri/                     # Tauri 壳（Tauri CLI 约定命名）
│     │  ├─ src/
│     │  │  ├─ main.rs                  # 入口
│     │  │  ├─ lib.rs                   # Tauri 装配：状态注册与 IPC 命令表
│     │  │  ├─ startup.rs / exit.rs     # 启动门禁、单实例接管与安全退出屏障
│     │  │  ├─ settings.rs              # 版本化桌面设置与 64 实例上限保护
│     │  │  ├─ secrets.rs               # 受限实例凭据存储（<data_dir>/secrets/，原子写入与最小权限）
│     │  │  ├─ provider_instances.rs    # DesktopInstanceResolver 与实例 CRUD/克隆命令
│     │  │  ├─ antigravity_auth.rs      # Antigravity 应用内 OAuth 登录与模型刷新命令
│     │  │  ├─ installer/               # 五家内置串行一键安装、5 类原地升级、日志截断与进程树回收
│     │  │  └─ ipc.rs / shell_ipc.rs    # Runtime 与桌面壳 IPC 命令和事件转发
│     │  └─ tauri.conf.json
│     ├─ index.html
│     └─ vite.config.ts
│
├─ core/                                # 与宿主无关的 Rust 后端核心子系统
│  ├─ src/                              # 编排核心（薄 lib.rs 门面）
│  │  ├─ runtime/                       # AgentRuntime 编排、多实例解析、事件派发、连接监管、写租约与配额门禁
│  │  ├─ storage/                       # SQLite 独占持久化（schema v6，connection 私有）、迁移、分页、FTS5 检索
│  │  ├─ turn/                          # 活跃轮次流式缓冲、预览投影、ANSI 终端归一化与脱敏失败详情
│  │  ├─ attachments/                   # 轮次附件受管暂存、认领与回收
│  │  ├─ workspace_files/               # 工作区路径边界校验与文件检索
│  │  └─ export.rs / workspace.rs / model.rs / error.rs / diagnostics.rs
│  ├─ tests/                            # 经 AgentRuntime 公共接口与 ProviderInstanceResolver 的黑盒集成测试
│  ├─ provider-api/                     # 适配器契约、多实例配置模型、凭据引用校验与共享交互类型
│  │  └─ bindings/contracts.ts          # 契约类型的 TS 生成物
│  ├─ adapters/
│  │  ├─ src/catalog.rs                 # 五家内置精装驱动与单一通用 ACP 驱动注册
│  │  ├─ claude/                        # Rust 适配器、bridge/ 下的 Node SDK 桥、三项独立诊断与回放
│  │  ├─ codex/                         # app-server 协议、CODEX_HOME/shadowHomePath 隔离与回放
│  │  ├─ opencode/                      # OpenCode 2.x 专属 HTTP/SSE 协议、1.x 显式拒收与回放
│  │  ├─ pi/                            # RPC、内嵌四档权限审批扩展、launchArgs 校验与回放
│  │  ├─ acp/                           # 通用 ACP 适配器（动态能力协商）与 Antigravity 专属 Flavor（antigravity/）
│  │  └─ support/                       # 多适配器共用的 CLI 发现、进程树监管、失败脱敏与轮次骨架
│  ├─ testing/                          # 集成回放 harness：真实 Runtime 驱动适配器全流程验收
│  └─ bindings/                         # @doot/contracts 包：Runtime 投影生成物与手写 barrel（目录名为 ts-rs 默认输出目录）
│
├─ docs/                                # 架构、协作与调研文档
├─ AGENTS.md / CLAUDE.md / README.md
├─ GLOSSARY.md / DESIGN.md              # 领域术语 / 设计系统
├─ Cargo.toml                           # Rust workspace 根
└─ package.json / tsconfig.json / biome.json
```

## 模块边界

- React 组件只通过 `apps/desktop/ui/agent/` 调用后端，界面草稿由 WebView 内存持有
- `core/` 子系统独立于 Tauri 类型，通过 `ProviderInstanceResolver` 消费宿主解析的实例上下文，负责工作区、线程、轮次、附件、写租约与审批
- Runtime 是 SQLite（`agent.sqlite3`）的唯一业务写入方；桌面宿主独占 `settings.json` 与受限 `secrets/`（[ADR 0003](../adr/0003-local-data-ownership.md)），明文凭据绝不落入设置文件、数据库、日志或前端状态
- Agent 接入模块负责协议转换与能力诚实声明，Runtime 核心和界面统一消费 `@doot/contracts` 类型

## 模块文档

- [Agent Runtime 的 Provider 接入设计](agent-runtime.md)
- [桌面 UI 层架构](ui-layer.md)
