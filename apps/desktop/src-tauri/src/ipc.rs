use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

use tauri::{Manager, State, WebviewWindow, ipc::Channel};
use tauri_plugin_dialog::{DialogExt, FilePath};
use tokio::sync::{Notify, broadcast, oneshot};
use uuid::Uuid;

use doot_agent_runtime::{
    AgentRuntime, RuntimeError, diagnostics,
    model::{
        ArchivedThreadsQuery, BatchDeleteThreadsResult, BatchThreadDeletePreview, CreateThread,
        DeleteThreadResult, HistoryPageDirection, InteractionReply, PermissionMode,
        ProviderCatalogSnapshot, ProviderDescription, ProviderSettings, ProviderStatus,
        StageAttachmentInput, StagedAttachment, StorageQuotaStatus, StreamMessage, Thread,
        ThreadDeletePreview, ThreadExportFormat, ThreadExportResult, ThreadHistoryPage,
        ThreadSearchQuery, ThreadSearchResponse, ThreadSnapshot, TurnInput, TurnItemDetail,
        Workspace,
    },
};

use crate::startup::require_main_window;

/// Tracks unacknowledged output bytes in flight over one Tauri terminal IPC channel.
/// Pauses forwarding `Output` frames once unacked bytes hit `TERMINAL_SUBSCRIBER_MAX_PENDING_BYTES`
/// so a stalled WebView triggers Rust's 256 KiB `SubscriberHub` backpressure resync.
#[derive(Default)]
pub(crate) struct TerminalAckCredit {
    unacked_bytes: AtomicUsize,
    notify: Notify,
}

impl TerminalAckCredit {
    /// Adds newly forwarded output byte count to the in-flight unacked window.
    pub(crate) fn record_sent(&self, bytes: usize) -> usize {
        self.unacked_bytes.fetch_add(bytes, Ordering::AcqRel) + bytes
    }

    /// Credits acknowledged output bytes consumed by the renderer and wakes a paused forwarder.
    pub(crate) fn ack(&self, acked_bytes: usize) {
        if acked_bytes == 0 {
            return;
        }
        let mut current = self.unacked_bytes.load(Ordering::Acquire);
        loop {
            let next = current.saturating_sub(acked_bytes);
            match self.unacked_bytes.compare_exchange_weak(
                current,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => break,
                Err(actual) => current = actual,
            }
        }
        self.notify.notify_waiters();
    }

    /// Resets unacked accounting to zero (used after forwarding a `ResyncRequired` control frame).
    pub(crate) fn reset(&self) {
        self.unacked_bytes.store(0, Ordering::Release);
        self.notify.notify_waiters();
    }

    /// Returns the current count of unacknowledged output bytes in flight.
    pub(crate) fn unacked(&self) -> usize {
        self.unacked_bytes.load(Ordering::Acquire)
    }

    /// Reports whether output forwarding must pause until the renderer acknowledges prior chunks.
    pub(crate) fn is_paused(&self, limit: usize) -> bool {
        self.unacked() >= limit
    }

    /// Waits asynchronously until `unacked_bytes` drops strictly below `limit`.
    pub(crate) async fn wait_below_limit(&self, limit: usize) {
        loop {
            let notified = self.notify.notified();
            if self.unacked() < limit {
                return;
            }
            notified.await;
        }
    }
}

/// Metadata linking one client terminal `subscription_id` to its real `SubscriberHub` ID and ack credit.
#[derive(Clone)]
pub(crate) struct TerminalStreamEntry {
    pub(crate) terminal_id: Uuid,
    pub(crate) hub_subscription_id: Uuid,
    pub(crate) credit: Arc<TerminalAckCredit>,
}

/// Registry owning active thread and terminal IPC stream cancellations plus terminal ack credit state.
#[derive(Clone, Default)]
pub struct IpcSubscriptions {
    cancellations: Arc<Mutex<HashMap<Uuid, oneshot::Sender<()>>>>,
    terminal_streams: Arc<Mutex<HashMap<Uuid, TerminalStreamEntry>>>,
}

