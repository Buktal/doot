# 桌面 UI 层架构

## 总览

```mermaid
flowchart TD
    Feature["features 业务界面"] --> Composition["components 组合组件"]
    Feature --> Store["线程投影 store"]
    Composition --> Primitive["components/ui shadcn 原语"]
    Feature --> Agent["agent 唯一后端入口"]
    Agent --> Contracts["@pamu/contracts"]
    Agent -->|"Tauri IPC & Events"| Runtime["Tauri 宿主 / Rust Agent Runtime"]
```

当前 UI 已落地 ZCode 风格的桌面壳、右侧兄弟圆角工作区面板（按 `执行根目录` 隔离的可折叠文件树、多文件标签栏、多类型只读预览、按需懒加载 CodeMirror 6 文件编辑与并发冲突 Diff 解决、本地 Git 变更/Diff/分支/提交及受控远端推送与 PR 审查交付闭环）、受管 Worktree 全流程交互（首页 Worktree 开关与起点/复用选择器、创建进度与三路失败恢复、侧栏图标与悬停卡、顶栏 `FolderGit2` 信息卡、受管 Worktree 管理弹窗与安全移除确认、独占 Worktree 删线程联动移除、缺失态只读横幅与从分支重建、设置页可配置受管根目录）、工作区检查点与文件恢复全流程（时间线轮次尾卡、单轮 `<CodeView>` Diff 审查弹窗、冲突分级恢复预览弹窗、中断恢复回退横幅与编辑器/Git/文件树实时联动）、Git 远端交付与 PR 审查闭环（输入区上方胶囊与右侧变更工具栏的推送/PR 入口、提交并推送与部分成功重试、`GitPushDialog` 默认分支二次确认与推后一键建 PR、`GitPullRequestDialog` 已有 PR 接续与 Draft 创建、`PullRequestStatusPopover` 审查结论/分组 CI 检查与关联会话一键跳转）、未保存缓冲与在途创建/恢复/远端交付跨场景保护（关标签、切工作区、移除 Worktree、安全退出与自动更新重启）、主工作区底部按 `执行根目录` 隔离的可拖拽集成终端抽屉（多标签与 `@xterm/xterm` 纯视图）、离线脱敏诊断包预览导出弹窗、关于页与顶栏克制更新胶囊/更新弹窗（含启动延迟 15 秒静默检查与安全退出确认）、统一 `@pierre/diffs` `<CodeView>` 渲染、多实例 Provider 管理与一键安装设置页、五家内置首启引导、首页与输入区实例切换器、会话投影 store、虚拟列表、结构化轮次工作流、附件与工作区引用以及分级权限控制。

三条主裁决，均与三个参考项目的同构实践对齐：

1. 后端调用收口：组件只经 `ui/agent/` 调用宿主与 Runtime，不直接触碰 Tauri API。
2. 状态按来源分层：订阅投影、请求-响应查询、UI 临时态三轨分离。
3. 组件三层：CLI 生成原语 / 手写组合组件 / 业务 feature，目录即边界。

## 后端边界（agent/）

