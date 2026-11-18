# Doot 桌面应用、Agent Runtime 与 Provider 的布局方案

> 本篇评估基于 2026-11-18 的工作树；推荐方案已于后续迁移落地，文内链接随迁移指向当前代码位置，正文中的旧路径保留为当时的记录。

对照 Doot 于 2026-11-18 的工作树、Kettu 同日的提交、T3 Code 于 2026-11-17 的提交以及 ZCode v3.18.2。评估依据是 Doot 的桌面优先定位、用户自备 CLI 的分发策略及原生协议与 ACP 双轨接入的决策。 [Kettu 提交 63a7d8d][kettu-revision] · [T3 Code 提交 6ef2c05][t3-revision] · [ZCode 提交 fec9759][z-revision]

## Doot 当前的职责与依赖

发送消息时，React 的 `agent.send` 经 Tauri IPC 进入 `AgentRuntime::send`。Runtime 校验线程与轮次，提交 `TurnAdded`，再经 `ProviderAdapter` 向原生会话发送命令。适配器回报事件，Runtime 负责写入 SQLite 并向订阅者发布变更。桌面壳在启动时装配适配器并持有一个 Runtime。目标架构中的本地 MCP 可以作为同一 Runtime 的另一种命令入口。 [前端命令][doot-client] · [IPC 转发][doot-ipc] · [宿主装配][doot-host] · [轮次与订阅][doot-runtime] · [事务写入][doot-store]

根目录 `providers/` 只有 Claude SDK 桥。Claude 的 Rust 适配器和 Codex、OpenCode、Pi、ACP 的协议实现都位于 `crates/agent-runtime/src/providers/`。Claude 的跨语言适配分居两棵目录，Pi 的扩展则与适配器相邻。完整运行 `cargo test -p doot-agent-runtime` 前需要构建 Claude 桥，测试还要从 Runtime crate 跨目录定位桥产物。 [适配器接口与实现入口][doot-provider] · [Claude 进程启动][doot-claude] · [Pi 扩展][doot-pi] · [桥产物打包][doot-bundle] · [协议回放][doot-tests] · [本地测试入口][doot-readme]

协议细节也进入了编排代码。当前只有 OpenCode 声明支持 Server URL，`AgentRuntime::create_thread` 却需要解析 URL、检查 scheme、认证段和查询参数，再决定如何处理工作目录。修改 OpenCode 的远程连接规则会同时触及适配器与线程创建流程。 [线程创建][doot-runtime] · [OpenCode 连接][doot-opencode]

## 推荐方案

顶层业务源码分为 `apps/desktop/` 和 `agent-runtime/`。前者交付桌面应用，后者是 Doot 管理线程及其原生会话的子系统。子系统内，编排核心持有状态，适配器实现各家协议。Tauri 启动一个进程内的 Runtime，本地 MCP 按规划作为同一实例的另一种入口。

选择这个布局有两条依据。第一，Doot 通过 Runtime 查询 Provider、发送消息和订阅线程，目前协议连接的生产调用方就是 Runtime。Kettu 的桌面和守护进程也复用同一 Agent Host，协议驱动归在 Host 子系统内。第二，Doot 的 Claude SDK 桥、OpenCode HTTP 客户端和 ACP 库有各自的依赖、资产和回放。这里采用 T3 Code 按协议组织工作包的做法，让 Cargo 分别编译和测试它们。ZCode 的窗口宿主与自研 CLI 则说明，桌面适配和会话状态可以各有清楚的所有者。 [Doot 调用方][doot-runtime] · [Kettu 宿主装配][kettu-composition] · [T3 Provider 工作包][t3-new-provider] · [ZCode 状态归属][z-host-ownership]

