# Doot 目标架构

## 进程与传输

```mermaid
flowchart LR
    UI["React WebView"] <-->|"Tauri IPC"| Runtime["Rust Agent Runtime"]
    External["外部 Agent"] <-->|"本地 MCP"| Runtime
    Runtime <--> Adapter["Provider 适配器"]
    Adapter <--> Agent["用户安装的 Agent CLI"]
    Runtime --> DB[("SQLite")]
```

- Tauri 宿主进程持有一个 Runtime 实例，各窗口共享线程状态
- Tauri IPC 与本地 MCP（规划）共用 Runtime 的命令入口

## 目标目录

顶层布局与 `core/`、`src-tauri/` 已按此落地；`ui/` 下的 `agent/`、`components/`、`features/` 随界面功能建立，当前 UI 为过渡外壳（`App.tsx`、`App.css` 与 `lib/`）。

```
Doot/
├─ apps/
│  └─ desktop/                          # 桌面应用壳
│     ├─ ui/                            # 前端(React,WebView)
│     │  ├─ agent/                      # 前端唯一后端入口
│     │  │  ├─ client.ts                # IPC 命令和事件订阅
│     │  │  ├─ projection.ts            # 事件 → UI 状态
│     │  │  └─ types.ts                 # DTO 类型（重导出 @doot/contracts）
│     │  ├─ components/
│     │  │  └─ ui/                      # shadcn CLI 生成的基础组件（不手改）
│     │  ├─ features/                   # 业务界面，按领域分子目录
│     │  ├─ lib/                        # cn() 等共享工具
│     │  ├─ App.css                     # 设计令牌唯一事实来源
│     │  ├─ App.tsx
│     │  └─ main.tsx
│     ├─ src-tauri/                     # Tauri 壳（Tauri CLI 约定命名）
│     │  ├─ src/
│     │  │  ├─ main.rs                  # 入口
│     │  │  ├─ lib.rs                   # Tauri 装配：资源路径交给装配入口，Runtime 启停
│     │  │  └─ ipc.rs                   # 窗口命令与订阅转发
│     │  └─ tauri.conf.json
│     ├─ index.html
│     └─ vite.config.ts
│
├─ core/                                # 与宿主无关的 Rust 后端核心子系统
│  ├─ src/                              # 编排核心：线程、轮次、订阅与 SQLite
│  ├─ provider-api/                     # 适配器契约与共享交互类型（独立 crate）
│  │  └─ bindings/contracts.ts          # 契约类型的 TS 生成物
│  ├─ adapters/
│  │  ├─ src/catalog.rs                 # 内置适配器选择与 ACP 启动声明
│  │  ├─ claude/                        # Rust 适配器、bridge/ 下的 Node SDK 桥与回放
│  │  ├─ codex/                         # app-server 协议与回放
│  │  ├─ opencode/                      # 两代 HTTP/SSE 协议与回放
│  │  ├─ pi/                            # RPC、审批扩展与回放
│  │  ├─ acp/                           # ACP 协议实现与回放
│  │  └─ support/                       # 多适配器共用的 CLI 发现、进程监管与轮次骨架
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

- React 组件只通过 `apps/desktop/ui/agent/` 调用后端，界面草稿由 WebView 持有
- `core/` 子系统独立于 Tauri 类型，负责工作区、线程和审批
- Runtime 是 SQLite 的唯一业务写入方，Agent 子进程执行任务并管理各自的原生会话、登录凭据和工具权限
- Agent 接入模块负责协议转换，Runtime 核心和界面使用 Doot 的类型

## 模块文档

- [Agent Runtime 的 Provider 接入设计](agent-runtime.md)
- [桌面 UI 层架构](ui-layer.md)
