// ACP work package replay: permission approval, cancellation, structured events, and native session resume, including process death scenarios.
use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};

use doot_adapter_acp::{AcpAdapter, AcpAgentDef};
use doot_agent_runtime::{
    AgentRuntime,
    model::{CreateThread, TurnItem},
};
use doot_provider_api::{
    FailureCategory, PlanStepStatus, ProviderAdapter, ProviderSettings, ToolCallStatus, ToolKind,
    TurnStatus,
};
use doot_runtime_testing::{crash_scenarios, protocol_round_trip, send_complete};
use uuid::Uuid;

// The peer is a node script fixture and depends on system Node.
#[tokio::test]
async fn acp_round_trips_permissions_cancellation_and_resume() {
    static FIXTURE: AcpAgentDef = AcpAgentDef::standard("acp-fixture", "ACP Fixture", "node", &[]);
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    protocol_round_trip(Arc::new(AcpAdapter::new(&FIXTURE)), &peer).await;
    crash_scenarios(Arc::new(AcpAdapter::new(&FIXTURE)), &peer).await;
}

/// Verifies ACP structured events: thought chunks closing on transition, tool_call/tool_call_update
/// lifecycles with cumulative output diffing, plan updates, and JSON-RPC error failure classification.
#[tokio::test]
async fn acp_replays_structured_events_plans_and_failures() {
    static FIXTURE: AcpAgentDef = AcpAgentDef::standard("acp-fixture", "ACP Fixture", "node", &[]);
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::new(&FIXTURE));
    let runtime = AgentRuntime::open(&database, [adapter]).unwrap();
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            provider: ProviderSettings {
                provider: "acp-fixture".into(),
                executable_path: Some(peer),
                server_url: None,
            },
        })
        .await
        .unwrap()
        .id;
    let limit = Duration::from_secs(25);

    let turn = send_complete(&runtime, thread, Uuid::new_v4(), "structured", limit).await;
    assert_eq!(turn.status, TurnStatus::Completed, "{:?}", turn.error);
    assert_eq!(turn.response, "ACP structured done.");

    // Reasoning chunks must combine into one completed reasoning item.
    let reasonings: Vec<&str> = turn
        .items
        .iter()
        .filter_map(|item| match item {
            TurnItem::Reasoning {
                text, completed_at, ..
            } => {
                assert!(completed_at.is_some());
                Some(text.as_str())
            }
            _ => None,
        })
        .collect();
    assert_eq!(reasonings, vec!["Planning ACP steps."]);

    let mut tools = HashMap::new();
    for item in &turn.items {
        if let TurnItem::ToolCall {
            call_id,
            tool_kind,
            status,
            command,
            output,
            result,
            exit_code,
            error,
            ..
        } = item
        {
            assert!(
                tools
                    .insert(
                        call_id.clone(),
                        (
                            *tool_kind,
                            *status,
                            command.clone(),
                            output.clone(),
                            result.clone(),
                            *exit_code,
                            error.clone(),
                        )
                    )
                    .is_none(),
                "Duplicate tool call item for {call_id}"
            );
        }
    }

    assert_eq!(tools["acp-cmd-ok"].0, ToolKind::Command);
    assert_eq!(tools["acp-cmd-ok"].1, ToolCallStatus::Completed);
    assert_eq!(tools["acp-cmd-ok"].2.as_deref(), Some("bun test"));
    assert_eq!(tools["acp-cmd-ok"].3.as_deref(), Some("line 1\nline 2\n"));
    assert_eq!(tools["acp-cmd-ok"].5, Some(0));

    assert_eq!(tools["acp-cmd-fail"].0, ToolKind::Command);
    assert_eq!(tools["acp-cmd-fail"].1, ToolCallStatus::Failed);
    assert_eq!(tools["acp-cmd-fail"].5, Some(1));
    assert_eq!(tools["acp-cmd-fail"].6.as_deref(), Some("boom"));

    assert_eq!(tools["acp-read-1"].0, ToolKind::FileRead);
    assert_eq!(tools["acp-read-1"].4.as_deref(), Some("[workspace]"));

    assert_eq!(tools["acp-edit-1"].0, ToolKind::FileChange);
    assert!(
        tools["acp-edit-1"]
            .4
            .as_deref()
            .unwrap_or("")
            .contains("main.rs")
    );

    assert_eq!(tools["acp-search-1"].0, ToolKind::Search);
    assert_eq!(tools["acp-web-1"].0, ToolKind::Web);
    assert_eq!(tools["acp-web-1"].4.as_deref(), Some("Docs body"));
    assert_eq!(tools["acp-mcp-1"].0, ToolKind::Mcp);

    // Plan update persisted on thread snapshot.
    let snap = runtime.snapshot(thread).await.unwrap();
    let plan = snap
        .plan
        .expect("Expected thread execution plan from ACP plan update");
    assert_eq!(plan.steps.len(), 3);
    assert_eq!(plan.steps[0].content, "Read config");
    assert_eq!(plan.steps[0].status, PlanStepStatus::Completed);
    assert_eq!(plan.steps[1].content, "Run tests");
    assert_eq!(plan.steps[1].status, PlanStepStatus::InProgress);
    assert_eq!(plan.steps[2].content, "Report status");
    assert_eq!(plan.steps[2].status, PlanStepStatus::Pending);

    // JSON-RPC AuthRequired (-32000) maps to Auth / non-retryable.
    let failed = send_complete(&runtime, thread, Uuid::new_v4(), "fail", limit).await;
    assert_eq!(failed.status, TurnStatus::Failed);
    let failure = failed.failure.expect("Expected structured FailureDetail");
    assert_eq!(failure.category, FailureCategory::Auth);
    assert_eq!(failure.code.as_deref(), Some("-32000"));
    assert!(!failure.retryable);
    assert!(failure.summary.contains("Authentication required"));

    runtime.shutdown().await;
}
