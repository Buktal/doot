//! Subsystem runtime error families and top-level `RuntimeError` aggregator.
//! Each subsystem error maps exhaustively to a stable `CommandFailureCode` and a controlled static
//! summary string so logs and IPC failure envelopes never leak dynamic paths or secrets.

use crate::{diagnostics::UNSUPPORTED_DATA_VERSION_SUMMARY, host_contracts::CommandFailureCode};

/// Failure variants owned by workspace file browsing, reference validation, preview, and editing.
#[derive(Debug, thiserror::Error)]
pub enum WorkspaceFileError {
    #[error("包含无效的工作区引用，请移除或恢复目标文件后重试")]
    InvalidReference,
    #[error("工作区路径越界或包含不允许访问的路径")]
    InvalidPath,
    #[error("找不到指定的工作区文件或目录")]
    EntryNotFound,
    #[error("目标路径不是目录")]
    PathNotDirectory,
    #[error("目标路径不是文件")]
    PathNotFile,
    #[error("无法读取指定的工作区文件或目录")]
    EntryUnreadable,
    #[error("单文件编辑保存不能超过 2 MiB")]
    FileTooLarge,
}

impl WorkspaceFileError {
    /// Maps this workspace file error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::InvalidReference => CommandFailureCode::InvalidWorkspaceReference,
            Self::InvalidPath => CommandFailureCode::InvalidWorkspacePath,
            Self::EntryNotFound => CommandFailureCode::WorkspaceEntryNotFound,
            Self::PathNotDirectory => CommandFailureCode::WorkspacePathNotDirectory,
            Self::PathNotFile => CommandFailureCode::WorkspacePathNotFile,
            Self::EntryUnreadable => CommandFailureCode::WorkspaceEntryUnreadable,
            Self::FileTooLarge => CommandFailureCode::WorkspaceFileTooLarge,
        }
    }

    /// Returns a controlled static summary safe for diagnostics and IPC fallback display.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::InvalidReference => "工作区引用无效",
            Self::InvalidPath => "工作区路径无效或越界",
            Self::EntryNotFound => "工作区文件或目录不存在",
            Self::PathNotDirectory => "目标路径不是目录",
            Self::PathNotFile => "目标路径不是文件",
            Self::EntryUnreadable => "无法读取工作区文件或目录",
            Self::FileTooLarge => "单文件编辑保存超过 2 MiB 上限",
        }
    }
}

/// Failure variants owned by local Git inspection, staging, commit, and branch mutations.
#[derive(Debug, thiserror::Error)]
pub enum GitError {
    #[error("当前工作区有正在执行的 Agent 写入轮次，请等待完成或停止后再执行 Git 写操作")]
    WriteLeaseBusy,
    #[error("当前环境未检测到可用的本机 git CLI")]
    Unavailable,
    #[error("当前工作区不在 Git 仓库内")]
    NotRepository,
    #[error("包含无效或越界的 Git 文件路径：{0}")]
    InvalidPath(String),
    #[error("提交说明不能为空")]
    EmptyCommitMessage,
    #[error("Git 索引正被其他进程占用（index.lock），请稍后重试")]
    IndexLocked,
    #[error("Git 操作失败：{0}")]
    CommandFailed(String),
}

impl GitError {
    /// Maps this Git error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::WriteLeaseBusy => CommandFailureCode::GitWriteLeaseBusy,
            Self::Unavailable => CommandFailureCode::GitUnavailable,
            Self::NotRepository => CommandFailureCode::GitNotRepository,
            Self::InvalidPath(_) => CommandFailureCode::GitInvalidPath,
            Self::EmptyCommitMessage => CommandFailureCode::GitEmptyCommitMessage,
            Self::IndexLocked => CommandFailureCode::GitIndexLocked,
            Self::CommandFailed(_) => CommandFailureCode::GitCommandFailed,
        }
    }

    /// Returns a controlled static summary dropping dynamic paths and subprocess output.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::WriteLeaseBusy => "当前工作区有正在执行的 Agent 写入轮次，暂不可执行 Git 写操作",
            Self::Unavailable => "本机 git CLI 不可用",
            Self::NotRepository => "当前工作区不在 Git 仓库内",
            Self::InvalidPath(_) => "包含无效或越界的 Git 文件路径",
            Self::EmptyCommitMessage => "提交说明不能为空",
            Self::IndexLocked => "Git 索引被占用（index.lock）",
            Self::CommandFailed(_) => "Git 操作失败",
        }
    }
}