- `ui/agent/` 是 `@tauri-apps/api` 在 UI 内的唯一 import 目录，且全部收口于 `tauri/bridge.ts` 单文件（详见 [ADR 0010](../adr/0010-desktop-ipc-contracts-and-failure-protocol.md)）：`tauri/desktopAdapter.ts` 是唯一的生产 Tauri IPC 适配器，经可注入的 `TauriBridge` 端口汇总 Runtime 命令分片组（`tauri/runtime/index.ts` 组合 provider / workspaceFile / thread / turn / attachment / git / pullRequest / worktree / checkpoint / terminal 十个 `*Commands.ts` 分片及 `terminalAckBatcher.ts`）与桌面宿主命令分片组（`tauri/host/index.ts` 组合 settings / auth / installer / updater / dialog / window / hostSystem / appLifecycle 八个 `*Commands.ts` 分片），各分片以 `Pick<AgentTransport, …>` / `Pick<ShellTransport, …>` 声明所承担的传输成员，命令名与载荷形状各只存在于一个模块；所有经 `invoke` 发出的命令拒绝在 `bridge.ts` 的 `createBridgeInvoker` 单点解码为 `CommandFailure`，窗口端口调用（最小化、最大化切换、关窗、resize 与拖放订阅）和 `listen` 事件订阅不经过该解码器，`eventGuards.ts` 在各分片的事件订阅处提供运行时载荷守卫；`desktop.ts` 将该适配器实例一次绑定，并经一个实时委托绑定暴露为唯一后端入口（每次调用解析当前传输：生产期即该适配器，测试期解析用例注入的覆盖），`client.ts` / `shell.ts` / `installer.ts` / `antigravityAuth.ts` / `startup.ts` 直接从该入口解构命令而不重复声明签名，仅保留确有语义的入参默认值、外链协议校验与启动生命周期（`startup.ts` 以单一宿主环境判定门控全部启动上报）；纯桌面设置助手（`applySettingsPatch`、`createDefaultBuiltinInstances`、`normalizePathInput` 等）独立沉淀于 `desktopSettingsModel.ts`；`transport.ts` 的传输接口（`AgentTransport` / `ShellTransport` / `DesktopTransport`）只依赖 `@pamu/contracts`，`tauri/*` 各模块仅以类型导入引用它而不形成运行时反向依赖，构成无环的入口 → 绑定 → 适配器 → 桥接依赖链。覆盖按 `ExecutionRoot` 寻址的工作区目录浏览、8 MiB 只读预览、2 MiB CAS 原子写盘（`writeWorkspaceFile`）、受控外部打开/定位、本地 Git 读写与受控远端推送命令（`previewGitPush` / `pushGitBranch` / `cancelGitPush`，对应后端 `git_preview_push` / `git_push_branch` / `git_cancel_push`）、拉取请求与关联线程全套 5 个命令（`getBranchPullRequestStatus` / `preparePullRequest` / `createPullRequest` / `listThreadPullRequests` / `listPullRequestLinkedThreads`，对应后端 `pr_get_branch_status` / `pr_prepare_create` / `pr_create` / `pr_list_thread_links` / `pr_list_linked_threads`）、受管 Worktree 全套命令与进度事件订阅（`listManagedWorktrees` / `listWorktreeStartRefs` / `createManagedWorktree` / `cancelWorktreeCreation` / `removeManagedWorktree` / `pruneManagedWorktrees` / `rebuildThreadWorktree` / `onWorktreeCreationProgress`）、工作区检查点全套 5 个命令（`getCheckpointDiff` / `previewCheckpointRestore` / `restoreCheckpoint` / `rollbackInterruptedRestore` / `dismissInterruptedRestore`）、可配置受管根目录查询与选择（`getWorktreesDirectoryInfo` / `pickWorktreesDirectory`）、`onWorkspaceDirectoriesChanged` / `onGitChanged` 监听订阅、未保存缓冲摘要同步（`syncUnsavedBuffers`）、集成终端全套命令与 Channel 流式挂载（`attachTerminal` / `writeTerminal` / `resizeTerminal` 等）、默认终端 Shell 查询与选择器（`getTerminalShellInfo` / `pickTerminalShell`）、离线诊断包预览/导出（`previewDiagnosticBundle` / `exportDiagnosticBundle`）、桌面自动更新控制面与状态事件订阅（`getUpdateState` / `checkForUpdates` / `downloadUpdate` / `installUpdateAndRestart` / `subscribeUpdateState`）、一键安装/升级进度流、Antigravity 认证与模型刷新以及启动就绪与未捕获故障上报（`startup.ts`）。
- 非桌面 WebView 环境在应用最外层直接提示用户于 Pamu 桌面应用中运行，不向生产包内置模拟后端；前端自动化测试与测试专用注入桩全部物理隔离在 `apps/desktop/test/`：业务测试通过 `apps/desktop/test/support/transportHarness.ts` 按用例注入独立脚本化响应，桌面 Tauri 适配器自身则经 `apps/desktop/test/support/fakeTauriBridge.ts` 的可注入内存桥接桩做专项单测（命令名、整包/展开载荷形状、事件守卫与失败解码）。
- `projection/`（出口 `projection/index.ts`）将订阅快照与增量事件（含动态 `CapabilitiesUpdated`）投影为只读线程视图状态，内部隐藏分页动作实现（`historyActions.ts`）。
- 跨层契约（Runtime 与宿主 DTO、容量/限额常量及 IPC 事件名）统一以 Rust 为唯一事实来源，经 `ts-rs` 生成为 `packages/contracts/`（`@pamu/contracts`）并由 CI 校验，前端不再手写 DTO 或手抄镜像常量；IPC 失败信封在 `ui/agent/` 传输边界集中解码为带稳定 `命令失败码`、`Pamu 错误编号` 与兜底提示的结构化失败对象，业务层按 `命令失败码` 分支并经 `ui/i18n/` 渲染高频/交互相关提示。
- 平台能力（文件/目录对话框、打开外部链接、宿主检测等）同样经 agent 层包装，组件不感知宿主。

参考证据：ZCode 把 IPC 收口在 `@zcode/client` 连接层与 `@zcode/services` 服务描述符，组件只经 `useServices()` / `usePlatform()` 访问，`D:\GitHub\ZCode\packages\ui\AGENTS.md` 明文禁止直接调用 `window.zcode`；T3Code 将全部 server 调用收进共享包 `packages/client-runtime`（WS RPC + HTTP client），web/mobile/desktop 三端复用；LoopForge 双前端各有单一 `api()` fetch 包装。共同点：业务组件中零散的后端调用都会被治理回单一出口。

## 状态分层

| 轨道       | 承载内容                                                                                                                                                               | 落点                                                 |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 订阅投影   | 线程快照、增量事件、会话时间线、动态协商能力、工作区/Git 监听变更及自动更新状态事件                                                                                    | zustand 只读投影 store / 事件订阅桥                  |
| 请求响应   | Provider 实例探测、安装计划、模型与斜杠命令目录、工作区列表                                                                                                            | react-query（缓存键按 `instanceId` 隔离）            |
| 壳层领域态 | 顶栏提示/错误横幅与 5 秒自动消退、视图/工作区/线程导航、持久化桌面设置与 OS 主题同步、侧栏/右侧面板布局、统一弹窗作用域、有界草稿缓存及单调用线程搜索跳转              | `ui/state/` 独立领域 store（零反向依赖 `features/`） |
| UI 临时态  | 按 `执行根目录` 隔离的多文件标签/编辑缓冲（每执行根目录 16 标签 / 16 MiB 预算）与未保存拦截态、按 `执行根目录` 隔离的 Git 变更/LRU Diff 缓存、终端标签分桶与弹窗草稿态 | 组件局部 state 或 feature 领域 store                 |

壳层运行期与快捷键分发纪律：

