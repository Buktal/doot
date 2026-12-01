//! OpenCode 2.x work package replay: approvals, questions, interrupt, restart resume, and crash recovery.

use std::{path::Path, sync::Arc};

use pamu_adapter_opencode::OpenCodeAdapter;
use pamu_runtime_testing::{crash_scenarios, protocol_round_trip};

/// Verifies full protocol round trip against the OpenCode 2.x fixture server.
#[tokio::test]
async fn opencode_v2_round_trips_http_and_sse_protocol() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/opencode-v2.js");
    protocol_round_trip(Arc::new(OpenCodeAdapter::default()), &fixture).await;
}

/// Verifies process death mid-turn and during approval fails cleanly and resumes after restart.
#[tokio::test]
async fn opencode_v2_recovers_from_crash_scenarios() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/opencode-v2.js");
    crash_scenarios(Arc::new(OpenCodeAdapter::default()), &fixture).await;
}
