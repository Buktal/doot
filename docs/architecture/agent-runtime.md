# Agent Runtime 的 Provider 接入设计

## 当前实现

`core/` 为平级 Rust 核心包容器：`core/provider-api/`（`pamu-provider-api`）定义统一的 `ProviderAdapter` 与 `ProviderInstanceResolver` 契约并保持零上游依赖；`core/runtime/`（`pamu-agent-runtime`）持有工作区、线程、轮次、附件、写租约、工作区文件、本地 Git、受管 Worktree（`ManagedWorktreeService`）、集成终端、诊断包与 SQLite（当前 schema `user_version = 6`，`threads` 表直接定义可空 `worktree_path` 与 `worktree_branch` 及归一化路径索引，不建独立 `managed_worktrees` 登记表，详见 [ADR 0011](../adr/0011-managed-worktree-isolation-and-execution-root.md)）；`core/adapters/registry/`（`pamu-adapters`）的 `catalog.rs` 收敛为 **6 个已注册驱动**：**5 家内置精装 Provider**（`claude`、`codex`、`antigravity`、`opencode`、`pi`）与 **1 个通用 ACP 入口**（`acp`），已彻底移除旧的 17 家硬编码 ACP 静态厂商声明。

桌面宿主（`apps/desktop/src-tauri`）维护：

- **多实例配置、凭据隔离与可配置受管 Worktree 根目录**：`host_store/settings.rs` 持久化版本化桌面设置（`ProviderInstanceConfig` 映射上限 64 个实例，超限拒收；同时直接定义可选 `worktreesDirectory` 与 `previousWorktreesDirectories`，上限 16 项，修改目录后自动归档旧根以确保历史受管 Worktree 持续可识别，默认受管根为 `<Pamu 用户数据目录>/worktrees`）；`host_store/secrets.rs` 在 `<data_dir>/secrets/` 维护独立受限的 **实例凭据存储**（Unix `0700`/`0600`、Windows 当前用户专属 ACL、原子替换），`settings.json`、SQLite 与 IPC DTO 仅存不透明 `sec_*` 引用标识；`providers/instances.rs` 中的 `DesktopInstanceResolver` 仅在调用适配器前于内存中按实例水合敏感凭据，并在 Runtime 错误、失败详情与导出链路全量脱敏（`[REDACTED]`）。
- **串行一键安装与原地升级引擎**：`providers/installer/` 维护全局单写 FIFO 队列，以 150 ms 节流经 `pamu://provider-install-progress` 推送阶段与清洗后日志（单行上限 200 字符、总滚动缓冲上限 64 KiB、单次超时预算 20 分钟），取消或退出时回收整棵子进程树；支持 5 类高把握原地升级（CLI 自带更新命令、`npm`/`pnpm`/`bun` 全局与 macOS Homebrew，npm/pnpm 前置校验 `engines.node`），遇到 Nix、WinGet、Chocolatey、MacPorts 或只读外部路径时诚实返回手动更新命令，绝不重复装出冲突副本。
- **Antigravity 登录控制面**：`providers/antigravity_auth.rs` 桥接应用内 OAuth 登录/取消/登出与显式模型目录刷新，经 `pamu://antigravity-auth-event` 推送经严格校验的 Google OAuth 链接与状态。

轮次骨架（文本累积与对账、有界 32 KiB 思考追踪与 64 KiB 工具输出对账、待决交互登记、`TurnStarted` 单次语义、终态唯一规则、有界 256 帧 `NdjsonChannel` 交错通知缓冲、内联附件准备与进程树回收）由 `core/adapters/support/` 提供，跨 crate 基础原语与事件顺序契约定义于 `core/provider-api/`。`AgentRuntime` 始终通过非可选 `ProviderInstanceResolver` 解析实例上下文（独立测试/默认入口自动装配 `DefaultProviderInstanceResolver`，全部解析均在全局状态锁外执行）。跨语言 DTO 与常量由 `ts-rs` 从 `core/provider-api/` 与 `core/runtime/` 单源生成至 `packages/contracts/`（`@pamu/contracts`），前端经 `apps/desktop/ui/agent/` 唯一入口消费（[桌面 UI 层架构](ui-layer.md)）。SQLite `threads` 表（v6）持久化 `instance_id`、显示名/色标快照、脱敏连接快照以及可空 `worktree_path` / `worktree_branch`（`relocate_workspace` 仅更新 `worktree_path IS NULL` 的主目录线程，绝不误改 Worktree 线程路径），确保实例删除或 Worktree 移除后历史线程仍可只读回看与导出；重启时未结束轮次统一结算为 `interrupted`。

## Provider 接入设计