- `ui/state/` 将原全局壳层状态按变化频率与职责拆分为 `noticeStore`、`navigationStore`、`settingsStore`、`layoutStore`、`dialogStore`（含 `useModalScope` / `registerModalPredicate` / `isBlockingModalOpen` 统一模态拦截源，零 DOM `data-slot` 嗅探）、`draftStore`（内聚 64 线程 LRU / 256 KiB UTF-8 草稿内存上限与清理器注册点）与 `threadNavigationStore`（单调用 `openSearchHit` 原子完成关闭搜索框、退出设置、选中线程、投影锚定与预填线程内搜索，消除跨模块 `pendingSearchJump` 接力）。`ui/state/` 仅依赖 `@pamu/contracts`、`ui/agent/` 与 `ui/lib/`，彻底断开 `features/* ↔ features/shell` 循环依赖。
- `ui/lib/shortcuts.ts` 为全应用唯一 `window` `keydown` 注册与分发中枢（`createShortcutRegistry` / `appShortcutRegistry` / `useShortcut`），声明 `scope`（`editor` > `composer` > `thread` > `global`）、优先级与 LIFO 顺序、返回 `false` 透传、IME 组合态保护与 `allowWhenModalOpen` / `modalOpen` 统一模态门控；终端快捷键冒泡集合经 `getTerminalBubbledShortcuts()` 由同一注册表派生，避免双重硬编码。
- `ui/features/shell/lifecycle/shellRuntime.ts` 集中托管启动水合、宿主事件订阅（`updaterStore.subscribe()`、`lifecycleStore.subscribe()`、原生菜单与系统主题同步）、全局快捷键绑定与模态谓词注册，配合 `ShellCanvasLayout.tsx` 与 `ShellDialogsHost.tsx` 使 `App.tsx` 保持纯布局装配与视图挂载职责。
- 轮次提交、活动态派生与工作区/线程命令无头分层：
  - `features/threads/submission/threadActivityModel.ts` 作为单一事实来源，将线程投影、待处理 `交互请求`、重启恢复态、`历史存储配额`、工作区缺失、退出结算与动作在途态统一派生为单一阶段、`composerMode`、横幅显隐与提交/重试/恢复/中断准入守卫，供 `ThreadView` 与 `useThreadActions` 共享；
  - `features/threads/submission/turnSubmission.ts` 统一承载 Home 首轮提交、Thread 后续提交、失败轮次重试与重启恢复确认的无头流水线（覆盖异步 `@` 引用校验期间的前置防重入锁、历史尾重附、失败交接 `handoffFailedHomeSubmission` 与成功后单点持久化 Provider 实例执行默认值），消除 `shell ↔ composer ↔ threads` 环形依赖；
  - `features/workspaces/workspaceCommands.ts` 以共享 `lib/queryClient.ts` 的 `appQueryClient` 为底层实现无 React 依赖的工作区与线程生命周期命令（统一清理已注册的临时态回调、归档/删除回退选下一个线程、未保存切工作区守卫、查询失效与全局 `useWorkspaceCommandStore` 忙碌态），`useWorkspaces.ts` 收缩为按需订阅的只读查询 hooks 与单点 `useActiveWorkspaceSync`。
  - `features/composer/ComposerTray.tsx` 与 `composerDropRouter.ts` 收口 HomeView 与 ThreadComposerArea 共用的输入区托盘装配（拖放蒙层、附件条、错误行、Lexical 富令牌编辑器、斜杠插件、三处弹层开关与文件树 `@` 引用注册）以及 Tauri 原生 / HTML5 双适配器的单一拖放与路径边界校验策略，`features/composer/index.ts` 收缩为窄外部出口。

投影 store 的纪律（ZCode v4 同款契约，见 `D:\GitHub\ZCode\packages\ui\src\v4\conversationProjectionStore.ts` 文件头）：

- 唯一写入方是订阅回调，UI 只读。
- 快照到达时整体替换，绝不与旧状态合并。
- 增量仅在序号衔接时应用，断档不猜测，重新拉取快照。Pamu 运行时已具备该语义的地基：提交按线程单调递增 `seq` 并随 `ThreadEvent` 派发（`core/runtime/src/runtime/state.rs`），SQLite 以 `threads.seq` 列持久化（`core/runtime/src/storage/mod.rs`）。

线程时间线等随时长增长的列表用 `@tanstack/react-virtual` 虚拟化并维护行高缓存（ZCode `v4/ConversationTimeline.tsx` + `v4/timelineRowHeightCache.ts` 同构），行数上界与超限策略遵循 AGENTS.md 上界显形规则。时间线的贴底/解除钉住、切线程滚动恢复、历史前插高度补偿、锚定轮次跳转与 `Mod+F` 搜索跳转由框架无关的 `features/threads/timeline/timelineViewportController.ts`（经可注入 `TimelineViewportPort` 与 `timelineDomPort.ts`）统一编排，并与 `AnsiOutputBox` 共用参数化的 `scrollAnchor.ts` 贴底判定；Markdown DOM 查找高亮与源文/渲染匹配对齐沉淀于 `components/markdown/markdownFindHighlight.ts`。

## 多实例 Provider 交互与能力诚实

- **设置 → Providers（`features/providers/`）**：按 `config/`、`dialogs/`、`status/` 三个子职责域垂直组织，分组展示「内置精装实例（5 家默认 + 自定义克隆/多账号）」与「通用 ACP 实例」，支持启用开关、默认标记、8 档语义色标与 `dialogs/` 下的添加/编辑/克隆/删除弹窗（强制 64 实例上限）。`status/` 提供状态诊断（含 Claude 三项独立诊断与 OpenCode 1.x 升级提示）、一键安装/升级进度面板（含取消、64 KiB 日志截断提示与只读外部包管理器手动命令复制）、认证区（含 Antigravity 四种认证方式与一键 OAuth 登录/登出/刷新模型）以及只读 **能力矩阵**（通用 ACP 握手前明确标示待会话协商）；`config/` 由单一声明式驱动字段表（`driverFieldSchema.ts`）、统一零回显凭据深模块（`SecretField.tsx`，收敛状态转换、`keep`/`set`/`clear` 编译与视图）、共用 ACP 逐行字面参数编辑器（`AcpCommandArgsEditor.tsx`）与表单生命周期 hook（`useProviderInstanceForm.ts`）驱动新增/编辑表单，静态驱动元数据沉淀于 `providerDrivers.ts`。
- **首启引导、首页与线程输入区**：`OnboardingView` 统一展示五家内置默认实例并提供一键安装；首页切换器与新建线程全链路按已启用的 `instanceId` 绑定（单默认实例展示驱动名，多实例或自定义 ACP 展示自定义显示名与语义色标点）；模型/命令目录查询键包含 `instanceId` 与配置指纹防串缓存；已删除实例的旧线程保持历史只读可读并替换输入区为明确状态说明。

