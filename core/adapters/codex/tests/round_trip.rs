// Codex work package replay: app-server protocol approvals, cancellation, structured events, and native session resume.
use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};

use doot_adapter_codex::CodexAdapter;
use doot_agent_runtime::{
    AgentRuntime,
    model::{CreateThread, TurnItem},
};
use doot_provider_api::{
    FailureCategory, PlanStepStatus, ProviderAdapter, ProviderSettings, ToolCallStatus, ToolKind,
    TurnStatus,
};
use doot_runtime_testing::{protocol_round_trip, send_complete};
use uuid::Uuid;

// The peer is a node script fixture and depends on system Node.
#[tokio::test]
async fn codex_round_trips_native_approvals_cancellation_and_resume() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    protocol_round_trip(Arc::new(CodexAdapter), &peer).await;
}

/// Verifies Codex structured events: reasoning, streaming command execution (success & non-zero exit),
/// fileChange, mcpToolCall, webSearch, turn/plan/updated, deduplication on turn/completed, and structured failure.
#[tokio::test]
async fn codex_replays_structured_events_plans_and_failures() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(CodexAdapter);
    let runtime = AgentRuntime::open(&database, [adapter]).unwrap();
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            provider: ProviderSettings {
                provider: "codex".into(),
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
    assert_eq!(turn.response, "All Codex items replayed.");

    // Reasoning item must be deduplicated across deltas, item/completed, and turn/completed.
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
    assert_eq!(reasonings, vec!["Checking workspace tests."]);

    let mut tools = HashMap::new();
    for item in &turn.items {
        if let TurnItem::ToolCall {
            call_id,
            tool_kind,
            title,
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
                            title.clone(),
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

    assert_eq!(tools["cmd-ok"].0, ToolKind::Command);
    assert_eq!(tools["cmd-ok"].2, ToolCallStatus::Completed);
    assert_eq!(tools["cmd-ok"].3.as_deref(), Some("cargo test --quiet"));
    assert_eq!(tools["cmd-ok"].4.as_deref(), Some("running 2 tests\nok\n"));
    assert_eq!(tools["cmd-ok"].6, Some(0));

    assert_eq!(tools["cmd-fail"].0, ToolKind::Command);
    assert_eq!(tools["cmd-fail"].2, ToolCallStatus::Failed);
    assert_eq!(tools["cmd-fail"].6, Some(101));
    assert_eq!(
        tools["cmd-fail"].4.as_deref(),
        Some("error: unused variable\n")
    );
    assert!(tools["cmd-fail"].7.is_some());

    assert_eq!(tools["fc-1"].0, ToolKind::FileChange);
    assert_eq!(tools["fc-1"].1, "src/main.rs (+1 files)");
    assert_eq!(tools["fc-1"].2, ToolCallStatus::Completed);
    assert_eq!(
        tools["fc-1"].4.as_deref(),
        Some("Applied patch to 2 files\n")
    );
    assert!(
        tools["fc-1"]
            .5
            .as_deref()
            .unwrap_or("")
            .contains("src/main.rs")
    );

    assert_eq!(tools["mcp-1"].0, ToolKind::Mcp);
    assert_eq!(tools["mcp-1"].1, "linear/list_issues");
    assert_eq!(tools["mcp-1"].2, ToolCallStatus::Completed);
    assert!(
        tools["mcp-1"]
            .5
            .as_deref()
            .unwrap_or("")
            .contains("\"count\": 4")
    );

    assert_eq!(tools["web-1"].0, ToolKind::Web);
    assert_eq!(tools["web-1"].1, "rust tokio select");
    assert_eq!(tools["web-1"].2, ToolCallStatus::Completed);

    // Plan update reflected on thread snapshot.
    let snap = runtime.snapshot(thread).await.unwrap();
    let plan = snap
        .plan
        .expect("Expected thread execution plan from turn/plan/updated");
    assert_eq!(
        plan.explanation.as_deref(),
        Some("Execute build and inspect changes")
    );
    assert_eq!(plan.steps.len(), 3);
    assert_eq!(plan.steps[0].status, PlanStepStatus::Completed);
    assert_eq!(plan.steps[1].status, PlanStepStatus::InProgress);
    assert_eq!(plan.steps[2].status, PlanStepStatus::Pending);

    // Structured failure mapping from codexErrorInfo HTTP 429.
    let failed = send_complete(&runtime, thread, Uuid::new_v4(), "fail", limit).await;
    assert_eq!(failed.status, TurnStatus::Failed);
    let failure = failed.failure.expect("Expected structured FailureDetail");
    assert_eq!(failure.category, FailureCategory::RateLimit);
    assert_eq!(
        failure.code.as_deref(),
        Some("responseTooManyFailedAttempts")
    );
    assert!(failure.retryable);
    assert!(failure.summary.contains("Too many requests"));

    runtime.shutdown().await;
}