impl IpcSubscriptions {
    /// Registers a terminal stream cancellation alongside its real `SubscriberHub` ID and ack credit.
    pub(crate) fn insert_terminal(
        &self,
        subscription_id: Uuid,
        cancel: oneshot::Sender<()>,
        entry: TerminalStreamEntry,
    ) -> Result<(), String> {
        use std::collections::hash_map::Entry;
        let mut cancellations = self
            .cancellations
            .lock()
            .map_err(|error| error.to_string())?;
        let Entry::Vacant(cancel_entry) = cancellations.entry(subscription_id) else {
            return Err("订阅 ID 已存在".into());
        };
        let mut terminals = self
            .terminal_streams
            .lock()
            .map_err(|error| error.to_string())?;
        cancel_entry.insert(cancel);
        terminals.insert(subscription_id, entry);
        Ok(())
    }

    /// Cancels and removes one terminal subscription, returning its registered `(terminal_id, hub_subscription_id)`.
    pub(crate) fn remove_terminal(
        &self,
        subscription_id: Uuid,
    ) -> Result<Option<(Uuid, Uuid)>, String> {
        let cancel = {
            let mut cancellations = self
                .cancellations
                .lock()
                .map_err(|error| error.to_string())?;
            cancellations.remove(&subscription_id)
        };
        let entry = {
            let mut terminals = self
                .terminal_streams
                .lock()
                .map_err(|error| error.to_string())?;
            terminals.remove(&subscription_id)
        };
        if let Some(cancel) = cancel {
            let _ = cancel.send(());
        }
        Ok(entry.map(|item| (item.terminal_id, item.hub_subscription_id)))
    }

    /// Credits acknowledged renderer bytes to an active terminal subscription if still registered.
    pub(crate) fn ack_terminal(&self, subscription_id: Uuid, acked_bytes: usize) {
        let credit = self.terminal_streams.lock().ok().and_then(|terminals| {
            terminals
                .get(&subscription_id)
                .map(|e| Arc::clone(&e.credit))
        });
        if let Some(credit) = credit {
            credit.ack(acked_bytes);
        }
    }

    /// Removes a finished subscription entry without signalling cancellation.
    pub(crate) fn finish(&self, subscription_id: Uuid) {
        if let Ok(mut cancellations) = self.cancellations.lock() {
            cancellations.remove(&subscription_id);
        }
        if let Ok(mut terminals) = self.terminal_streams.lock() {
            terminals.remove(&subscription_id);
        }
    }

    /// Cancels all active stream subscriptions during desktop shutdown.
    pub fn cancel_all(&self) {
        if let Ok(mut cancellations) = self.cancellations.lock() {
            for (_, cancel) in cancellations.drain() {
                let _ = cancel.send(());
            }
        }
        if let Ok(mut terminals) = self.terminal_streams.lock() {
            terminals.clear();
        }
    }
}

// Numbers every runtime failure while preserving the command error contract and optional structured error codes.
pub(crate) fn ipc_error(error: RuntimeError) -> String {
    let id = diagnostics::failure(diagnostics::stage::RUNTIME, error.summary());
    let numbered = diagnostics::numbered_message(&error, id);
    match error.error_code() {
        Some(code) => format!("{code} {numbered}"),
        None => numbered,
    }
}

#[tauri::command]
pub fn agent_providers(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
) -> Result<Vec<ProviderDescription>, String> {
    require_main_window(&window).map_err(str::to_string)?;
    Ok(runtime.providers())
}

#[tauri::command]
pub async fn agent_probe(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    settings: ProviderSettings,
) -> Result<ProviderStatus, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.probe(settings).await.map_err(ipc_error)
}

/// Probes one configured provider instance by ID, hydrating secrets and `data_dir` strictly server-side.
#[tauri::command]
pub async fn agent_probe_instance(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    probe_cache: State<'_, crate::diagnostics_bundle_ipc::ProviderProbeSummaryCache>,
    instance_id: String,
) -> Result<ProviderStatus, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let status = runtime
        .probe_instance(&instance_id)
        .await
        .map_err(ipc_error)?;
    probe_cache.record(&instance_id, &status);
    Ok(status)
}