## 工作区文件浏览、统一 CodeView 与本地 Git 工作流

- **ZCode 风格右侧兄弟圆角面板（`features/workspace-pane/WorkspaceSidePane.tsx`）**：以 `Resizable` 兄弟面板与主对话区并排渲染（独立 `rounded-xl` 容器），顶栏提供「文件 / 变更」双页签切换并在打开时承接 Win/Linux 窗口控制按钮；内部文件树/预览与变更列表/Diff 均按面板宽度在左右分栏与上下堆叠之间自适应切换。
- **统一 `@pierre/diffs` `<CodeView>` 与 `highlights` 词法池（`components/code-view/`）**：只读代码预览（`type="file"`）与单文件 Diff（`type="diff"`）统一复用 `<CodeView>` 与引用计数的共享 `WorkerPoolManager`（`DiffWorkerPoolProvider.tsx`，`preferredHighlighter: "highlights"`，2–6 Vite Web Worker，监听根节点类变化同步 `pierre-light` / `pierre-dark` 主题，空闲 30 秒自动终止，`tokenizeMaxLineLength: 1_000`）；超过高行数阈值（`HIGH_LINE_COUNT_THRESHOLD`）时通过 `tokenizeMaxLength: 0` 关闭语法高亮而保留同一虚拟化视图，畸形补丁自动安全回退纯文本。
- **懒加载文件树、多文件标签、可折叠全宽编辑与按需 CodeMirror 6（`features/workspace-pane/{file-tree,file-preview,file-editor,unsaved-guard}/`）**：
  - `file-tree/` 下的 `WorkspaceFileTree` 基于 `react-aria-components` `<Tree>` + `<Virtualizer>`（`ListLayout`）与 `components/file-icon/` 图标渲染单层懒加载目录（单目录上限 `2_000` 项并提示截断）并标注未保存圆点，支持一键折叠文件树让预览/编辑区占满右侧面板 100% 宽度；目录懒加载、代次取消、按目录请求版本号与搜索定位状态机沉淀于无头 `workspaceFileTreeController.ts`（`useWorkspaceFileTree.ts` 仅为薄 React 绑定）；`file-preview/` 下的 `WorkspaceFileTabBar` 展示已打开文件图标、未保存圆点、冲突/缺失/保存错误标记与关闭按钮。
  - `file-editor/` 下的 `fileEditorStore`（纯内存按 `执行根目录` `rootKey` 分桶隔离，同工作区内跨受管 Worktree 切换 `线程` 直接切换对应桶且零弹窗打断，原目录脏缓冲继续保留内存并纳入跨工作区切换、移除 Worktree、安全退出与更新重启屏障）以判别联合 `FileTabEditState`（`clean` / `dirty` / `save_error` / `conflict` / `missing`）与内聚动作模块 `fileEditorActions.ts` 统一管理只读预览、编辑、保存与外部同步编排，强制显形容量上界：单文件可编辑上限 **2 MiB**（超出 2 MiB、二进制与图片保持只读并提示外部打开；Markdown/SVG 需切至源码视图后进入编辑）、单执行根目录上限 **16 个标签**（满 16 个再打开新文件自动按 LRU 淘汰最久未访问干净标签；16 个全脏拒开并提示）与 **16 MiB** 未保存缓冲总预算（超出拒改/拒入编辑并回滚事务）。显式保存经 `WorkspaceFileSaveQueue` 按单文件严格串行落盘，保存失败保留草稿与光标并展示带 `Pamu 错误编号` 的原地重试横幅。
  - 点击「编辑」后经 `React.lazy` 独立分包按需加载 `CodeMirrorEditor` 与 `@codemirror/language-data`（绝不侵入首屏主包），通过 `codeMirrorBufferRegistry` 跨标签切换保留撤销栈与滚动快照，通过 `Compartment` 动态同步浅/深语义主题（`codeMirrorTheme.ts` 零裸色值）、自动换行与语言包；`codeMirrorUtils.ts` 确保 `Mod+S` 与 `Mod+F` 在中文 IME 组合态（`isComposing || keyCode === 229`）严格让步。
  - `unsaved-guard/fileExternalSync.ts` 与 `features/git/useWorkspaceGitSync.ts` 共用 `features/workspaces/workspaceExternalChange.ts` 外部变更信号中枢（统一聚合窗口获焦、`轮次` 元数据终态与异步后端监听并保证释放期防竞态）：文件侧将「已展开目录 ∪ 已打开/脏缓冲文件父目录」（受 `MAX_WATCHED_DIRS = 64` 约束）同步至宿主监听，干净缓冲无加载闪烁静默刷新，脏缓冲遇 Agent/外部修改保留双方内容并弹出 `WorkspaceFileConflictBanner`（支持原地展开复用统一 `<CodeView>` 的 `WorkspaceFileConflictDiffView` 对比后采用磁盘版本或覆盖磁盘），磁盘文件被外部删除或替换为目录时保留内存草稿并弹出 `WorkspaceFilePathChangedBanner`。
  - **跨场景未保存缓冲拦截闭环（`features/shell/lifecycle/continuationBarrier.ts`、`features/workspace-pane/unsaved-guard/`、`features/shell/lifecycle/lifecycleStore.ts`、`features/updater/updaterStore.ts`）**：三选一结算（保存并继续 / 放弃并继续 / 取消）、首败中止并聚焦故障标签、宿主未保存摘要同步与退出结算锁释放统一沉淀于 `continuationBarrier.ts`（断开 `updaterStore → lifecycleStore` 反向依赖），各确认弹窗统一基于 `components/ConfirmDialog.tsx`（`alert-dialog`）。同工作区切换 `线程` 零打断；关闭脏标签、切换或移除含未保存缓冲的 `工作区`、安全退出（`ExitConfirmDialog`）与自动更新重启（`UpdateStatusDialog`）共用同一续作屏障逻辑。
