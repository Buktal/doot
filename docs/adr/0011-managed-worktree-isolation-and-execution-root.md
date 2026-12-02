# 受管 Worktree 单一事实源、执行根目录寻址与并发写隔离

状态：已接受，作为第 19 步「多线程写入与 Git Worktree 隔离」的架构决策依据，衔接并扩展 [ADR 0003](0003-local-data-ownership.md)、[ADR 0006](0006-composer-attachments-permissions-and-write-lease.md)、[ADR 0007](0007-workspace-browser-and-local-git.md)、[ADR 0008](0008-integrated-terminal-pty-and-backpressure.md) 与 [ADR 0010](0010-desktop-ipc-contracts-and-failure-protocol.md)。

第 19 步要在同一本地 Git `工作区` 内支持多线程并行写入而不互相踩踏，同时确保跨线程的文件浏览/编辑、本地 Git 操作、集成终端与安全退出屏障保持清晰边界，并为后续第 20 步（检查点与恢复）、第 21 步（Git 远端交付与 PR）与第 22 步（会话分叉）提供稳定演进基座。

结合 T3Code（底层状态机、单一事实源、可配置受管根、具名分支、Windows 安全拆除与并发模型）与 ZCode（短路径布局、同步删除闸门与克制 UI 信息层级）的长期演进经验，确立以下四项跨层架构决策：

- **单一事实源持久化（不建独立 Worktree 登记表）**：项目尚未正式发包，不保留预发布版本的历史表结构兼容或旧库升级链路；SQLite 直接在当前 schema 的 `threads` 表定义可空 `worktree_path TEXT`（附归一化路径索引，用于按路径反查关联线程）与 `worktree_branch TEXT`（缓存最后已知分支名，随 Git 监听同步并支撑缺失后重建），**不新建**独立的 `managed_worktrees` 登记表；`relocate_workspace` 仅更新 `worktree_path IS NULL` 的主目录线程，绝不误改 Worktree 线程路径。Worktree 是否存在、分支、HEAD、锁定状态（含创建期 `--lock --reason pamu-create-<id>` 崩溃半成品标记）与 `prunable` 缺失态统一以本机 `git worktree list --porcelain -z` 与受管目录布局校验为唯一事实源；基准引用写入 Git 原生配置 `branch.<name>.pamu-merge-base`；进行中的创建任务与删除租约闸门仅驻留 Rust Runtime 内存（进程退出前由退出屏障拦截创建中任务）。
- **可配置受管根目录、短路径两级布局与独立具名分支**：默认受管根为 `<Pamu 用户数据目录>/worktrees`，在 `settings.json` 直接定义 `worktreesDirectory` 与 `previousWorktreesDirectories`（用户更换目录后自动追加旧目录以持续识别既有受管 Worktree；未发包阶段不保留旧版设置或旧版 IPC 兼容层）。目录布局采用 `<worktreesRoot>/<8-hex>/<repoName>` 两级结构（控制 Windows `MAX_PATH` 长度、保留真实仓库目录名，且分支改名后目录名不陈旧）；受管身份判定严格要求命中任一受管根下精确两级路径、`.git` 为文件且 `git-common-dir` 回指源仓库、同时出现在 `git worktree list --porcelain -z` 中，绝不管理或误删用户手动创建的外部 worktree。新建受管 Worktree 统一从所选起点引用（本地/远端分支或当前 `HEAD`，不触发网络 fetch 且不切换主目录分支）创建独立具名分支（默认 `pamu/<8-hex>`，遇父/子 ref 命名空间碰撞降级为 `pamu-<8-hex>`，支持自定义分支名）；同时原生支持三态建线程策略（主目录 / 新建受管 Worktree / 复用已有受管 Worktree）。
- **统一 `执行根目录` 寻址接缝、并发 `写租约` 与显形上界**：扩展 `WorkspaceRoots` 及全部同级子系统（`WorkspaceFilesService`、`GitService`、`TerminalManager`、`ExitCoordinator`）与前端编辑/Git/终端 store，以经后端归属校验的 `(workspaceId, worktreePath?)` 唯一解析 `执行根目录`（前端绝不以任意裸路径绕过 `工作区路径边界`）。不同 `执行根目录` 拥有独立物理目录 `identity_key` 与 `repo_root`，天然允许并行写入轮次与各自本地 Git 写操作；共享同一 `执行根目录` 的多线程（主目录或复用同一受管 Worktree）继续受 ADR 0006 FIFO `写租约` 串行保护；仅跨 Worktree 共享仓库元数据的操作（`worktree add/remove/prune` 与共享 config 写入）按 `git_common_dir` 串行加锁。显形容量上界为：单工作区上限 **16** 个、全局上限 **64** 个受管 Worktree（超限拒收不自动淘汰），单次 `git worktree add` 超时 **120 秒**（超时或取消回收子进程树并解锁回滚半成品目录与新建分支）；前端编辑缓冲（每执行根目录 16 标签 / 16 MiB）与终端（每执行根目录 4 标签、全局仍受 8 活跃 PTY 约束）按 `执行根目录` 独立隔离，同工作区内跨 Worktree 切线程无弹窗打断且原目录脏缓冲继续纳入退出/更新与移除拦截屏障。
- **同步删除闸门、Windows 安全拆除与分支生命周期解耦**：移除受管 Worktree 统一经 Runtime 同步删除闸门串行校验：存在在途/排队轮次、正在创建、活跃终端会话或未保存编辑器缓冲时直接拒删并指明占用项；存在未提交改动（含已暂存、未暂存与未跟踪文件，强制 `-c status.showUntrackedFiles=normal` 防配置绕过）或锁定/子模块时，非强制请求拒绝并返回结构化改动摘要，须用户在确认弹窗二次确认强制丢弃后方可执行。Windows 平台不把含 NTFS junction 的目录直接交给 `git worktree remove`，而是在镜像全部安全校验后先删业务文件、最后删 `.git`（删除失败时回写 `.git` 保持可重试，绝不跟随 junction/符号链接），再从 `git_common_dir` 执行元数据清理。移除受管 Worktree **永不删除 Git 本地分支**（仅创建取消/失败回滚时删除本次新建的临时分支）；移除后关联线程保留并进入只读/缺失态，提供显式「从分支重建 Worktree」恢复入口。

## 权衡与后果

- 放弃独立 `managed_worktrees` 登记表、改以 `git worktree list` + `threads.worktree_path` 为单一事实源后，用户经外部终端切换分支、手动删除目录或应用强退均不会造成 SQLite 与 Git 仓库状态长期漂移，异常遗留（崩溃锁、孤儿目录、缺失记录）可通过一次实时对账可靠发现。
- 采用 ZCode `<8-hex>/<repoName>` 短路径布局叠加 T3Code 可配置 `worktreesDirectory` + 历史目录列表，既避免了 Windows `AppData` 跨盘空间瓶颈与路径超长问题，又让依赖目录名的构建工具和分支重命名场景长期稳定。
- 移除 Worktree 与删除 Git 分支彻底解耦后，避免了将可抛弃目录清理与不可逆提交销毁混为一体，同时把 `执行根目录` 寻址与 `branch.<name>.pamu-merge-base` 一次铺平，使后续第 20 步检查点、第 21 步远端 PR 交付与第 22 步会话分叉无需再改造工作区与服务层边界。
