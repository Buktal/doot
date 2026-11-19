// Claude work package replay: bidirectional round trip through the SDK bridge with restart recovery; the real-CLI case is ignored by default.
use std::{path::Path, sync::Arc, time::Duration};

use doot_adapter_claude::ClaudeAdapter;
use doot_provider_api::{ProviderAdapter, TurnStatus};
use doot_runtime_testing::{new_thread, protocol_round_trip, send_complete};
use uuid::Uuid;

// Depends on system Node and the built SDK bridge (bun run build:claude).
#[tokio::test]
async fn claude_round_trips_sdk_bridge_and_resumes_the_session() {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let bridge = dunce::canonicalize(crate_root.join("bridge/dist/claude-bridge.mjs")).unwrap();
    protocol_round_trip(
        Arc::new(ClaudeAdapter::new(bridge)),
        &crate_root.join("tests/fixtures/claude-cli.js"),
    )
    .await;
}

#[tokio::test]
#[ignore = "uses the existing Claude Code installation and its model access"]
async fn claude_streams_and_restores_the_native_session() {
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let bridge = Path::new(env!("CARGO_MANIFEST_DIR")).join("bridge/dist/claude-bridge.mjs");
    let claude: Arc<dyn ProviderAdapter> = Arc::new(ClaudeAdapter::new(bridge));
    let runtime = doot_agent_runtime::AgentRuntime::open(&database, [claude.clone()]).unwrap();
    let thread = new_thread(&runtime, folder.path(), "claude").await;
    let limit = Duration::from_secs(90);
    let first = send_complete(
        &runtime,
        thread,
        Uuid::new_v4(),
        "Remember the test marker DOOT-4N7K. Return only that marker, using no tools.",
        limit,
    )
    .await;
    assert_eq!(first.status, TurnStatus::Completed, "{:?}", first.error);
    assert!(first.response.contains("DOOT-4N7K"));
    let binding = runtime
        .snapshot(thread)
        .await
        .unwrap()
        .thread
        .native_session;
    assert!(binding.is_some());
    runtime.shutdown().await;
    drop(runtime);

    let reopened = doot_agent_runtime::AgentRuntime::open(&database, [claude]).unwrap();
    let second = send_complete(
        &reopened,
        thread,
        Uuid::new_v4(),
        "Return the marker from our previous exchange, using no tools.",
        limit,
    )
    .await;
    assert_eq!(second.status, TurnStatus::Completed, "{:?}", second.error);
    assert!(second.response.contains("DOOT-4N7K"));
    assert_eq!(
        reopened
            .snapshot(thread)
            .await
            .unwrap()
            .thread
            .native_session,
        binding
    );
    reopened.shutdown().await;
}
