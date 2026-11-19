// OpenCode work package replay: approvals, cancellation, and resume across both HTTP / SSE protocol generations.
use std::{path::Path, sync::Arc};

use doot_adapter_opencode::OpenCodeAdapter;
use doot_runtime_testing::protocol_round_trip;

// The peer is a node script fixture and depends on system Node; opencode.js is the server implementation shared by both generations.
#[tokio::test]
async fn opencode_round_trips_both_http_and_sse_protocols() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    for file in ["opencode-v1.js", "opencode-v2.js"] {
        protocol_round_trip(Arc::new(OpenCodeAdapter::default()), &fixtures.join(file)).await;
    }
}
