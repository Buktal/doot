//! Core runtime Tauri IPC command handlers for providers, workspaces, threads, history paging,
//! attachments, turn execution, thread export, and live thread stream subscriptions.

use std::{
    collections::{HashMap, hash_map::Entry},
    path::PathBuf,
    sync::{Arc, Mutex},
};

use tauri::{State, ipc::Channel};
use tokio::sync::{broadcast, oneshot};
use uuid::Uuid;

use pamu_agent_runtime::{
    AgentRuntime, AttachmentService, CommandFailureCode, RuntimeError, StorageQuotaStatus,
    ThreadSearchQuery, ThreadSearchResponse,
    attachments::{StageAttachmentInput, StagedAttachment},
    diagnostics::stage,
    export::{ThreadExportFormat, ThreadExportResult},
    model::{
        ArchivedThreadsQuery, BatchDeleteThreadsResult, BatchThreadDeletePreview, CreateThread,
        DeleteThreadResult, HistoryPageDirection, InteractionReply, PermissionMode,
        ProviderCatalogSnapshot, ProviderDescription, ProviderSettings, ProviderStatus,
        StreamMessage, Thread, ThreadDeletePreview, ThreadHistoryPage, ThreadSnapshot, TurnInput,
        TurnItemDetail, Workspace,
    },
};

use crate::{
    command_entry::{HostCommandError, HostResult, MainWindow},
    dialog_ipc::pick_save_file_path,
};

pub use pamu_agent_runtime::model::ThreadExecutionSettingsPatch;

/// Builds the host error reported when a stream subscription registry lock is poisoned.
pub(crate) fn subscription_state_unavailable(summary: &'static str) -> HostCommandError {
    HostCommandError::host(
        CommandFailureCode::SubscriptionStateUnavailable,
        stage::HOST,
        summary,
    )
}

/// Builds the host error reported when a stream subscription ID is already registered.
pub(crate) fn subscription_conflict() -> HostCommandError {
    HostCommandError::host(
        CommandFailureCode::SubscriptionConflict,
        stage::HOST,
        "订阅 ID 已存在",
    )
}

/// Registry owning active thread IPC stream cancellation channels.
#[derive(Clone, Default)]
pub struct IpcSubscriptions {
    cancellations: Arc<Mutex<HashMap<Uuid, oneshot::Sender<()>>>>,
}

impl IpcSubscriptions {
    /// Cancels all active thread stream subscriptions during desktop shutdown.
    pub fn cancel_all(&self) {
        if let Ok(mut cancellations) = self.cancellations.lock() {
            for (_, cancel) in cancellations.drain() {
                let _ = cancel.send(());
            }
        }
    }
}

/// Lists all built-in provider descriptors exposed by `AgentRuntime`.
#[tauri::command]
pub fn agent_providers(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
) -> HostResult<Vec<ProviderDescription>> {
    Ok(runtime.providers())
}

/// Probes an ad-hoc provider configuration for executable availability and auth status.
#[tauri::command]
pub async fn agent_probe(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    settings: ProviderSettings,
) -> HostResult<ProviderStatus> {
    runtime
        .probe(settings)
        .await
        .map_err(HostCommandError::from)
}

/// Probes one configured provider instance by ID, hydrating secrets and `data_dir` strictly server-side.
#[tauri::command]
pub async fn agent_probe_instance(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    probe_cache: State<'_, crate::diagnostics_bundle_ipc::ProviderProbeSummaryCache>,
    instance_id: String,
) -> HostResult<ProviderStatus> {
    let status = runtime
        .probe_instance(&instance_id)
        .await
        .map_err(HostCommandError::from)?;
    probe_cache.record(&instance_id, &status);
    Ok(status)
}

/// Returns the cached or freshly probed model and native slash-command catalog for one provider + workspace.
#[tauri::command]
pub async fn agent_list_provider_catalog(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    settings: ProviderSettings,
    workspace_path: PathBuf,
    force_refresh: Option<bool>,
) -> HostResult<ProviderCatalogSnapshot> {
    runtime
        .list_provider_catalog(settings, workspace_path, force_refresh.unwrap_or(false))
        .await
        .map_err(HostCommandError::from)
}