/// Failure variants owned by the integrated PTY terminal manager and session lifecycle.
#[derive(Debug, thiserror::Error)]
pub enum TerminalError {
    #[error("终端会话不存在")]
    NotFound,
    #[error("终端会话当前未在运行")]
    NotRunning,
    #[error(
        "当前工作区终端标签数量已达上限（最多 {} 个）",
        crate::MAX_TERMINALS_PER_WORKSPACE
    )]
    WorkspaceLimitReached,
    #[error(
        "全局活跃终端数量已达上限（最多 {} 个）",
        crate::MAX_ACTIVE_TERMINALS_GLOBAL
    )]
    GlobalLimitReached,
    #[error("单次终端输入不能超过 64 KiB")]
    WriteTooLarge,
    #[error("终端行列尺寸无效")]
    InvalidSize,
    #[error("终端 Shell 配置无效：{0}")]
    InvalidShell(String),
    #[error("无法启动终端进程：{0}")]
    SpawnFailed(String),
}

impl TerminalError {
    /// Maps this terminal error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::NotFound => CommandFailureCode::TerminalNotFound,
            Self::NotRunning => CommandFailureCode::TerminalNotRunning,
            Self::WorkspaceLimitReached => CommandFailureCode::TerminalWorkspaceLimitReached,
            Self::GlobalLimitReached => CommandFailureCode::TerminalGlobalLimitReached,
            Self::WriteTooLarge => CommandFailureCode::TerminalWriteTooLarge,
            Self::InvalidSize => CommandFailureCode::TerminalInvalidSize,
            Self::InvalidShell(_) => CommandFailureCode::TerminalInvalidShell,
            Self::SpawnFailed(_) => CommandFailureCode::TerminalSpawnFailed,
        }
    }

    /// Returns a controlled static summary dropping shell paths and OS spawn diagnostics.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::NotFound => "终端会话不存在",
            Self::NotRunning => "终端会话当前未在运行",
            Self::WorkspaceLimitReached => "当前工作区终端标签数量已达上限",
            Self::GlobalLimitReached => "全局活跃终端数量已达上限",
            Self::WriteTooLarge => "单次终端输入超过 64 KiB 上限",
            Self::InvalidSize => "终端行列尺寸无效",
            Self::InvalidShell(_) => "终端 Shell 配置无效",
            Self::SpawnFailed(_) => "无法启动终端进程",
        }
    }
}

/// Failure variants owned by turn attachment staging, claiming, and preview lookup.
#[derive(Debug, thiserror::Error)]
pub enum AttachmentError {
    #[error("单次提交最多可附带 8 个附件")]
    CountLimitExceeded,
    #[error("单次提交附件合计体积不能超过 50 MiB")]
    SizeLimitExceeded,
    #[error("待发送附件不存在或已过期，请重新添加")]
    NotFound,
    #[error("已取消附件接入")]
    Cancelled,
    #[error("附件无效：{0}")]
    Invalid(String),
}