```text
apps/desktop/
  package.json                     React、Vite、Tauri 桌面产品的构建入口
  ui/                              WebView、IPC 客户端、事件投影
  src-tauri/                       窗口、权限、资源定位、IPC 与 Runtime 启停
agent-runtime/
  Cargo.toml                       doot-agent-runtime 核心 crate 的清单
  src/                             线程、轮次、交互请求、订阅、SQLite
  provider-api/                    适配器契约和共享交互类型，独立 crate
  adapters/                        内置适配器装配 crate 及各协议的工作包
    src/catalog.rs                 已支持的 Provider、适配器选择、ACP Agent 启动声明
    claude/                        Rust 适配器、bridge/ 下的 Node SDK 工程、协议回放
    codex/                         app-server 协议与回放
    opencode/                      两代 HTTP/SSE 协议与回放
    pi/                            RPC、Pi 加载的扩展与回放
    acp/                           多家 Agent 共用的 ACP 协议实现与回放
    support/                       多个适配器共用的 CLI 发现、进程监管与消息处理
```

**Provider 与协议的对应关系。** Claude Code、Codex、Gemini 等是用户选择并保存在线程上的 Provider。以 Gemini 和 Qwen 为例，两条内置声明保留各自的 ID、命令和启动参数，共用 `adapters/acp/`。四个原生适配器各自提供自身的名称、能力和连接规则，`catalog.rs` 集中选用其实现。当前四个原生 Provider 加上十七条 ACP 声明，对应五种适配器实现。旧线程中的 Provider ID 和原生会话标识应继续解析到原有接入方式。 [Doot 的 ACP 声明][doot-acp] · [按线程选择适配器][doot-runtime] · [Kettu 的协议分派][kettu-drivers]

**编译依赖与运行顺序。** 桌面将资源路径交给 `adapters` 装配入口，再把得到的适配器传给 `AgentRuntime::open`。核心与具体适配器共同依赖 `provider-api`。Rust 定义适配器命令和事件并生成 TypeScript 类型，面向界面的线程快照和订阅属于 Runtime 接口。一次 Claude 发送依次经过 Runtime、Claude 的 Rust 适配器、Node SDK 桥、用户安装的 Claude CLI。SQLite 由 Runtime 写入。 [当前 Tauri 装配][doot-host] · [现有契约][doot-provider] · [生成类型的模型][doot-model] · [前端类型入口][doot-ui-types] · [Claude 桥接][doot-claude]

```mermaid
flowchart LR
    Host["Tauri 宿主"] --> Runtime["doot-agent-runtime"]
    Host --> Builtins["内置适配器装配 crate"]
    Builtins --> Adapters["各协议适配器 crate"]
    Runtime --> Contract["provider-api"]
    Adapters --> Contract
    Adapters --> Support["适配器共用工具"]
```

图中箭头表示编译依赖。编排核心的测试可直接注入 `ReplayAdapter`，协议工作包独立运行自己的回放。桌面构建携带 Claude 桥，Claude 适配器按需启动它。 [现有回放入口][doot-tests] · [桥的构建入口][doot-bridge-build] · [桌面资源映射][doot-bundle]

## 当前代码与建议目录对照

今天的顶层 `providers/` 只有 `claude-bridge/`。该工作包迁入 `agent-runtime/adapters/claude/bridge/`。同一接入的 Rust 端来自另一处，即 `crates/agent-runtime/src/providers/claude.rs`。 [Rust 端][doot-claude] · [Node 端][doot-bridge-build]

