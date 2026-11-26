//! Runtime replay integration tests for Step 10 (ADR 0004):
//! verifies high-frequency streaming batching without per-chunk SQLite commits,
//! mid-stream snapshot merging with monotonic `seq` continuity, periodic checkpointing
//! and crash-restart reconciliation, on-demand `get_turn_item_detail`, execution plan
//! persistence across turns, and secret-redacted failure details.

use std::{sync::Arc, time::Duration};

use doot_provider_api::{
    FailureCategory, PlanStep, PlanStepStatus, ProviderAdapter, ProviderCapabilities,
    ProviderCommand, ProviderDescription, ProviderEvent, ProviderFailure, ProviderFuture,
    ProviderSession, ProviderSettings, ProviderStatus, SessionContext, ToolCallStatus, ToolKind,
    TurnStatus,
};
use tokio::{
    sync::{Notify, mpsc},
    time::timeout,
};
use uuid::Uuid;

use crate::{
    AgentRuntime, MAX_SNAPSHOT_PREVIEW_BYTES, MAX_STRUCTURED_ITEM_BYTES, MAX_TOOL_OUTPUT_BYTES,
    RuntimeError, RuntimeOptions, StreamingConfig,
    model::{ThreadChange, TurnItem, TurnItemDeltaField, TurnItemDetail},
};

use super::{new_thread, next_change};

/// Programmable replay adapter used to drive deterministic high-frequency streaming,
/// mid-stream snapshot checks, crash checkpoints, and structured item lifecycles.
struct StructuredReplayAdapter {
    gate: Arc<Notify>,
    ready: Arc<Notify>,
}

impl StructuredReplayAdapter {
    /// Creates an adapter pair sharing `ready` (provider reached pause point) and `gate` (test releases provider).
    fn new() -> (Self, Arc<Notify>, Arc<Notify>) {
        let gate = Arc::new(Notify::new());
        let ready = Arc::new(Notify::new());
        (
            Self {
                gate: gate.clone(),
                ready: ready.clone(),
            },
            ready,
            gate,
        )
    }
}

