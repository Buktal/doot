// Built-in adapter assembly crate: catalog centralizes selection and declarations, and the host exchanges a resource path for the adapter set.
pub mod catalog;

pub use catalog::{ACP_AGENTS, builtin_adapters};

/// Forcefully terminates all currently tracked Doot-owned adapter subprocess trees.
pub fn reclaim_managed_processes() -> usize {
    doot_adapter_support::process::reclaim_all_managed_processes()
}