| 当前代码                                                                                                                  | 建议位置                                | 职责                                                             |
| ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | ---------------------------------------------------------------- |
| `apps/desktop/src/`                                                                                                       | `apps/desktop/ui/`                      | 展示、草稿与 IPC 客户端                                          |
| `apps/desktop/src-tauri/`                                                                                                 | `apps/desktop/src-tauri/`               | 宿主生命周期、IPC 与资源路径。内置 Provider 的选择移交给接入清单 |
| `crates/agent-runtime/src/lib.rs` 的编排逻辑、`store.rs`、`model.rs` 中的线程与快照                                       | `agent-runtime/src/`                    | 线程、轮次、原生会话绑定与 SQLite                                |
| `crates/agent-runtime/src/providers/mod.rs` 的接口与命令、事件，以及 `crates/agent-runtime/src/model.rs` 中共享的交互类型 | `agent-runtime/provider-api/`           | 定义 `ProviderAdapter`、命令与事件                               |
| `crates/agent-runtime/src/providers/claude.rs`                                                                            | `agent-runtime/adapters/claude/src/`    | Rust 端定位 CLI、启动桥、收发消息                                |
| `providers/claude-bridge/`                                                                                                | `agent-runtime/adapters/claude/bridge/` | Node 端调用 Claude Agent SDK                                     |
| `crates/agent-runtime/src/providers/codex.rs` 和同级 `codex/`                                                             | `agent-runtime/adapters/codex/`         | Codex app-server                                                 |
| `crates/agent-runtime/src/providers/opencode.rs`、同级 `opencode/` 及 `AgentRuntime::create_thread` 内的服务地址校验      | `agent-runtime/adapters/opencode/`      | OpenCode 本地及远端连接                                          |
| `crates/agent-runtime/src/providers/pi.rs` 和同级 `pi/`                                                                   | `agent-runtime/adapters/pi/`            | Pi RPC 与审批扩展                                                |
| `crates/agent-runtime/src/providers/acp.rs` 的协议实现和同级 `acp/`                                                       | `agent-runtime/adapters/acp/`           | ACP 会话、消息与传输                                             |
| `acp.rs` 的 `BIG_VENDOR_AGENTS` 与桌面 `src-tauri/src/lib.rs` 中列举内置适配器的代码                                      | `agent-runtime/adapters/src/catalog.rs` | 选择内置实现，保存使用同一协议的各家启动声明                     |
| `crates/agent-runtime/src/process.rs`、`crates/agent-runtime/src/providers/turn.rs` 等共用实现                            | `agent-runtime/adapters/support/`       | CLI 工具、子进程监管及原生输出归一化                             |

**目录搬迁之外的一项职责调整**是将 OpenCode 的服务地址校验交给 OpenCode 适配器。它返回归一化后的连接配置与本地或远端工作目录语义，Runtime 按这些信息创建线程。根 `package.json` 中属于桌面的依赖归入桌面包，根脚本继续提供开发入口。 [现有连接校验][doot-runtime] · [OpenCode 配置][doot-opencode] · [桌面构建脚本][doot-js]

## 迁移顺序与验收

1. 提取 `provider-api`，保留现有 Provider ID、命令序列化与事件顺序。用已有线程数据库验证原生会话能够恢复。
2. 逐个迁移协议工作包、依赖及回放。Claude 的 Rust 端、Node 桥、构建脚本、测试产物路径和 Tauri 资源映射同步调整。Runtime 包的整套测试使用临时 SQLite 和回放适配器即可执行。 [协议回放][doot-tests] · [桌面打包规则][doot-bundle]
3. 将内置装配与 ACP 启动声明迁入 `catalog.rs`，由 Tauri 提供资源路径。验收时增加一条使用现有 ACP 行为的 Agent 声明，确认能列出、探测、启动并按其独立 Provider ID 恢复。遇到新的原生协议，新增一个协议工作包并在此注册。
4. 将协议专属的连接校验归回适配器，兼容已存储的 `ProviderSettings`。调整桌面入口并验证开发启动与安装包内的 Claude 会话。未来接入本地 MCP 时，以 IPC 和 MCP 客户端操作同一 Runtime 验证状态与事件序号。

## T3 Code 的桌面壳、Server 与 Provider 工作包

T3 Code 在 `apps/web/src` 实现浏览器与桌面共用的 React 界面。`apps/desktop/src` 放 Electron 的主进程和 preload，下面按 `window/`、`ipc/`、`backend/` 等宿主职责组织代码。本机桌面壳启动 Node Server，Renderer 通过 WebSocket 提交会话命令。`apps/server/src/orchestration-v2` 编排线程，`ProviderSessionManager` 按实例选择适配器并打开会话。 [项目架构][t3-architecture] · [桌面源码目录][t3-desktop-src] · [后端启动配置][t3-backend] · [按实例打开会话][t3-open]

`apps/server` 也提供独立的 `t3` 命令。构建脚本把 `apps/web/dist` 复制到 Server 的 `dist/client`。桌面打包脚本使用这份客户端与 Server 产物，Windows 将后端另装为 `server.asar`。三个应用目录因此能够共同交付一个桌面产品。 [命令入口][t3-cli] · [Web 产物归档][t3-web-build] · [桌面包组装][t3-desktop-build] · [Windows 后端资源][t3-windows-build]

