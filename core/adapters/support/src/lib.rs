// Shared adapter support: CLI discovery and process supervision (process), session sharing
// helpers (session), turn state machine skeleton (turn), unified tool classification (tools),
// and structured provider failure classification (failure). Serves protocol adapters only;
// the orchestration core must not depend on this crate.
pub mod attachments;
pub mod failure;
pub mod process;
mod process_tree;
pub mod session;
pub mod tools;
pub mod turn;
