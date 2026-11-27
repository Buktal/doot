# 桌面 UI 层架构

## 总览

```mermaid
flowchart TD
    Feature["features 业务界面"] --> Composition["components 组合组件"]
    Feature --> Store["线程投影 store"]
    Composition --> Primitive["components/ui shadcn 原语"]
    Feature --> Agent["agent 唯一后端入口"]
    Agent --> Contracts["@doot/contracts"]
    Agent -->|"Tauri IPC & Events"| Runtime["Tauri 宿主 / Rust Agent Runtime"]
```

当前 UI 已落地 ZCode 风格的桌面壳、多实例 Provider 管理与一键安装设置页、五家内置首启引导、首页与输入区实例切换器、会话投影 store、虚拟列表、结构化轮次工作流、附件与工作区引用以及分级权限控制。

三条主裁决，均与三个参考项目的同构实践对齐：

1. 后端调用收口：组件只经 `ui/agent/` 调用宿主与 Runtime，不直接触碰 Tauri API。
2. 状态按来源分层：订阅投影、请求-响应查询、UI 临时态三轨分离。
3. 组件三层：CLI 生成原语 / 手写组合组件 / 业务 feature，目录即边界。

## 后端边界（agent/）

- `ui/agent/` 是 `@tauri-apps/api` 在 UI 内的唯一 import 目录：`client.ts` 与 `shell.ts` 通过 `transport.ts` 定义的 `AgentTransport` / `ShellTransport` seam 统一分发至 `tauri/`（生产 IPC）或 `preview/`（浏览器预览与单测适配器），`startup.ts` 负责启动就绪与未捕获故障上报。
- `installer.ts` 与 `antigravityAuth.ts` 分别封装一键安装/升级命令（订阅 `doot://provider-install-progress` 节流事件流）与 Antigravity 登录/登出/显式模型刷新控制面（订阅 `doot://antigravity-auth-event`），在浏览器预览和单测中提供无宿主回退。
- `projection/`（出口 `projection/index.ts`）将订阅快照与增量事件（含动态 `CapabilitiesUpdated`）投影为只读线程视图状态，内部隐藏分页动作实现（`historyActions.ts`）。
- `runtimeConstants.ts` 集中镜像 Rust 运行时容量上界与错误摘要；`types.ts` 只从 `@doot/contracts` 重导出，前端不手写 DTO。
- 平台能力（文件/目录对话框、打开外部链接、宿主检测等）同样经 agent 层包装，组件不感知宿主。

参考证据：ZCode 把 IPC 收口在 `@zcode/client` 连接层与 `@zcode/services` 服务描述符，组件只经 `useServices()` / `usePlatform()` 访问，`D:\GitHub\ZCode\packages\ui\AGENTS.md` 明文禁止直接调用 `window.zcode`；T3Code 将全部 server 调用收进共享包 `packages/client-runtime`（WS RPC + HTTP client），web/mobile/desktop 三端复用；LoopForge 双前端各有单一 `api()` fetch 包装。共同点：业务组件中零散的后端调用都会被治理回单一出口。

## 状态分层

| 轨道      | 承载内容                                               | 落点                                      |
| --------- | ------------------------------------------------------ | ----------------------------------------- |
| 订阅投影  | 线程快照、增量事件、会话时间线与动态协商能力           | zustand 只读投影 store                    |
| 请求响应  | Provider 实例探测、安装计划、模型与斜杠命令目录        | react-query（缓存键按 `instanceId` 隔离） |
| UI 临时态 | 输入草稿、面板开合、设置表单草稿、安装进度缓冲与选中项 | 组件局部 state 或小型 zustand store       |

投影 store 的纪律（ZCode v4 同款契约，见 `D:\GitHub\ZCode\packages\ui\src\v4\conversationProjectionStore.ts` 文件头）：

- 唯一写入方是订阅回调，UI 只读。
- 快照到达时整体替换，绝不与旧状态合并。
- 增量仅在序号衔接时应用，断档不猜测，重新拉取快照。Doot 运行时已具备该语义的地基：提交按线程单调递增 `seq` 并随 `ThreadEvent` 派发（`core/src/runtime/state.rs`），SQLite 以 `threads.seq` 列持久化（`core/src/storage/mod.rs`）。

会话时间线等随时长增长的列表用 `@tanstack/react-virtual` 虚拟化并维护行高缓存（ZCode `v4/ConversationTimeline.tsx` + `v4/timelineRowHeightCache.ts` 同构），行数上界与超限策略遵循 AGENTS.md 上界显形规则。

