/**
 * Temporary legacy error summary and browser-preview sentinel constants awaiting removal
 * in Ticket #80 (C5 structured failure protocol) and Ticket #82 (C1 preview retirement).
 * All shared capacity bounds, thresholds, interruption reasons, and IPC event channel names
 * live directly in Rust-generated `@doot/contracts`.
 */

/** Sentinel reason returned outside the desktop WebView so UI renders a localized message. */
export const BROWSER_PREVIEW_UNAVAILABLE_REASON = "DESKTOP_HOST_REQUIRED";

/** Mirrored from core/src/error.rs::RuntimeError::RequestClosed (temporary until C5). */
export const RUNTIME_ERROR_REQUEST_CLOSED = "交互请求已经关闭或不存在";

/** Mirrored from core/src/error.rs::RuntimeError::TurnNotActive (temporary until C5). */
export const RUNTIME_ERROR_TURN_NOT_ACTIVE = "轮次已经结束或不存在";

/** Mirrored from core/src/error.rs::RuntimeError::ThreadNotFound (temporary until C5). */
export const RUNTIME_ERROR_THREAD_NOT_FOUND = "会话不存在";

/** Mirrored from core/src/error.rs::RuntimeError::WorkspaceHasThreads (temporary until C5). */
export const RUNTIME_ERROR_WORKSPACE_HAS_THREADS =
  "该工作区仍有会话，无法直接移除";

/** Mirrored from core/src/error.rs::RuntimeError::StorageQuotaExceeded summary (temporary until C5). */
export const RUNTIME_ERROR_STORAGE_QUOTA_EXCEEDED = "本地历史存储已达上限";

/** Mirrored from core/src/error.rs::RuntimeError::InvalidWorkspaceReference summary (temporary until C5). */
export const RUNTIME_ERROR_INVALID_WORKSPACE_REFERENCE = "工作区引用无效";

/** Mirrored from core/src/error.rs::TERMINAL_NOT_FOUND_ERROR_CODE (temporary until C5). */
export const TERMINAL_NOT_FOUND_ERROR_CODE = "[DOOT_TERMINAL_NOT_FOUND]";

/** Mirrored from core/src/error.rs::TERMINAL_WORKSPACE_LIMIT_ERROR_CODE (temporary until C5). */
export const TERMINAL_WORKSPACE_LIMIT_ERROR_CODE =
  "[DOOT_TERMINAL_WORKSPACE_LIMIT]";

/** Mirrored from core/src/error.rs::TERMINAL_GLOBAL_LIMIT_ERROR_CODE (temporary until C5). */
export const TERMINAL_GLOBAL_LIMIT_ERROR_CODE = "[DOOT_TERMINAL_GLOBAL_LIMIT]";

/** Mirrored from core/src/error.rs::TERMINAL_WRITE_TOO_LARGE_ERROR_CODE (temporary until C5). */
export const TERMINAL_WRITE_TOO_LARGE_ERROR_CODE =
  "[DOOT_TERMINAL_WRITE_TOO_LARGE]";

/** Mirrored from core/src/error.rs::WORKSPACE_FILE_TOO_LARGE_ERROR_CODE (temporary until C5). */
export const WORKSPACE_FILE_TOO_LARGE_ERROR_CODE =
  "[DOOT_WORKSPACE_FILE_TOO_LARGE]";

/** Mirrored from core/src/error.rs::WORKSPACE_ENTRY_NOT_FOUND_ERROR_CODE (temporary until C5). */
export const WORKSPACE_ENTRY_NOT_FOUND_ERROR_CODE =
  "[DOOT_WORKSPACE_ENTRY_NOT_FOUND]";

/** Mirrored from core/src/error.rs::WORKSPACE_PATH_NOT_FILE_ERROR_CODE (temporary until C5). */
export const WORKSPACE_PATH_NOT_FILE_ERROR_CODE =
  "[DOOT_WORKSPACE_PATH_NOT_FILE]";