Pamu 沿用协议转换与会话编排分离的边界，所有运行时路由均以 **Provider 实例**（`instanceId`）而非 Provider 类型为单位，支持单 Provider 多账号与多连接并存（[ADR 0002](../adr/0002-two-track-provider-access.md)）。 [Driver 与适配器装配][t3-provider] · [会话契约][t3-adapter] · [适配器选择][t3-session]

| Provider           | 接入方式                                                                                                                                                  | 覆盖的原生行为与隔离机制                                                                                                                                                                                                                                                                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code        | 按需启动 TypeScript SDK 桥接进程，由系统 Node 运行 SDK 并将用户 `claude` 传给 `pathToClaudeCodeExecutable`。                                              | 独立回报 Node / 桥接 / CLI 三项诊断；按实例注入 `CLAUDE_CONFIG_DIR`（`homePath`）并清洗宿主机残留会话变量；流式文本/思考/工具/计划、`canUseTool` 审批与问答、四档权限模式、附件（含图片与 PDF 预算降级）、模型热切与原生斜杠命令。 [官方 SDK][claude-sdk] · [T3 Code 的 SDK 读写与启动][t3-claude]                                                 |
| Codex              | Rust 经 stdio 连接 `codex app-server`，按能力协商 JSON-RPC。                                                                                              | 按实例隔离 `CODEX_HOME`（`homePath`）与可选 `shadowHomePath`（仅隔离 `auth.json`/`auth.lock`/`models_cache.json` 并联结共享技能与会话）；多线程复用、结构化工具与思考流、四档权限策略与缓存失效、分页模型目录与图片附件。 [App Server 协议][codex-app-server] · [T3 Code 的协议启动][t3-codex]                                                     |
| Antigravity        | 独立适配器包 `core/adapters/antigravity/`（单向依赖 `pamu-adapter-acp` 并实现其 `AcpFlavor`），驱动 `agy acp`。                                           | 基于 `canonical_path + size + mtime` 指纹缓存版本（后台探活零重复解包）；全平台路径发现；每实例独立 `--gemini-dir` 目录隔离与共享技能联结、环境变量清洗与短运行临时目录清扫；四种认证方式与应用内登录/登出；逐模型 `thought_level` 刷新、记忆 `runtime-modes.json` 与四档权限门禁。 [ACP 协议][acp]                                                |
| OpenCode（仅 2.x） | Rust 按需启停本机 `opencode serve` 或连接实例配置的远端 `serverUrl`，仅支持 OpenCode 2.x 原生 HTTP/SSE（已移除全部 1.x 代码与分支）。                     | 探测或连接 1.x 时返回明确升级指引与 `opencode_v1_unsupported` 诊断；单本机服务多线程共享、多实例隔离与旧变量清洗；远端 UTF-8 Basic Auth 密码认证（401 脱敏）；结构化工具/思考/计划/失败分类、模型目录与热切、原生斜杠命令、附件与四档权限模式。 [2.x 迁移说明][opencode-v2] · [T3 Code 的 OpenCode 接入][t3-opencode]                              |
| Pi                 | Rust 经 stdio 连接 `pi --mode rpc`，物化并注入内嵌审批扩展（`core/adapters/pi/src/extension.js`）。                                                       | 自定义 `launchArgs` 前置校验（拒绝破坏 `--mode`/`--extension`/`--session` 等保留参数，回报 `pi_invalid_launch_args`）；结构化工具/思考/失败分类、多斜杠模型目录与热切、`/compact` 与非技能斜杠命令、图片附件、内嵌扩展四档权限门禁（含工作区路径与符号链接/联结越界拦截）及原生会话文件跨重启恢复。 [Pi RPC][pi-rpc] · [T3 Code 的能力声明][t3-pi] |
| 通用 ACP           | 单一 `acp` 驱动（无默认实例），第 13 步支持任意多个 `local` 自定义命令实例（字面参数数组，禁止 shell 拆分）；数据模型预留 `registry` 字段供第 23 步使用。 | 保守基线起步，在会话 `initialize` 握手后经 `CapabilitiesUpdated` 动态收敛真实能力（不虚报未支持能力）；支持结构化工具/思考/计划事件、四档客户端权限门禁、图片附件能力协商与降级、取消与重启恢复。 [ACP 协议][acp]                                                                                                                                  |

Claude SDK 桥接进程只负责 SDK 调用与双向 NDJSON 转发，Rust 始终持有线程状态、交互请求与持久化所有权；系统 Node 仅在启用 Claude Code 实例或执行 npm/pnpm 全局升级时需要，打包时排除 SDK 原生 CLI 可选依赖。 [SDK 安装与入口][claude-sdk] · [T3 Code 的依赖配置][t3-claude-deps]