/// Returns the cached or freshly probed model and native slash-command catalog for one provider + workspace.
#[tauri::command]
pub async fn agent_list_provider_catalog(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    settings: ProviderSettings,
    workspace_path: PathBuf,
    force_refresh: Option<bool>,
) -> Result<ProviderCatalogSnapshot, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .list_provider_catalog(settings, workspace_path, force_refresh.unwrap_or(false))
        .await
        .map_err(ipc_error)
}

/// Returns the cached or freshly probed model and slash-command catalog for one configured instance ID + workspace.
#[tauri::command]
pub async fn agent_list_instance_catalog(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    instance_id: String,
    workspace_path: PathBuf,
    force_refresh: Option<bool>,
) -> Result<ProviderCatalogSnapshot, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .list_instance_catalog(&instance_id, workspace_path, force_refresh.unwrap_or(false))
        .await
        .map_err(ipc_error)
}

/// Lists all registered local workspaces with live availability and Git branch metadata.
#[tauri::command]
pub async fn agent_workspaces(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
) -> Result<Vec<Workspace>, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.workspaces().await.map_err(ipc_error)
}

/// Canonicalizes and registers a local workspace directory without duplicating physical aliases.
#[tauri::command]
pub async fn agent_register_workspace(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    path: PathBuf,
) -> Result<Workspace, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.register_workspace(path).await.map_err(ipc_error)
}

/// Relocates a moved workspace directory and updates its bound threads in SQLite.
#[tauri::command]
pub async fn agent_relocate_workspace(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
    path: PathBuf,
) -> Result<Workspace, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .relocate_workspace(workspace_id, path)
        .await
        .map_err(ipc_error)
}

/// Removes an empty workspace from the recent list while refusing workspaces that hold threads.
#[tauri::command]
pub async fn agent_remove_workspace(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    workspace_id: Uuid,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .remove_workspace(workspace_id)
        .await
        .map_err(ipc_error)
}

#[tauri::command]
pub async fn agent_threads(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
) -> Result<Vec<Thread>, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.threads().await.map_err(ipc_error)
}

/// Searches active (non-archived) threads across titles, prompts, and assistant responses.
#[tauri::command]
pub async fn agent_search_threads(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    query: ThreadSearchQuery,
) -> Result<ThreadSearchResponse, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.search_threads(query).await.map_err(ipc_error)
}

#[tauri::command]
pub async fn agent_create_thread(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    input: CreateThread,
) -> Result<Thread, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.create_thread(input).await.map_err(ipc_error)
}

/// Renames a thread with a validated manual title (<= 120 chars) and locks it against auto-overwrite.
#[tauri::command]
pub async fn agent_rename_thread(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    title: String,
) -> Result<Thread, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .rename_thread(thread_id, title)
        .await
        .map_err(ipc_error)
}

/// Pins or unpins an active (non-archived) thread in its workspace list.
#[tauri::command]
pub async fn agent_set_thread_pinned(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    pinned: bool,
) -> Result<Thread, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .set_thread_pinned(thread_id, pinned)
        .await
        .map_err(ipc_error)
}

/// Archives an idle thread, automatically unpinning it and tearing down any idle provider session.
#[tauri::command]
pub async fn agent_archive_thread(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> Result<Thread, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.archive_thread(thread_id).await.map_err(ipc_error)
}

/// Restores an archived thread back to its workspace's active thread list.
#[tauri::command]
pub async fn agent_restore_thread(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> Result<Thread, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.restore_thread(thread_id).await.map_err(ipc_error)
}

/// Lists archived threads filtered by optional workspace, keyword, and sort order.
#[tauri::command]
pub async fn agent_archived_threads(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    query: Option<ArchivedThreadsQuery>,
) -> Result<Vec<Thread>, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .list_archived_threads(query.unwrap_or_default())
        .await
        .map_err(ipc_error)
}