/// Returns the cached or freshly probed model and slash-command catalog for one configured instance ID + workspace.
#[tauri::command]
pub async fn agent_list_instance_catalog(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    instance_id: String,
    workspace_path: PathBuf,
    force_refresh: Option<bool>,
) -> HostResult<ProviderCatalogSnapshot> {
    runtime
        .list_instance_catalog(&instance_id, workspace_path, force_refresh.unwrap_or(false))
        .await
        .map_err(HostCommandError::from)
}

/// Lists all registered local workspaces with live availability and Git branch metadata.
#[tauri::command]
pub async fn agent_workspaces(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
) -> HostResult<Vec<Workspace>> {
    runtime.workspaces().await.map_err(HostCommandError::from)
}

/// Canonicalizes and registers a local workspace directory without duplicating physical aliases.
#[tauri::command]
pub async fn agent_register_workspace(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    path: PathBuf,
) -> HostResult<Workspace> {
    runtime
        .register_workspace(path)
        .await
        .map_err(HostCommandError::from)
}

/// Relocates a moved workspace directory and updates its bound threads in SQLite.
#[tauri::command]
pub async fn agent_relocate_workspace(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    path: PathBuf,
) -> HostResult<Workspace> {
    runtime
        .relocate_workspace(workspace_id, path)
        .await
        .map_err(HostCommandError::from)
}

/// Removes an empty workspace from the recent list while refusing workspaces that hold threads.
#[tauri::command]
pub async fn agent_remove_workspace(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
) -> HostResult<()> {
    runtime
        .remove_workspace(workspace_id)
        .await
        .map_err(HostCommandError::from)
}

/// Lists all active threads persisted in the local runtime store.
#[tauri::command]
pub async fn agent_threads(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
) -> HostResult<Vec<Thread>> {
    runtime.threads().await.map_err(HostCommandError::from)
}

/// Searches active (non-archived) threads across titles, prompts, and assistant responses.
#[tauri::command]
pub async fn agent_search_threads(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    query: ThreadSearchQuery,
) -> HostResult<ThreadSearchResponse> {
    runtime
        .search_threads(query)
        .await
        .map_err(HostCommandError::from)
}

/// Creates a new thread bound to a workspace and provider instance.
#[tauri::command]
pub async fn agent_create_thread(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    input: CreateThread,
) -> HostResult<Thread> {
    runtime
        .create_thread(input)
        .await
        .map_err(HostCommandError::from)
}

/// Renames a thread with a validated manual title (<= 120 chars) and locks it against auto-overwrite.
#[tauri::command]
pub async fn agent_rename_thread(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    title: String,
) -> HostResult<Thread> {
    runtime
        .rename_thread(thread_id, title)
        .await
        .map_err(HostCommandError::from)
}

/// Pins or unpins an active (non-archived) thread in its workspace list.
#[tauri::command]
pub async fn agent_set_thread_pinned(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    pinned: bool,
) -> HostResult<Thread> {
    runtime
        .set_thread_pinned(thread_id, pinned)
        .await
        .map_err(HostCommandError::from)
}