- **本地 Git 变更、分支切换与手动提交闭环（`features/workspace-pane/changes/` & `features/git/`）**：
  - `GitChangeList` 基于 `@tanstack/react-virtual` 虚拟化展示未暂存（按冲突/修改/未跟踪分组）与已暂存列表，支持单文件与批量暂存/取消暂存及经 `fileTreeRevealStore` 跨页签定位至文件树；`workspaceGitStore` 统一维护工作区 Git 快照、有界 LRU 单文件 Diff 缓存、代次取消与 `onGitChanged` 缓存失效，不反向耦合壳层状态或 `workspace-pane`（共享路径工具沉淀于 `features/workspaces/workspacePath.ts`，文件图标沉淀于 `components/file-icon/`）。
  - `features/git/workflow/` 下的 `GitWorkflowHost` 在应用壳层常驻挂载创建分支弹窗（`GitCreateBranchDialog`）、切分支覆写冲突两步辅助提交弹窗（`GitBranchSwitchAssistDialog`）与手动本地提交弹窗（`GitCommitDialog`，混合改动默认 `stagedOnly`，提交失败完整保留输入草稿）；两个提交弹窗及工作流 store 共用 `evaluateCommitSubmitGuard` 单点提交守卫，三个弹窗均导出纯 `*DialogBody` 供静态渲染单测。
  - `writeLeaseStore` 是当前 `执行根目录` `写租约` 占用态的唯一前端事实来源（实时派生自同物理目录活跃写入 `轮次` 投影、宿主 Git 状态快照与写操作瞬时拒绝态，同仓库另一受管 Worktree 互不干扰）；顶/底栏本地分支切换器（`GitBranchSwitcher`）、输入区上方变更摘要胶囊（`ComposerGitChangesPill`）、变更面板与 Git 写操作 store 均直接订阅 `writeLeaseStore`（零逐层 prop 传递），活跃租约占用期间自动禁用当前 `执行根目录` 全部本地 Git 写操作并给出明确提示，同时保持状态、Diff 与文件只读浏览完全可用。

## 按 `执行根目录` 隔离与受管 Worktree 交互（`lib/executionRoot.ts` & `features/worktrees/`）

- **统一 `ExecutionRoot` 派生与前端分桶隔离（`ui/lib/executionRoot.ts`）**：应用壳层依据当前激活 `线程`（首页草稿态按激活 `工作区` 主目录）派生单一 `ExecutionRootTarget`（`workspaceId`、`worktreePath`、`rootKey`、`executionRootKey`），统一驱动右侧文件树、多文件编辑 `fileEditorStore`、`workspaceGitStore`、`writeLeaseStore`、底部 `terminalStore`（每执行根目录 4 标签、全局仍受 8 活跃 PTY 约束）及输入区 `@` 工作区引用搜索与提交前校验同步切换作用域；后端目录与 Git 监听事件均按 `(workspaceId, executionRootKey)` 精确过滤，防止切线程后旧目录信号串桶。
- **三态建线程、创建进度与三路恢复（`features/worktrees/creation/`）**：首页输入区顶栏右侧提供默认关闭的轻量 `Worktree` 开关（普通非 Git 目录自动隐藏，每个新草稿重置为关闭）；开启后将原有分支胶囊就地切换为「新建独立受管 Worktree（起点分支/HEAD + 可选自定义分支名） / 复用已有受管 Worktree」选择器。新建期主工作区渲染 `WorktreeCreationStage` 实时展示阶段输出与取消入口，失败或取消提供「重试」「不使用 Worktree，在主目录继续」「放弃并恢复草稿」三项恢复动作。侧栏线程行仅以克制 `GitBranch` 图标配合悬停卡展示目录名、分支与完整路径；顶栏工作区徽标切为 `FolderGit2` 并在信息卡内提供复制路径、在文件管理器中显示与经 `pamu:open-manage-worktrees` 唤起管理弹窗；Worktree 被移除后线程进入只读态并展示 `MissingWorktreeBanner` 与一键「从分支重建 Worktree」恢复按钮。
- **受管 Worktree 管理弹窗、移除闸门与跨特性联动（`features/worktrees/manage/` & `features/settings/WorktreesDirectorySettingRow.tsx`）**：由 `ShellDialogsHost` 常驻挂载并纳入 `isBlockingModalOpen()` 模态谓词，可从工作区 `...` 菜单或顶栏信息卡打开；实时列出受管 Worktree 路径、分支/HEAD、关联线程跳转、「在此 Worktree 新建会话」（经 `pamu:start-thread-in-worktree` 切回首页并预选 `existing_worktree`）、未提交改动计数与四类异常遗留徽标（`creating`、`crash_leftover`、`orphan`、`missing`/`prunable`）。移除确认弹窗（`RemoveWorktreeConfirmDialog`）对阻塞项（在途/排队轮次、创建中、活跃终端、未保存文件）直接提示拒删，对脏改动/锁定/子模块要求二次勾选强制丢弃并明示保留本地 Git 分支；删除独占某受管 Worktree 的线程时在 `ThreadDeleteDialog` 提供联动移除勾选项（干净默认勾选、脏默认不勾选并警示）；「设置 → 通用」提供 `WorktreesDirectorySettingRow` 配置自定义受管根目录并说明历史目录自动识别。在途创建任务与多执行根目录未保存缓冲一并纳入 `ExitConfirmDialog` 与 `UpdateStatusDialog` 安全屏障。

## 工作区检查点与文件恢复交互（`features/checkpoints/`）

