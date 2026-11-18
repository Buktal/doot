use std::{collections::BTreeMap, path::Path, time::Duration};

use super::{
    providers::{
        ProviderFuture, ProviderSession, acp, claude::ClaudeAdapter, codex::CodexAdapter,
        opencode::OpenCodeAdapter, pi::PiAdapter,
    },
    *,
};
use tokio::time::timeout;

struct ReplayAdapter(&'static str);

impl ProviderAdapter for ReplayAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.0,
            name: self.0,
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
                approval: true,
                question: true,
                resume: true,
            },
        }
    }

    fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async {
            ProviderStatus::Unavailable {
                reason: "replay".into(),
            }
        })
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let provider = self.0;
        Box::pin(async move {
            let native_session = format!("{provider}-native");
            let resumed = context.native_session.is_some();
            if resumed && context.native_session.as_deref() != Some(&native_session) {
                return Err("Unexpected session binding".into());
            }

            let (commands, mut input) = mpsc::channel(8);
            let (output, events) = mpsc::channel(8);
            tokio::spawn(async move {
                let mut pending = None;
                while let Some(command) = input.recv().await {
                    match command {
                        ProviderCommand::Start { turn_id, prompt } => {
                            output
                                .send(ProviderEvent::SessionBound {
                                    turn_id,
                                    native_session: native_session.clone(),
                                })
                                .await
                                .unwrap();
                            output
                                .send(ProviderEvent::TurnStarted { turn_id })
                                .await
                                .unwrap();
                            if prompt == "approve" {
                                let request = InteractionRequest {
                                    id: Uuid::new_v4(),
                                    turn_id,
                                    interaction: Interaction::Approval {
                                        title: "Write file".into(),
                                        detail: "fixture.txt".into(),
                                        options: vec![InteractionOption {
                                            id: "native-allow-once".into(),
                                            label: "Allow once".into(),
                                            description: None,
                                        }],
                                    },
                                };
                                pending = Some((turn_id, request.id));
                                output
                                    .send(ProviderEvent::InteractionOpened { request })
                                    .await
                                    .unwrap();
                                continue;
                            }
                            let state = if resumed { "resumed" } else { "new" };
                            complete_turn(&output, turn_id, format!("{provider}:{state}")).await;
                        }
                        ProviderCommand::Respond { request_id, reply } => {
                            let Some((turn_id, pending_id)) = pending.take() else {
                                break;
                            };
                            assert_eq!(request_id, pending_id);
                            let InteractionReply::Choose { option_id } = reply else {
                                panic!("Expected a choice reply");
                            };
                            complete_turn(&output, turn_id, option_id).await;
                        }
                        ProviderCommand::Interrupt { turn_id } => {
                            pending = None;
                            output
                                .send(ProviderEvent::TurnFinished {
                                    turn_id,
                                    status: TurnStatus::Interrupted,
                                    error: None,
                                })
                                .await
                                .unwrap();
                        }
                        ProviderCommand::Shutdown => break,
                    }
                }
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

async fn complete_turn(output: &mpsc::Sender<ProviderEvent>, turn_id: Uuid, text: String) {
    output
        .send(ProviderEvent::TextDelta { turn_id, text })
        .await
        .unwrap();
    output
        .send(ProviderEvent::TurnFinished {
            turn_id,
            status: TurnStatus::Completed,
            error: None,
        })
        .await
        .unwrap();
}

fn runtime_at(path: &Path) -> AgentRuntime {
    let first: Arc<dyn ProviderAdapter> = Arc::new(ReplayAdapter("first"));
    let second: Arc<dyn ProviderAdapter> = Arc::new(ReplayAdapter("second"));
    AgentRuntime::open(path, [first, second]).unwrap()
}

async fn new_thread(runtime: &AgentRuntime, workspace: &Path, provider: &str) -> Uuid {
    runtime
        .create_thread(CreateThread {
            workspace: workspace.into(),
            provider: ProviderSettings {
                provider: provider.into(),
                executable_path: None,
                server_url: None,
            },
        })
        .await
        .unwrap()
        .id
}

async fn next_change(
    subscription: &mut ThreadSubscription,
    limit: Duration,
    wanted: impl Fn(&ThreadChange) -> bool,
) -> ThreadChange {
    timeout(limit, async {
        loop {
            let event = subscription.events.recv().await.unwrap();
            assert_eq!(event.seq, subscription.snapshot.seq + 1);
            subscription.snapshot.seq = event.seq;
            if wanted(&event.change) {
                return event.change;
            }
        }
    })
    .await
    .expect("Timed out waiting for runtime event")
}

async fn send_complete(
    runtime: &AgentRuntime,
    thread_id: Uuid,
    turn_id: Uuid,
    prompt: &str,
    limit: Duration,
) -> Turn {
    let mut subscription = runtime.subscribe(thread_id).await.unwrap();
    runtime
        .send(thread_id, turn_id, prompt.into())
        .await
        .unwrap();
    next_change(
        &mut subscription,
        limit,
        |event| matches!(event, ThreadChange::TurnState { status, .. } if status.is_terminal()),
    )
    .await;
    runtime
        .snapshot(thread_id)
        .await
        .unwrap()
        .turns
        .into_iter()
        .find(|turn| turn.id == turn_id)
        .unwrap()
}

#[tokio::test]
async fn routes_two_adapters_and_restores_the_binding_on_restart() {
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let runtime = runtime_at(&database);
    assert_eq!(runtime.providers().len(), 2);
    let first = new_thread(&runtime, folder.path(), "first").await;
    let second = new_thread(&runtime, folder.path(), "second").await;
    let limit = Duration::from_secs(3);
    let turn_id = Uuid::new_v4();
    let initial = send_complete(&runtime, first, turn_id, "hello", limit).await;
    assert_eq!(initial.status, TurnStatus::Completed);
    assert_eq!(initial.response, "first:new");
    let other = send_complete(&runtime, second, Uuid::new_v4(), "other", limit).await;
    assert_eq!(other.response, "second:new");
    runtime.send(first, turn_id, "hello".into()).await.unwrap();
    assert_eq!(runtime.snapshot(first).await.unwrap().turns.len(), 1);
    runtime.shutdown().await;
    drop(runtime);

    let reopened = runtime_at(&database);
    let restored = send_complete(&reopened, first, Uuid::new_v4(), "continue", limit).await;
    assert_eq!(restored.response, "first:resumed");
    assert_eq!(reopened.snapshot(first).await.unwrap().turns.len(), 2);
    reopened.shutdown().await;
}

#[tokio::test]
async fn approval_replies_validate_options_and_cancel_releases_the_request() {
    let folder = tempfile::tempdir().unwrap();
    let runtime = runtime_at(&folder.path().join("runtime.sqlite3"));
    let thread = new_thread(&runtime, folder.path(), "first").await;
    let mut subscription = runtime.subscribe(thread).await.unwrap();
    let limit = Duration::from_secs(3);
    let turn = Uuid::new_v4();
    runtime.send(thread, turn, "approve".into()).await.unwrap();
    let ThreadChange::InteractionOpened { request } =
        next_change(&mut subscription, limit, |event| {
            matches!(event, ThreadChange::InteractionOpened { .. })
        })
        .await
    else {
        unreachable!()
    };
    assert_eq!(request.turn_id, turn);
    assert!(matches!(
        runtime
            .respond(
                thread,
                request.id,
                InteractionReply::Answer {
                    answers: BTreeMap::new()
                }
            )
            .await,
        Err(RuntimeError::InvalidReply)
    ));
    runtime
        .respond(
            thread,
            request.id,
            InteractionReply::Choose {
                option_id: "native-allow-once".into(),
            },
        )
        .await
        .unwrap();
    next_change(&mut subscription, limit, |event| {
        matches!(
            event,
            ThreadChange::TurnState {
                status: TurnStatus::Completed,
                ..
            }
        )
    })
    .await;
    assert_eq!(
        runtime.snapshot(thread).await.unwrap().turns[0].response,
        "native-allow-once"
    );

    let second = Uuid::new_v4();
    runtime
        .send(thread, second, "approve".into())
        .await
        .unwrap();
    let ThreadChange::InteractionOpened { request } =
        next_change(&mut subscription, limit, |event| {
            matches!(event, ThreadChange::InteractionOpened { .. })
        })
        .await
    else {
        unreachable!()
    };
    runtime.interrupt(thread, second).await.unwrap();
    next_change(&mut subscription, limit, |event| {
        matches!(
            event,
            ThreadChange::TurnState {
                status: TurnStatus::Interrupted,
                ..
            }
        )
    })
    .await;
    assert!(runtime.snapshot(thread).await.unwrap().requests.is_empty());
    assert!(matches!(
        runtime
            .respond(thread, request.id, InteractionReply::Dismiss)
            .await,
        Err(RuntimeError::RequestClosed)
    ));
    runtime.shutdown().await;
}

// 依赖系统 Node 与已构建的 SDK 桥接（bun run build:claude）。
#[tokio::test]
async fn claude_round_trips_sdk_bridge_and_resumes_the_session() {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let bridge = dunce::canonicalize(
        crate_root.join("../../providers/claude-bridge/dist/claude-bridge.mjs"),
    )
    .unwrap();
    protocol_round_trip(
        Arc::new(ClaudeAdapter::new(bridge)),
        &crate_root.join("tests/fixtures/claude-cli.js"),
    )
    .await;
}

// peer 为 node 脚本 fixture，依赖系统 Node。
#[tokio::test]
async fn codex_round_trips_native_approvals_cancellation_and_resume() {
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    protocol_round_trip(Arc::new(CodexAdapter), &peer).await;
}

// peer 为 node 脚本 fixture，依赖系统 Node。
#[tokio::test]
async fn pi_round_trips_rpc_and_resumes_the_session_file() {
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    protocol_round_trip(
        Arc::new(PiAdapter),
        &crate_root.join("tests/fixtures/pi.js"),
    )
    .await;
    crash_scenarios(
        Arc::new(PiAdapter),
        &crate_root.join("tests/fixtures/pi.js"),
    )
    .await;
}

// peer 为 node 脚本 fixture，依赖系统 Node。
#[tokio::test]
async fn acp_round_trips_permissions_cancellation_and_resume() {
    static FIXTURE: acp::AcpAgentDef = acp::AcpAgentDef {
        id: "acp-fixture",
        name: "ACP Fixture",
        bin: "node",
        args: &[],
    };
    let peer = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    protocol_round_trip(Arc::new(acp::AcpAdapter::new(&FIXTURE)), &peer).await;
    crash_scenarios(Arc::new(acp::AcpAdapter::new(&FIXTURE)), &peer).await;
}

// 进程死亡是跨 provider 的运行时路径：活跃轮次失败、等待中的请求清空、
// 线程重新发送即重开新进程并续接原生会话。
async fn crash_scenarios(adapter: Arc<dyn ProviderAdapter>, executable: &Path) {
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let provider = ProviderSettings {
        provider: adapter.description().id.into(),
        executable_path: Some(executable.into()),
        server_url: None,
    };
    let runtime = AgentRuntime::open(&database, [adapter]).unwrap();
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            provider,
        })
        .await
        .unwrap()
        .id;
    let limit = Duration::from_secs(25);
    let mut subscription = runtime.subscribe(thread).await.unwrap();

    let mid_turn = Uuid::new_v4();
    runtime
        .send(thread, mid_turn, "crash".into())
        .await
        .unwrap();
    let failed = next_change(&mut subscription, limit, |event| {
        matches!(
            event,
            ThreadChange::TurnState {
                status: TurnStatus::Failed,
                ..
            }
        )
    })
    .await;
    let ThreadChange::TurnState { turn_id, .. } = failed else {
        unreachable!()
    };
    assert_eq!(turn_id, mid_turn);

    // 审批等待中进程死亡：审批请求是否送达取决于竞速，两种结果都合法，
    // 契约是轮次失败、无残留请求。
    let during_approval = Uuid::new_v4();
    runtime
        .send(thread, during_approval, "crash-approval".into())
        .await
        .unwrap();
    let crashed = next_change(&mut subscription, limit, |event| {
        matches!(
            event,
            ThreadChange::TurnState {
                status: TurnStatus::Failed,
                ..
            }
        )
    })
    .await;
    let ThreadChange::TurnState { turn_id, .. } = crashed else {
        unreachable!()
    };
    assert_eq!(turn_id, during_approval);
    assert!(runtime.snapshot(thread).await.unwrap().requests.is_empty());

    let recovered = send_complete(&runtime, thread, Uuid::new_v4(), "resume", limit).await;
    assert_eq!(
        recovered.status,
        TurnStatus::Completed,
        "{:?}",
        recovered.error
    );
    assert_eq!(recovered.response, "resumed");
    assert!(
        runtime
            .snapshot(thread)
            .await
            .unwrap()
            .thread
            .native_session
            .is_some()
    );
    runtime.shutdown().await;
}

// peer 为 node 脚本 fixture，依赖系统 Node。
#[tokio::test]
async fn opencode_round_trips_both_http_and_sse_protocols() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    for file in ["opencode-v1.js", "opencode-v2.js"] {
        protocol_round_trip(Arc::new(OpenCodeAdapter::default()), &fixtures.join(file)).await;
    }
}

async fn protocol_round_trip(adapter: Arc<dyn ProviderAdapter>, executable: &Path) {
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let provider = ProviderSettings {
        provider: adapter.description().id.into(),
        executable_path: Some(executable.into()),
        server_url: None,
    };
    let runtime = AgentRuntime::open(&database, [adapter.clone()]).unwrap();
    assert!(matches!(
        runtime.probe(provider.clone()).await.unwrap(),
        ProviderStatus::Available { .. }
    ));
    let thread = runtime
        .create_thread(CreateThread {
            workspace: folder.path().into(),
            provider,
        })
        .await
        .unwrap()
        .id;
    let limit = Duration::from_secs(25);
    let mut subscription = runtime.subscribe(thread).await.unwrap();
    runtime
        .send(thread, Uuid::new_v4(), "approve".into())
        .await
        .unwrap();
    let ThreadChange::InteractionOpened { request } =
        next_change(&mut subscription, limit, |event| {
            matches!(event, ThreadChange::InteractionOpened { .. })
        })
        .await
    else {
        unreachable!()
    };
    let Interaction::Approval { options, .. } = request.interaction else {
        panic!("Expected the fixture to ask for approval");
    };
    runtime
        .respond(
            thread,
            request.id,
            InteractionReply::Choose {
                option_id: options[0].id.clone(),
            },
        )
        .await
        .unwrap();
    let ThreadChange::InteractionOpened { request } =
        next_change(&mut subscription, limit, |event| {
            matches!(event, ThreadChange::InteractionOpened { .. })
        })
        .await
    else {
        unreachable!()
    };
    // 第二段交互在原生协议里是提问；ACP 里是选项承载在权限请求上，按类型取选项作答。
    let reply = match request.interaction {
        Interaction::Approval { options, .. } => {
            let chosen = options
                .iter()
                .find(|option| option.label == "Blue")
                .unwrap();
            InteractionReply::Choose {
                option_id: chosen.id.clone(),
            }
        }
        Interaction::Question { questions } => {
            let question = &questions[0];
            let chosen = question
                .options
                .iter()
                .find(|option| option.label == "Blue")
                .unwrap();
            InteractionReply::Answer {
                answers: BTreeMap::from([(
                    question.id.clone(),
                    QuestionAnswer::Choices {
                        option_ids: vec![chosen.id.clone()],
                    },
                )]),
            }
        }
    };
    runtime.respond(thread, request.id, reply).await.unwrap();
    next_change(&mut subscription, limit, |event| {
        matches!(
            event,
            ThreadChange::TurnState {
                status: TurnStatus::Completed,
                ..
            }
        )
    })
    .await;
    assert_eq!(
        runtime.snapshot(thread).await.unwrap().turns[0]
            .response
            .to_lowercase(),
        "blue"
    );

    let interrupted = Uuid::new_v4();
    runtime
        .send(thread, interrupted, "interrupt".into())
        .await
        .unwrap();
    runtime.interrupt(thread, interrupted).await.unwrap();
    next_change(&mut subscription, limit, |event| {
        matches!(
            event,
            ThreadChange::TurnState {
                status: TurnStatus::Interrupted,
                ..
            }
        )
    })
    .await;
    runtime.shutdown().await;
    drop(runtime);

    let reopened = AgentRuntime::open(&database, [adapter]).unwrap();
    let resumed = send_complete(&reopened, thread, Uuid::new_v4(), "resume", limit).await;
    assert_eq!(resumed.response, "resumed");
    reopened.shutdown().await;
}

#[tokio::test]
#[ignore = "uses the existing Claude Code installation and its model access"]
async fn claude_streams_and_restores_the_native_session() {
    let folder = tempfile::tempdir().unwrap();
    let database = folder.path().join("runtime.sqlite3");
    let bridge = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../providers/claude-bridge/dist/claude-bridge.mjs");
    let claude: Arc<dyn ProviderAdapter> = Arc::new(ClaudeAdapter::new(bridge));
    let runtime = AgentRuntime::open(&database, [claude.clone()]).unwrap();
    let thread = new_thread(&runtime, folder.path(), "claude").await;
    let limit = Duration::from_secs(90);
    let first = send_complete(
        &runtime,
        thread,
        Uuid::new_v4(),
        "Remember the test marker DOOT-4N7K. Return only that marker, using no tools.",
        limit,
    )
    .await;
    assert_eq!(first.status, TurnStatus::Completed, "{:?}", first.error);
    assert!(first.response.contains("DOOT-4N7K"));
    let binding = runtime
        .snapshot(thread)
        .await
        .unwrap()
        .thread
        .native_session;
    assert!(binding.is_some());
    runtime.shutdown().await;
    drop(runtime);

    let reopened = AgentRuntime::open(&database, [claude]).unwrap();
    let second = send_complete(
        &reopened,
        thread,
        Uuid::new_v4(),
        "Return the marker from our previous exchange, using no tools.",
        limit,
    )
    .await;
    assert_eq!(second.status, TurnStatus::Completed, "{:?}", second.error);
    assert!(second.response.contains("DOOT-4N7K"));
    assert_eq!(
        reopened
            .snapshot(thread)
            .await
            .unwrap()
            .thread
            .native_session,
        binding
    );
    reopened.shutdown().await;
}
