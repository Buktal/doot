// Codex work package replay: app-server protocol approvals, cancellation, and native session resume.
use std::{path::Path, sync::Arc};

use doot_adapter_codex::CodexAdapter;
use doot_runtime_testing::protocol_round_trip;

// The peer is a node script fixture and depends on system Node.
#[tokio::test]
async fn codex_round_trips_native_approvals_cancellation_and_resume() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    protocol_round_trip(Arc::new(CodexAdapter), &peer).await;
}
