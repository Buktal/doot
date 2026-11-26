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

顶层布局与 `core/`、`src-tauri/`、`ui/` 已按此落地。

```
Doot/
├─ apps/
│  └─ desktop/                          # 桌面应用壳
│     ├─ ui/                            # 前端(React,WebView)
│     │  ├─ agent/                      # 前端唯一后端入口
│     │  │  ├─ client.ts                # Runtime 命令与订阅门面（经 transport seam 分发）
│     │  │  ├─ shell.ts                 # 桌面壳/设置/对话框/退出门面（经 transport seam 分发）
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
│     │  ├─ features/                   # 业务界面，按领域分子目录（如 threads/{timeline,turn,interactions}）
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
│  ├─ src/                              # 编排核心（薄 lib.rs 门面）
│  │  ├─ runtime/                       # AgentRuntime 编排、状态机、事件派发、连接监管与配额门禁
│  │  ├─ storage/                       # SQLite 独占持久化（connection 私有）、迁移、分页、FTS5 检索
│  │  ├─ turn/                          # 活跃轮次流式缓冲、预览投影、ANSI 终端归一化与脱敏失败详情
│  │  └─ export.rs / workspace.rs / model.rs / error.rs / diagnostics.rs
│  ├─ tests/                            # 经 AgentRuntime 公共接口与 RuntimeOptions 的黑盒集成测试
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
