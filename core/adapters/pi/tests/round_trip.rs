// Pi 工作包回放：RPC 协议、审批扩展与原生会话文件恢复，含进程死亡场景。
use std::{path::Path, sync::Arc};

use doot_adapter_pi::PiAdapter;
use doot_runtime_testing::{crash_scenarios, protocol_round_trip};

// peer 为 node 脚本 fixture，依赖系统 Node。
#[tokio::test]
async fn pi_round_trips_rpc_and_resumes_the_session_file() {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let fixture = crate_root.join("tests/fixtures/pi.js");
    protocol_round_trip(Arc::new(PiAdapter), &fixture).await;
    crash_scenarios(Arc::new(PiAdapter), &fixture).await;
}
