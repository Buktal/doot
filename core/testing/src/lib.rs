// Runtime 集成回放 harness：以真实 AgentRuntime 驱动适配器完成探测、创建线程、
// 双段交互、中断与重启恢复的全流程验收；各协议工作包以 dev-dependency 复用。
use std::{collections::BTreeMap, path::Path, sync::Arc, time::Duration};

use doot_agent_runtime::{
    AgentRuntime, ThreadSubscription,
    model::{CreateThread, ThreadChange, Turn},
};
use doot_provider_api::{
    Interaction, InteractionReply, ProviderAdapter, ProviderSettings, ProviderStatus,
    QuestionAnswer, TurnStatus,
};
use tokio::time::timeout;
use uuid::Uuid;

// 在工作区内以指定 Provider 建线程，返回线程 ID。
pub async fn new_thread(runtime: &AgentRuntime, workspace: &Path, provider: &str) -> Uuid {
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

// 等待下一条满足条件的线程变更，顺带校验事件序号连续。
pub async fn next_change(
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

// 发送一轮并等待终态，返回持久化后的轮次。
pub async fn send_complete(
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

// 全流程回放：探测可用、审批与提问双段交互、中断、重启后恢复原生会话。
pub async fn protocol_round_trip(adapter: Arc<dyn ProviderAdapter>, executable: &Path) {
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

// 进程死亡是跨 provider 的运行时路径：活跃轮次失败、等待中的请求清空、
// 线程重新发送即重开新进程并续接原生会话。
pub async fn crash_scenarios(adapter: Arc<dyn ProviderAdapter>, executable: &Path) {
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
