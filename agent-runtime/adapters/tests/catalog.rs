// catalog 验收：内置清单完整且 ID 唯一；新增 ACP 声明按独立 Provider ID 列出、探测、启动并恢复。
use std::{path::Path, path::PathBuf, sync::Arc};

use doot_adapter_acp::{AcpAdapter, AcpAgentDef};
use doot_adapters::{ACP_AGENTS, builtin_adapters};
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
    // 新声明经同一 catalog 装配路径提供：探测、双段交互、中断与重启恢复都以独立 ID 完成。
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("acp/tests/fixtures/acp.js");
    protocol_round_trip(Arc::new(AcpAdapter::new(&EXTRA)), &fixture).await;
}
