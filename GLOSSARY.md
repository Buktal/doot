# Pamu

Pamu 是在本地工作区内组织由 Agent 驱动对话的桌面工作台。

## Language

### 工作区与对话

**工作区（Workspace）**:
与本地目录或代码仓库绑定的顶层隔离单元，用于归属和组织线程及其配置。
_Avoid_: 项目（Project）、仓库（Repo）、目录（Folder）

**受管 Worktree（Managed Worktree）**:
归属单个本机 Git 工作区、由 Pamu 在受管根目录下创建与维护的独立 Git 工作树，用作线程的隔离执行目录而非独立工作区。
_Avoid_: 工作树工作区（Worktree Workspace）、副本目录、沙箱目录

**执行根目录（Execution Root）**:
线程、文件浏览与编辑、本地 Git 操作及集成终端当前实际作用的物理根目录，为工作区主目录或所绑定的受管 Worktree 目录。
_Avoid_: 当前目录（CWD）、目标路径、工作根目录

**工作区路径边界（Workspace Path Boundary）**:
基于物理目录 `realpath` 校验、符号链接逃逸检测与 `.git` 元数据屏蔽构成的统一访问门禁，用于约束工作区文件检索、目录浏览、只读预览与后续编辑。
_Avoid_: 目录沙箱、路径白名单、安全路径检查

**终端会话（Terminal Session）**:
归属单个工作区、由用户显式启动并由桌面宿主托管生命周期与有界滚动历史的本地交互式 PTY 实例。
_Avoid_: 终端标签（Terminal Tab）、Shell 窗口、命令行会话（CLI Session）

**线程（Thread）**:
Pamu 在工作区内管理的持久对话单元；执行时绑定一个 Provider 实例的原生会话，切换实例时保留历史绑定。
_Avoid_: 会话（Session）、对话（Conversation）、任务（Task）、聊天（Chat）

**归档线程（Archived Thread）**:
从工作区主列表移出、在只读归档视图中保存的线程。
_Avoid_: 已关闭线程、历史线程、隐藏线程

### 执行与交互

**轮次（Turn）**:
线程内从一次用户输入或 Provider 继续执行触发、直至到达终态的单次执行周期。
_Avoid_: 消息（Message）、请求（Request）、回合（Round）

**轮次项（Turn Item）**:
轮次内按时间顺序产生的一条结构化执行记录，包括回复正文、思考过程、工具调用、计划更新或失败记录。
_Avoid_: 消息块（Message Block）、事件（Event）、片段（Chunk）

**工具调用（Tool Call）**:
Agent 在轮次内发起的一次外部或内置操作，包含执行状态、摘要、入参与输出。
_Avoid_: 函数调用（Function Call）、命令（Command）、动作（Action）

**执行计划（Execution Plan）**:
线程内由 Provider 持续维护的结构化任务步骤清单，反映跨轮次演进的步骤状态。
_Avoid_: 待办列表（Todo List）、路线图（Roadmap）、Checklist

**交互请求（Interaction Request）**:
原生会话在执行中向用户发起的阻塞式待办事项，包括工具审批、选择题和文本输入。
_Avoid_: 审批弹窗、提问（Prompt）、确认框（Confirm）

**失败详情（Failure Detail）**:
轮次级失败的结构化诊断记录，区别于单个工具调用自身的错误输出。
_Avoid_: 错误日志、异常堆栈、工具报错

**权限模式（Permission Mode）**:
控制线程内轮次读写边界与审批门禁的策略档位，区分为只读与分级授权写入。
_Avoid_: 沙箱模式、安全级别、运行模式

**写租约（Write Lease）**:
按执行根目录（物理目录）颁发的互斥执行权，保证同一物理目录内同一时刻至多一个可能写入轮次执行。
_Avoid_: 目录锁、文件锁、工作区锁

**工作区引用（Workspace Reference）**:
输入框中指向当前工作区内文件或目录的结构化内联令牌，提交前须通过工作区路径边界与存在性校验。
_Avoid_: 文件标签、@提及、路径链接

**轮次附件（Turn Attachment）**:
随单次轮次提交的本地文件、图片或超长剪贴板文本，经受管暂存认领后归属线程并计入历史存储配额。
_Avoid_: 上传文件、临时文件、媒体卡片

