// Pi work package replay: RPC protocol, approval extension, and native session file resume, including process death scenarios.
use std::{path::Path, sync::Arc};

use pamu_adapter_pi::PiAdapter;
use pamu_runtime_testing::{crash_scenarios, protocol_round_trip};

// The peer is a node script fixture and depends on system Node.
#[tokio::test]
async fn pi_round_trips_rpc_and_resumes_the_session_file() {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let fixture = crate_root.join("tests/fixtures/pi.js");
    protocol_round_trip(Arc::new(PiAdapter), &fixture).await;
    crash_scenarios(Arc::new(PiAdapter), &fixture).await;
}
