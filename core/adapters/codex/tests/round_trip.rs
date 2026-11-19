// Codex 工作包回放：app-server 协议的审批、取消与原生会话恢复。
use std::{path::Path, sync::Arc};

use doot_adapter_codex::CodexAdapter;
use doot_runtime_testing::protocol_round_trip;

// peer 为 node 脚本 fixture，依赖系统 Node。
#[tokio::test]
async fn codex_round_trips_native_approvals_cancellation_and_resume() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    protocol_round_trip(Arc::new(CodexAdapter), &peer).await;
}
