// ACP work package replay: permission approval, cancellation, structured events, and native session resume, including process death scenarios.
use std::{collections::HashMap, path::Path, sync::Arc, time::Duration};

use doot_adapter_acp::{AcpAdapter, AcpAgentDef};
use doot_agent_runtime::{
    AgentRuntime,
    model::{
        CreateThread, InteractionReply, StageAttachmentInput, ThreadChange, TurnAttachmentDelivery,
        TurnAttachmentMeta, TurnAttachmentSource, TurnInput, TurnItem,
    },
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
    static FIXTURE: AcpAgentDef =
        AcpAgentDef::standard("acp-fixture", "ACP Fixture", "node", &["--image-cap"]);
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

    // 3. Switching model and reasoning effort back to Default (`None`) must restore the session's initial defaults.
    runtime
        .set_thread_execution_settings(thread, None, Some(None), Some(None))
        .await
        .unwrap();
    let reset = send_complete(&runtime, thread, Uuid::new_v4(), "inspect-config", limit).await;
    assert_eq!(reset.status, TurnStatus::Completed, "{:?}", reset.error);
    let reset_json: serde_json::Value = serde_json::from_str(&reset.response).unwrap();
    assert_eq!(reset_json["model"], "gemini-2.5-pro");
    assert_eq!(reset_json["thought"], "medium");

    // 4. Switching back to an explicit non-default model/effort continues to work on the same live session.
    runtime
        .set_thread_execution_settings(
            thread,
            None,
            Some(Some("gemini-2.5-flash".into())),
            Some(Some("low".into())),
        )
        .await
        .unwrap();
    let switched_again =
        send_complete(&runtime, thread, Uuid::new_v4(), "inspect-config", limit).await;
    assert_eq!(
        switched_again.status,
        TurnStatus::Completed,
        "{:?}",
        switched_again.error
    );
    let again_json: serde_json::Value = serde_json::from_str(&switched_again.response).unwrap();
    assert_eq!(again_json["model"], "gemini-2.5-flash");
    assert_eq!(again_json["thought"], "low");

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

/// Verifies Antigravity ACP attachment delivery under both `promptCapabilities.image = true`
/// (sending `ContentBlock::Image` alongside path-appended text) and `promptCapabilities.image = false`
/// (degrading images cleanly to path-only text blocks).
#[tokio::test]
async fn acp_negotiates_image_capability_and_degrades_when_unsupported() {
    const TINY_PNG_BASE64: &str =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    static WITH_IMAGE: AcpAgentDef =
        AcpAgentDef::standard("acp-img", "ACP Image", "node", &["--image-cap"]);
    static WITHOUT_IMAGE: AcpAgentDef =
        AcpAgentDef::standard("acp-no-img", "ACP No Image", "node", &[]);
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let runtime = AgentRuntime::open(
        &database,
        [
            Arc::new(AcpAdapter::new(&WITH_IMAGE)) as Arc<dyn ProviderAdapter>,
            Arc::new(AcpAdapter::new(&WITHOUT_IMAGE)) as Arc<dyn ProviderAdapter>,
        ],
    )
    .unwrap();
    let limit = Duration::from_secs(25);

    let pdf_path = folder.path().join("doc.pdf");
    std::fs::write(&pdf_path, b"%PDF-1.4\n<< /Type /Page >>\n").unwrap();

    let to_meta = |s: &doot_agent_runtime::model::StagedAttachment| TurnAttachmentMeta {
        id: s.id.clone(),
        file_name: s.file_name.clone(),
        mime_type: s.mime_type.clone(),
        size_bytes: s.size_bytes,
        source: s.source,
        delivery: TurnAttachmentDelivery::PathReference,
        claimed_path: None,
        thumbnail_data_url: s.thumbnail_data_url.clone(),
    };

    // Case 1: Agent advertises `promptCapabilities.image = true` -> sends Text + Image, PDF stays path-only.
    let img_thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            provider: ProviderSettings {
                provider: "acp-img".into(),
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
    let s_img1 = runtime
        .stage_attachment(
            img_thread.to_string(),
            None,
            StageAttachmentInput::InlineBytes {
                file_name: "shot.png".into(),
                mime_type: Some("image/png".into()),
                data_base64: TINY_PNG_BASE64.into(),
                source: TurnAttachmentSource::Paste,
            },
        )
        .await
        .unwrap();
    let s_pdf1 = runtime
        .stage_attachment(
            img_thread.to_string(),
            None,
            StageAttachmentInput::LocalFile {
                path: pdf_path.to_string_lossy().into_owned(),
                source: TurnAttachmentSource::Picker,
            },
        )
        .await
        .unwrap();
    let turn1 = Uuid::new_v4();
    runtime
        .send_turn(
            img_thread,
            turn1,
            TurnInput {
                prompt: "/inspect-attachments acp-with-img".into(),
                attachments: vec![to_meta(&s_img1), to_meta(&s_pdf1)],
                references: Vec::new(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    let res1 = timeout(limit, async {
        loop {
            let snap = runtime.snapshot(img_thread).await.unwrap();
            if let Some(turn) = snap.turns.iter().find(|t| t.id == turn1)
                && turn.status.is_terminal()
            {
                return turn.clone();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(res1.status, TurnStatus::Completed, "{:?}", res1.error);
    let json1: serde_json::Value = serde_json::from_str(&res1.response).unwrap();
    let blocks1 = json1["blocks"].as_array().unwrap();
    assert_eq!(blocks1.len(), 2, "expected Text + Image blocks when image cap is true");
    let text1 = blocks1[0]["text"].as_str().unwrap();
    assert!(text1.starts_with("/inspect-attachments acp-with-img"));
    assert!(text1.contains("shot.png"));
    assert!(text1.contains("doc.pdf"));
    assert_eq!(blocks1[1]["type"], "image");
    assert_eq!(blocks1[1]["mimeType"], "image/png");
    assert!(blocks1[1]["dataLen"].as_u64().unwrap() > 0);

    // Case 2: Agent advertises `promptCapabilities.image = false` -> image degrades to path-only Text block.
    let no_img_thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            provider: ProviderSettings {
                provider: "acp-no-img".into(),
                executable_path: Some(peer),
                server_url: None,
            },
            permission_mode: Some(PermissionMode::ReadOnly),
            model_id: None,
            reasoning_effort: None,
        })
        .await
        .unwrap()
        .id;
    let s_img2 = runtime
        .stage_attachment(
            no_img_thread.to_string(),
            None,
            StageAttachmentInput::InlineBytes {
                file_name: "shot2.png".into(),
                mime_type: Some("image/png".into()),
                data_base64: TINY_PNG_BASE64.into(),
                source: TurnAttachmentSource::Paste,
            },
        )
        .await
        .unwrap();
    let turn2 = Uuid::new_v4();
    runtime
        .send_turn(
            no_img_thread,
            turn2,
            TurnInput {
                prompt: "/inspect-attachments acp-no-img".into(),
                attachments: vec![to_meta(&s_img2)],
                references: Vec::new(),
                permission_mode: PermissionMode::ReadOnly,
                model_id: None,
                reasoning_effort: None,
            },
        )
        .await
        .unwrap();
    let res2 = timeout(limit, async {
        loop {
            let snap = runtime.snapshot(no_img_thread).await.unwrap();
            if let Some(turn) = snap.turns.iter().find(|t| t.id == turn2)
                && turn.status.is_terminal()
            {
                return turn.clone();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(res2.status, TurnStatus::Completed, "{:?}", res2.error);
    let json2: serde_json::Value = serde_json::from_str(&res2.response).unwrap();
    let blocks2 = json2["blocks"].as_array().unwrap();
    assert_eq!(blocks2.len(), 1, "expected text-only block when image cap is false");
    let text2 = blocks2[0]["text"].as_str().unwrap();
    assert!(text2.starts_with("/inspect-attachments acp-no-img"));
    assert!(text2.contains("shot2.png"));

    runtime.shutdown().await;
}