新增 Provider 的约定是建立 `packages/provider-<name>`，分别导出客户端描述、实例设置和服务端 Driver。服务端适配器通过 `ProviderHost` 获取宿主能力。`BUILT_IN_DRIVERS` 同时注册来自独立包的 Pi、OpenCode，以及仍在 `apps/server/src/provider/Drivers` 的 Claude、Codex。Pi 是私有工作区包，启动外部 `pi --mode rpc` 时，还可把自己维护的扩展写入缓存后以 `--extension` 加载。 [新增 Provider 规范][t3-new-provider] · [实际注册表][t3-registry] · [Pi 包导出][t3-pi-package] · [Pi 可执行文件][t3-pi-launch] · [扩展写入与启动参数][t3-pi-extension]

## ZCode 的桌面宿主与自研 Agent

`packages/desktop/src` 按 Electron 的 `main/`、`preload/`、`renderer/` 和承载本地服务的 `host/` 等职责组织。桌面 Renderer 与 `packages/web` 的入口都从 `packages/ui` 导入 React 根组件 `Root`。桌面端通过 `@zcode/client` 连接 MessagePort，Web 端使用它的 WebSocket 接口。Main 为每个窗口启动 Local Host，向 Renderer 和 Host 各交付 MessagePort 的一端。 [工程目录][z-layout] · [桌面入口][z-desktop-ui] · [Web 入口][z-web-ui] · [窗口与 Host 的归属][z-host-ownership] · [分发端口][z-ports]

Host 装配 `createLocalServices`，其中的 `ZCodeAgentProcessManager` 通过 stdio 连接 `zcode app-server --stdio`。`packages/server` 为 Web 和远程连接提供宿主服务。 [Host 装配][z-services] · [Agent 子进程][z-agent-process] · [Web 服务装配][z-server] · [远程服务入口][z-remote-server]

桌面构建从 `apps/zcode-cli/packages/cli/dist` 取出同仓生成的 `zcode.cjs`，将它放入安装包的 `resources/glm`，由 Electron 自带的 Node 运行。CLI 发行包也能单独启动 Web 服务并调用同一个 Agent。 [CLI 产物暂存][z-agent-staging] · [桌面打包规则][z-desktop-build] · [CLI 发行入口][z-distribution]

`apps/zcode-cli/packages/core` 执行模型请求，`packages/provider` 管理模型供应商、模型目录与选择。快照启用的 Agent 运行时只有 ZCode Agent（`glm`）。与 Doot 的多 Agent 接入可直接对照的是 T3 Code 的 Driver 契约。ZCode 的参照价值在于如何在多种宿主中复用应用服务、界面和同一个 Agent。 [Core 的模型调用][z-core] · [模型供应商接口][z-model-provider] · [启用的 Agent][z-enabled-agent] · [T3 Code 的 Driver 契约][t3-new-provider]

## Kettu 的两种宿主入口与协议驱动

Kettu 在同一棵 `src/` 下组织桌面主进程 `main/`、预加载桥 `preload/`、React 界面 `renderer/src/` 和运行 Agent 的 `agent-host/`。界面内部再按会话、设置、终端等功能划分。并列的 `daemon/` 提供可脱离桌面运行的 `kettu` 命令。pnpm 的工作区清单只列出 `src/shared`，其中定义跨进程的 Host 契约和线程模型。 [源码布局][kettu-layout] · [工作区清单][kettu-workspace]

桌面主进程启动 Electron utility process，`agent-host/index.ts` 把 MessagePort 接入 Host。守护进程通过 Node 的 `fork` 启动 `node-main.ts` 对应的产物，用父子进程 IPC 传控制消息，用本地 socket 接入客户端。两个入口都调用 `startAgentHost`。收到 `host:init` 后，Host 取得平台、环境和存储 worker，再将启动器交给 `AgentManager`，将该管理器与线程存储交给 `SessionManager`。 [桌面入口][kettu-desktop-entry] · [守护进程入口][kettu-daemon-entry] · [共用启动函数][kettu-start] · [服务装配][kettu-composition]