/// Archives an idle thread, automatically unpinning it and tearing down any idle provider session.
#[tauri::command]
pub async fn agent_archive_thread(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> HostResult<Thread> {
    runtime
        .archive_thread(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Restores an archived thread back to its workspace's active thread list.
#[tauri::command]
pub async fn agent_restore_thread(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> HostResult<Thread> {
    runtime
        .restore_thread(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Lists archived threads filtered by optional workspace, keyword, and sort order.
#[tauri::command]
pub async fn agent_archived_threads(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    query: Option<ArchivedThreadsQuery>,
) -> HostResult<Vec<Thread>> {
    runtime
        .list_archived_threads(query.unwrap_or_default())
        .await
        .map_err(HostCommandError::from)
}

/// Summarizes aggregated impact before permanently deleting a batch of threads.
#[tauri::command]
pub async fn agent_preview_batch_thread_delete(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_ids: Vec<Uuid>,
) -> HostResult<BatchThreadDeletePreview> {
    runtime
        .preview_batch_thread_delete(thread_ids)
        .await
        .map_err(HostCommandError::from)
}

/// Permanently deletes a batch of archived threads and runs bounded incremental vacuum.
#[tauri::command]
pub async fn agent_delete_archived_threads(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_ids: Vec<Uuid>,
) -> HostResult<BatchDeleteThreadsResult> {
    runtime
        .delete_archived_threads(thread_ids)
        .await
        .map_err(HostCommandError::from)
}

/// Returns local turn count, active execution state, and native session binding before thread deletion.
#[tauri::command]
pub async fn agent_preview_thread_delete(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> HostResult<ThreadDeletePreview> {
    runtime
        .preview_thread_delete(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Safely stops any active turn/pending interaction, hard-deletes local records, and reclaims SQLite pages.
#[tauri::command]
pub async fn agent_delete_thread(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> HostResult<DeleteThreadResult> {
    runtime
        .delete_thread(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Returns current local SQLite history storage consumption and 1 GiB quota gate state.
#[tauri::command]
pub async fn agent_storage_quota(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
) -> HostResult<StorageQuotaStatus> {
    runtime
        .storage_quota_status()
        .await
        .map_err(HostCommandError::from)
}

/// Exports one thread's complete history to Markdown or JSON at a user-selected native Save path.
/// The host owns the OS save dialog so the renderer can never supply arbitrary filesystem targets.
#[tauri::command]
pub async fn agent_export_thread(
    main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    format: ThreadExportFormat,
) -> HostResult<ThreadExportResult> {
    let exported = runtime
        .export_thread_content(thread_id, format)
        .await
        .map_err(HostCommandError::from)?;

    let (filter_label, extension) = match format {
        ThreadExportFormat::Markdown => ("Markdown", "md"),
        ThreadExportFormat::Json => ("JSON", "json"),
    };
    let target_path = pick_save_file_path(
        &main,
        &exported.suggested_file_name,
        filter_label,
        &[extension],
        stage::HOST,
        "无法读取导出文件保存路径",
    )
    .await?;
    let Some(target_path) = target_path else {
        return Ok(ThreadExportResult {
            saved: false,
            file_path: None,
            format,
            turn_count: exported.turn_count,
            bytes_written: 0,
        });
    };

    let bytes = exported.content.as_bytes();
    tokio::fs::write(&target_path, bytes)
        .await
        .map_err(|error| HostCommandError::from(RuntimeError::from(error)))?;

    Ok(ThreadExportResult {
        saved: true,
        file_path: Some(target_path.to_string_lossy().into_owned()),
        format,
        turn_count: exported.turn_count,
        bytes_written: bytes.len() as u64,
    })
}

/// Updates a thread's persisted permission mode (taking effect on the next submitted turn).
#[tauri::command]
pub async fn agent_set_thread_permission_mode(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    permission_mode: PermissionMode,
) -> HostResult<Thread> {
    runtime
        .set_thread_permission_mode(thread_id, permission_mode)
        .await
        .map_err(HostCommandError::from)
}

/// Updates a thread's persisted permission mode, model, and/or reasoning effort (`apply_on_next_turn`).
#[tauri::command]
pub async fn agent_set_thread_execution_settings(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    patch: ThreadExecutionSettingsPatch,
) -> HostResult<Thread> {
    runtime
        .set_thread_execution_settings(
            thread_id,
            patch.permission_mode,
            patch.model_id,
            patch.reasoning_effort,
        )
        .await
        .map_err(HostCommandError::from)
}

/// Phase-1 attachment staging command writing validated inputs into `<data>/attachments/staged/`.
#[tauri::command]
pub async fn agent_stage_attachment(
    _main: MainWindow,
    attachments: State<'_, AttachmentService>,
    scope_key: String,
    staging_id: Option<String>,
    input: StageAttachmentInput,
) -> HostResult<StagedAttachment> {
    attachments
        .stage(scope_key, staging_id, input)
        .await
        .map_err(HostCommandError::from)
}

/// Cancels an in-flight staging job or deletes an already-staged pending attachment file.
#[tauri::command]
pub async fn agent_cancel_staged_attachment(
    _main: MainWindow,
    attachments: State<'_, AttachmentService>,
    attachment_id: String,
) -> HostResult<()> {
    attachments
        .cancel_staged(&attachment_id)
        .await
        .map_err(HostCommandError::from)
}

/// Reads an image attachment preview as a bounded `data:<mime>;base64,...` URL from claimed or staged storage.
#[tauri::command]
pub async fn agent_get_attachment_preview(
    _main: MainWindow,
    attachments: State<'_, AttachmentService>,
    thread_id: Option<Uuid>,
    attachment_id: String,
) -> HostResult<Option<String>> {
    attachments
        .read_preview(thread_id, &attachment_id)
        .await
        .map_err(HostCommandError::from)
}

/// Submits a user prompt or structured `TurnInput` to start a new turn on `thread_id`.
#[tauri::command]
pub async fn agent_send(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    turn_id: Uuid,
    prompt: String,
    input: Option<TurnInput>,
) -> HostResult<()> {
    match input {
        Some(turn_input) => runtime
            .send_turn(thread_id, turn_id, turn_input)
            .await
            .map_err(HostCommandError::from),
        None => runtime
            .send(thread_id, turn_id, prompt)
            .await
            .map_err(HostCommandError::from),
    }
}

/// Interrupts an in-progress turn on `thread_id`.
#[tauri::command]
pub async fn agent_interrupt(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    turn_id: Uuid,
) -> HostResult<()> {
    runtime
        .interrupt(thread_id, turn_id)
        .await
        .map_err(HostCommandError::from)
}

/// Delivers a user reply to a pending blocking interaction request on `thread_id`.
#[tauri::command]
pub async fn agent_respond(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    request_id: Uuid,
    reply: InteractionReply,
) -> HostResult<()> {
    runtime
        .respond(thread_id, request_id, reply)
        .await
        .map_err(HostCommandError::from)
}

/// Returns the latest projected snapshot for `thread_id`.
#[tauri::command]
pub async fn agent_snapshot(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> HostResult<ThreadSnapshot> {
    runtime
        .snapshot(thread_id)
        .await
        .map_err(HostCommandError::from)
}

/// Fetches one bounded historical turn page strictly older or newer than `cursor`.
#[tauri::command]
pub async fn agent_get_thread_history_page(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    cursor: String,
    direction: Option<HistoryPageDirection>,
) -> HostResult<ThreadHistoryPage> {
    runtime
        .get_thread_history_page(thread_id, cursor, direction.unwrap_or_default())
        .await
        .map_err(HostCommandError::from)
}

/// Fetches a bounded contiguous history window centered on `turn_id` for cross-page search jumps.
#[tauri::command]
pub async fn agent_get_thread_history_around_turn(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    turn_id: Uuid,
) -> HostResult<ThreadHistoryPage> {
    runtime
        .get_thread_history_around_turn(thread_id, turn_id)
        .await
        .map_err(HostCommandError::from)
}

/// Fetches the full retained payload (up to 64 KiB / 32 KiB) of one historical reasoning or tool item on demand.
#[tauri::command]
pub async fn agent_get_turn_item_detail(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    turn_id: Uuid,
    item_id: String,
) -> HostResult<TurnItemDetail> {
    runtime
        .get_turn_item_detail(thread_id, turn_id, &item_id)
        .await
        .map_err(HostCommandError::from)
}

/// Subscribes a Tauri IPC channel to live thread updates after sending the initial snapshot.
#[tauri::command]
pub async fn agent_subscribe(
    _main: MainWindow,
    runtime: State<'_, AgentRuntime>,
    subscriptions: State<'_, IpcSubscriptions>,
    thread_id: Uuid,
    subscription_id: Uuid,
    events: Channel<StreamMessage>,
) -> HostResult<()> {
    let subscription = runtime
        .subscribe(thread_id)
        .await
        .map_err(HostCommandError::from)?;
    let (cancel, mut cancelled) = oneshot::channel();
    {
        let mut cancellations = subscriptions
            .cancellations
            .lock()
            .map_err(|_| subscription_state_unavailable("会话订阅状态不可用"))?;
        let Entry::Vacant(entry) = cancellations.entry(subscription_id) else {
            return Err(subscription_conflict());
        };
        events
            .send(StreamMessage::Snapshot {
                snapshot: subscription.snapshot,
            })
            .map_err(|error| {
                HostCommandError::host_with_message(
                    CommandFailureCode::HostCommandFailed,
                    stage::HOST,
                    "无法发送会话初始快照",
                    error.to_string(),
                )
            })?;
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

/// Cancels an active thread stream subscription by `subscription_id`.
#[tauri::command]
pub fn agent_unsubscribe(
    _main: MainWindow,
    subscriptions: State<'_, IpcSubscriptions>,
    subscription_id: Uuid,
) -> HostResult<()> {
    let mut cancellations = subscriptions
        .cancellations
        .lock()
        .map_err(|_| subscription_state_unavailable("会话订阅状态不可用"))?;
    if let Some(cancel) = cancellations.remove(&subscription_id) {
        let _ = cancel.send(());
    }
    Ok(())
}

crate::define_command_fragment!(
    pub(crate) const COMMAND_FRAGMENT => [
        agent_providers,
        agent_probe,
        agent_probe_instance,
        agent_list_provider_catalog,
        agent_list_instance_catalog,
        agent_workspaces,
        agent_register_workspace,
        agent_relocate_workspace,
        agent_remove_workspace,
        agent_threads,
        agent_search_threads,
        agent_create_thread,
        agent_set_thread_permission_mode,
        agent_set_thread_execution_settings,
        agent_rename_thread,
        agent_set_thread_pinned,
        agent_archive_thread,
        agent_restore_thread,
        agent_archived_threads,
        agent_preview_batch_thread_delete,
        agent_delete_archived_threads,
        agent_preview_thread_delete,
        agent_delete_thread,
        agent_storage_quota,
        agent_export_thread,
        agent_snapshot,
        agent_get_thread_history_page,
        agent_get_thread_history_around_turn,
        agent_get_turn_item_detail,
        agent_stage_attachment,
        agent_cancel_staged_attachment,
        agent_get_attachment_preview,
        agent_send,
        agent_interrupt,
        agent_respond,
        agent_subscribe,
        agent_unsubscribe,
    ]
);

#[cfg(test)]
mod tests {
    use super::*;
    use pamu_agent_runtime::model::{ThreadChange, ThreadEvent};

    /// Verifies StreamMessage serializes with the exact tagged JSON layout expected by the UI projection store.
    #[test]
    fn stream_message_serializes_snapshot_and_event_variants() {
        let thread_id = Uuid::new_v4();
        let turn_id = Uuid::new_v4();
        let snapshot_msg = StreamMessage::Snapshot {
            snapshot: ThreadSnapshot {
                thread: Thread {
                    id: thread_id,
                    workspace_id: None,
                    workspace: PathBuf::from("/tmp/demo"),
                    provider: ProviderSettings::new("claude"),
                    instance_id: "claude".into(),
                    instance_display_name: Some("Claude Code".into()),
                    instance_accent_color: None,
                    instance_deleted: false,
                    title: None,
                    title_locked: false,
                    native_session: None,
                    permission_mode: PermissionMode::ReadOnly,
                    model_id: None,
                    reasoning_effort: None,
                    pinned_at: None,
                    archived_at: None,
                    created_at: 1,
                    updated_at: 1,
                },
                seq: 3,
                turns: vec![],
                requests: vec![],
                plan: None,
                capabilities: None,
                older_cursor: None,
                has_more_history: false,
                total_turn_count: 0,
            },
        };
        let snapshot_json = serde_json::to_value(&snapshot_msg).unwrap();
        assert_eq!(snapshot_json["type"], "snapshot");
        assert_eq!(snapshot_json["snapshot"]["seq"], 3);

        let event_msg = StreamMessage::Event(ThreadEvent {
            seq: 4,
            change: ThreadChange::TextDelta {
                turn_id,
                item_id: "text-1".into(),
                text: "hi".into(),
            },
        });
        let event_json = serde_json::to_value(&event_msg).unwrap();
        assert_eq!(event_json["type"], "event");
        assert_eq!(event_json["seq"], 4);
        assert_eq!(event_json["change"]["type"], "textDelta");
        assert_eq!(event_json["change"]["itemId"], "text-1");
        assert_eq!(event_json["change"]["text"], "hi");
    }

    /// Verifies ThreadExecutionSettingsPatch distinguishes omitted fields, explicit JSON null, and string values.
    #[test]
    fn thread_execution_settings_patch_distinguishes_omitted_and_null() {
        let omitted: ThreadExecutionSettingsPatch = serde_json::from_str("{}").unwrap();
        assert_eq!(omitted.permission_mode, None);
        assert_eq!(omitted.model_id, None);
        assert_eq!(omitted.reasoning_effort, None);

        let cleared: ThreadExecutionSettingsPatch =
            serde_json::from_str(r#"{"modelId":null,"reasoningEffort":"high"}"#).unwrap();
        assert_eq!(cleared.model_id, Some(None));
        assert_eq!(cleared.reasoning_effort, Some(Some("high".to_string())));
    }
}
