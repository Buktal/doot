# 轮次附件受管存储、权限模式与同工作区写租约

状态：已接受，作为第 12 步「输入、附件与执行设置」的架构决策依据，衔接并扩展 [ADR 0003](0003-local-data-ownership.md) 与 [ADR 0005](0005-thread-storage-fts5-and-quota.md)。

第 12 步在单机桌面形态下同时引入三项跨层不变量：附件需支持取消/重试、50 MiB 提交上限与历史回看且不得绕开 1 GiB 本地配额；权限模式需在三家核心 Provider 上同时兑现「只读不可写」与「分级授权写入」承诺；在第 19 步 Git worktree 隔离落地前，同一物理工作区目录内的多个线程不得并发执行写入轮次。

因此决定在 Rust Runtime 层确立三项约束（底层逻辑对齐 T3Code，前端交互样式参照 ZCode 按此逻辑适配）：

- **两阶段受管附件存储并入 1 GiB 历史存储配额**：文件选择、拖放、粘贴与超长剪贴板文本（≥ 15 KiB）统一经 Rust Runtime 异步接入 `Doot 用户数据目录/attachments/staged/`（`pending-*`，支持取消清理与失败重试，启动及周期清扫 1 小时残片与 24 小时未认领暂存），单次提交上限 8 个附件且合计 ≤ 50 MiB（低于此值的 Provider 原生上限提前提示并按能力降级为路径传递）。轮次提交时认领至 `attachments/<thread_id>/`，SQLite 仅存轻量附件元数据；**扩展 ADR 0005 的配额口径**，1 GiB `历史存储配额` 改为 `agent.sqlite3` 活跃页字节数与已认领 `attachments/` 目录字节数之和，线程硬删除时同步清理对应附件目录。
- **四档互斥权限模式（1+3 分层）**：线程持久化 `PermissionMode`（`read_only`、`ask`、`auto_edit`、`full_access`），新线程初始默认 `read_only`（首次成功提交后按最近提交记录延续，不污染已有线程）。`read_only` 在三家核心 Provider 底层硬强制不可写（Codex `sandboxPolicy: readOnly` + `approvalPolicy: untrusted`；Claude Code 仅开放只读工具集并由 `canUseTool` 硬拒写入/命令；ACP 客户端策略硬拒 `edit/delete/move/execute`）；`ask / auto_edit / full_access` 对齐 T3Code 各 Provider 原生与客户端门控映射（受 CLI 禁令自动降级保护），前端切入 `full_access` 须经风险勾选二次确认。
- **按物理目录 `identity_key` 的 FIFO 写租约**：复用规范化物理目录键 `workspaces.identity_key` 维护内存写租约与 FIFO 队列。`read_only` 轮次不申请写租约、自由并发；任意授权写入轮次（`ask / auto_edit / full_access`）须持有该物理目录的独占写租约，若已被同目录另一线程占用则进入可取消的 `queued` 轮次状态，前序写入轮次到达终态后按 FIFO 自动唤醒。单线程仍至多保留 1 个在途或排队轮次，`queued` 轮次同步纳入退出确认、线程删除清理与崩溃重启对账。

## 权衡与后果

- 相比 ZCode 桌面端直接传原路径不留副本，受管认领副本多占一次本地磁盘空间，但换取了取消/重试一致性、源文件被外部移走后不断链、历史回看可预览以及纳入 1 GiB 配额的可控回收。
- 相比 T3Code 依赖 Git worktree 而不串行同目录并发轮次，写租约队列在单目录多工作线程下牺牲了写入并发度，但彻底避免了第 19 步 worktree 隔离落地前的文件写冲突，且不阻塞只读分析轮次。
- 结构化 `工作区引用`（`@` 选入或工作区拖入）在提交前由 Rust 侧校验 `realpath` 工作区边界、存在性与可读性，无效引用在界面标红并阻断静默发送；普通纯文本中的 `@` 字符与邮箱不受影响。