## 多实例 Provider 交互与能力诚实

- **设置 → Providers（`features/providers/`）**：按「内置精装实例（5 家默认 + 自定义克隆/多账号）」与「通用 ACP 实例」分组展示，支持启用开关、默认标记、8 档语义色标与添加/编辑/克隆/删除弹窗（强制 64 实例上限）。详情区依次提供状态诊断（含 Claude 三项独立诊断与 OpenCode 1.x 升级提示）与一键安装/升级进度面板（含取消、64 KiB 日志截断提示与只读外部包管理器手动命令复制）、认证区（含 Antigravity 四种认证方式与一键 OAuth 登录/登出/刷新模型）、驱动专属配置表单（含通用 ACP 逐行字面参数编辑器与三态 `keep`/`set`/`clear` 掩码凭据编辑，绝不回显明文）以及只读 **能力矩阵**（通用 ACP 握手前明确标示待会话协商）。
- **首启引导、首页与线程输入区**：`OnboardingView` 统一展示五家内置默认实例并提供一键安装；首页切换器与新建线程全链路按已启用的 `instanceId` 绑定（单默认实例展示驱动名，多实例或自定义 ACP 展示自定义显示名与语义色标点）；模型/命令目录查询键包含 `instanceId` 与配置指纹防串缓存；已删除实例的旧线程保持历史只读可读并替换输入区为明确状态说明。

## 组件组织

| 目录                | 职责                                                           | 写入方           |
| ------------------- | -------------------------------------------------------------- | ---------------- |
| `ui/components/ui/` | shadcn CLI 生成的基础组件（button、dialog 等，base-nova）      | 仅 `bunx shadcn` |
| `ui/components/`    | 跨 feature 组合组件：对原语的定制包装、CVA 变体、Markdown 渲染 | 手写             |
| `ui/features/<域>/` | 业务界面（providers、composer、threads、shell、settings…）     | 手写             |
| `ui/lib/`           | `cn()` 类名出口、中英双语 i18n、快捷键与共享工具               | 手写             |

生成目录视同第三方源码：增、改、删一律经 CLI（`shadcn add`、重新 add 覆盖）；手工编辑在下次生成时丢失，移除官方组件也没有 CLI 入口，需在组合层自行实现替代。ZCode 在 `packages/ui/src/components/ui/README.md` 声明该目录为三方库不需要修改，并以工具排除检查；本仓同构，biome.json 已排除该目录。变体定义用 CVA，条件类名一律经 `cn()`（DESIGN.md 类名出口唯一）。

## 样式与令牌

- `apps/desktop/ui/App.css` 是语义色、界面字阶、Provider 语义色标（`--provider-accent-*`）与开发内容默认字号的唯一来源。base-nova 组件与多实例色标选择器统一引用这套静态令牌类。
- 组件不得引入裸色值（如十六进制色值）或未登记的 Tailwind 调色板类，规则见 DESIGN.md，并由 `scripts/check-design-tokens.mjs`（`bun run check:design`）与 CI 自动校验。

## 参考项目对照

| 维度     | ZCode                                       | T3Code                                     | LoopForge                      | Doot 取舍                             |
| -------- | ------------------------------------------- | ------------------------------------------ | ------------------------------ | ------------------------------------- |
| 后端边界 | services 描述符 + client 连接层，hooks 注入 | client-runtime 共享包（WS + HTTP）         | 每前端单一 `api()`             | `agent/` 唯一入口                     |
| 状态     | zustand + 只读投影 store                    | Effect Atom 服务端态 + zustand 临时态      | 无库 hooks + SSE               | 投影 store / react-query / 临时态三轨 |
| 组件组织 | `components/ui` 生成 + feature 目录         | `components` 域目录 + `components/ui` 生成 | 手写 HUI，生成物与手写分离     | 三层目录即边界                        |
| 虚拟化   | @tanstack/react-virtual + 行高缓存          | Legend List（带本地补丁）                  | 无                             | @tanstack/react-virtual               |
| 令牌     | styles.css `@theme` 单源                    | index.css `@theme` + 主题注入              | harness-ui.css 单源 + 测试守护 | App.css 单源                          |

取舍依据：Doot 是单桌面壳，不需要 ZCode / T3Code 的多端共享 client 包，收口做到 `ui/agent/` 目录即可；LoopForge 的无构建原生 JS 是交付形态特例，只取其"生成物与手写物分离、令牌单源加守护"的纪律。
