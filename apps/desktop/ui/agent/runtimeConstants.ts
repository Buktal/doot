/**
 * Single frontend mirror of Rust runtime capacity bounds, quota thresholds, and error summaries.
 * Mirrors `core/src/error.rs`, `core/src/model.rs`, `core/src/workspace_files/preview.rs`,
 * `core/src/terminal/model.rs`, `core/src/storage/{history,search_query,threads}.rs`,
 * `core/src/runtime/quota.rs`, `core/src/diagnostics_bundle/model.rs`, and `core/src/updater.rs`.
 */

/** Sentinel reason returned outside the desktop WebView so UI renders a localized message. */
export const BROWSER_PREVIEW_UNAVAILABLE_REASON = "DESKTOP_HOST_REQUIRED";

/** Mirrored from core/src/storage/threads.rs::MAX_THREAD_TITLE_CHARS. */
export const MAX_THREAD_TITLE_CHARS = 120;

/** Mirrored from core/src/storage/history.rs::HISTORY_PAGE_MAX_TURNS. */
export const HISTORY_PAGE_MAX_TURNS = 200;

/** Mirrored from core/src/storage/history.rs::HISTORY_PAGE_MAX_BYTES (2 MiB). */
export const HISTORY_PAGE_MAX_BYTES = 2 * 1024 * 1024;

/** Mirrored from core/src/storage/search_query.rs::SEARCH_MAX_QUERY_CHARS. */
export const SEARCH_MAX_QUERY_CHARS = 200;

/** Mirrored from core/src/storage/search_query.rs::SEARCH_FTS_MIN_CHARS. */
export const SEARCH_FTS_MIN_CHARS = 3;

/** Mirrored from core/src/storage/search_query.rs::SEARCH_MAX_RESULTS. */
export const SEARCH_MAX_RESULTS = 50;

/** Mirrored from core/src/storage/search_query.rs::SEARCH_SNIPPET_MAX_CHARS. */
export const SEARCH_SNIPPET_MAX_CHARS = 240;

/** Mirrored from core/src/runtime/quota.rs::DEFAULT_HISTORY_QUOTA_BYTES (1 GiB). */
export const DEFAULT_HISTORY_QUOTA_BYTES = 1_073_741_824;

/** Mirrored from core/src/runtime/quota.rs::DEFAULT_WARNING_THRESHOLD_PERCENT (85%). */
export const DEFAULT_WARNING_THRESHOLD_PERCENT = 85;

/** Mirrored from core/src/error.rs::RuntimeError::RequestClosed. */
export const RUNTIME_ERROR_REQUEST_CLOSED = "交互请求已经关闭或不存在";

/** Mirrored from core/src/error.rs::RuntimeError::TurnNotActive. */
export const RUNTIME_ERROR_TURN_NOT_ACTIVE = "轮次已经结束或不存在";

/** Mirrored from core/src/error.rs::RuntimeError::ThreadNotFound. */
export const RUNTIME_ERROR_THREAD_NOT_FOUND = "会话不存在";

/** Mirrored from core/src/error.rs::RuntimeError::WorkspaceHasThreads. */
export const RUNTIME_ERROR_WORKSPACE_HAS_THREADS =
  "该工作区仍有会话，无法直接移除";

/** Mirrored from core/src/error.rs::RuntimeError::StorageQuotaExceeded summary. */
export const RUNTIME_ERROR_STORAGE_QUOTA_EXCEEDED = "本地历史存储已达上限";

/** Mirrored from core/src/error.rs::RuntimeError::InvalidWorkspaceReference summary. */
export const RUNTIME_ERROR_INVALID_WORKSPACE_REFERENCE = "工作区引用无效";

/** Mirrored from core/src/attachments/mod.rs::MAX_TURN_ATTACHMENTS. */
export const MAX_TURN_ATTACHMENTS = 8;

/** Mirrored from core/src/attachments/mod.rs::MAX_TURN_ATTACHMENTS_TOTAL_BYTES (50 MiB). */
export const MAX_TURN_ATTACHMENTS_TOTAL_BYTES = 50 * 1024 * 1024;

/** Mirrored from core/src/attachments/mod.rs::OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES (15 KiB). */
export const OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES = 15 * 1024;

/** Mirrored from core/src/attachments/mod.rs::MAX_STAGING_CONCURRENCY_PER_SCOPE. */
export const MAX_STAGING_CONCURRENCY_PER_SCOPE = 2;

/** Mirrored from core/src/terminal/model.rs::MAX_TERMINALS_PER_WORKSPACE. */
export const MAX_TERMINALS_PER_WORKSPACE = 4;

/** Mirrored from core/src/terminal/model.rs::MAX_ACTIVE_TERMINALS_GLOBAL. */
export const MAX_ACTIVE_TERMINALS_GLOBAL = 8;

/** Mirrored from core/src/terminal/model.rs::TERMINAL_SCROLLBACK_MAX_LINES. */
export const TERMINAL_SCROLLBACK_MAX_LINES = 10_000;

