// Catalog acceptance: the built-in list is complete with unique IDs; a new ACP declaration joins the assembled set and is listed, probed, started, and resumed under its own provider ID.
use std::{path::Path, path::PathBuf, sync::Arc};

use doot_adapter_acp::{AcpAdapter, AcpAgentDef};
use doot_adapters::{ACP_AGENTS, builtin_adapters};
use doot_agent_runtime::AgentRuntime;
use doot_provider_api::ProviderAdapter;
use doot_runtime_testing::protocol_round_trip;

#[test]
fn catalog_lists_native_and_acp_providers_without_id_conflicts() {
    let adapters = builtin_adapters(PathBuf::from("claude-bridge.mjs"));
    let mut ids: Vec<_> = adapters
        .iter()
        .map(|adapter| adapter.description().id)
        .collect();
    ids.sort();
    let expected = 4 + ACP_AGENTS.len();
    assert_eq!(ids.len(), expected);
    // IDs are globally unique: the runtime indexes by provider ID, so duplicates would make later registrations unreachable.
    ids.dedup();
    assert_eq!(ids.len(), expected);
    for id in ["claude", "codex", "opencode", "pi"] {
        assert!(ids.contains(&id), "missing native provider {id}");
    }
}

// The peer is a node script fixture (shared with the acp work package) and depends on system Node.
#[tokio::test]
async fn new_acp_declaration_serves_an_independent_provider_id() {
    static EXTRA: AcpAgentDef = AcpAgentDef {
        id: "acp-extra",
        name: "Extra ACP Agent",
        bin: "node",
        args: &[],
    };
    let extra: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::new(&EXTRA));

    // The new declaration joins the catalog's assembled set: the runtime lists it without conflicting with built-in providers.
    let folder = tempfile::tempdir().unwrap();
    let mut assembled = builtin_adapters(PathBuf::from("claude-bridge.mjs"));
    assembled.push(extra.clone());
    let runtime = AgentRuntime::open(&folder.path().join("runtime.sqlite3"), assembled).unwrap();
    let ids: Vec<_> = runtime
        .providers()
        .iter()
        .map(|description| description.id)
        .collect();
    assert!(ids.contains(&"acp-extra"));
    assert!(ids.contains(&"opencode"));
    drop(runtime);

    // Probing, two-stage interactions, interrupt, and restart recovery complete under the declaration's independent provider ID.
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("acp/tests/fixtures/acp.js");
    protocol_round_trip(extra, &fixture).await;
}
