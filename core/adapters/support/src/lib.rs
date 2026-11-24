// Shared adapter support: CLI discovery and process supervision (process), session sharing
// helpers (session), and the turn state machine skeleton (turn). Serves protocol adapters
// only; the orchestration core must not depend on this crate.
pub mod process;
mod process_tree;
pub mod session;
pub mod turn;