- **时间线轮次尾卡与单轮 Diff 审查（`TurnCheckpointCard.tsx` & `CheckpointDiffDialog.tsx`）**：挂载于 `AssistantMessageRow` 底部，默认渲染紧凑的 `h-10` 折叠卡（展示改动文件数、等宽 tabular `+X -Y` 增删统计、克制状态徽标及带禁用原因 Tooltip 的幽灵 `恢复` 按钮），对 `empty` / `non_git` 静默隐藏而对 `skipped_timeout` / `error` / `pruned` 诚实展示状态。展开后列出本轮改动文件清单（超出 500 项显示截断提示），点击「查看」打开复用统一 `@pierre/diffs` `<CodeView type="diff" />` 的 `CheckpointDiffDialog`（支持 8 MiB 截断提示与二进制说明）。线程投影 `projection/` 原地消费 `turnCheckpointUpdated` 与 `interruptedRestoreUpdated` 增量，不扰动已锚定滚动位置与兄弟轮次引用。
- **冲突分级恢复预览弹窗（`CheckpointRestoreDialog.tsx` & `checkpointRestoreDialogStore.ts`）**：由 `ShellDialogsHost` 常驻挂载并纳入 `isBlockingModalOpen()` 模态谓词。打开或切换范围（单轮 `turn` / 累计 `cumulative`）时自动收集当前 `执行根目录` 的 `fileEditorStore` 脏路径并发起 `previewCheckpointRestore`，将受影响文件分组展示为 `safe`（默认勾选）、外部冲突（`external_modified` / `unsaved_in_editor`，默认保留不勾选并标明冲突原因）与 `unavailable`（禁选），每行支持原地展开双模式（恢复影响 `restore_preview` / 轮次改动 `turn`）内嵌 `<CodeView type="diff" />` 审查；勾选任意冲突文件即浮现二次覆盖确认勾选门禁，提交遇服务端 TOCTOU 拒收（`checkpoint_conflict_confirmation_required`）自动重拉预览并提示刷新，提交中锁定弹窗防误关并共享全局 `restoreInProgress` 互斥锁。
- **中断恢复横幅、工作台实时同步与退出/更新屏障（`InterruptedRestoreBanner.tsx` & `checkpointWorkbenchSync.ts`）**：当 `ThreadSnapshot.interruptedRestore` 存在崩溃对账后的未决中断恢复时，`ThreadView` 顶部渲染 `InterruptedRestoreBanner` 展示受影响路径摘要，提供一键「回退至恢复前状态」与 `ConfirmDialog` 门控的「保留当前文件并清除提示」。每次检查点恢复或中断回退提交后立即执行 `syncWorkbenchAfterCheckpointMutation`：干净标签静默重载磁盘内容、被删文件干净标签转入 `missing`、未勾选脏标签完整保留内存草稿、显式确认覆盖的 `unsaved_in_editor` 标签重载并重置编辑器版本号且即时调用 `syncUnsavedBuffers`、同 `执行根目录` 的 `workspaceGitStore` 立即失效缓存并刷新状态、受影响父目录通知文件树增量刷新；在途恢复同时纳入 `ExitConfirmDialog` 与 `UpdateStatusDialog` 的安全退出与更新重启屏障。

## Git 远端推送、PR 审查与关联线程定位（`features/git/` & `features/pull-requests/`）

- **克制入口升级（`ComposerGitChangesPill.tsx` & `WorkspaceChangesToolbar.tsx`）**：顶栏继续保持极简不塞入多余 Git/PR 按钮；输入区上方 `ComposerGitChangesPill` 在干净工作区存在未推送提交（`aheadCount > 0`）或当前分支存在开放/草稿 PR 时保持可见，浮层按上下文呈现「提交 / 推送 / 创建 PR / 查看已有 PR」与分支/PR 状态摘要；右侧「变更」面板 `WorkspaceChangesToolbar` 提供带领先计数的「推送（`↑N`）」按钮与「创建 PR」入口，发现开放 PR 后自动切换为紧凑 `#N` 审查状态与 CI 汇总点胶囊。
- **提交并推送与受控远端推送核对（`features/git/workflow/`）**：`GitCommitDialog` 扩展「提交并推送」主动作（默认分支自动改道至 `GitPushDialog` 二次确认），若本地提交成功但远端推送失败（如 `non_fast_forward`）则保留 `commitPushPartial` 部分成功接续态，支持原地重试推送而不重复提交；`GitPushDialog` 展示远端选择、脱敏 URL、分支映射（`--set-upstream` 首次发布徽标）、最多 **50 条**待推提交及截断提示、默认分支二次确认门禁、推送中取消（`cancelGitPush`）与结构化失败接续，推送成功后经解耦自定义事件 `OPEN_PULL_REQUEST_DIALOG_EVENT` 一键交接打开 PR 流程。
- **PR 创建/复用弹窗、审查与分组 CI 检查及关联线程跳转（`features/pull-requests/`）**：`PullRequestHost` 由 `ShellDialogsHost` 常驻挂载，按 `ExecutionRoot` 分桶维护 `pullRequestStore`（有界 32 桶 LRU、60 秒节流刷新，并在推送成功/窗口获焦时自动同步）；`GitPullRequestDialog` 预检 `gh` 安装/登录态与 `pamu-merge-base` 默认目标分支，对已有开放 PR 直接展示接续卡片防重复创建，对非 GitHub 远端诚实降级并附受控浏览器对比外链，支持 Draft 切换与权限不足重试；`PullRequestStatusPopover` 聚合展示 PR 状态、合并冲突警示、总体审查结论与审阅人明细、按「需关注 → 进行中 → 已完成（默认折叠）」分组的 CI 检查清单（支持外链跳详情），并通过 `PullRequestLinkedThreads` 反查该 PR 关联的全部未删除本地会话，点击直接经 `useNavigationStore` 跳转定位。
- **在途远端交付安全退出与更新屏障（`features/shell/lifecycle/` & `features/updater/`）**：`ExitConfirmDialog` 与 `UpdateStatusDialog` 统一消费 `RuntimeExitSummary.activeGitDeliveries`，推送或创建 PR 期间拦截关窗、退出与自动更新重启，并在双语界面清晰列出在途远端交付项。