## 适配器接口

| 操作         | 调用契约                                                                                                                                                                                                                                                                                                                               |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 探测         | 解析实例可执行文件或远端服务地址、读取版本，报告可用性、认证状态与结构化诊断项（`diagnostics`）。认证无法确认时返回未知；后台探测仅执行可验证只读操作（Antigravity 命中指纹缓存不启动子进程）。                                                                                                                                        |
| 读取目录     | 按实例标识、工作区与配置指纹缓存查询模型、推理强度选项与原生斜杠命令，合并实例 `customModels`；配置变更或安装升级成功后自动失效缓存。                                                                                                                                                                                                  |
| 打开或恢复   | 以解析后的 `ProviderSettings`（含水合内存凭据与 `data_dir`）、工作区和可选原生会话引用打开连接，提供有序事件流；通用 ACP 在握手后发 `CapabilitiesUpdated` 同步真实能力。                                                                                                                                                               |
| 发送轮次命令 | 统一提交 `TurnInput`（正文、已认领附件、工作区引用、权限模式、模型与推理强度）、取消与回复交互请求；审批选项 ID 原样往返，按轮次、连接代次与原生请求 ID 校验。                                                                                                                                                                         |
| 写租约与退出 | 同一 `执行根目录`（物理目录，工作区主目录或受管 Worktree）内可能写入的轮次由 Runtime 按 FIFO 写租约串行化，同仓库不同受管 Worktree 天然并行写入并各自允许独立本地 Git 写操作；仅跨 Worktree 共享元数据操作按 `git_common_dir` 串行加锁；显式退出时停止接新任务、取消在途安装器与受管 Worktree 创建任务并回收 Pamu 启动的整棵子进程树。 |

能力随可执行文件或服务版本、模型及实例配置变化。所有内置适配器与通用 ACP 均遵循能力诚实原则，界面与编排层仅消费声明或握手协商后的 `ProviderCapabilities`，不硬编码 Provider 名称分支。 [能力定义][t3-capabilities] · [审批约束][t3-provider]

## 进程、会话和事件

- **发现、安装与启动。** 优先使用实例显式路径，其次平台官方目录与宿主 `PATH`；Windows 识别原生 `.exe` 与 `.cmd`/`.bat` 启动器并解析真实目标（[ADR 0001](../adr/0001-use-user-agent-cli.md)）。缺失时经桌面宿主串行安装器走各家官方通道一键安装；已安装时按真实路径识别 5 类高把握原地升级来源，外部只读包管理器降级为只读手动提示。 [Windows Claude 入口解析][t3-claude-exe] · [T3 Code 的 OpenCode 在线探测][t3-opencode-probe]
- **多实例与凭据隔离。** 多个实例可共用同一可执行文件并通过各自配置目录、环境变量或远端地址隔离；敏感字段统一存于 `<data_dir>/secrets/`（[ADR 0003](../adr/0003-local-data-ownership.md)），克隆实例不共享 `secretRef`，删除实例同步清理自有凭据文件。 [T3 Code 的实例约束][t3-provider]
- **原生绑定与只读留存。** SQLite `threads` 表保存 `instance_id`、显示名/色标快照、脱敏连接配置、工作区与原生会话引用。删除实例后旧线程仍可检索、回看与导出，发送新轮次明确拒收（`ProviderInstanceDeleted`）；禁用实例拒收新建线程与发送（`ProviderInstanceDisabled`）。 [会话调度][t3-session]
- **事件转换与脱敏。** 统一转换正文、思考、工具调用与 ANSI 输出、执行计划、失败详情、动态能力更新与交互请求；Runtime 在落库、广播与导出前用实例所有活跃凭据值执行全量脱敏。 [事件协议][t3-events]
- **提交、订阅与分页。** 以命令 ID 判重，事务提交状态并递增线程 `seq` 后派发副作用；订阅返回带序号快照与增量事件（512 条缓冲超限自动重取快照），长历史按页与锚点加载（每页至多 200 轮）。 [事务提交与副作用][t3-outbox] · [快照与增量验证][t3-replay]
- **受管 Worktree 引擎与同步删除闸门（`core/runtime/src/worktrees/`）。** 实时扫描本机 `git worktree list --porcelain -z` 与双向 `.git` ↔ `git-common-dir` 受管布局（`<worktreesRoot>/<8-hex>/<repoName>`）作为唯一事实源，绝不纳管用户手动创建的外部 worktree；创建期采用 `--lock --reason pamu-create-<opId>` 崩溃标记与 **120 秒**超时看门狗（取消/超时回收子进程树并回滚半成品目录与新建临时分支），强制单工作区 **16** / 全局 **64** 数量上界（超限拒收不淘汰）并写入 `branch.<name>.pamu-merge-base`；移除前经内存 `WorktreeRemovalGate` 同步阻断在途创建、活跃/排队轮次、待审批、活跃终端与宿主未保存编辑缓冲，强制 `-c status.showUntrackedFiles=normal` 探测脏改动，并在 Windows 侧执行不跟随 NTFS junction 的 `.git`-last 安全拆除（删根目录失败自动回写 `.git` 保持可重试）；移除绝不删除 Git 本地分支，支持经 `rebuild_thread_worktree` 从保留分支显式重建。 [ADR 0011](../adr/0011-managed-worktree-isolation-and-execution-root.md)
- **资源回收。** Pamu 为自启子进程（适配器会话、安装器任务与受管 Worktree 创建子进程）维护进程树归属（Windows Job Object / `taskkill /T /F`，Unix 独立进程组 `killpg`），优先协议取消再强杀，确保取消、超时与退出后零孤儿进程。 [Provider 进程约束][t3-process]

