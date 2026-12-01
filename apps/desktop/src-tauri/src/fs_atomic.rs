//! Host atomic file replacement delegating to the unified `pamu_agent_runtime::fs_atomic` retry policy.

pub use pamu_agent_runtime::fs_atomic::rename_with_retry;