## 底部集成终端抽屉与终端语义令牌

- **正交底部可拖拽抽屉与快捷键（`App.tsx` & `features/terminal/`）**：在主工作区圆角容器底部内嵌垂直 `ResizablePanelGroup` 终端抽屉（复用 `shadcn Resizable`，与右侧 `WorkspaceSidePane` 正交并排、互不遮挡，进入设置页时自动隐藏），顶栏右侧提供终端开关按钮并注册全局快捷键 `Mod+J`（经 `lib/shortcuts.ts` 统一遵守 `isComposing || keyCode === 229` IME 让步）。WebView `localStorage` 仅持久化抽屉高度百分比（`clampTerminalDrawerSize`，`18%–70%`），冷启动或切换空白工作区绝不自动打开或拉起 PTY。
- **多工作区标签状态与纯视图分离（`terminalStore.ts`、`TerminalDrawer.tsx`、`TerminalViewport.tsx`、`terminalViewportController.ts`）**：
  - `terminalStore` 按 `执行根目录`（`rootKey`）隔离标签页与稳定编号（`<workspace>`、`<workspace> 2`…，关闭标签不重命名剩余标签且复用最小可用正整数）；收起抽屉或切线程/工作区仅 `detach` 保活，关闭标签终止对应 PTY（关闭最后一个标签时顺带收起抽屉）；超限（单执行根目录 4 / 全局 8）在抽屉顶栏内联提示且绝不关闭已有终端。
  - `TerminalViewport` 封装 `@xterm/xterm` + `@xterm/addon-fit` + `@xterm/addon-web-links`（不预埋旧版 Windows `textarea` IME 补丁，遵循 [ADR 0008](../adr/0008-integrated-terminal-pty-and-backpressure.md)）；`TerminalViewportController` 负责重放快照期间静默屏蔽 `onData` 回写、收到 256 KiB 慢消费 `resyncRequired` 信号时进入重连横幅并重新拉取有界快照、退出后保留滚动输出与准确退出码并展示「重启 / 清屏 / 关闭」、拖拽调高节流去重与串行 resize IPC，以及 `Ctrl+C`（有选区复制 / 无选区发 `\x03`）、单次 `Ctrl+V` 粘贴、右键菜单与受控 HTTP/HTTPS 外部链接打开。
- **默认终端 Shell 设置（`features/settings/TerminalShellSettingRow.tsx` & `terminalShellSetting.ts`）**：在「设置 → 通用」提供可选默认终端 Shell 路径输入、原生可执行文件选择、留空恢复平台自动探测及 `PAMU_TERMINAL_SHELL` 环境变量覆写生效提示，客户端与宿主同步校验 ≤ 1,024 字符且无 NUL/CR/LF。
- **浅/深语义终端令牌（`terminalTheme.ts` & `App.css`）**：终端背景、前景、光标、选区与完整 16 ANSI 色统一声明在 `App.css` 的 `:root` 与 `.dark` `--terminal-*` 令牌块中，通过 `MutationObserver` 监听根节点 `.dark` 类切换实时刷新 xterm 主题，零裸色值并通过 `bun run check:design`。

## 离线诊断包预览导出与桌面自动更新交互

- **预览后离线导出诊断包（`features/shell/diagnostics/DiagnosticBundleDialog.tsx`、`diagnosticBundleModel.ts` & `feedbackLinks.ts`）**：可从「设置 → 关于」（`about-export-diagnostic-bundle-button`）与顶栏帮助 `?` 弹窗（`AboutDialog`）双向唤起，且支持通过 `SettingsSidebar` 搜索「诊断包 / bundle / 更新 / release」快速定位。打开时先经 `ui/agent/shell.ts` 调用 `previewDiagnosticBundle()` 展示隐私保护与排除存储声明（明确列出 `secrets/`、`agent.sqlite3*`、工作区源码与终端缓冲）、压缩体积与 10 MiB 上限/截断范围提示、文件清单与分标签脱敏样例；用户确认后再调用 `exportDiagnosticBundle()` 经原生保存对话框离线写入 `.zip`，并在弹窗内明确反馈已保存路径、用户取消或带错误编号的写入失败，全程零联网上传。
- **设置 → 关于页（`features/settings/AboutSettingsSection.tsx`）**：采用 ZCode 分组卡片布局，展示当前版本号、分发形态徽标（`NSIS` / `DMG` / `AppImage` / `DEB` / `DEV`）、GitHub Releases 版本说明外链、`autoCheckUpdates` 自动检查更新开关（乐观更新与宿主写入失败自动回滚）、手动「检查更新」与实时状态摘要、带 `Pamu 错误编号` 的可重试失败横幅、Linux `.deb` 场景下优雅降级的外部下载引导卡片，以及「导出诊断包」与「打开日志目录」入口。
- **顶栏更新胶囊、更新弹窗与 15 秒延迟静默检查（`features/updater/` & `App.tsx`）**：
  - `updaterStore` 封装 `ui/agent/shell.ts` 自动更新接口与 `pamu://updater-state` 实时订阅，统一管理对话框开关、安装前安全退出确认态（`pendingInstallConfirmation`）与 `preparing` / `installing` 期间弹窗防误关锁定；关于页与更新弹窗共用 `updaterViewModel.ts` 单一状态派生（含 `isManualDownloadOnly` 唯一判定），启动 15 秒静默检查调度器独立于 `useStartupUpdateCheck.ts`。
  - `App.tsx` 通过 `useStartupUpdateCheck`（底层为纯调度器 `createStartupUpdateCheckScheduler`）在设置水合完成、运行于桌面宿主且 `autoCheckUpdates === true` 时延迟 **15 秒**（`AUTO_UPDATE_STARTUP_DELAY_MS`）执行一次静默检查，绝不自动下载或主动弹窗；用户关闭开关或卸载时立即取消定时器。
  - 顶栏右侧集成克制的 `UpdateStatusButton` 胶囊，仅在 `available` / `downloading` / `downloaded` 三态出现（其余状态完全隐藏）；点击打开 ZCode 风格 `UpdateStatusDialog`，展示版本过渡、发布日期、经 `MarkdownContent` 受控渲染的更新日志、手动「下载更新」与流式进度条（`MB / MB (%)`）、带 `Pamu 错误编号` 的验签/下载失败重试横幅、Linux `.deb` 手动下载外链，以及「重启并安装更新」按钮——当宿主返回 `needs_confirmation`（存在活跃轮次或待审批）时在弹窗内列出受影响轮次与审批项，经用户显式确认后再交接宿主执行第 09 步安全退出结算与安装重启。

