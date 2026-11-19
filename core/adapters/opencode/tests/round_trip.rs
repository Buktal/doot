// OpenCode 工作包回放：两代 HTTP / SSE 协议的审批、取消与恢复。
use std::{path::Path, sync::Arc};

use doot_adapter_opencode::OpenCodeAdapter;
use doot_runtime_testing::protocol_round_trip;

// peer 为 node 脚本 fixture，依赖系统 Node；opencode.js 为两代共用的服务器实现。
#[tokio::test]
async fn opencode_round_trips_both_http_and_sse_protocols() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    for file in ["opencode-v1.js", "opencode-v2.js"] {
        protocol_round_trip(Arc::new(OpenCodeAdapter::default()), &fixtures.join(file)).await;
    }
}
