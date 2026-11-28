//! Defines runtime error variants and their controlled diagnostic summaries.
//! Summaries drop dynamic payloads so logs and native prompts never leak paths or secrets.

use crate::diagnostics::UNSUPPORTED_DATA_VERSION_SUMMARY;

/// Machine-readable error marker prefixed on IPC failures caused by an active workspace write lease.
/// Mirrored by `WRITE_LEASE_BUSY_ERROR_CODE` in `apps/desktop/ui/features/git/gitModel.ts`.
pub const WRITE_LEASE_BUSY_ERROR_CODE: &str = "[DOOT_WRITE_LEASE_BUSY]";

/// Machine-readable error marker prefixed when a terminal session no longer exists on the host.
/// Mirrored in `apps/desktop/ui/agent/runtimeConstants.ts`.
pub const TERMINAL_NOT_FOUND_ERROR_CODE: &str = "[DOOT_TERMINAL_NOT_FOUND]";

/// Machine-readable error marker prefixed when a workspace reaches its 4-tab terminal cap.
/// Mirrored in `apps/desktop/ui/agent/runtimeConstants.ts`.
pub const TERMINAL_WORKSPACE_LIMIT_ERROR_CODE: &str = "[DOOT_TERMINAL_WORKSPACE_LIMIT]";

/// Machine-readable error marker prefixed when the global 8-active-PTY cap is reached.
/// Mirrored in `apps/desktop/ui/agent/runtimeConstants.ts`.
pub const TERMINAL_GLOBAL_LIMIT_ERROR_CODE: &str = "[DOOT_TERMINAL_GLOBAL_LIMIT]";

/// Machine-readable error marker prefixed when a single terminal write exceeds 64 KiB.
/// Mirrored in `apps/desktop/ui/agent/runtimeConstants.ts`.
pub const TERMINAL_WRITE_TOO_LARGE_ERROR_CODE: &str = "[DOOT_TERMINAL_WRITE_TOO_LARGE]";

/// Machine-readable error marker prefixed when a workspace file write exceeds the 2 MiB edit bound.
/// Mirrored in `apps/desktop/ui/agent/runtimeConstants.ts`.
pub const WORKSPACE_FILE_TOO_LARGE_ERROR_CODE: &str = "[DOOT_WORKSPACE_FILE_TOO_LARGE]";

/// Machine-readable error marker prefixed when a workspace file or directory cannot be found.
/// Mirrored in `apps/desktop/ui/agent/runtimeConstants.ts`.
pub const WORKSPACE_ENTRY_NOT_FOUND_ERROR_CODE: &str = "[DOOT_WORKSPACE_ENTRY_NOT_FOUND]";

/// Machine-readable error marker prefixed when a workspace file operation targets a non-file entry.
/// Mirrored in `apps/desktop/ui/agent/runtimeConstants.ts`.
pub const WORKSPACE_PATH_NOT_FILE_ERROR_CODE: &str = "[DOOT_WORKSPACE_PATH_NOT_FILE]";