## 组件组织

| 目录                 | 职责                                                                                                                                                                                                                                                              | 写入方           |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `ui/components/ui/`  | shadcn CLI 生成的基础组件（button、dialog、alert-dialog、tabs、input-group、field、kbd、slider、collapsible、resizable、progress、switch、empty 等，base-nova）                                                                                                   | 仅 `bunx shadcn` |
| `ui/components/`     | 跨 feature 组合组件：平铺 DESIGN.md 原语包装（`Button`、`ClosableTabs`、`Overlays`、`ConfirmDialog`、`StatusAlert`、`EmptyState`、`SegmentedControl`、`StatusBadge`、`FormField`、`ToggleSwitch`）及窄门面深模块 `code-view/`、`file-icon/`、`markdown/`          | 手写             |
| `ui/features/<域>/`  | 业务界面（checkpoints、terminal、workspace-pane、worktrees、git、pull-requests、providers、composer、threads、shell、settings、updater、storage、workspaces），平铺超限域按独立子职责垂直划分子目录（嵌套 ≤ 2 层，单目录 ≤ 15 文件）                              | 手写             |
| `ui/i18n/`           | 顶层国际化模块：无依赖词条定义辅助（`bundle.ts`）、跨切面错误词条（`errors.ts`）、本地化命令失败格式化（`errorMessage.ts`）、各域词条汇聚与初始化（`runtime.ts`）及纯导出门面（`index.ts`），彻底切断 `ui/lib/` 与 `ui/state/` 对上层业务模块的直接或传递反向导入 | 手写             |
| `ui/state/`          | 跨 feature 应用级领域 store（notice、navigation、settings、layout、dialog、draft、threadNavigation），由 `scripts/check-structure.mjs` 强制零反向导入 `features/`、`components/` 与 `i18n/`                                                                       | 手写             |
| `ui/lib/`            | `cn()` 类名出口、作用域快捷键注册表、共享 `queryClient`、主题、格式化与纯通用工具，由 `scripts/check-structure.mjs` 强制零反向导入 `features/`、`components/` 与 `i18n/`                                                                                          | 手写             |
| `apps/desktop/test/` | 前端全部自动化测试及测试专用传输注入桩、内存 Tauri 桥接桩与状态重置工具（`test/support/`），与生产源码树 `ui/` 物理隔离并由 `scripts/check-structure.mjs` 守护                                                                                                    | 手写             |

生成目录视同第三方源码：增、改、删一律经 CLI（`shadcn add`、重新 add 覆盖）；手工编辑在下次生成时丢失，移除官方组件也没有 CLI 入口，需在组合层自行实现替代。ZCode 在 `packages/ui/src/components/ui/README.md` 声明该目录为三方库不需要修改，并以工具排除检查；本仓同构，biome.json 已排除该目录。变体定义用 CVA，条件类名一律经 `cn()`（DESIGN.md 类名出口唯一）。

## 样式与令牌

- `apps/desktop/ui/App.css` 是语义色、界面字阶、Provider 语义色标（`--provider-accent-*`）、Git 状态语义色（`--git-added` / `--git-modified` / `--git-deleted`）、CodeMirror 6 编辑器与语法高亮浅/深语义令牌（`--editor-*` / `--syntax-*`）、集成终端浅/深语义令牌（`--terminal-bg` / `--terminal-fg` / `--terminal-cursor*` / `--terminal-selection-*` / `--terminal-ansi-*`）与开发内容默认字号的唯一来源。base-nova 组件、多实例色标选择器、文件树、CodeMirror 6 编辑器、Git 变更行与集成终端统一引用这套静态令牌类。
- 组件不得引入裸色值（如十六进制色值）或未登记的 Tailwind 调色板类，规则见 DESIGN.md，并由 `scripts/check-design-tokens.mjs`（`bun run check:design`）与 CI 自动校验。

## 参考项目对照

| 维度     | ZCode                                       | T3Code                                     | LoopForge                      | Pamu 取舍                             |
| -------- | ------------------------------------------- | ------------------------------------------ | ------------------------------ | ------------------------------------- |
| 后端边界 | services 描述符 + client 连接层，hooks 注入 | client-runtime 共享包（WS + HTTP）         | 每前端单一 `api()`             | `agent/` 唯一入口                     |
| 状态     | zustand + 只读投影 store                    | Effect Atom 服务端态 + zustand 临时态      | 无库 hooks + SSE               | 投影 store / react-query / 临时态三轨 |
| 组件组织 | `components/ui` 生成 + feature 目录         | `components` 域目录 + `components/ui` 生成 | 手写 HUI，生成物与手写分离     | 三层目录即边界                        |
| 虚拟化   | @tanstack/react-virtual + 行高缓存          | Legend List（带本地补丁）                  | 无                             | @tanstack/react-virtual               |
| 令牌     | styles.css `@theme` 单源                    | index.css `@theme` + 主题注入              | harness-ui.css 单源 + 测试守护 | App.css 单源                          |

取舍依据：Pamu 是单桌面壳，不需要 ZCode / T3Code 的多端共享 client 包，收口做到 `ui/agent/` 目录即可；LoopForge 的无构建原生 JS 是交付形态特例，只取其"生成物与手写物分离、令牌单源加守护"的纪律。
