# Doot 目标架构

## 进程与传输

```mermaid
flowchart LR
    UI["React WebView"] <-->|"Tauri IPC"| Runtime["Rust Agent Runtime"]
    External["外部 Agent"] <-->|"本地 MCP"| Runtime
    Runtime <--> Agent["Agent 子进程"]
    Runtime --> DB[("SQLite")]
```

- Tauri 宿主进程持有一个 Runtime 实例，各窗口共享线程状态
- Tauri IPC 与本地 MCP 共用 Runtime 的命令入口

## 目标目录

```
Doot/
├─ src/                                # 前端(React,WebView)
│  ├─ agent/                           # 前端唯一后端入口
│  │  ├─ client.ts                     # invoke 封装
│  │  ├─ subscribe.ts                  # 订阅事件流
│  │  ├─ projection.ts                 # 事件 → UI 状态
│  │  └─ types.ts                      # DTO 类型
│  ├─ features/
│  │  ├─ thread/                       # 会话界面
│  │  ├─ approval/                     # 审批界面
│  │  └─ settings/                     # 实例/工作区配置
│  ├─ App.tsx
│  └─ main.tsx
│
├─ src-tauri/                          # 后端(Rust Agent Runtime)
│  └─ src/
│     ├─ main.rs                       # 入口
│     ├─ lib.rs                        # Tauri 装配
│     ├─ ipc.rs                        # 传输:窗口用(命令 + Channel)
│     ├─ dto.rs                        # IPC DTO(与 types.ts 对齐)
│     └─ agent_runtime/                # 核心(不依赖 Tauri)
│        ├─ mod.rs                     # 状态机 + 命令裁决
│        ├─ capabilities.rs            # Agent 能力位与版本窗口
│        ├─ events.rs                  # 统一事件类型(协议公共子集)
│        ├─ subscriptions.rs           # 订阅管理(快照 + seq 增量)
│        ├─ acp/                       # Agent 接入
│        │  ├─ mod.rs                  # 连接管理/复用/回收
│        │  ├─ supervisor.rs           # 子进程监管
│        │  ├─ translate.rs            # ACP 消息 → Doot 事件
│        │  └─ launch.rs               # 启动配置 → 进程
│        ├─ store.rs                   # SQLite 持久化
│        └─ mcp.rs                     # 传输:对外 127.0.0.1 MCP
│
├─ docs/                               # 架构、协作与调研文档
├─ AGENTS.md / CLAUDE.md / README.md
└─ index.html / package.json / vite.config.ts / tsconfig.json
```

## 模块边界

- React 组件只通过 `src/agent/` 调用后端，界面草稿由 WebView 持有
- `src-tauri/src/agent_runtime/` 独立于 Tauri 类型，负责工作区、线程和审批
- Runtime 是 SQLite 的唯一业务写入方，Agent 子进程执行任务并管理各自的原生会话、登录凭据和工具权限
- Agent 接入模块负责协议转换，Runtime 核心和界面使用 Doot 的类型
