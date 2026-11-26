// ACP work package replay: permission approval, cancellation, structured events, and native session resume, including process death scenarios.
use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};

use doot_adapter_acp::{AcpAdapter, AcpAgentDef};
use doot_agent_runtime::{
    AgentRuntime,
    model::{CreateThread, InteractionReply, ThreadChange, TurnItem},
};
use doot_provider_api::{
    FailureCategory, PermissionMode, PlanStepStatus, ProviderAdapter, ProviderSettings,
    ToolCallStatus, ToolKind, TurnStatus,
};
use doot_runtime_testing::{crash_scenarios, protocol_round_trip, send_complete};
use tokio::time::timeout;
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
            permission_mode: None,
            model_id: None,
            reasoning_effort: None,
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

/// Verifies Antigravity ACP client-side permission gate across all 4 permission modes:
/// `read_only` switches to advertised `plan` mode, auto-allows `read`, and hard-rejects `edit`/`execute`;
/// `auto_edit` auto-allows in-workspace `edit` while prompting out-of-workspace `edit` and `execute`;
/// `full_access` auto-allows writes and `execute`.
#[tokio::test]
async fn acp_enforces_client_permission_gate_and_workspace_realpath_boundary() {
    static FIXTURE: AcpAgentDef = AcpAgentDef::standard("acp-fixture", "ACP Fixture", "node", &[]);
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let workspace = folder.path().join("repo");
    std::fs::create_dir_all(&workspace).unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::new(&FIXTURE));
    let runtime = AgentRuntime::open(&database, [adapter]).unwrap();
    let limit = Duration::from_secs(25);

    // 1. ReadOnly: switches session mode to `plan`, auto-allows `read`, hard-rejects `edit` and `execute`.
    let ro_thread = runtime
        .create_thread(CreateThread {
            workspace: workspace.clone(),
            provider: ProviderSettings {
                provider: "acp-fixture".into(),
                executable_path: Some(peer.clone()),
                server_url: None,
            },
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap()
        .id;
    let ro_read = send_complete(&runtime, ro_thread, Uuid::new_v4(), "perm-read", limit).await;
    let ro_read_json: serde_json::Value = serde_json::from_str(&ro_read.response).unwrap();
    assert_eq!(ro_read_json["mode"], "plan");
    assert_eq!(ro_read_json["outcome"]["optionId"], "allow_once");

    let ro_edit = send_complete(&runtime, ro_thread, Uuid::new_v4(), "perm-edit-in", limit).await;
    let ro_edit_json: serde_json::Value = serde_json::from_str(&ro_edit.response).unwrap();
    assert_eq!(ro_edit_json["outcome"]["optionId"], "reject_once");

    let ro_exec = send_complete(&runtime, ro_thread, Uuid::new_v4(), "perm-exec", limit).await;
    let ro_exec_json: serde_json::Value = serde_json::from_str(&ro_exec.response).unwrap();
    assert_eq!(ro_exec_json["outcome"]["optionId"], "reject_once");

    // 2. AutoEdit: auto-allows in-workspace `edit`, prompts for out-of-workspace `edit` and `execute`.
    let auto_thread = runtime
        .create_thread(CreateThread {
            workspace: workspace.clone(),
            provider: ProviderSettings {
                provider: "acp-fixture".into(),
                executable_path: Some(peer.clone()),
                server_url: None,
            },
            permission_mode: Some(PermissionMode::AutoEdit),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap()
        .id;
    let auto_in = send_complete(&runtime, auto_thread, Uuid::new_v4(), "perm-edit-in", limit).await;
    let auto_in_json: serde_json::Value = serde_json::from_str(&auto_in.response).unwrap();
    assert_eq!(auto_in_json["outcome"]["optionId"], "allow_once");

    // Out-of-workspace edit must open an InteractionOpened prompt for explicit user decision.
    let mut sub = runtime.subscribe(auto_thread).await.unwrap();
    let out_turn = Uuid::new_v4();
    runtime
        .send(auto_thread, out_turn, "perm-edit-out".into())
        .await
        .unwrap();
    let mut prompted_out = false;
    timeout(limit, async {
        loop {
            let ev = sub.events.recv().await.unwrap();
            match ev.change {
                ThreadChange::InteractionOpened { request } if request.turn_id == out_turn => {
                    prompted_out = true;
                    runtime
                        .respond(
                            auto_thread,
                            request.id,
                            InteractionReply::Choose {
                                option_id: "reject_once".into(),
                            },
                        )
                        .await
                        .unwrap();
                }
                ThreadChange::TurnState {
                    turn_id, status, ..
                } if turn_id == out_turn && status.is_terminal() => break,
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert!(prompted_out, "AutoEdit must prompt for out-of-workspace edit");

    // Execute in AutoEdit must also prompt the user.
    let exec_turn = Uuid::new_v4();
    runtime
        .send(auto_thread, exec_turn, "perm-exec".into())
        .await
        .unwrap();
    let mut prompted_exec = false;
    timeout(limit, async {
        loop {
            let ev = sub.events.recv().await.unwrap();
            match ev.change {
                ThreadChange::InteractionOpened { request } if request.turn_id == exec_turn => {
                    prompted_exec = true;
                    runtime
                        .respond(
                            auto_thread,
                            request.id,
                            InteractionReply::Choose {
                                option_id: "allow_once".into(),
                            },
                        )
                        .await
                        .unwrap();
                }
                ThreadChange::TurnState {
                    turn_id, status, ..
                } if turn_id == exec_turn && status.is_terminal() => break,
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert!(prompted_exec, "AutoEdit must prompt for execute tool calls");

    // 3. FullAccess: auto-allows both out-of-workspace edit and execute without prompting.
    let full_thread = runtime
        .create_thread(CreateThread {
            workspace,
            provider: ProviderSettings {
                provider: "acp-fixture".into(),
                executable_path: Some(peer),
                server_url: None,
            },
            permission_mode: Some(PermissionMode::FullAccess),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap()
        .id;
    let full_exec = send_complete(&runtime, full_thread, Uuid::new_v4(), "perm-exec", limit).await;
    let full_exec_json: serde_json::Value = serde_json::from_str(&full_exec.response).unwrap();
    assert_eq!(full_exec_json["outcome"]["optionId"], "allow_once");

    runtime.shutdown().await;
}

/// Verifies Antigravity ACP on-demand catalog discovery (models, thought levels, and
/// `available_commands_update`), `session/set_config_option` model/effort switching, and
/// verbatim `/<cmd> [args]` prompt passthrough.
#[tokio::test]
async fn acp_discovers_catalog_switches_config_options_and_passes_slash_commands_verbatim() {
    static FIXTURE: AcpAgentDef = AcpAgentDef::standard("acp-fixture", "ACP Fixture", "node", &[]);
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let adapter: Arc<dyn ProviderAdapter> = Arc::new(AcpAdapter::new(&FIXTURE));
    let runtime = AgentRuntime::open(&database, [adapter]).unwrap();
    let limit = Duration::from_secs(25);
    let settings = ProviderSettings {
        provider: "acp-fixture".into(),
        executable_path: Some(peer),
        server_url: None,
    };

    // 1. On-demand catalog probe reads models/efforts from `configOptions` + `available_commands_update`.
    let catalog = runtime
        .list_provider_catalog(settings.clone(), folder.path().into(), false)
        .await
        .unwrap();
    assert!(!catalog.stale);
    assert!(catalog.error.is_none());
    let model_ids: Vec<&str> = catalog.models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(model_ids, vec!["gemini-2.5-pro", "gemini-2.5-flash"]);
    assert!(catalog.models[0].supports_vision);
    assert_eq!(catalog.models[0].effort_levels, vec!["low", "medium", "high"]);
    let cmd_names: Vec<&str> = catalog
        .slash_commands
        .iter()
        .map(|c| c.name.as_str())
        .collect();
    assert_eq!(cmd_names, vec!["plan", "review"]);
    assert_eq!(
        catalog.slash_commands[0].argument_hint.as_deref(),
        Some("<goal>")
    );

    // 2. Session applies model + reasoning effort via `session/set_config_option` and passes `/plan` verbatim.
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            provider: settings,
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: Some("gemini-2.5-flash".into()),
            reasoning_effort: Some("high".into()),
        })
        .await
        .unwrap()
        .id;

    let configured = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-config", limit).await;
    assert_eq!(configured.status, TurnStatus::Completed, "{:?}", configured.error);
    let config_json: serde_json::Value = serde_json::from_str(&configured.response).unwrap();
    assert_eq!(config_json["model"], "gemini-2.5-flash");
    assert_eq!(config_json["thought"], "high");

    let slash_turn = send_complete(
        &runtime,
        thread,
        Uuid::new_v4(),
        "/plan refactor auth",
        limit,
    )
    .await;
    assert_eq!(slash_turn.status, TurnStatus::Completed);
    assert_eq!(slash_turn.response, "VERBATIM:/plan refactor auth");

    runtime.shutdown().await;
}