impl AttachmentError {
    /// Maps this attachment error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::CountLimitExceeded => CommandFailureCode::AttachmentCountLimitExceeded,
            Self::SizeLimitExceeded => CommandFailureCode::AttachmentSizeLimitExceeded,
            Self::NotFound => CommandFailureCode::AttachmentNotFound,
            Self::Cancelled => CommandFailureCode::AttachmentCancelled,
            Self::Invalid(_) => CommandFailureCode::AttachmentInvalid,
        }
    }

    /// Returns a controlled static summary dropping local filenames and OS error text.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::CountLimitExceeded => "单次提交最多可附带 8 个附件",
            Self::SizeLimitExceeded => "单次提交附件合计体积超过 50 MiB 上限",
            Self::NotFound => "待发送附件不存在或已过期",
            Self::Cancelled => "已取消附件接入",
            Self::Invalid(_) => "附件无效或无法读取",
        }
    }
}

/// Failure variants owned by local SQLite persistence, history pagination, and storage quota gating.
#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("本地历史存储已达上限，当前处于只读模式，请导出备份或删除旧会话后重试")]
    QuotaExceeded,
    #[error("历史分页游标无效")]
    InvalidHistoryCursor,
    #[error("已有一个 Pamu 进程打开此数据库")]
    DatabaseInUse,
    #[error("{UNSUPPORTED_DATA_VERSION_SUMMARY}")]
    UnsupportedDatabaseVersion,
    #[error("文件系统错误：{0}")]
    Io(#[from] std::io::Error),
    #[error("会话数据库错误：{0}")]
    Database(#[from] rusqlite::Error),
}

impl StorageError {
    /// Maps this storage error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::QuotaExceeded => CommandFailureCode::StorageQuotaExceeded,
            Self::InvalidHistoryCursor => CommandFailureCode::InvalidHistoryCursor,
            Self::DatabaseInUse => CommandFailureCode::DatabaseInUse,
            Self::UnsupportedDatabaseVersion => CommandFailureCode::UnsupportedDataVersion,
            Self::Io(_) => CommandFailureCode::IoError,
            Self::Database(_) => CommandFailureCode::DatabaseError,
        }
    }

    /// Returns a controlled static summary dropping OS file paths and SQLite internal messages.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::QuotaExceeded => "本地历史存储已达上限",
            Self::InvalidHistoryCursor => "历史分页游标无效",
            Self::DatabaseInUse => "已有一个 Pamu 进程打开此数据库",
            Self::UnsupportedDatabaseVersion => UNSUPPORTED_DATA_VERSION_SUMMARY,
            Self::Io(_) => "文件系统错误",
            Self::Database(_) => "会话数据库错误",
        }
    }
}

/// Failure variants owned by runtime core orchestration: providers, workspaces, threads, turns, and interactions.
#[derive(Debug, thiserror::Error)]
pub enum RuntimeCoreError {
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
    #[error("Pamu 正在退出")]
    ShuttingDown,
}

