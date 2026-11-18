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
- Tauri IPC 与本地 MCP 共用 Runtime 的命令入口

## 目标目录

```
Doot/
├─ apps/
│  └─ desktop/                          # 桌面应用壳
│     ├─ src/                           # 前端(React,WebView)
│     │  ├─ agent/                      # 前端唯一后端入口
│     │  │  ├─ client.ts                # IPC 命令和事件订阅
│     │  │  ├─ projection.ts            # 事件 → UI 状态
│     │  │  └─ types.ts                 # DTO 类型
│     │  ├─ features/
│     │  │  ├─ thread/                  # 会话界面
│     │  │  ├─ approval/                # 审批界面
│     │  │  └─ settings/                # 实例/工作区配置
│     │  ├─ App.tsx
│     │  └─ main.tsx
│     ├─ src-tauri/                     # Tauri 壳（Tauri CLI 约定命名）
│     │  ├─ src/
│     │  │  ├─ main.rs                  # 入口
│     │  │  ├─ lib.rs                   # Tauri 装配与适配器注册
│     │  │  └─ ipc.rs                   # 窗口命令与订阅转发
│     │  └─ tauri.conf.json
│     ├─ index.html
│     └─ vite.config.ts
│
├─ crates/
│  └─ agent-runtime/                    # Rust Agent Runtime（与宿主无关的核心）
│     ├─ src/lib.rs                     # 统一命令、状态机和订阅
│     ├─ src/model.rs                   # 公开命令与事件数据（TS 契约的事实来源）
│     ├─ src/process.rs                 # 外部 CLI 发现、启动与监管
│     ├─ src/providers/                 # 适配器接口、轮次骨架、原生协议与 ACP 广度轨道
│     ├─ src/session.rs                 # 适配器共享的中断截止与事件发射
│     ├─ src/store.rs                   # SQLite 持久化
│     └─ bindings/contracts.ts          # 由 model.rs 与线协议类型单文件生成的 TS 契约（ts-rs，别名 @contracts）
│
├─ providers/claude-bridge/             # Claude Agent SDK 桥接进程（唯一的外置伴生资产；Pi 审批扩展内嵌于 agent-runtime）
│
├─ docs/                                # 架构、协作与调研文档
├─ AGENTS.md / CLAUDE.md / README.md
├─ Cargo.toml                           # Rust workspace 根
└─ package.json / tsconfig.json / biome.json
```

## 模块边界

- React 组件只通过 `apps/desktop/src/agent/` 调用后端，界面草稿由 WebView 持有
- `crates/agent-runtime/` 独立于 Tauri 类型，负责工作区、线程和审批
- Runtime 是 SQLite 的唯一业务写入方，Agent 子进程执行任务并管理各自的原生会话、登录凭据和工具权限
- Agent 接入模块负责协议转换，Runtime 核心和界面使用 Doot 的类型

## 模块文档

- [Agent Runtime 的 Provider 接入设计](agent-runtime.md)