/// Summarizes aggregated impact before permanently deleting a batch of threads.
#[tauri::command]
pub async fn agent_preview_batch_thread_delete(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_ids: Vec<Uuid>,
) -> Result<BatchThreadDeletePreview, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .preview_batch_thread_delete(thread_ids)
        .await
        .map_err(ipc_error)
}

/// Permanently deletes a batch of archived threads and runs bounded incremental vacuum.
#[tauri::command]
pub async fn agent_delete_archived_threads(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_ids: Vec<Uuid>,
) -> Result<BatchDeleteThreadsResult, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .delete_archived_threads(thread_ids)
        .await
        .map_err(ipc_error)
}

/// Returns local turn count, active execution state, and native session binding before thread deletion.
#[tauri::command]
pub async fn agent_preview_thread_delete(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> Result<ThreadDeletePreview, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .preview_thread_delete(thread_id)
        .await
        .map_err(ipc_error)
}

/// Safely stops any active turn/pending interaction, hard-deletes local records, and reclaims SQLite pages.
#[tauri::command]
pub async fn agent_delete_thread(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> Result<DeleteThreadResult, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.delete_thread(thread_id).await.map_err(ipc_error)
}

/// Returns current local SQLite history storage consumption and 1 GiB quota gate state.
#[tauri::command]
pub async fn agent_storage_quota(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
) -> Result<StorageQuotaStatus, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.storage_quota_status().await.map_err(ipc_error)
}

/// Exports one thread's complete history to Markdown or JSON at a user-selected native Save path.
/// The host owns the OS save dialog so the renderer can never supply arbitrary filesystem targets.
#[tauri::command]
pub async fn agent_export_thread(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    format: ThreadExportFormat,
) -> Result<ThreadExportResult, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let exported = runtime
        .export_thread_content(thread_id, format)
        .await
        .map_err(ipc_error)?;

    let (filter_label, extension) = match format {
        ThreadExportFormat::Markdown => ("Markdown", "md"),
        ThreadExportFormat::Json => ("JSON", "json"),
    };
    let (tx, rx) = oneshot::channel();
    window
        .app_handle()
        .dialog()
        .file()
        .set_parent(&window)
        .set_file_name(&exported.suggested_file_name)
        .add_filter(filter_label, &[extension])
        .save_file(move |selection| {
            let _ = tx.send(selection);
        });
    let selection = rx
        .await
        .map_err(|_| "无法读取导出文件保存路径".to_string())?;
    let Some(FilePath::Path(target_path)) = selection else {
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
        .map_err(|error| ipc_error(RuntimeError::Io(error)))?;

    Ok(ThreadExportResult {
        saved: true,
        file_path: Some(target_path.to_string_lossy().into_owned()),
        format,
        turn_count: exported.turn_count,
        bytes_written: bytes.len() as u64,
    })
}

/// Deserializes a JSON field distinguishing omitted (`None`), explicit `null` (`Some(None)`), and value (`Some(Some(T))`).
fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: serde::Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    serde::Deserialize::deserialize(deserializer).map(Some)
}

/// Partial execution settings patch for one thread (`apply_on_next_turn`).
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadExecutionSettingsPatch {
    #[serde(default)]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub model_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub reasoning_effort: Option<Option<String>>,
}

/// Updates a thread's persisted permission mode (taking effect on the next submitted turn).
#[tauri::command]
pub async fn agent_set_thread_permission_mode(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    permission_mode: PermissionMode,
) -> Result<Thread, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .set_thread_permission_mode(thread_id, permission_mode)
        .await
        .map_err(ipc_error)
}

/// Updates a thread's persisted permission mode, model, and/or reasoning effort (`apply_on_next_turn`).
#[tauri::command]
pub async fn agent_set_thread_execution_settings(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    patch: ThreadExecutionSettingsPatch,
) -> Result<Thread, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .set_thread_execution_settings(
            thread_id,
            patch.permission_mode,
            patch.model_id,
            patch.reasoning_effort,
        )
        .await
        .map_err(ipc_error)
}