/** Mirrored from core/src/terminal/model.rs::TERMINAL_SCROLLBACK_MAX_BYTES (4 MiB). */
export const TERMINAL_SCROLLBACK_MAX_BYTES = 4 * 1024 * 1024;

/** Mirrored from core/src/terminal/model.rs::TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES (256 KiB). */
export const TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES = 256 * 1024;

/** Mirrored from core/src/terminal/model.rs::TERMINAL_MAX_WRITE_BYTES (64 KiB). */
export const TERMINAL_MAX_WRITE_BYTES = 64 * 1024;

/** Mirrored from core/src/terminal/model.rs::MAX_TERMINAL_SHELL_CHARS. */
export const MAX_TERMINAL_SHELL_CHARS = 1_024;

/** Mirrored from core/src/terminal/model.rs::TERMINAL_DEFAULT_COLS. */
export const TERMINAL_DEFAULT_COLS = 80;

/** Mirrored from core/src/terminal/model.rs::TERMINAL_DEFAULT_ROWS. */
export const TERMINAL_DEFAULT_ROWS = 24;

/** Mirrored from core/src/terminal/model.rs::TERMINAL_MIN_COLS. */
export const TERMINAL_MIN_COLS = 2;

/** Mirrored from core/src/terminal/model.rs::TERMINAL_MIN_ROWS. */
export const TERMINAL_MIN_ROWS = 1;

/** Mirrored from core/src/error.rs::TERMINAL_NOT_FOUND_ERROR_CODE. */
export const TERMINAL_NOT_FOUND_ERROR_CODE = "[DOOT_TERMINAL_NOT_FOUND]";

/** Mirrored from core/src/error.rs::TERMINAL_WORKSPACE_LIMIT_ERROR_CODE. */
export const TERMINAL_WORKSPACE_LIMIT_ERROR_CODE =
  "[DOOT_TERMINAL_WORKSPACE_LIMIT]";

/** Mirrored from core/src/error.rs::TERMINAL_GLOBAL_LIMIT_ERROR_CODE. */
export const TERMINAL_GLOBAL_LIMIT_ERROR_CODE = "[DOOT_TERMINAL_GLOBAL_LIMIT]";

/** Mirrored from core/src/error.rs::TERMINAL_WRITE_TOO_LARGE_ERROR_CODE. */
export const TERMINAL_WRITE_TOO_LARGE_ERROR_CODE =
  "[DOOT_TERMINAL_WRITE_TOO_LARGE]";

/** Mirrored from core/src/diagnostics_bundle/model.rs::DIAGNOSTIC_BUNDLE_MAX_BYTES (10 MiB). */
export const DIAGNOSTIC_BUNDLE_MAX_BYTES = 10 * 1024 * 1024;

/** Mirrored from core/src/diagnostics_bundle/model.rs::DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES (32 KiB). */
export const DIAGNOSTIC_BUNDLE_PREVIEW_MAX_EXCERPT_BYTES = 32 * 1024;

/** Mirrored from core/src/updater.rs::UPDATER_STATE_EVENT. */
export const UPDATER_STATE_EVENT = "doot://updater-state";

/** Mirrored from core/src/updater.rs::AUTO_UPDATE_STARTUP_DELAY_MS (15 seconds). */
export const AUTO_UPDATE_STARTUP_DELAY_MS = 15_000;

/** Mirrored from core/src/updater.rs::DEFAULT_RELEASES_PAGE_URL. */
export const DEFAULT_RELEASES_PAGE_URL =
  "https://github.com/Buktal/Doot/releases/latest";

/** Mirrored from core/src/workspace_files/preview.rs::WORKSPACE_PREVIEW_MAX_BYTES (8 MiB). */
export const WORKSPACE_PREVIEW_MAX_BYTES = 8 * 1024 * 1024;

/** Mirrored from core/src/workspace_files/preview.rs::WORKSPACE_EDIT_MAX_BYTES (2 MiB). */
export const WORKSPACE_EDIT_MAX_BYTES = 2 * 1024 * 1024;

/** Mirrored from core/src/error.rs::WORKSPACE_FILE_TOO_LARGE_ERROR_CODE. */
export const WORKSPACE_FILE_TOO_LARGE_ERROR_CODE =
  "[DOOT_WORKSPACE_FILE_TOO_LARGE]";

/** Mirrored from core/src/error.rs::WORKSPACE_ENTRY_NOT_FOUND_ERROR_CODE. */
export const WORKSPACE_ENTRY_NOT_FOUND_ERROR_CODE =
  "[DOOT_WORKSPACE_ENTRY_NOT_FOUND]";

/** Mirrored from core/src/error.rs::WORKSPACE_PATH_NOT_FILE_ERROR_CODE. */
export const WORKSPACE_PATH_NOT_FILE_ERROR_CODE =
  "[DOOT_WORKSPACE_PATH_NOT_FILE]";

/** Mirrored from core/src/model.rs::MAX_UNSAVED_EXIT_BUFFERS. */
export const MAX_UNSAVED_EXIT_BUFFERS = 128;