impl RuntimeCoreError {
    /// Maps this runtime core error exhaustively to its stable `CommandFailureCode`.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::UnknownProvider(_) => CommandFailureCode::UnknownProvider,
            Self::ProviderInstanceNotFound(_) => CommandFailureCode::ProviderInstanceNotFound,
            Self::ProviderInstanceDeleted(_) => CommandFailureCode::ProviderInstanceDeleted,
            Self::ProviderInstanceDisabled(_) => CommandFailureCode::ProviderInstanceDisabled,
            Self::ThreadNotFound => CommandFailureCode::ThreadNotFound,
            Self::TurnInProgress => CommandFailureCode::TurnInProgress,
            Self::TurnNotActive => CommandFailureCode::TurnNotActive,
            Self::TurnNotFound => CommandFailureCode::TurnNotFound,
            Self::TurnItemNotFound => CommandFailureCode::TurnItemNotFound,
            Self::RequestClosed => CommandFailureCode::RequestClosed,
            Self::InvalidReply => CommandFailureCode::InvalidReply,
            Self::EmptyMessage => CommandFailureCode::EmptyMessage,
            Self::EmptyThreadTitle => CommandFailureCode::EmptyThreadTitle,
            Self::ThreadTitleTooLong => CommandFailureCode::ThreadTitleTooLong,
            Self::ArchivedThreadCannotPin => CommandFailureCode::ArchivedThreadCannotPin,
            Self::ActiveTurnCannotArchive => CommandFailureCode::ActiveTurnCannotArchive,
            Self::ArchivedThreadReadOnly => CommandFailureCode::ArchivedThreadReadOnly,
            Self::CommandConflict => CommandFailureCode::CommandConflict,
            Self::WorkspaceNotFound => CommandFailureCode::WorkspaceNotFound,
            Self::WorkspaceHasThreads => CommandFailureCode::WorkspaceHasThreads,
            Self::WorkspaceLimitReached => CommandFailureCode::WorkspaceLimitReached,
            Self::InvalidServerUrl => CommandFailureCode::InvalidServerUrl,
            Self::InvalidPath => CommandFailureCode::InvalidPath,
            Self::UnexpectedSession => CommandFailureCode::UnexpectedSession,
            Self::ConnectionUnavailable => CommandFailureCode::ConnectionUnavailable,
            Self::ShuttingDown => CommandFailureCode::ShuttingDown,
        }
    }

    /// Returns a controlled static summary dropping dynamic identifiers and paths.
    pub const fn summary(&self) -> &'static str {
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
            Self::TurnItemNotFound => "轮次项不存在或不包含按需详情",
            Self::RequestClosed => "交互请求已经关闭或不存在",
            Self::InvalidReply => "回复与交互请求不匹配",
            Self::EmptyMessage => "请输入消息",
            Self::EmptyThreadTitle => "会话标题不能为空",
            Self::ThreadTitleTooLong => "会话标题不能超过 120 个字符",
            Self::ArchivedThreadCannotPin => "已归档会话无法置顶",
            Self::ActiveTurnCannotArchive => "会话有正在执行的轮次或待处理交互，请先停止后再归档",
            Self::ArchivedThreadReadOnly => "已归档会话为只读状态，请先恢复后再发送消息",
            Self::CommandConflict => "命令 ID 已用于其他消息",
            Self::WorkspaceNotFound => "请选择有效的工作目录",
            Self::WorkspaceHasThreads => "该工作区仍有会话，无法直接移除",
            Self::WorkspaceLimitReached => "已登记的工作区数量达到上限",
            Self::InvalidServerUrl => "请填写此 Provider 支持的 HTTP 或 HTTPS 服务地址",
            Self::InvalidPath => "路径无法用 UTF-8 表示",
            Self::UnexpectedSession => "收到的原生会话与当前会话绑定不一致",
            Self::ConnectionUnavailable => "Provider 连接当前无法接收命令",
            Self::ShuttingDown => "Pamu 正在退出",
        }
    }
}