`agents/` 中的声明描述如何启动各家 Agent。`buildCatalog(null)` 在此提交收录 48 条内置声明，其中 45 条按默认协议共用 ACP Driver。另有 Claude SDK、Codex app-server 和 DeepSeek DSH 三个专用 Driver。这四个 Driver 都是 `agent-host/` 内的源码模块。Kettu 用 `opencode acp` 启动 OpenCode，用 `pi-acp` 连接 Pi。Pi 另有专属的 `pi/launcher.ts`，让 Pi 以 `-e` 加载扩展。 [内置清单][kettu-catalog] · [默认协议][kettu-default-protocol] · [四个协议实现][kettu-drivers] · [OpenCode 声明][kettu-opencode] · [Pi 声明][kettu-pi] · [Pi 启动脚本][kettu-pi-launcher]

`AgentManager` 给进程型 Driver 传入已启动进程的传输通道，给宿主内运行的 Driver 提供受监管的 `spawn`。两者都返回供会话层使用的 `AgentConnection`。Claude Driver 在 Node 宿主内加载 SDK，每个原生会话启动一个 Claude CLI。Doot 的 Rust 宿主需要通过 stdio 调用加载 SDK 的 Node 桥，因此 Rust 适配器和桥应归入同一 Claude 目录，保留各自的构建入口。 [进程创建与监管][kettu-driver-lifecycle] · [Claude Driver][kettu-claude-driver] · [Doot 的 Rust 端][doot-claude] · [Doot 的 Node 桥][doot-bridge-build]

## 工程目录与工具约定

- `apps` 和 `packages` 是两种仓库组织方式。T3 Code 将独立运行的 Server 放在 `apps`，ZCode 将可交付的桌面应用放在 `packages`。判断一个目录的角色，可以核对它导出的接口、谁启动它、哪些文件进入安装包。 [T3 命令入口][t3-cli] · [ZCode 工程目录][z-layout] · [ZCode 桌面打包规则][z-desktop-build]
- 桌面包内部可以按实际入口命名。Tauri 2 的典型工程并列前端 `src/` 和 Rust 宿主 `src-tauri/`，用 `tauri.conf.json` 定位 Rust 工程。Vite 从 `index.html` 的模块引用解析前端入口，前端源码目录也可以用 `ui/` 等职责名。 [Tauri 工程结构][tauri-layout] · [Vite 入口解析][vite-entry]
- Cargo 通过 `members` 声明工作区成员路径，并将 `crates/` 列为便于统一管理成员的常用布局。为 Agent 接入命名时，可沿 T3 Code 的做法让同一适配器拥有协议实现和专用脚本，同时把共享契约与宿主注册放在各自的归属处。拆分工作包、启动子进程、单独发行分别由依赖、进程协议和打包规则决定。 [Cargo 工作区][cargo-workspace] · [T3 Provider 工作包边界][t3-new-provider] · [Pi 扩展][t3-pi-extension] · [ZCode 桌面打包规则][z-desktop-build]