/// Represents all recoverable and startup errors surfaced by `AgentRuntime`.
/// Each variant maps to a controlled summary string for host dialogs and structured logs.
#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error("Provider 未接入：{0}")]
    UnknownProvider(String),
    #[error("找不到指定的 Provider 实例：{0}")]
    ProviderInstanceNotFound(String),
    #[error("该会话绑定的 Provider 实例（{0}）已被删除，历史记录仍可只读查看，但无法继续发送消息")]
    ProviderInstanceDeleted(String),
    #[error("Provider 实例（{0}）当前已禁用，请先在设置中启用后再发送消息")]
    ProviderInstanceDisabled(String),
    #[error("会话不存在")]
    ThreadNotFound,
    #[error("会话已有正在执行的轮次")]
    TurnInProgress,
    #[error("轮次已经结束或不存在")]
    TurnNotActive,
    #[error("轮次不存在")]
    TurnNotFound,
    #[error("历史分页游标无效")]
    InvalidHistoryCursor,
    #[error("轮次项不存在或不包含按需详情")]
    TurnItemNotFound,
    #[error("交互请求已经关闭或不存在")]
    RequestClosed,
    #[error("回复与交互请求不匹配")]
    InvalidReply,
    #[error("请输入消息")]
    EmptyMessage,
    #[error("会话标题不能为空")]
    EmptyThreadTitle,
    #[error("会话标题不能超过 120 个字符")]
    ThreadTitleTooLong,
    #[error("已归档会话无法置顶")]
    ArchivedThreadCannotPin,
    #[error("会话有正在执行的轮次或待处理交互，请先停止后再归档")]
    ActiveTurnCannotArchive,
    #[error("已归档会话为只读状态，请先恢复后再发送消息")]
    ArchivedThreadReadOnly,
    #[error("本地历史存储已达上限，当前处于只读模式，请导出备份或删除旧会话后重试")]
    StorageQuotaExceeded,
    #[error("单次提交最多可附带 8 个附件")]
    AttachmentCountLimitExceeded,
    #[error("单次提交附件合计体积不能超过 50 MiB")]
    AttachmentSizeLimitExceeded,
    #[error("待发送附件不存在或已过期，请重新添加")]
    AttachmentNotFound,
    #[error("已取消附件接入")]
    AttachmentCancelled,
    #[error("附件无效：{0}")]
    AttachmentInvalid(String),
    #[error("包含无效的工作区引用，请移除或恢复目标文件后重试")]
    InvalidWorkspaceReference,
    #[error("工作区路径越界或包含不允许访问的路径")]
    InvalidWorkspacePath,
    #[error("找不到指定的工作区文件或目录")]
    WorkspaceEntryNotFound,
    #[error("目标路径不是目录")]
    WorkspacePathNotDirectory,
    #[error("目标路径不是文件")]
    WorkspacePathNotFile,
    #[error("无法读取指定的工作区文件或目录")]
    WorkspaceEntryUnreadable,
    #[error("单文件编辑保存不能超过 2 MiB")]
    WorkspaceFileTooLarge,
    #[error("命令 ID 已用于其他消息")]
    CommandConflict,
    #[error("请选择有效的工作目录")]
    WorkspaceNotFound,
    #[error("该工作区仍有会话，无法直接移除")]
    WorkspaceHasThreads,
    #[error("已登记的工作区数量达到上限")]
    WorkspaceLimitReached,
    #[error("请填写此 Provider 支持的 HTTP 或 HTTPS 服务地址")]
    InvalidServerUrl,
    #[error("路径无法用 UTF-8 表示")]
    InvalidPath,
    #[error("收到的原生会话与当前会话绑定不一致")]
    UnexpectedSession,
    #[error("Provider 连接当前无法接收命令")]
    ConnectionUnavailable,
    #[error("已有一个 Doot 进程打开此数据库")]
    DatabaseInUse,
    #[error("{UNSUPPORTED_DATA_VERSION_SUMMARY}")]
    UnsupportedDatabaseVersion,
    #[error("Doot 正在退出")]
    ShuttingDown,
    #[error("当前工作区有正在执行的 Agent 写入轮次，请等待完成或停止后再执行 Git 写操作")]
    GitWriteLeaseBusy,
    #[error("当前环境未检测到可用的本机 git CLI")]
    GitUnavailable,
    #[error("当前工作区不在 Git 仓库内")]
    GitNotRepository,
    #[error("包含无效或越界的 Git 文件路径：{0}")]
    GitInvalidPath(String),
    #[error("提交说明不能为空")]
    GitEmptyCommitMessage,
    #[error("Git 索引正被其他进程占用（index.lock），请稍后重试")]
    GitIndexLocked,
    #[error("Git 操作失败：{0}")]
    GitCommandFailed(String),
    #[error("终端会话不存在")]
    TerminalNotFound,
    #[error("终端会话当前未在运行")]
    TerminalNotRunning,
    #[error("当前工作区终端标签数量已达上限（最多 4 个）")]
    TerminalWorkspaceLimitReached,
    #[error("全局活跃终端数量已达上限（最多 8 个）")]
    TerminalGlobalLimitReached,
    #[error("单次终端输入不能超过 64 KiB")]
    TerminalWriteTooLarge,
    #[error("终端行列尺寸无效")]
    TerminalInvalidSize,
    #[error("终端 Shell 配置无效：{0}")]
    TerminalInvalidShell(String),
    #[error("无法启动终端进程：{0}")]
    TerminalSpawnFailed(String),
    #[error("文件系统错误：{0}")]
    Io(#[from] std::io::Error),
    #[error("会话数据库错误：{0}")]
    Database(#[from] rusqlite::Error),
}

impl RuntimeError {
    /// Returns an optional machine-readable error code marker for structured host/UI classification.
    pub fn error_code(&self) -> Option<&'static str> {
        match self {
            Self::GitWriteLeaseBusy => Some(WRITE_LEASE_BUSY_ERROR_CODE),
            Self::TerminalNotFound => Some(TERMINAL_NOT_FOUND_ERROR_CODE),
            Self::TerminalWorkspaceLimitReached => Some(TERMINAL_WORKSPACE_LIMIT_ERROR_CODE),
            Self::TerminalGlobalLimitReached => Some(TERMINAL_GLOBAL_LIMIT_ERROR_CODE),
            Self::TerminalWriteTooLarge => Some(TERMINAL_WRITE_TOO_LARGE_ERROR_CODE),
            Self::WorkspaceFileTooLarge => Some(WORKSPACE_FILE_TOO_LARGE_ERROR_CODE),
            Self::WorkspaceEntryNotFound => Some(WORKSPACE_ENTRY_NOT_FOUND_ERROR_CODE),
            Self::WorkspacePathNotFile => Some(WORKSPACE_PATH_NOT_FILE_ERROR_CODE),
            _ => None,
        }
    }

    /// Returns the controlled summary for diagnostics, dropping dynamic payloads.
    pub fn summary(&self) -> &'static str {
        match self {
            Self::UnknownProvider(_) => "Provider 未接入",
            Self::ProviderInstanceNotFound(_) => "找不到指定的 Provider 实例",
            Self::ProviderInstanceDeleted(_) => {
                "该会话绑定的 Provider 实例已被删除，当前仅支持只读回看"
            }
            Self::ProviderInstanceDisabled(_) => "该会话绑定的 Provider 实例已禁用",
            Self::ThreadNotFound => "会话不存在",
            Self::TurnInProgress => "会话已有正在执行的轮次",
            Self::TurnNotActive => "轮次已经结束或不存在",
            Self::TurnNotFound => "轮次不存在",
            Self::InvalidHistoryCursor => "历史分页游标无效",
            Self::TurnItemNotFound => "轮次项不存在或不包含按需详情",
            Self::RequestClosed => "交互请求已经关闭或不存在",
            Self::InvalidReply => "回复与交互请求不匹配",
            Self::EmptyMessage => "请输入消息",
            Self::EmptyThreadTitle => "会话标题不能为空",
            Self::ThreadTitleTooLong => "会话标题不能超过 120 个字符",
            Self::ArchivedThreadCannotPin => "已归档会话无法置顶",
            Self::ActiveTurnCannotArchive => "会话有正在执行的轮次或待处理交互，请先停止后再归档",
            Self::ArchivedThreadReadOnly => "已归档会话为只读状态，请先恢复后再发送消息",
            Self::StorageQuotaExceeded => "本地历史存储已达上限",
            Self::AttachmentCountLimitExceeded => "单次提交最多可附带 8 个附件",
            Self::AttachmentSizeLimitExceeded => "单次提交附件合计体积超过 50 MiB 上限",
            Self::AttachmentNotFound => "待发送附件不存在或已过期",
            Self::AttachmentCancelled => "已取消附件接入",
            Self::AttachmentInvalid(_) => "附件无效或无法读取",
            Self::InvalidWorkspaceReference => "工作区引用无效",
            Self::InvalidWorkspacePath => "工作区路径无效或越界",
            Self::WorkspaceEntryNotFound => "工作区文件或目录不存在",
            Self::WorkspacePathNotDirectory => "目标路径不是目录",
            Self::WorkspacePathNotFile => "目标路径不是文件",
            Self::WorkspaceEntryUnreadable => "无法读取工作区文件或目录",
            Self::WorkspaceFileTooLarge => "单文件编辑保存超过 2 MiB 上限",
            Self::CommandConflict => "命令 ID 已用于其他消息",
            Self::WorkspaceNotFound => "请选择有效的工作目录",
            Self::WorkspaceHasThreads => "该工作区仍有会话，无法直接移除",
            Self::WorkspaceLimitReached => "已登记的工作区数量达到上限",
            Self::InvalidServerUrl => "请填写此 Provider 支持的 HTTP 或 HTTPS 服务地址",
            Self::InvalidPath => "路径无法用 UTF-8 表示",
            Self::UnexpectedSession => "收到的原生会话与当前会话绑定不一致",
            Self::ConnectionUnavailable => "Provider 连接当前无法接收命令",
            Self::DatabaseInUse => "已有一个 Doot 进程打开此数据库",
            Self::UnsupportedDatabaseVersion => UNSUPPORTED_DATA_VERSION_SUMMARY,
            Self::ShuttingDown => "Doot 正在退出",
            Self::GitWriteLeaseBusy => {
                "当前工作区有正在执行的 Agent 写入轮次，暂不可执行 Git 写操作"
            }
            Self::GitUnavailable => "本机 git CLI 不可用",
            Self::GitNotRepository => "当前工作区不在 Git 仓库内",
            Self::GitInvalidPath(_) => "包含无效或越界的 Git 文件路径",
            Self::GitEmptyCommitMessage => "提交说明不能为空",
            Self::GitIndexLocked => "Git 索引被占用（index.lock）",
            Self::GitCommandFailed(_) => "Git 操作失败",
            Self::TerminalNotFound => "终端会话不存在",
            Self::TerminalNotRunning => "终端会话当前未在运行",
            Self::TerminalWorkspaceLimitReached => "当前工作区终端标签数量已达上限",
            Self::TerminalGlobalLimitReached => "全局活跃终端数量已达上限",
            Self::TerminalWriteTooLarge => "单次终端输入超过 64 KiB 上限",
            Self::TerminalInvalidSize => "终端行列尺寸无效",
            Self::TerminalInvalidShell(_) => "终端 Shell 配置无效",
            Self::TerminalSpawnFailed(_) => "无法启动终端进程",
            Self::Io(_) => "文件系统错误",
            Self::Database(_) => "会话数据库错误",
        }
    }
}
