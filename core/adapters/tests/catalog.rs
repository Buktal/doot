// catalog 验收：内置清单完整且 ID 唯一；新增 ACP 声明并入装配集后按独立 Provider ID 列出、探测、启动并恢复。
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
    // ID 全局唯一：Runtime 以 Provider ID 建索引，重复会让后注册者不可达。
    ids.dedup();
    assert_eq!(ids.len(), expected);
    for id in ["claude", "codex", "opencode", "pi"] {
        assert!(ids.contains(&id), "missing native provider {id}");
    }
}

// peer 为 node 脚本 fixture（acp 工作包共用），依赖系统 Node。
#[tokio::test]
async fn new_acp_declaration_serves_an_independent_provider_id() {
    static EXTRA: AcpAgentDef = AcpAgentDef {
        id: "acp-extra",
        name: "Extra ACP Agent",
        bin: "node",
        args: &[],
    };
    let extra: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::new(&EXTRA));

    // 新声明并入 catalog 装配集：Runtime 列出它且不与内置 Provider 冲突。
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

    // 探测、双段交互、中断与重启恢复以该声明的独立 Provider ID 完成。
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("acp/tests/fixtures/acp.js");
    protocol_round_trip(extra, &fixture).await;
}
