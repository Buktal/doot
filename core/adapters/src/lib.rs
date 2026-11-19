// Built-in adapter assembly crate: catalog centralizes selection and declarations, and the host exchanges a resource path for the adapter set.
pub mod catalog;

pub use catalog::{ACP_AGENTS, builtin_adapters};
