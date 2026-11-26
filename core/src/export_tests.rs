//! Integration tests for Ticket #31 single-thread full export (`.md` and `.json`):
//! verifies 200+ turn completeness without pagination truncation, archived/read-only export access,
//! structured metadata/items/plan inclusion, and safe filename sanitization.

use std::time::Duration;

use doot_provider_api::{ProviderFuture, ProviderSession};
use tokio::sync::mpsc;

use super::*;

/// Minimal provider fixture producing deterministic text, reasoning, tool call, and plan items.
struct ExportFixtureAdapter;

impl ProviderAdapter for ExportFixtureAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "export-fixture",
            name: "Export Fixture",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
                approval: false,
                question: false,
                resume: true,
            },
        }
    }

    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::Available {
                version: "1.0.0".into(),
                executable_path: None,
                auth: ProviderAuthStatus::Authenticated {
                    label: Some("Fixture".into()),
                    account: None,
                },
            }
        })
    }

    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        Box::pin(async move {
            let (commands, mut input) = mpsc::channel(16);
            let (output, events) = mpsc::channel(64);
            tokio::spawn(async move {
                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, prompt } => {
                            let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;
                            if prompt == "rich-turn" {
                                let _ = output
                                    .send(ProviderEvent::ReasoningDelta {
                                        turn_id,
                                        item_id: "r-1".into(),
                                        text: "Analyzing repository structure".into(),
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::ReasoningCompleted {
                                        turn_id,
                                        item_id: "r-1".into(),
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::ToolCallStarted {
                                        turn_id,
                                        call_id: "call-1".into(),
                                        kind: ToolKind::Command,
                                        tool_name: "bash".into(),
                                        title: "Run cargo test".into(),
                                        command: Some("cargo test".into()),
                                        input: None,
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::ToolCallCompleted {
                                        turn_id,
                                        call_id: "call-1".into(),
                                        status: ToolCallStatus::Completed,
                                        output: Some("all tests passed".into()),
                                        result: None,
                                        exit_code: Some(0),
                                        error: None,
                                    })
                                    .await;
                                let _ = output
                                    .send(ProviderEvent::PlanUpdated {
                                        turn_id,
                                        explanation: Some("Export verification plan".into()),
                                        steps: vec![
                                            PlanStep {
                                                id: "step-1".into(),
                                                content: "Serialize turns".into(),
                                                status: PlanStepStatus::Completed,
                                            },
                                            PlanStep {
                                                id: "step-2".into(),
                                                content: "Verify JSON".into(),
                                                status: PlanStepStatus::InProgress,
                                            },
                                        ],
                                    })
                                    .await;
                            }
                            let _ = output
                                .send(ProviderEvent::TextDelta {
                                    turn_id,
                                    text: format!("answer-for:{prompt}"),
                                })
                                .await;
                            let _ = output
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Completed,
                                    error: None,
                                    failure: None,
                                })
                                .await;
                        }
                        ProviderCommand::Interrupt { .. } | ProviderCommand::Respond { .. } => {}
                        ProviderCommand::Shutdown => break,
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

/// Builds a `CreateThread` input for export tests.
fn export_thread_input(workspace: PathBuf) -> CreateThread {
    CreateThread {
        workspace,
        provider: ProviderSettings {
            provider: "export-fixture".into(),
            executable_path: None,
            server_url: None,
        },
    }
}

/// Waits until a submitted turn reaches a terminal state.
async fn wait_turn_done(runtime: &AgentRuntime, thread_id: Uuid, turn_id: Uuid) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let snap = runtime.snapshot(thread_id).await.unwrap();
        if snap
            .turns
            .iter()
            .any(|t| t.id == turn_id && t.status.is_terminal())
        {
            return;
        }
        assert!(tokio::time::Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Verifies full `.md` and `.json` export across 220 turns (exceeding the 200-turn page cap)
/// without truncation, including prompts, responses, turn items, metadata, and execution plan.
#[tokio::test]
async fn exports_220_turn_thread_completely_as_markdown_and_json() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("export-220.sqlite3");

    let runtime = AgentRuntime::open(
        &db_path,
        [Arc::new(ExportFixtureAdapter) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();

    let thread = runtime
        .create_thread(export_thread_input(workspace.clone()))
        .await
        .unwrap();
    runtime
        .rename_thread(thread.id, "长历史导出: /测试*会话?".into())
        .await
        .unwrap();

    // Seed 219 completed historical turns directly via store seam, then run 1 rich turn via runtime
    // so the thread holds 220 chronological turns plus reasoning, tool call, and execution plan.
    {
        let mut state = runtime.inner.state.lock().await;
        let base_ms = 1_700_000_000_000_i64;
        for idx in 1..=219 {
            let turn_id = Uuid::new_v4();
            let started_at = base_ms + idx * 1000;
            let completed_at = started_at + 500;
            let turn = Turn {
                id: turn_id,
                prompt: format!("prompt-turn-{idx:03}"),
                response: format!("response-turn-{idx:03}"),
                status: TurnStatus::Completed,
                error: None,
                items: Vec::new(),
                failure: None,
                started_at,
                completed_at: Some(completed_at),
            };
            let seq = state.current_seq(thread.id).unwrap() + 1;
            state.thread_seqs.insert(thread.id, seq);
            state
                .store
                .insert_turn(thread.id, &turn, seq, started_at)
                .unwrap();
            let text_item = TurnItem::AssistantText {
                id: format!("text-{idx}"),
                text: turn.response.clone(),
                created_at: started_at + 100,
            };
            let items = [(0_i64, text_item)];
            let checkpoint = store::TurnCheckpoint {
                turn_id,
                response: &turn.response,
                status: TurnStatus::Completed,
                error: None,
                failure: None,
                completed_at: Some(completed_at),
                items: &items,
                plan: None,
            };
            state
                .store
                .persist_turn_checkpoint(thread.id, &checkpoint, seq, completed_at)
                .unwrap();
        }
    }

    let rich_turn_id = Uuid::new_v4();
    runtime
        .send(thread.id, rich_turn_id, "rich-turn".into())
        .await
        .unwrap();
    wait_turn_done(&runtime, thread.id, rich_turn_id).await;

    // Confirm paginated snapshot is capped at 200 turns while full export still returns all 220 turns.
    let snap = runtime.snapshot(thread.id).await.unwrap();
    assert_eq!(snap.turns.len(), 200);
    assert!(snap.has_more_history);
    assert_eq!(snap.total_turn_count, 220);

    // Markdown export assertions.
    let md = runtime
        .export_thread_content(thread.id, ThreadExportFormat::Markdown)
        .await
        .unwrap();
    assert_eq!(md.thread_id, thread.id);
    assert_eq!(md.format, ThreadExportFormat::Markdown);
    assert_eq!(md.turn_count, 220);
    assert!(md.suggested_file_name.ends_with(".md"));
    assert!(!md.suggested_file_name.contains([':', '/', '*', '?']));
    assert!(md.content.contains("# 长历史导出: /测试*会话?"));
    assert!(md.content.contains("prompt-turn-001"));
    assert!(md.content.contains("response-turn-001"));
    assert!(md.content.contains("prompt-turn-219"));
    assert!(md.content.contains("response-turn-219"));
    assert!(md.content.contains("answer-for:rich-turn"));
    assert!(md.content.contains("Run cargo test"));
    assert!(md.content.contains("Serialize turns"));
    assert!(
        md.content.find("prompt-turn-001").unwrap() < md.content.find("prompt-turn-219").unwrap(),
        "turns must be exported in chronological order"
    );

    // JSON export assertions.
    let json_export = runtime
        .export_thread_content(thread.id, ThreadExportFormat::Json)
        .await
        .unwrap();
    assert_eq!(json_export.turn_count, 220);
    assert!(json_export.suggested_file_name.ends_with(".json"));
    let parsed: serde_json::Value = serde_json::from_str(&json_export.content).unwrap();
    assert_eq!(parsed["schemaVersion"], 1);
    assert_eq!(parsed["turnCount"], 220);
    assert_eq!(parsed["thread"]["id"], thread.id.to_string());
    assert_eq!(parsed["thread"]["title"], "长历史导出: /测试*会话?");
    let turns = parsed["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 220);
    assert_eq!(turns[0]["prompt"], "prompt-turn-001");
    assert_eq!(turns[0]["response"], "response-turn-001");
    assert_eq!(turns[218]["prompt"], "prompt-turn-219");
    assert_eq!(turns[219]["prompt"], "rich-turn");
    assert_eq!(turns[219]["response"], "answer-for:rich-turn");
    assert_eq!(parsed["plan"]["explanation"], "Export verification plan");
}

/// Verifies archived threads can be exported AND export still succeeds while storage quota is exceeded.
#[tokio::test]
async fn exports_archived_thread_even_when_quota_read_only() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("ws");
    std::fs::create_dir_all(&workspace).unwrap();
    let db_path = dir.path().join("export-readonly.sqlite3");

    let rt = AgentRuntime::open(
        &db_path,
        [Arc::new(ExportFixtureAdapter) as Arc<dyn ProviderAdapter>],
    )
    .unwrap();
    let thread = rt
        .create_thread(export_thread_input(workspace.clone()))
        .await
        .unwrap();
    let turn_id = Uuid::new_v4();
    rt.send(thread.id, turn_id, "archived-prompt".into())
        .await
        .unwrap();
    wait_turn_done(&rt, thread.id, turn_id).await;
    rt.archive_thread(thread.id).await.unwrap();
    drop(rt);

    // Reopen with a tiny 1-byte quota so runtime immediately starts in read-only exceeded state.
    let readonly_rt = AgentRuntime::open_with_quota(
        &db_path,
        [Arc::new(ExportFixtureAdapter) as Arc<dyn ProviderAdapter>],
        StorageQuotaConfig::new(1, 85),
    )
    .unwrap();
    assert!(readonly_rt.storage_quota_status().await.unwrap().read_only);

    let exported = readonly_rt
        .export_thread_content(thread.id, ThreadExportFormat::Markdown)
        .await
        .unwrap();
    assert_eq!(exported.turn_count, 1);
    assert!(exported.content.contains("archived-prompt"));
    assert!(exported.content.contains("answer-for:archived-prompt"));
    assert!(exported.content.contains("Archived"));
}