## 验证与验收基线

第 01–16、18–19 步后端与适配器能力均已落地，并在同一 `AgentRuntime` / `RuntimeServices` 公共入口与桌面宿主测试接缝建立自动化回归矩阵：

- **协议回放与崩溃恢复**：各适配器工作包自带协议回放与能力测试（`core/adapters/*/tests/`），覆盖五家内置精装与通用 ACP（本地命令）的探测、多实例隔离、结构化工具与思考流、审批/问答、中断、崩溃重启恢复、附件、四档权限模式、OpenCode 1.x 拒绝、Pi `launchArgs` 校验与内嵌扩展、Antigravity 零重复解包缓存/4 种认证/模型刷新及通用 ACP 动态能力协商。
- **跨层边界与容量样本**：`core/runtime/tests/` 下的领域语义集成验收套件（`composer_permissions_acceptance.rs`、`provider_instances_acceptance.rs`、`workspace_git_acceptance.rs`、`file_editing_and_watch.rs`、`terminal_pty_acceptance.rs`、`terminal_lifecycle_acceptance.rs`、`execution_root_isolation.rs`、`managed_worktrees.rs`、`worktree_boundary_acceptance.rs`、`multi_instance.rs`、`storage_quota.rs`、`capacity.rs` 等）与桌面宿主各模块同级单测（`host_store/tests.rs`、`providers/tests.rs`、`providers/installer/tests.rs`、`commands/tests.rs`、`lifecycle/tests.rs`、`updater/tests.rs`）覆盖「正常 / 中断 / 刚到上限 / 超出上限」四类样本（64/65 实例上界与凭据回滚、受管 Worktree 单工作区 16/17 与全局 64/65 上界及 120s 超时/取消回滚/崩溃锁/孤儿/缺失/Windows junction 安全拆除、安装器 200 字符/64 KiB 日志上界与取消/超时进程树回收、高版本设置与数据库只读拒开、设置文件/SQLite 磁盘字节/IPC/日志/导出全链路凭据零泄露）。 [T3 Code 的回放格式与场景][t3-replay]

[t3-adapter]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-core/src/server/ProviderAdapter.ts#L698-L827
[t3-provider]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/internals/adding-a-provider.md#L8-L102
[claude-sdk]: https://code.claude.com/docs/en/agent-sdk/typescript#installation
[t3-claude]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts#L1582-L2002
[t3-claude-deps]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/pnpm-workspace.yaml#L147-L155
[t3-claude-exe]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/provider/Drivers/ClaudeExecutable.ts#L10-L73
[codex-app-server]: https://learn.chatgpt.com/docs/app-server
[t3-codex]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts#L1770-L1812
[opencode-v2]: https://opencode.ai/docs/migrate-v1/
[t3-opencode]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/driver.ts#L152-L194
[t3-opencode-probe]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-opencode/src/server/driver.ts#L298-L319
[pi-rpc]: https://docs.pi.dev/latest/rpc
[acp]: https://agentclientprotocol.com/
[t3-pi]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-pi/src/server/adapter.ts#L105-L204
[t3-capabilities]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/orchestration-v2/provider-capability-system.md#L5-L248
[t3-session]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/ProviderSessionManager.ts#L3022-L3058
[t3-events]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/packages/provider-core/src/server/ProviderAdapter.ts#L73-L208
[t3-outbox]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/apps/server/src/orchestration-v2/EventSink.ts#L835-L863
[t3-process]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/internals/providers.md#L12-L57
[t3-replay]: https://github.com/pingdotgg/t3code/blob/6ef2c05410b43a06eea6493a0dc66c1c92f5592f/docs/orchestration-v2/testing-strategy.md#L107-L218