[t3-revision]: https://github.com/pingdotgg/t3code/commit/6ef2c05410b43a06eea6493a0dc66c1c92f5592f
[z-revision]: https://github.com/zai-org/ZCode/commit/fec975905a2abd4c07e35c40d51fa097a2258ec9
[t3-architecture]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/AGENTS.md#L180-L192
[t3-desktop-src]: https://github.com/pingdotgg/t3code/tree/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/desktop/src
[t3-backend]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/desktop/src/backend/DesktopBackendConfiguration.ts#L557-L577
[t3-open]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderSessionManager.ts#L3022-L3058
[t3-cli]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/package.json#L2-L15
[t3-web-build]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/scripts/cli.ts#L92-L103
[t3-desktop-build]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/scripts/build-desktop-artifact.ts#L3778-L3818
[t3-windows-build]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/scripts/build-desktop-artifact.ts#L3984-L3997
[t3-new-provider]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/internals/adding-a-provider.md#L104-L125
[t3-registry]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/builtInDrivers.ts#L1-L45
[t3-pi-package]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/package.json#L2-L17
[t3-pi-launch]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L534-L555
[t3-pi-extension]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/mcpInjection.ts#L227-L294
[z-layout]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/README.en.md#L212-L225
[z-desktop-ui]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/desktop/src/renderer/src/main.tsx#L6-L22
[z-web-ui]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/web/src/main.tsx#L22-L41
[z-host-ownership]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/docs/agents/runtime-boundaries.md#L5-L13
[z-ports]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/desktop/src/main/desktopHostProcess.ts#L729-L744
[z-services]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/desktop/src/host/index.ts#L4059-L4072
[z-agent-process]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/services/src/zcode-agent/zcodeAgentProcessManager.ts#L1273-L1344
[z-server]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/server/src/entry-http.ts#L19-L40
[z-remote-server]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/server/src/stdio.ts#L63-L86
[z-agent-staging]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/desktop/scripts/stage-agent-bundle.mjs#L15-L69
[z-desktop-build]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/desktop/electron-builder.config.js#L911-L919
[z-distribution]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/scripts/zcode-distribution/runner.mjs#L163-L190
[z-core]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/apps/zcode-cli/packages/core/src/runtime/methods/turn-model-step.ts#L253-L277
[z-model-provider]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/provider/src/registry-service.ts#L105-L119
[z-enabled-agent]: https://github.com/zai-org/ZCode/blob/fec975905a2abd4c07e35c40d51fa097a2258ec9/packages/shared/src/zcode-agent-policy.ts#L5-L24
[tauri-layout]: https://v2.tauri.app/start/project-structure/
[vite-entry]: https://vite.dev/guide/#index-html-and-project-root
[cargo-workspace]: https://doc.rust-lang.org/cargo/reference/workspaces.html#the-members-and-exclude-fields
[doot-client]: ../../apps/desktop/ui/agent/client.ts
[doot-ipc]: ../../apps/desktop/src-tauri/src/ipc.rs
[doot-host]: ../../apps/desktop/src-tauri/src/lib.rs
[doot-runtime]: ../../agent-runtime/src/lib.rs
[doot-store]: ../../agent-runtime/src/store.rs
[doot-provider]: ../../agent-runtime/provider-api/src/lib.rs
[doot-claude]: ../../agent-runtime/adapters/claude/src/lib.rs
[doot-pi]: ../../agent-runtime/adapters/pi/src/lib.rs
[doot-bundle]: ../../apps/desktop/src-tauri/tauri.conf.json
[doot-tests]: ../../agent-runtime/src/tests.rs
[doot-readme]: ../../README.md
[doot-opencode]: ../../agent-runtime/adapters/opencode/src/lib.rs
[doot-js]: ../../package.json
[doot-model]: ../../agent-runtime/src/model.rs
[doot-ui-types]: ../../apps/desktop/ui/agent/types.ts
[doot-bridge-build]: ../../agent-runtime/adapters/claude/bridge/package.json
[doot-acp]: ../../agent-runtime/adapters/acp/src/lib.rs
[kettu-revision]: https://github.com/KettuAI/Kettu/commit/63a7d8d14d4cdc86e07f10452ae67e813a2512aa
[kettu-layout]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/AGENTS.md#L72-L88
[kettu-workspace]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/pnpm-workspace.yaml#L1-L2
[kettu-desktop-entry]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/index.ts#L1-L44
[kettu-daemon-entry]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/node-main.ts#L1-L46
[kettu-start]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/start.ts#L42-L71
[kettu-composition]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/host.ts#L842-L921
[kettu-catalog]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/catalog.ts#L307-L361
[kettu-default-protocol]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/catalog.ts#L250-L252
[kettu-drivers]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/drivers.ts#L3-L28
[kettu-opencode]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/agents/opencode.ts#L4-L12
[kettu-pi]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/agents/pi.ts#L3-L20
[kettu-pi-launcher]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/pi/launcher.ts#L75-L84
[kettu-driver-lifecycle]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/agents.ts#L1266-L1325
[kettu-claude-driver]: https://github.com/KettuAI/Kettu/blob/63a7d8d14d4cdc86e07f10452ae67e813a2512aa/src/agent-host/claude/driver.ts#L1-L19
