//! Host-independent Rust agent runtime crate owning workspace registration, thread orchestration,
//! live turn streaming, SQLite persistence, FTS5 search, storage quota gating, and thread export.

mod attachments;
pub mod diagnostics;
mod error;
mod export;
pub mod model;
mod runtime;
mod storage;
mod time;
mod turn;
mod workspace;
mod workspace_files;

pub use attachments::{
    MAX_STAGING_CONCURRENCY_PER_SCOPE, MAX_TURN_ATTACHMENTS, MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
    OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES, STAGED_FILE_TTL, STAGED_PART_TTL,
};
pub use error::RuntimeError;
pub use runtime::{
    AgentRuntime, DEFAULT_HISTORY_QUOTA_BYTES, DEFAULT_WARNING_THRESHOLD_PERCENT,
    HISTORY_QUOTA_ENV_VAR, INTERRUPT_DEADLINE, RUNTIME_SHUTDOWN_DEADLINE, RuntimeOptions,
    SUBSCRIPTION_BUFFER_CAPACITY, ShutdownOutcome, StorageQuotaConfig, ThreadSubscription,
};
pub use workspace_files::{
    WORKSPACE_INDEX_MAX_CACHED_WORKSPACES, WORKSPACE_INDEX_MAX_ENTRIES, WORKSPACE_INDEX_TTL,
    WORKSPACE_SEARCH_DEFAULT_LIMIT, WORKSPACE_SEARCH_MAX_LIMIT,
};
pub use storage::{
    HISTORY_PAGE_MAX_BYTES, HISTORY_PAGE_MAX_TURNS, HistoryPagePolicy,
    INTERRUPTED_BY_EXIT_REASON, INTERRUPTED_BY_RESTART_REASON,
    INTERRUPTED_UNSTARTED_BY_EXIT_REASON, INTERRUPTED_UNSTARTED_BY_RESTART_REASON,
    MAX_THREAD_TITLE_CHARS, SEARCH_CANDIDATE_LIMIT, SEARCH_FTS_MIN_CHARS, SEARCH_MAX_QUERY_CHARS,
    SEARCH_MAX_RESULTS, SEARCH_SHORT_SCAN_LIMIT, SEARCH_SNIPPET_MAX_CHARS, SearchPolicy,
};
pub use turn::{
    MAX_STRUCTURED_ITEM_BYTES, MAX_TOOL_OUTPUT_BYTES,
    SNAPSHOT_PREVIEW_BYTES_LIMIT as MAX_SNAPSHOT_PREVIEW_BYTES, STREAM_BATCH_INTERVAL,
    STREAM_CHECKPOINT_INTERVAL, StreamingConfig,
};