/// Phase-1 attachment staging command writing validated inputs into `<data>/attachments/staged/`.
#[tauri::command]
pub async fn agent_stage_attachment(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    scope_key: String,
    staging_id: Option<String>,
    input: StageAttachmentInput,
) -> Result<StagedAttachment, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .stage_attachment(scope_key, staging_id, input)
        .await
        .map_err(ipc_error)
}

/// Cancels an in-flight staging job or deletes an already-staged pending attachment file.
#[tauri::command]
pub async fn agent_cancel_staged_attachment(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    attachment_id: String,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .cancel_staged_attachment(&attachment_id)
        .await
        .map_err(ipc_error)
}

/// Reads an image attachment preview as a bounded `data:<mime>;base64,...` URL from claimed or staged storage.
#[tauri::command]
pub async fn agent_get_attachment_preview(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Option<Uuid>,
    attachment_id: String,
) -> Result<Option<String>, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .get_attachment_preview(thread_id, &attachment_id)
        .await
        .map_err(ipc_error)
}

#[tauri::command]
pub async fn agent_send(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    turn_id: Uuid,
    prompt: String,
    input: Option<TurnInput>,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    match input {
        Some(turn_input) => runtime
            .send_turn(thread_id, turn_id, turn_input)
            .await
            .map_err(ipc_error),
        None => runtime
            .send(thread_id, turn_id, prompt)
            .await
            .map_err(ipc_error),
    }
}

#[tauri::command]
pub async fn agent_interrupt(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    turn_id: Uuid,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .interrupt(thread_id, turn_id)
        .await
        .map_err(ipc_error)
}

#[tauri::command]
pub async fn agent_respond(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    request_id: Uuid,
    reply: InteractionReply,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .respond(thread_id, request_id, reply)
        .await
        .map_err(ipc_error)
}

#[tauri::command]
pub async fn agent_snapshot(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
) -> Result<ThreadSnapshot, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime.snapshot(thread_id).await.map_err(ipc_error)
}

/// Fetches one bounded historical turn page strictly older or newer than `cursor`.
#[tauri::command]
pub async fn agent_get_thread_history_page(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    cursor: String,
    direction: Option<HistoryPageDirection>,
) -> Result<ThreadHistoryPage, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .get_thread_history_page(thread_id, cursor, direction.unwrap_or_default())
        .await
        .map_err(ipc_error)
}

/// Fetches a bounded contiguous history window centered on `turn_id` for cross-page search jumps.
#[tauri::command]
pub async fn agent_get_thread_history_around_turn(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    turn_id: Uuid,
) -> Result<ThreadHistoryPage, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .get_thread_history_around_turn(thread_id, turn_id)
        .await
        .map_err(ipc_error)
}

/// Fetches the full retained payload (up to 64 KiB / 32 KiB) of one historical reasoning or tool item on demand.
#[tauri::command]
pub async fn agent_get_turn_item_detail(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    thread_id: Uuid,
    turn_id: Uuid,
    item_id: String,
) -> Result<TurnItemDetail, String> {
    require_main_window(&window).map_err(str::to_string)?;
    runtime
        .get_turn_item_detail(thread_id, turn_id, &item_id)
        .await
        .map_err(ipc_error)
}

#[tauri::command]
pub async fn agent_subscribe(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    subscriptions: State<'_, IpcSubscriptions>,
    thread_id: Uuid,
    subscription_id: Uuid,
    events: Channel<StreamMessage>,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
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
    window: WebviewWindow,
    subscriptions: State<'_, IpcSubscriptions>,
    subscription_id: Uuid,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    let mut cancellations = subscriptions
        .cancellations
        .lock()
        .map_err(|error| error.to_string())?;
    if let Some(cancel) = cancellations.remove(&subscription_id) {
        let _ = cancel.send(());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use doot_agent_runtime::model::{ThreadChange, ThreadEvent};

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
