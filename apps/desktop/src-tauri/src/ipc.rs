use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use serde::Serialize;
use tauri::{State, ipc::Channel};
use tokio::sync::{broadcast, oneshot};
use uuid::Uuid;

use doot_agent_runtime::{
    AgentRuntime, RuntimeError, diagnostics,
    model::{
        CreateThread, InteractionReply, ProviderDescription, ProviderSettings, ProviderStatus,
        Thread, ThreadEvent, ThreadSnapshot,
    },
};

#[derive(Clone, Default)]
pub struct IpcSubscriptions {
    cancellations: Arc<Mutex<HashMap<Uuid, oneshot::Sender<()>>>>,
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum StreamMessage {
    Snapshot { snapshot: ThreadSnapshot },
    Event(ThreadEvent),
}

// Numbers every runtime failure while preserving the existing command error contract.
fn ipc_error(error: RuntimeError) -> String {
    let id = diagnostics::failure(diagnostics::stage::RUNTIME, error.summary());
    diagnostics::numbered_message(error, id)
}

#[tauri::command]
pub fn agent_providers(runtime: State<'_, AgentRuntime>) -> Vec<ProviderDescription> {
    runtime.providers()
}

#[tauri::command]
pub async fn agent_probe(
    runtime: State<'_, AgentRuntime>,
    settings: ProviderSettings,
) -> Result<ProviderStatus, String> {
    runtime.probe(settings).await.map_err(ipc_error)
}

#[tauri::command]
pub async fn agent_threads(runtime: State<'_, AgentRuntime>) -> Result<Vec<Thread>, String> {
    runtime.threads().await.map_err(ipc_error)
}

#[tauri::command]
pub async fn agent_create_thread(
    runtime: State<'_, AgentRuntime>,
    input: CreateThread,
) -> Result<Thread, String> {
    runtime.create_thread(input).await.map_err(ipc_error)
}

#[tauri::command]
pub async fn agent_send(
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    turn_id: Uuid,
    prompt: String,
) -> Result<(), String> {
    runtime
        .send(thread_id, turn_id, prompt)
        .await
        .map_err(ipc_error)
}

#[tauri::command]
pub async fn agent_interrupt(
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    turn_id: Uuid,
) -> Result<(), String> {
    runtime
        .interrupt(thread_id, turn_id)
        .await
        .map_err(ipc_error)
}

#[tauri::command]
pub async fn agent_respond(
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    request_id: Uuid,
    reply: InteractionReply,
) -> Result<(), String> {
    runtime
        .respond(thread_id, request_id, reply)
        .await
        .map_err(ipc_error)
}

#[tauri::command]
pub async fn agent_snapshot(
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> Result<ThreadSnapshot, String> {
    runtime.snapshot(thread_id).await.map_err(ipc_error)
}

#[tauri::command]
pub async fn agent_subscribe(
    runtime: State<'_, AgentRuntime>,
    subscriptions: State<'_, IpcSubscriptions>,
    thread_id: Uuid,
    subscription_id: Uuid,
    events: Channel<StreamMessage>,
) -> Result<(), String> {
    let subscription = runtime.subscribe(thread_id).await.map_err(ipc_error)?;
    let (cancel, mut cancelled) = oneshot::channel();
    {
        use std::collections::hash_map::Entry;
        let mut cancellations = subscriptions
            .cancellations
            .lock()
            .map_err(|error| error.to_string())?;
        let Entry::Vacant(entry) = cancellations.entry(subscription_id) else {
            return Err("订阅 ID 已存在".into());
        };
        events
            .send(StreamMessage::Snapshot {
                snapshot: subscription.snapshot,
            })
            .map_err(|error| error.to_string())?;
        entry.insert(cancel);
    }

    let runtime = runtime.inner().clone();
    let subscriptions = subscriptions.inner().clone();
    let mut receiver = subscription.events;
    tokio::spawn(async move {
        loop {
            let message = tokio::select! {
                _ = &mut cancelled => break,
                event = receiver.recv() => match event {
                    Ok(event) => StreamMessage::Event(event),
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        match runtime.subscribe(thread_id).await {
                            Ok(subscription) => {
                                receiver = subscription.events;
                                StreamMessage::Snapshot { snapshot: subscription.snapshot }
                            }
                            Err(_) => break,
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                },
            };
            if events.send(message).is_err() {
                break;
            }
        }
        if let Ok(mut cancellations) = subscriptions.cancellations.lock() {
            cancellations.remove(&subscription_id);
        }
    });
    Ok(())
}

#[tauri::command]
pub fn agent_unsubscribe(
    subscriptions: State<'_, IpcSubscriptions>,
    subscription_id: Uuid,
) -> Result<(), String> {
    let mut cancellations = subscriptions
        .cancellations
        .lock()
        .map_err(|error| error.to_string())?;
    if let Some(cancel) = cancellations.remove(&subscription_id) {
        let _ = cancel.send(());
    }
    Ok(())
}