impl ProviderAdapter for StructuredReplayAdapter {
    /// Returns the static descriptor for the structured replay test adapter.
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "structured",
            name: "Structured Replay",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
                approval: true,
                question: true,
                resume: true,
                ..ProviderCapabilities::default()
            },
        }
    }

    /// Reports unavailable for probe calls since this adapter is replay-only.
    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::Unavailable {
                reason: "replay".into(),
            }
        })
    }

    /// Opens an in-memory replay session scripted by prompt keywords.
    fn connect(&self, _context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let gate = self.gate.clone();
        let ready = self.ready.clone();
        Box::pin(async move {
            let (commands, mut input) = mpsc::channel(16);
            let (output, events) = mpsc::channel(1024);
            tokio::spawn(async move {
                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, input } => {
                            let prompt = input.prompt;
                            let _ = output
                                .send(ProviderEvent::SessionBound {
                                    turn_id,
                                    native_session: "structured-session-1".into(),
                                })
                                .await;
                            let _ = output.send(ProviderEvent::TurnStarted { turn_id }).await;

                            match prompt.as_str() {
                                "high-freq-batch" => {
                                    // Emit 200 rapid text chunks + tool call with 200 rapid ANSI chunks (exceeding 64 KiB).
                                    for i in 0..200 {
                                        let _ = output
                                            .send(ProviderEvent::TextDelta {
                                                turn_id,
                                                text: format!("t{i} "),
                                            })
                                            .await;
                                    }
                                    let _ = output
                                        .send(ProviderEvent::ToolCallStarted {
                                            turn_id,
                                            call_id: "cmd-1".into(),
                                            kind: ToolKind::Command,
                                            tool_name: "Bash".into(),
                                            title: "cargo test".into(),
                                            command: Some("cargo test --all".into()),
                                            input: Some(
                                                "p".repeat(MAX_STRUCTURED_ITEM_BYTES + 256),
                                            ),
                                        })
                                        .await;
                                    // Stream > 64 KiB of ANSI colored output in rapid chunks.
                                    let _ = output
                                        .send(ProviderEvent::ToolCallOutputDelta {
                                            turn_id,
                                            call_id: "cmd-1".into(),
                                            chunk: "\x1b[32m".into(),
                                        })
                                        .await;
                                    let block = "L".repeat(500);
                                    for _ in 0..160 {
                                        let _ = output
                                            .send(ProviderEvent::ToolCallOutputDelta {
                                                turn_id,
                                                call_id: "cmd-1".into(),
                                                chunk: format!("{block}\n"),
                                            })
                                            .await;
                                    }
                                    let _ = output
                                        .send(ProviderEvent::ToolCallCompleted {
                                            turn_id,
                                            call_id: "cmd-1".into(),
                                            status: ToolCallStatus::Completed,
                                            output: None,
                                            result: None,
                                            exit_code: Some(0),
                                            error: None,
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
                                "mid-stream-live" => {
                                    // Emit reasoning, running command output, and text, then wait for gate.
                                    let _ = output
                                        .send(ProviderEvent::ReasoningDelta {
                                            turn_id,
                                            item_id: "r1".into(),
                                            text: "Analyzing ".into(),
                                        })
                                        .await;
                                    let _ = output
                                        .send(ProviderEvent::ReasoningDelta {
                                            turn_id,
                                            item_id: "r1".into(),
                                            text: "workspace...".into(),
                                        })
                                        .await;
                                    let _ = output
                                        .send(ProviderEvent::ToolCallStarted {
                                            turn_id,
                                            call_id: "cmd-live".into(),
                                            kind: ToolKind::Command,
                                            tool_name: "Bash".into(),
                                            title: "build".into(),
                                            command: Some("bun run build".into()),
                                            input: None,
                                        })
                                        .await;
                                    let _ = output
                                        .send(ProviderEvent::ToolCallOutputDelta {
                                            turn_id,
                                            call_id: "cmd-live".into(),
                                            chunk: "step 1\rstep 2".into(),
                                        })
                                        .await;
                                    let _ = output
                                        .send(ProviderEvent::TextDelta {
                                            turn_id,
                                            text: "partial-live-".into(),
                                        })
                                        .await;
                                    ready.notify_one();
                                    gate.notified().await;
                                    let _ = output
                                        .send(ProviderEvent::TextDelta {
                                            turn_id,
                                            text: "tail".into(),
                                        })
                                        .await;
                                    let _ = output
                                        .send(ProviderEvent::ToolCallCompleted {
                                            turn_id,
                                            call_id: "cmd-live".into(),
                                            status: ToolCallStatus::Completed,
                                            output: None,
                                            result: None,
                                            exit_code: Some(0),
                                            error: None,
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
                                "plan-and-fail" => {
                                    let _ = output
                                        .send(ProviderEvent::PlanUpdated {
                                            turn_id,
                                            explanation: Some("Implement Step 10".into()),
                                            steps: vec![
                                                PlanStep {
                                                    id: "p1".into(),
                                                    content: "Build normalizer".into(),
                                                    status: PlanStepStatus::Completed,
                                                },
                                                PlanStep {
                                                    id: "p2".into(),
                                                    content: "Wire runtime".into(),
                                                    status: PlanStepStatus::InProgress,
                                                },
                                            ],
                                        })
                                        .await;
                                    let _ = output
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Failed,
                                            error: None,
                                            failure: Some(ProviderFailure {
                                                category: FailureCategory::Auth,
                                                code: Some("HTTP_401".into()),
                                                summary: "Auth failed for Bearer secret_token_1234567890".into(),
                                                detail: Some("Header Authorization: Bearer secret_token_1234567890 rejected".into()),
                                                retryable: false,
                                            }),
                                        })
                                        .await;
                                }
                                "sequential-reasoning-and-large-error" => {
                                    // Two reasoning blocks reusing empty/same IDs must stay distinct ordered items.
                                    let _ = output
                                        .send(ProviderEvent::ReasoningDelta {
                                            turn_id,
                                            item_id: "".into(),
                                            text: "first thought".into(),
                                        })
                                        .await;
                                    let _ = output
                                        .send(ProviderEvent::ReasoningCompleted {
                                            turn_id,
                                            item_id: "".into(),
                                        })
                                        .await;
                                    let _ = output
                                        .send(ProviderEvent::ReasoningDelta {
                                            turn_id,
                                            item_id: "".into(),
                                            text: "second thought".into(),
                                        })
                                        .await;
                                    let _ = output
                                        .send(ProviderEvent::ToolCallStarted {
                                            turn_id,
                                            call_id: "err-tool".into(),
                                            kind: ToolKind::Command,
                                            tool_name: "Bash".into(),
                                            title: "failing cmd".into(),
                                            command: Some("false".into()),
                                            input: None,
                                        })
                                        .await;
                                    let _ = output
                                        .send(ProviderEvent::ToolCallCompleted {
                                            turn_id,
                                            call_id: "err-tool".into(),
                                            status: ToolCallStatus::Failed,
                                            output: None,
                                            result: None,
                                            exit_code: Some(1),
                                            error: Some(
                                                "E".repeat(MAX_SNAPSHOT_PREVIEW_BYTES + 1024),
                                            ),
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
                                _ => {
                                    let _ = output
                                        .send(ProviderEvent::TurnFinished {
                                            turn_id,
                                            status: TurnStatus::Completed,
                                            error: None,
                                            failure: None,
                                        })
                                        .await;
                                }
                            }
                        }
                        ProviderCommand::Shutdown => break,
                        _ => {}
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

/// Verifies high-frequency streaming coalesces broadcast deltas, avoids per-chunk SQLite transactions,
/// bounds historical snapshot previews to <= 4 KiB, and serves full 64 KiB / 32 KiB payloads via `get_turn_item_detail`.
#[tokio::test]
async fn batches_high_frequency_streaming_and_serves_full_item_details_on_demand() {
    let dir = tempfile::tempdir().unwrap();
    let (adapter, _, _) = StructuredReplayAdapter::new();
    let runtime = AgentRuntime::open_with_options(
        &dir.path().join("batch.sqlite3"),
        [Arc::new(adapter) as _],
        RuntimeOptions {
            streaming: StreamingConfig {
                batch_interval: Duration::from_millis(80),
                checkpoint_interval: Duration::from_secs(2),
            },
            ..RuntimeOptions::default()
        },
    )
    .unwrap();

    let thread_id = new_thread(&runtime, dir.path(), "structured").await;
    let tx_before = runtime.store_write_tx_count().await;
    let mut sub = runtime.subscribe(thread_id).await.unwrap();
    let turn_id = Uuid::new_v4();
    runtime
        .send(thread_id, turn_id, "high-freq-batch".into())
        .await
        .unwrap();

    let mut text_events = 0usize;
    let mut output_delta_events = 0usize;
    let mut expected_seq = sub.snapshot.seq;
    timeout(Duration::from_secs(5), async {
        loop {
            let ev = sub.events.recv().await.unwrap();
            expected_seq += 1;
            assert_eq!(ev.seq, expected_seq);
            match ev.change {
                ThreadChange::TextDelta { .. } => text_events += 1,
                ThreadChange::TurnItemDelta {
                    field: TurnItemDeltaField::ToolOutput,
                    ..
                } => output_delta_events += 1,
                ThreadChange::TurnState { status, .. } if status.is_terminal() => break,
                _ => {}
            }
        }
    })
    .await
    .unwrap();

    let tx_after = runtime.store_write_tx_count().await;
    let total_tx = tx_after - tx_before;
    // 360+ streaming chunks must coalesce into a tiny handful of broadcast events and SQLite commits.
    assert!(
        text_events <= 10,
        "expected coalesced text events, got {text_events}"
    );
    assert!(
        output_delta_events <= 10,
        "expected coalesced tool output events, got {output_delta_events}"
    );
    assert!(
        total_tx <= 10,
        "expected boundary/finish SQLite transactions instead of per-chunk commits, got {total_tx}"
    );

    // Completed snapshot must cap tool input/output to <= 4 KiB preview with has_more_detail = true.
    let snapshot = runtime.snapshot(thread_id).await.unwrap();
    assert_eq!(snapshot.turns.len(), 1);
    let expected_text: String = (0..200).map(|i| format!("t{i} ")).collect();
    assert_eq!(snapshot.turns[0].response, expected_text);

    let tool_item = snapshot.turns[0]
        .items
        .iter()
        .find(|item| matches!(item, TurnItem::ToolCall { .. }))
        .unwrap();
    let tool_item_id = tool_item.id().to_string();
    match tool_item {
        TurnItem::ToolCall {
            input,
            input_truncated,
            output,
            output_truncated,
            has_more_detail,
            ..
        } => {
            assert!(*has_more_detail);
            assert!(*input_truncated);
            assert!(*output_truncated);
            assert!(input.as_deref().unwrap().len() <= MAX_SNAPSHOT_PREVIEW_BYTES);
            let out_preview = output.as_deref().unwrap();
            assert!(out_preview.len() <= MAX_SNAPSHOT_PREVIEW_BYTES);
            assert!(out_preview.starts_with("\x1b[32m"));
        }
        _ => unreachable!(),
    }

    // On-demand `get_turn_item_detail` must return the full retained 64 KiB output and 32 KiB input.
    let detail = runtime
        .get_turn_item_detail(thread_id, turn_id, &tool_item_id)
        .await
        .unwrap();
    match detail {
        TurnItemDetail::ToolCall {
            input,
            input_truncated,
            output,
            output_truncated,
            ..
        } => {
            assert!(input_truncated);
            assert_eq!(input.as_deref().unwrap().len(), MAX_STRUCTURED_ITEM_BYTES);
            assert!(output_truncated);
            let full_out = output.as_deref().unwrap();
            assert!(full_out.len() <= MAX_TOOL_OUTPUT_BYTES);
            assert!(full_out.len() > MAX_SNAPSHOT_PREVIEW_BYTES);
            assert!(full_out.starts_with("\x1b[32m"));
        }
        other => panic!("expected tool detail, got {other:?}"),
    }

    // Requesting a non-existent item must return TurnItemNotFound.
    assert!(matches!(
        runtime
            .get_turn_item_detail(thread_id, turn_id, "missing-item")
            .await,
        Err(RuntimeError::TurnItemNotFound)
    ));

    runtime.shutdown().await;
}

/// Verifies mid-stream `subscribe`/`snapshot` merges live memory state cleanly with monotonic `seq`,
/// and that periodic checkpoints survive an abrupt crash and reconcile running tools on restart.
#[tokio::test]
async fn merges_live_snapshot_monotonically_and_reconciles_after_checkpoint_crash() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("crash.sqlite3");

    let (adapter, ready, gate) = StructuredReplayAdapter::new();
    let runtime = AgentRuntime::open_with_options(
        &db_path,
        [Arc::new(adapter) as _],
        RuntimeOptions {
            streaming: StreamingConfig {
                batch_interval: Duration::from_millis(60),
                checkpoint_interval: Duration::from_millis(120),
            },
            ..RuntimeOptions::default()
        },
    )
    .unwrap();

    let thread_id = new_thread(&runtime, dir.path(), "structured").await;
    let turn_id = Uuid::new_v4();
    runtime
        .send(thread_id, turn_id, "mid-stream-live".into())
        .await
        .unwrap();
    timeout(Duration::from_secs(3), ready.notified())
        .await
        .unwrap();

    // Subscribe MID-STREAM while deltas are buffered in memory: snapshot must include them with exact seq!
    let mid_sub = runtime.subscribe(thread_id).await.unwrap();
    assert_eq!(mid_sub.snapshot.turns.len(), 1);
    assert_eq!(mid_sub.snapshot.turns[0].status, TurnStatus::Running);
    assert_eq!(mid_sub.snapshot.turns[0].response, "partial-live-");
    assert!(mid_sub.snapshot.turns[0].items.iter().any(|item| matches!(
        item,
        TurnItem::ToolCall { status: ToolCallStatus::Running, output: Some(out), .. } if out == "step 2"
    )));
    assert!(mid_sub.snapshot.turns[0].items.iter().any(|item| matches!(
        item,
        TurnItem::Reasoning { text, .. } if text == "Analyzing workspace..."
    )));

    // Wait past the periodic checkpoint interval so live memory state is checkpointed to SQLite.
    tokio::time::sleep(Duration::from_millis(200)).await;

    // Simulate a sudden crash (drop runtime without calling `shutdown()`), then reopen SQLite.
    drop(mid_sub);
    drop(gate);
    drop(runtime);

    let (reopen_adapter, _, _) = StructuredReplayAdapter::new();
    let reopened = AgentRuntime::open(&db_path, [Arc::new(reopen_adapter) as _]).unwrap();
    let reconciled = reopened.reconciled_turns();
    assert_eq!(reconciled.len(), 1);
    assert_eq!(reconciled[0].turn_id, turn_id);
    assert_eq!(reconciled[0].previous_status, TurnStatus::Running);

    let after_crash = reopened.snapshot(thread_id).await.unwrap();
    assert_eq!(after_crash.turns[0].status, TurnStatus::Interrupted);
    assert_eq!(after_crash.turns[0].response, "partial-live-");
    // The running tool call must have been reconciled to `interrupted` with a completion timestamp.
    assert!(after_crash.turns[0].items.iter().any(|item| matches!(
        item,
        TurnItem::ToolCall {
            status: ToolCallStatus::Interrupted,
            completed_at: Some(_),
            output: Some(out),
            ..
        } if out == "step 2"
    )));
    reopened.shutdown().await;
}

/// Verifies live `subscribe` mid-stream followed by turn completion keeps strict monotonic `seq` continuity.
#[tokio::test]
async fn maintains_strict_seq_continuity_across_mid_stream_subscribe_to_completion() {
    let dir = tempfile::tempdir().unwrap();
    let (adapter, ready, gate) = StructuredReplayAdapter::new();
    let runtime =
        AgentRuntime::open(&dir.path().join("seq.sqlite3"), [Arc::new(adapter) as _]).unwrap();

    let thread_id = new_thread(&runtime, dir.path(), "structured").await;
    let turn_id = Uuid::new_v4();
    runtime
        .send(thread_id, turn_id, "mid-stream-live".into())
        .await
        .unwrap();
    timeout(Duration::from_secs(3), ready.notified())
        .await
        .unwrap();

    let mut sub = runtime.subscribe(thread_id).await.unwrap();
    assert_eq!(sub.snapshot.turns[0].response, "partial-live-");
    gate.notify_one();

    next_change(&mut sub, Duration::from_secs(3), |change| {
        matches!(
            change,
            ThreadChange::TurnState {
                status: TurnStatus::Completed,
                ..
            }
        )
    })
    .await;

    let final_snap = runtime.snapshot(thread_id).await.unwrap();
    assert_eq!(final_snap.seq, sub.snapshot.seq);
    assert_eq!(final_snap.turns[0].response, "partial-live-tail");
    runtime.shutdown().await;
}

/// Verifies thread-level execution plan persists across restarts and turn failures carry redacted, numbered `FailureDetail`.
#[tokio::test]
async fn persists_execution_plan_and_redacts_structured_failure_details() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("plan-fail.sqlite3");

    let (adapter, _, _) = StructuredReplayAdapter::new();
    let runtime = AgentRuntime::open(&db_path, [Arc::new(adapter) as _]).unwrap();
    let thread_id = new_thread(&runtime, dir.path(), "structured").await;
    let mut sub = runtime.subscribe(thread_id).await.unwrap();

    runtime
        .send(thread_id, Uuid::new_v4(), "plan-and-fail".into())
        .await
        .unwrap();

    let mut saw_plan_event = false;
    timeout(Duration::from_secs(3), async {
        loop {
            let ev = sub.events.recv().await.unwrap();
            assert_eq!(ev.seq, sub.snapshot.seq + 1);
            sub.snapshot.seq = ev.seq;
            match ev.change {
                ThreadChange::PlanUpdated { plan } => {
                    assert_eq!(plan.steps.len(), 2);
                    saw_plan_event = true;
                }
                ThreadChange::TurnState {
                    status: TurnStatus::Failed,
                    failure: Some(detail),
                    ..
                } => {
                    assert_eq!(detail.category, FailureCategory::Auth);
                    assert_eq!(detail.code.as_deref(), Some("HTTP_401"));
                    assert!(!detail.retryable);
                    assert!(!detail.summary.contains("secret_token_1234567890"));
                    assert!(detail.summary.contains("Bearer [REDACTED]"));
                    assert!(
                        !detail
                            .raw_detail
                            .as_deref()
                            .unwrap()
                            .contains("secret_token_1234567890")
                    );
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert!(saw_plan_event);

    runtime.shutdown().await;
    drop(runtime);

    // Reopen from SQLite and verify plan + redacted failure detail survive restart intact.
    let (reopen_adapter, _, _) = StructuredReplayAdapter::new();
    let reopened = AgentRuntime::open(&db_path, [Arc::new(reopen_adapter) as _]).unwrap();
    let snap = reopened.snapshot(thread_id).await.unwrap();
    let plan = snap
        .plan
        .expect("execution plan must persist across restarts");
    assert_eq!(plan.explanation.as_deref(), Some("Implement Step 10"));
    assert_eq!(plan.steps.len(), 2);
    assert_eq!(plan.steps[0].status, PlanStepStatus::Completed);
    assert_eq!(plan.steps[1].status, PlanStepStatus::InProgress);

    let failure = snap.turns[0].failure.as_ref().unwrap();
    assert_eq!(failure.category, FailureCategory::Auth);
    assert!(!failure.summary.contains("secret_token_1234567890"));
    assert!(snap.turns[0].items.iter().any(|item| matches!(
        item,
        TurnItem::Failure { detail, .. } if detail.error_id == failure.error_id
    )));
    assert!(snap.turns[0].items.iter().any(|item| matches!(
        item,
        TurnItem::PlanUpdate { steps, .. } if steps.len() == 2
    )));
    reopened.shutdown().await;
}

/// Verifies sequential reasoning blocks do not mutate completed items and >4 KiB tool errors preview + fetch cleanly.
#[tokio::test]
async fn preserves_distinct_reasoning_items_and_bounds_large_tool_errors_in_snapshots() {
    let dir = tempfile::tempdir().unwrap();
    let (adapter, _, _) = StructuredReplayAdapter::new();
    let runtime = AgentRuntime::open(
        &dir.path().join("reason-err.sqlite3"),
        [Arc::new(adapter) as _],
    )
    .unwrap();
    let thread_id = new_thread(&runtime, dir.path(), "structured").await;
    let mut sub = runtime.subscribe(thread_id).await.unwrap();
    let turn_id = Uuid::new_v4();
    runtime
        .send(
            thread_id,
            turn_id,
            "sequential-reasoning-and-large-error".into(),
        )
        .await
        .unwrap();
    next_change(&mut sub, Duration::from_secs(3), |change| {
        matches!(
            change,
            ThreadChange::TurnState {
                status: TurnStatus::Completed,
                ..
            }
        )
    })
    .await;

    let snap = runtime.snapshot(thread_id).await.unwrap();
    let reasoning_texts: Vec<&str> = snap.turns[0]
        .items
        .iter()
        .filter_map(|item| match item {
            TurnItem::Reasoning { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(reasoning_texts, vec!["first thought", "second thought"]);

    let tool = snap.turns[0]
        .items
        .iter()
        .find(|item| matches!(item, TurnItem::ToolCall { .. }))
        .unwrap();
    let tool_id = tool.id().to_string();
    match tool {
        TurnItem::ToolCall {
            error,
            has_more_detail,
            ..
        } => {
            assert!(*has_more_detail);
            assert_eq!(error.as_deref().unwrap().len(), MAX_SNAPSHOT_PREVIEW_BYTES);
        }
        _ => unreachable!(),
    }

    let detail = runtime
        .get_turn_item_detail(thread_id, turn_id, &tool_id)
        .await
        .unwrap();
    match detail {
        TurnItemDetail::ToolCall { error, .. } => {
            assert_eq!(
                error.as_deref().unwrap().len(),
                MAX_SNAPSHOT_PREVIEW_BYTES + 1024
            );
        }
        other => panic!("expected tool detail, got {other:?}"),
    }
    runtime.shutdown().await;
}