**工作区检查点（Workspace Checkpoint）**:
面向可能写入的轮次、在执行根目录内经隐藏 Git ref（`refs/pamu/checkpoints/*`）与隔离临时索引零污染捕获的执行前后工作树快照及归因变更摘要，用于审查单轮改动并按预览范围安全恢复文件。
_Avoid_: 快照备份、版本回滚点、历史存档

**检查点恢复事务（Checkpoint Restore Transaction）**:
执行检查点文件恢复前落库并绑定 `pre-restore` 隐藏快照的受控状态记录，用于在写盘中途失败时自动逆序回滚，以及在进程崩溃重启后对账为中断态并提供显式回退或清除入口。
_Avoid_: 回滚任务、撤销操作、恢复会话

**远端交付（Remote Delivery）**:
在执行根目录内经推送前核对、受控 `git push`（复用用户原生 Git/SSH 凭据，受写租约与退出屏障保护）以及拉取请求创建或接续，将本地提交交付至远端代码托管平台的受控协作流程。
_Avoid_: 远端同步、云端发布、代码上传

**拉取请求（Pull Request）**:
面向远端代码托管平台分支合并审查的协作对象，在 Pamu 中通过 `PullRequestProvider`（首期经本机 `gh` CLI）聚合其状态、审查结论、去重分组的 CI 检查结果，并与本地线程建立可反查定位的持久关联。
_Avoid_: 合并工单、代码评审单、PR 卡片

### 运行时与接入

**Provider**:
Pamu 接入的一类外部 Agent 运行时，分为内置精装（Claude Code、Codex、Antigravity、OpenCode、Pi）与通用 ACP 两类。
_Avoid_: 引擎（Engine）、后端（Backend）、模型（Model）、Driver

**Provider 实例（Provider Instance）**:
某个 Provider 的具体配置实体，包含显示名、启用状态、连接参数、账号隔离目录与环境变量；同一 Provider 可存在多个独立实例。
_Avoid_: Provider 账号、连接（Connection）、Profile

**原生会话（Native Session）**:
由外部 Provider 自身维护的底层对话及其历史，通过所属 Provider 实例与原生标识定位。
_Avoid_: 远端会话、底层线程、Provider 线程

### 存储与运行环境

**实例凭据存储（Instance Secret Store）**:
Pamu 用户数据目录下用于独立存放 Provider 实例敏感凭据的受限存储区，设置文件仅引用其标识而不存明文。
_Avoid_: 密码本、Token 缓存、密钥配置

**受管工具目录（Managed Tools Directory）**:
Pamu 用户数据目录下存放由应用内安装引擎下载、校验并维护的第三方 Agent 可执行文件的隔离目录。
_Avoid_: 插件目录、下载缓存、第三方 bin 目录

**历史存储配额（History Storage Quota）**:
Pamu 本地线程历史存储允许占用的磁盘空间上限。
_Avoid_: 缓存上限、磁盘限制、容量阈值

**Pamu 安装目录（Install Directory）**:
单次安装中存放 Pamu 程序与随包资源的目录。
_Avoid_: 应用目录、运行目录、工作目录

**Pamu 用户数据目录（User Data Directory）**:
当前系统用户存放 Pamu 持久数据的目录，包含线程历史与应用设置。
_Avoid_: 缓存目录、配置目录、本地目录

**Pamu 错误编号（Error ID）**:
单次故障的跨层诊断标识，在界面、桌面宿主与本地日志中共用。
_Avoid_: 错误码（Error Code）、状态码、日志编号

**命令失败码（Command Failure Code）**:
后端命令失败时随结构化错误返回的稳定机器代号，用于前端分支判断与本地化提示，区别于标识单次故障的 `Pamu 错误编号`。
_Avoid_: 错误编号（Error ID）、报错文案、状态码

**诊断包（Diagnostic Bundle）**:
由桌面宿主按严格白名单离线生成的脱敏本地 `.zip` 排障归档，体积受限于 10 MiB，导出前须经用户预览清单与脱敏摘要，绝不包含凭据、对话库正文或工作区源码。
_Avoid_: 日志压缩包、错误上报包、反馈附件包
