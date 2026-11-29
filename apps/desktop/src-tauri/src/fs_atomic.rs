//! Host atomic file replacement delegating to the unified `doot_agent_runtime::fs_atomic` retry policy.

pub use doot_agent_runtime::fs_atomic::rename_with_retry;
