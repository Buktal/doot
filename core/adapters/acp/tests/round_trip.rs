// ACP 工作包回放：权限审批、取消与原生会话恢复，含进程死亡场景。
use std::{path::Path, sync::Arc};

use doot_adapter_acp::{AcpAdapter, AcpAgentDef};
use doot_runtime_testing::{crash_scenarios, protocol_round_trip};

// peer 为 node 脚本 fixture，依赖系统 Node。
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