/// Top-level runtime error aggregating every subsystem error family exposed by `AgentRuntime`.
/// Delegates stable `CommandFailureCode` classification and controlled summaries to each subsystem.
#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error(transparent)]
    WorkspaceFile(#[from] WorkspaceFileError),
    #[error(transparent)]
    Git(#[from] GitError),
    #[error(transparent)]
    Terminal(#[from] TerminalError),
    #[error(transparent)]
    Attachment(#[from] AttachmentError),
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error(transparent)]
    Core(#[from] RuntimeCoreError),
}

impl From<std::io::Error> for RuntimeError {
    /// Converts a low-level I/O error into `StorageError::Io`.
    fn from(error: std::io::Error) -> Self {
        Self::Storage(StorageError::Io(error))
    }
}

impl From<rusqlite::Error> for RuntimeError {
    /// Converts a SQLite driver error into `StorageError::Database`.
    fn from(error: rusqlite::Error) -> Self {
        Self::Storage(StorageError::Database(error))
    }
}

impl RuntimeError {
    /// Returns the stable machine-readable `CommandFailureCode` for this failure.
    pub const fn code(&self) -> CommandFailureCode {
        match self {
            Self::WorkspaceFile(error) => error.code(),
            Self::Git(error) => error.code(),
            Self::Terminal(error) => error.code(),
            Self::Attachment(error) => error.code(),
            Self::Storage(error) => error.code(),
            Self::Core(error) => error.code(),
        }
    }

    /// Returns the controlled static summary for diagnostics and IPC fallback messages,
    /// dropping all dynamic paths, identifiers, and subprocess payloads.
    pub const fn summary(&self) -> &'static str {
        match self {
            Self::WorkspaceFile(error) => error.summary(),
            Self::Git(error) => error.summary(),
            Self::Terminal(error) => error.summary(),
            Self::Attachment(error) => error.summary(),
            Self::Storage(error) => error.summary(),
            Self::Core(error) => error.summary(),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io;

    use crate::{DiagnosticBundleError, host_contracts::CommandFailureCode};

    use super::*;

    /// Dynamic payload that must never appear in a controlled error summary.
    const SECRET_PATH: &str = "/Users/alice/.ssh/id_ed25519_sk-secret-token-999999999";

    /// Asserts every case maps to its expected `CommandFailureCode` and keeps a controlled, sanitized summary.
    fn assert_mappings(cases: &[(RuntimeError, CommandFailureCode)]) {
        for (error, expected_code) in cases {
            assert_eq!(error.code(), *expected_code);
            let summary = error.summary();
            assert!(!summary.is_empty());
            assert!(
                !summary.contains("[PAMU_"),
                "summary must not contain legacy bracket markers: {summary}"
            );
            assert!(
                !summary.contains(SECRET_PATH),
                "summary must never leak dynamic payloads: {summary}"
            );
        }
    }

    /// Verifies workspace file errors map to their stable codes with sanitized summaries.
    #[test]
    fn workspace_file_errors_map_to_stable_codes_and_sanitized_summaries() {
        assert_mappings(&[
            (
                WorkspaceFileError::InvalidReference.into(),
                CommandFailureCode::InvalidWorkspaceReference,
            ),
            (
                WorkspaceFileError::InvalidPath.into(),
                CommandFailureCode::InvalidWorkspacePath,
            ),
            (
                WorkspaceFileError::EntryNotFound.into(),
                CommandFailureCode::WorkspaceEntryNotFound,
            ),
            (
                WorkspaceFileError::PathNotDirectory.into(),
                CommandFailureCode::WorkspacePathNotDirectory,
            ),
            (
                WorkspaceFileError::PathNotFile.into(),
                CommandFailureCode::WorkspacePathNotFile,
            ),
            (
                WorkspaceFileError::EntryUnreadable.into(),
                CommandFailureCode::WorkspaceEntryUnreadable,
            ),
            (
                WorkspaceFileError::FileTooLarge.into(),
                CommandFailureCode::WorkspaceFileTooLarge,
            ),
        ]);
    }

    /// Verifies local Git errors map to their stable codes with sanitized summaries.
    #[test]
    fn git_errors_map_to_stable_codes_and_sanitized_summaries() {
        assert_mappings(&[
            (
                GitError::WriteLeaseBusy.into(),
                CommandFailureCode::GitWriteLeaseBusy,
            ),
            (
                GitError::Unavailable.into(),
                CommandFailureCode::GitUnavailable,
            ),
            (
                GitError::NotRepository.into(),
                CommandFailureCode::GitNotRepository,
            ),
            (
                GitError::InvalidPath(SECRET_PATH.into()).into(),
                CommandFailureCode::GitInvalidPath,
            ),
            (
                GitError::EmptyCommitMessage.into(),
                CommandFailureCode::GitEmptyCommitMessage,
            ),
            (
                GitError::IndexLocked.into(),
                CommandFailureCode::GitIndexLocked,
            ),
            (
                GitError::CommandFailed(SECRET_PATH.into()).into(),
                CommandFailureCode::GitCommandFailed,
            ),
        ]);
    }

    /// Verifies terminal errors map to their stable codes with sanitized summaries.
    #[test]
    fn terminal_errors_map_to_stable_codes_and_sanitized_summaries() {
        assert_mappings(&[
            (
                TerminalError::NotFound.into(),
                CommandFailureCode::TerminalNotFound,
            ),
            (
                TerminalError::NotRunning.into(),
                CommandFailureCode::TerminalNotRunning,
            ),
            (
                TerminalError::WorkspaceLimitReached.into(),
                CommandFailureCode::TerminalWorkspaceLimitReached,
            ),
            (
                TerminalError::GlobalLimitReached.into(),
                CommandFailureCode::TerminalGlobalLimitReached,
            ),
            (
                TerminalError::WriteTooLarge.into(),
                CommandFailureCode::TerminalWriteTooLarge,
            ),
            (
                TerminalError::InvalidSize.into(),
                CommandFailureCode::TerminalInvalidSize,
            ),
            (
                TerminalError::InvalidShell(SECRET_PATH.into()).into(),
                CommandFailureCode::TerminalInvalidShell,
            ),
            (
                TerminalError::SpawnFailed(SECRET_PATH.into()).into(),
                CommandFailureCode::TerminalSpawnFailed,
            ),
        ]);
    }

    /// Verifies turn attachment errors map to their stable codes with sanitized summaries.
    #[test]
    fn attachment_errors_map_to_stable_codes_and_sanitized_summaries() {
        assert_mappings(&[
            (
                AttachmentError::CountLimitExceeded.into(),
                CommandFailureCode::AttachmentCountLimitExceeded,
            ),
            (
                AttachmentError::SizeLimitExceeded.into(),
                CommandFailureCode::AttachmentSizeLimitExceeded,
            ),
            (
                AttachmentError::NotFound.into(),
                CommandFailureCode::AttachmentNotFound,
            ),
            (
                AttachmentError::Cancelled.into(),
                CommandFailureCode::AttachmentCancelled,
            ),
            (
                AttachmentError::Invalid(SECRET_PATH.into()).into(),
                CommandFailureCode::AttachmentInvalid,
            ),
        ]);
    }

    /// Verifies history storage and low-level I/O or database errors map to their stable codes.
    #[test]
    fn storage_errors_map_to_stable_codes_and_sanitized_summaries() {
        assert_mappings(&[
            (
                StorageError::QuotaExceeded.into(),
                CommandFailureCode::StorageQuotaExceeded,
            ),
            (
                StorageError::InvalidHistoryCursor.into(),
                CommandFailureCode::InvalidHistoryCursor,
            ),
            (
                StorageError::DatabaseInUse.into(),
                CommandFailureCode::DatabaseInUse,
            ),
            (
                StorageError::UnsupportedDatabaseVersion.into(),
                CommandFailureCode::UnsupportedDataVersion,
            ),
            (
                RuntimeError::from(io::Error::new(io::ErrorKind::PermissionDenied, SECRET_PATH)),
                CommandFailureCode::IoError,
            ),
            (
                RuntimeError::from(rusqlite::Error::InvalidQuery),
                CommandFailureCode::DatabaseError,
            ),
        ]);
    }

    /// Verifies runtime core provider, instance, thread, and turn errors map to their stable codes.
    #[test]
    fn runtime_core_provider_and_turn_errors_map_to_stable_codes_and_sanitized_summaries() {
        assert_mappings(&[
            (
                RuntimeCoreError::UnknownProvider(SECRET_PATH.into()).into(),
                CommandFailureCode::UnknownProvider,
            ),
            (
                RuntimeCoreError::ProviderInstanceNotFound(SECRET_PATH.into()).into(),
                CommandFailureCode::ProviderInstanceNotFound,
            ),
            (
                RuntimeCoreError::ProviderInstanceDeleted(SECRET_PATH.into()).into(),
                CommandFailureCode::ProviderInstanceDeleted,
            ),
            (
                RuntimeCoreError::ProviderInstanceDisabled(SECRET_PATH.into()).into(),
                CommandFailureCode::ProviderInstanceDisabled,
            ),
            (
                RuntimeCoreError::ThreadNotFound.into(),
                CommandFailureCode::ThreadNotFound,
            ),
            (
                RuntimeCoreError::TurnInProgress.into(),
                CommandFailureCode::TurnInProgress,
            ),
            (
                RuntimeCoreError::TurnNotActive.into(),
                CommandFailureCode::TurnNotActive,
            ),
            (
                RuntimeCoreError::TurnNotFound.into(),
                CommandFailureCode::TurnNotFound,
            ),
            (
                RuntimeCoreError::TurnItemNotFound.into(),
                CommandFailureCode::TurnItemNotFound,
            ),
            (
                RuntimeCoreError::RequestClosed.into(),
                CommandFailureCode::RequestClosed,
            ),
            (
                RuntimeCoreError::InvalidReply.into(),
                CommandFailureCode::InvalidReply,
            ),
            (
                RuntimeCoreError::EmptyMessage.into(),
                CommandFailureCode::EmptyMessage,
            ),
            (
                RuntimeCoreError::EmptyThreadTitle.into(),
                CommandFailureCode::EmptyThreadTitle,
            ),
            (
                RuntimeCoreError::ThreadTitleTooLong.into(),
                CommandFailureCode::ThreadTitleTooLong,
            ),
            (
                RuntimeCoreError::ArchivedThreadCannotPin.into(),
                CommandFailureCode::ArchivedThreadCannotPin,
            ),
            (
                RuntimeCoreError::ActiveTurnCannotArchive.into(),
                CommandFailureCode::ActiveTurnCannotArchive,
            ),
        ]);
    }

    /// Verifies runtime core workspace, session, and lifecycle errors map to their stable codes.
    #[test]
    fn runtime_core_workspace_and_lifecycle_errors_map_to_stable_codes_and_sanitized_summaries() {
        assert_mappings(&[
            (
                RuntimeCoreError::ArchivedThreadReadOnly.into(),
                CommandFailureCode::ArchivedThreadReadOnly,
            ),
            (
                RuntimeCoreError::CommandConflict.into(),
                CommandFailureCode::CommandConflict,
            ),
            (
                RuntimeCoreError::WorkspaceNotFound.into(),
                CommandFailureCode::WorkspaceNotFound,
            ),
            (
                RuntimeCoreError::WorkspaceHasThreads.into(),
                CommandFailureCode::WorkspaceHasThreads,
            ),
            (
                RuntimeCoreError::WorkspaceLimitReached.into(),
                CommandFailureCode::WorkspaceLimitReached,
            ),
            (
                RuntimeCoreError::InvalidServerUrl.into(),
                CommandFailureCode::InvalidServerUrl,
            ),
            (
                RuntimeCoreError::InvalidPath.into(),
                CommandFailureCode::InvalidPath,
            ),
            (
                RuntimeCoreError::UnexpectedSession.into(),
                CommandFailureCode::UnexpectedSession,
            ),
            (
                RuntimeCoreError::ConnectionUnavailable.into(),
                CommandFailureCode::ConnectionUnavailable,
            ),
            (
                RuntimeCoreError::ShuttingDown.into(),
                CommandFailureCode::ShuttingDown,
            ),
        ]);
    }

    /// Verifies diagnostic bundle errors map to their stable codes with sanitized summaries.
    #[test]
    fn diagnostic_bundle_errors_map_to_stable_codes_and_sanitized_summaries() {
        let diag_io = DiagnosticBundleError::Io(io::Error::other(SECRET_PATH));
        assert_eq!(diag_io.code(), CommandFailureCode::DiagnosticBundleFailed);
        assert!(!diag_io.summary().is_empty());
        assert!(!diag_io.summary().contains(SECRET_PATH));
        assert_eq!(
            DiagnosticBundleError::BudgetTooSmall.code(),
            CommandFailureCode::DiagnosticBundleBudgetTooSmall
        );
    }
}
