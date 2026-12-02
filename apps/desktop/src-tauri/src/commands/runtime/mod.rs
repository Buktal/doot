//! Core runtime Tauri IPC command fragments split by domain (`providers`, `workspaces`,
//! `threads`, `turns`, `attachments`) plus shared stream subscription registry re-exports.

pub mod attachments;
pub mod providers;
mod subscriptions;
pub mod threads;
pub mod turns;
pub mod workspaces;

#[cfg(test)]
mod tests;

pub use subscriptions::IpcSubscriptions;
pub(crate) use subscriptions::{subscription_conflict, subscription_state_unavailable};
