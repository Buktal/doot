// ACP work package replay: permission approval, cancellation, and native session resume, including process death scenarios.
use std::{path::Path, sync::Arc};

use doot_adapter_acp::{AcpAdapter, AcpAgentDef};
use doot_runtime_testing::{crash_scenarios, protocol_round_trip};

// The peer is a node script fixture and depends on system Node.
#[tokio::test]
async fn acp_round_trips_permissions_cancellation_and_resume() {
    static FIXTURE: AcpAgentDef = AcpAgentDef {
        id: "acp-fixture",
        name: "ACP Fixture",
        bin: "node",
        args: &[],
    };
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    protocol_round_trip(Arc::new(AcpAdapter::new(&FIXTURE)), &peer).await;
    crash_scenarios(Arc::new(AcpAdapter::new(&FIXTURE)), &peer).await;
}
