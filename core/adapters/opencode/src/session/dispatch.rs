//! Turn input dispatch, model switching, prompt payload construction, and SSE event handlers
//! for an active OpenCode 2.x session.

use std::{collections::HashSet, time::Duration};

use reqwest::Method;
use serde_json::{Value, json};
use uuid::Uuid;

use doot_adapter_support::{
    attachments::{append_attachment_paths, read_inline_image_base64},
    turn::NativeOutcome,
};
use doot_provider_api::{InteractionRequest, ProviderEvent, TurnInput};

use super::{ReasoningTrack, Session};
use crate::{
    OPENCODE_MAX_INLINE_IMAGE_BYTES, OPENCODE_MAX_INLINE_TOTAL_BYTES, catalog,
    events::{self, TrackedTool},
    http::{self, Endpoint},
    interaction::{self, PendingRequest},
    policy::{self, PermissionDecision},
};

/// Upper bound in bytes tracked per reasoning item to deduplicate streamed deltas against `session.reasoning.ended`.
const MAX_REASONING_TRACK_BYTES: usize = 32 * 1024;

impl Session {
    /// Dispatches a turn either as a native OpenCode 2.x slash command (`/compact` or `/cmd`) or as a prompt.
    pub(super) async fn dispatch_turn_input(
        &mut self,
        input: &TurnInput,
    ) -> Result<(), http::HttpError> {
        let trimmed = input.prompt.trim();
        if input.attachments.is_empty()
            && let Some((name, rest)) = parse_slash_command(trimmed)
        {
            if name == "compact" {
                match self
                    .api
                    .call_raw(
                        Method::POST,
                        &["api", "session", &self.id, "compact"],
                        &[],
                        Some(json!({})),
                        Duration::from_secs(15),
                    )
                    .await
                {
                    Ok(_) => return Ok(()),
                    Err(err) if err.status == Some(404) => {}
                    Err(err) => return Err(err),
                }
            } else if self.is_known_command(name).await {
                self.api
                    .call_raw(
                        Method::POST,
                        &["api", "session", &self.id, "command"],
                        &[],
                        Some(json!({ "name": name, "text": rest })),
                        Duration::from_secs(15),
                    )
                    .await?;
                return Ok(());
            }
        }

        let payload = build_prompt_payload(input);
        self.api
            .call_raw(
                Method::POST,
                &["api", "session", &self.id, "prompt"],
                &[],
                Some(payload),
                Duration::from_secs(15),
            )
            .await?;
        Ok(())
    }

    /// Handles one OpenCode 2.x SSE event envelope belonging to this session.
    pub(super) async fn receive(&mut self, event: Value) -> Result<(), String> {
        let event = event.get("payload").unwrap_or(&event);
        let kind = event["type"].as_str().unwrap_or_default();
        let data = &event["data"];
        let session = data["sessionID"]
            .as_str()
            .or_else(|| data["form"]["sessionID"].as_str());
        if session != Some(self.id.as_str()) || self.turn.is_none() {
            return Ok(());
        }

        match kind {
            "session.execution.started" => self.started().await?,
            "session.execution.succeeded" => self.finish(NativeOutcome::Completed, None).await?,
            "session.execution.interrupted" => {
                self.finish(NativeOutcome::Interrupted, None).await?
            }
            "session.execution.failed" => {
                let (summary, failure) = events::parse_execution_failure(data);
                self.finish(NativeOutcome::Failed(summary), Some(failure))
                    .await?;
            }
            "session.text.started" => self.started().await?,
            "session.text.delta" | "session.text.ended" => {
                let key = block_key(data);
                let is_delta = kind == "session.text.delta";
                let field = if is_delta { "delta" } else { "text" };
                if let Some(text) = data[field].as_str() {
                    self.push_text(&key, text, is_delta).await?;
                }
            }
            "session.reasoning.started" => self.started().await?,
            "session.reasoning.delta" => {
                let item_id = block_key(data);
                if let Some(delta) = data["delta"].as_str() {
                    self.push_reasoning(&item_id, delta, true).await?;
                }
            }
            "session.reasoning.ended" => {
                let item_id = block_key(data);
                if let Some(full) = data["text"].as_str() {
                    self.push_reasoning(&item_id, full, false).await?;
                }
                self.complete_reasoning(&item_id).await?;
            }
            "session.tool.input.started" => {
                if data["name"].as_str() == Some("question") {
                    return Ok(());
                }
                if let Some(desc) = events::parse_tool_descriptor(data, None) {
                    self.on_tool_started(desc).await?;
                }
            }
            "session.tool.called" => {
                let fallback_name = self
                    .turn
                    .as_ref()
                    .and_then(|t| data["id"].as_str().and_then(|id| t.tools.get(id)))
                    .map(|t| t.name.clone());
                if let Some(desc) = events::parse_tool_descriptor(data, fallback_name.as_deref()) {
                    if let Some(steps) = events::parse_todo_plan(
                        &desc.tool_name,
                        data.get("input").unwrap_or(&Value::Null),
                    ) {
                        self.started().await?;
                        let turn_id = self.turn.as_ref().expect("active turn").driver.id();
                        self.emit(ProviderEvent::PlanUpdated {
                            turn_id,
                            explanation: None,
                            steps,
                        })
                        .await?;
                    }
                    self.on_tool_called(desc).await?;
                }
            }
            "session.tool.progress" => {
                if let (Some(call_id), Some(chunk)) = (
                    data["id"].as_str(),
                    events::extract_tool_progress_chunk(data),
                ) {
                    self.on_tool_progress(call_id, chunk).await?;
                }
            }
            "session.tool.success" => {
                let tracked = self
                    .turn
                    .as_ref()
                    .and_then(|t| data["id"].as_str().and_then(|id| t.tools.get(id)))
                    .cloned();
                if let Some(done) = events::parse_tool_success(data, tracked.as_ref()) {
                    self.on_tool_completed(done).await?;
                }
            }
            "session.tool.failed" => {
                if let Some(done) = events::parse_tool_failed(data) {
                    self.on_tool_completed(done).await?;
                }
            }
            "permission.asked" => self.on_permission_asked(data).await?,
            "form.created" => self.on_form_created(data).await?,
            "permission.replied" | "form.replied" | "form.cancelled" => {
                let native_id = data["requestID"]
                    .as_str()
                    .or_else(|| data["formID"].as_str())
                    .or_else(|| data["id"].as_str());
                if let Some(native_id) = native_id {
                    let turn = self.turn.as_mut().expect("active turn");
                    if let Some(request_id) = turn.driver.find_request_where(|r| r.id == native_id)
                    {
                        turn.driver.take_request(request_id);
                        self.emit(ProviderEvent::InteractionClosed { request_id })
                            .await?;
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Evaluates client-side permission policy on `permission.asked` before auto-replying or prompting.
    async fn on_permission_asked(&mut self, data: &Value) -> Result<(), String> {
        let Some(request_id) = data["id"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(());
        };
        let action = data["action"].as_str().unwrap_or_default();
        let resources = interaction::extract_resources(data);

        match policy::evaluate_permission_asked(
            self.active_permission_mode,
            &self.workspace,
            self.api.is_external,
            action,
            &resources,
        ) {
            PermissionDecision::AutoAllow => {
                let _ =
                    interaction::reply_permission(&self.api, &self.id, request_id, "once", None)
                        .await;
                Ok(())
            }
            PermissionDecision::HardReject(reason) => {
                let _ = interaction::reply_permission(
                    &self.api,
                    &self.id,
                    request_id,
                    "reject",
                    Some(reason),
                )
                .await;
                Ok(())
            }
            PermissionDecision::PromptUser => {
                if let Some((interaction, pending)) = interaction::decode_permission(data) {
                    self.open_interaction(interaction, pending).await?;
                }
                Ok(())
            }
        }
    }

    /// Opens a structured question interaction from an OpenCode 2.x `form.created` event.
    async fn on_form_created(&mut self, data: &Value) -> Result<(), String> {
        if let Some((interaction, pending)) = interaction::decode_form(data) {
            self.open_interaction(interaction, pending).await?;
        }
        Ok(())
    }

    /// Registers a pending interaction on the active turn and emits `InteractionOpened` once per native ID.
    async fn open_interaction(
        &mut self,
        interaction: doot_provider_api::Interaction,
        pending: PendingRequest,
    ) -> Result<(), String> {
        let turn = self.turn.as_mut().expect("active turn");
        if turn.driver.is_stopping()
            || turn
                .driver
                .find_request_where(|r| r.id == pending.id)
                .is_some()
        {
            return Ok(());
        }
        let request = InteractionRequest {
            id: Uuid::new_v4(),
            turn_id: turn.driver.id(),
            interaction,
        };
        turn.driver.open_request(request.id, pending);
        self.emit(ProviderEvent::InteractionOpened { request })
            .await
    }

    /// Emits `ToolCallStarted` on first sighting of a tool call ID and tracks its classification.
    async fn on_tool_started(&mut self, desc: events::ToolDescriptor) -> Result<(), String> {
        self.started().await?;
        let turn = self.turn.as_mut().expect("active turn");
        let turn_id = turn.driver.id();
        turn.tools.insert(
            desc.call_id.clone(),
            TrackedTool {
                name: desc.tool_name.clone(),
                kind: desc.kind,
            },
        );
        if !turn.started_tools.insert(desc.call_id.clone()) {
            return Ok(());
        }
        self.emit(ProviderEvent::ToolCallStarted {
            turn_id,
            call_id: desc.call_id,
            kind: desc.kind,
            tool_name: desc.tool_name,
            title: desc.title,
            command: desc.command,
            input: desc.input,
        })
        .await
    }

    /// Emits `ToolCallUpdated` with full input/title/command once arguments arrive (or starts if unseen).
    async fn on_tool_called(&mut self, desc: events::ToolDescriptor) -> Result<(), String> {
        self.started().await?;
        let already_started = self
            .turn
            .as_ref()
            .is_some_and(|t| t.started_tools.contains(&desc.call_id));
        if !already_started {
            return self.on_tool_started(desc).await;
        }
        let turn = self.turn.as_mut().expect("active turn");
        let turn_id = turn.driver.id();
        turn.tools.insert(
            desc.call_id.clone(),
            TrackedTool {
                name: desc.tool_name,
                kind: desc.kind,
            },
        );
        self.emit(ProviderEvent::ToolCallUpdated {
            turn_id,
            call_id: desc.call_id,
            kind: Some(desc.kind),
            title: Some(desc.title),
            command: desc.command,
            input: desc.input,
            status: None,
        })
        .await
    }

    /// Emits `ToolCallOutputDelta` for incremental tool progress output.
    async fn on_tool_progress(&mut self, call_id: &str, chunk: String) -> Result<(), String> {
        self.started().await?;
        let turn_id = self.turn.as_ref().expect("active turn").driver.id();
        self.emit(ProviderEvent::ToolCallOutputDelta {
            turn_id,
            call_id: call_id.to_string(),
            chunk,
        })
        .await
    }

    /// Emits `ToolCallCompleted` once per tool call ID and cleans up tracking state.
    async fn on_tool_completed(&mut self, done: events::CompletedTool) -> Result<(), String> {
        self.started().await?;
        let turn = self.turn.as_mut().expect("active turn");
        if !turn.completed_tools.insert(done.call_id.clone()) {
            return Ok(());
        }
        turn.tools.remove(&done.call_id);
        let turn_id = turn.driver.id();
        self.emit(ProviderEvent::ToolCallCompleted {
            turn_id,
            call_id: done.call_id,
            status: done.status,
            output: done.output,
            result: done.result,
            exit_code: done.exit_code,
            error: done.error,
        })
        .await
    }

    /// Appends or reconciles an assistant text block and forwards any resulting `TextDelta`.
    async fn push_text(&mut self, key: &str, text: &str, delta: bool) -> Result<(), String> {
        if text.is_empty() {
            return Ok(());
        }
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_text(key, text, delta));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Appends or reconciles a reasoning block with a 32 KiB dedup tracking bound and forwards `ReasoningDelta`.
    async fn push_reasoning(
        &mut self,
        item_id: &str,
        text: &str,
        delta: bool,
    ) -> Result<(), String> {
        if text.is_empty() {
            return Ok(());
        }
        self.started().await?;
        let turn = self.turn.as_mut().expect("active turn");
        let turn_id = turn.driver.id();
        let track = turn.reasoning_seen.entry(item_id.to_string()).or_default();
        let next = reconcile_bounded_reasoning(track, text, delta);
        if next.is_empty() {
            return Ok(());
        }
        self.emit(ProviderEvent::ReasoningDelta {
            turn_id,
            item_id: item_id.to_string(),
            text: next.to_string(),
        })
        .await
    }

    /// Emits `ReasoningCompleted` once for a finished reasoning block.
    async fn complete_reasoning(&mut self, item_id: &str) -> Result<(), String> {
        let turn = self.turn.as_mut().expect("active turn");
        if !turn.reasoning_seen.contains_key(item_id)
            || !turn.completed_reasoning.insert(item_id.to_string())
        {
            return Ok(());
        }
        let turn_id = turn.driver.id();
        self.emit(ProviderEvent::ReasoningCompleted {
            turn_id,
            item_id: item_id.to_string(),
        })
        .await
    }

    /// Checks whether `name` is advertised by the server's `/api/command` catalog, caching per session.
    async fn is_known_command(&mut self, name: &str) -> bool {
        if self.known_commands.is_none() {
            let names = catalog::fetch_command_names(&self.api, &self.directory).await;
            self.known_commands = Some(names);
        }
        self.known_commands
            .as_ref()
            .is_some_and(|commands| commands.contains(name))
    }
}

/// Switches the active session model via `POST /api/session/{id}/model`, falling back to `PATCH /api/session/{id}`.
pub(super) async fn apply_session_model(
    api: &Endpoint,
    session_id: &str,
    model_ref: &Value,
) -> Result<(), String> {
    match api
        .call_raw(
            Method::POST,
            &["api", "session", session_id, "model"],
            &[],
            Some(json!({ "model": model_ref })),
            Duration::from_secs(10),
        )
        .await
    {
        Ok(_) => Ok(()),
        Err(err) if matches!(err.status, Some(404 | 405)) => api
            .call(
                Method::PATCH,
                &["api", "session", session_id],
                Some(json!({ "model": model_ref })),
            )
            .await
            .map(|_| ()),
        Err(err) => Err(err.into_message()),
    }
}

/// Builds the OpenCode 2.x `POST /api/session/{id}/prompt` JSON body with inline data-URI images and path notes.
fn build_prompt_payload(input: &TurnInput) -> Value {
    let mut remaining_inline = OPENCODE_MAX_INLINE_TOTAL_BYTES;
    let mut inlined_ids: HashSet<&str> = HashSet::new();
    let mut files = Vec::new();

    for attachment in &input.attachments {
        if let Some((mime, b64)) = read_inline_image_base64(
            attachment,
            OPENCODE_MAX_INLINE_IMAGE_BYTES,
            &mut remaining_inline,
        ) {
            inlined_ids.insert(attachment.id.as_str());
            files.push(json!({
                "uri": format!("data:{mime};base64,{b64}"),
                "name": attachment.file_name,
                "mime": mime,
            }));
        }
    }

    let text = append_attachment_paths(&input.prompt, &input.attachments, &inlined_ids);
    let mut payload = json!({ "text": text });
    if !files.is_empty() {
        payload["files"] = Value::Array(files);
    }
    payload
}

/// Extracts a stable block key (`{assistantMessageID}:{ordinal}`) for OpenCode 2.x text/reasoning streams.
fn block_key(data: &Value) -> String {
    let msg_id = data["assistantMessageID"].as_str().unwrap_or("assistant");
    let ordinal = data["ordinal"].as_u64().unwrap_or(0);
    format!("{msg_id}:{ordinal}")
}

/// Reconciles an incremental (`delta = true`) or final full (`delta = false`) reasoning chunk against
/// a 32 KiB bounded prefix plus total emitted byte count without re-emitting bytes past the cap.
fn reconcile_bounded_reasoning<'a>(
    track: &mut ReasoningTrack,
    text: &'a str,
    delta: bool,
) -> &'a str {
    let next = if delta || track.emitted_bytes == 0 {
        text
    } else if track.emitted_bytes == track.prefix.len() {
        text.strip_prefix(track.prefix.as_str()).unwrap_or("")
    } else if text.starts_with(track.prefix.as_str())
        && text.len() > track.emitted_bytes
        && text.is_char_boundary(track.emitted_bytes)
    {
        &text[track.emitted_bytes..]
    } else {
        ""
    };
    if next.is_empty() {
        return "";
    }
    if track.prefix.len() < MAX_REASONING_TRACK_BYTES {
        let remaining = MAX_REASONING_TRACK_BYTES - track.prefix.len();
        let mut take = remaining.min(next.len());
        while take > 0 && !next.is_char_boundary(take) {
            take -= 1;
        }
        track.prefix.push_str(&next[..take]);
    }
    track.emitted_bytes = track.emitted_bytes.saturating_add(next.len());
    next
}

/// Parses a leading `/command [args]` prompt into `(command_name, remaining_text)`.
fn parse_slash_command(trimmed: &str) -> Option<(&str, &str)> {
    let rest = trimmed.strip_prefix('/')?;
    if rest.is_empty() || rest.starts_with(char::is_whitespace) {
        return None;
    }
    match rest.find(char::is_whitespace) {
        Some(idx) => Some((&rest[..idx], rest[idx..].trim_start())),
        None => Some((rest, "")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies OpenCode reasoning dedup tracking enforces the 32 KiB prefix cap on UTF-8 boundaries
    /// and does not re-emit already-streamed bytes when `session.reasoning.ended` arrives with full text.
    #[test]
    fn reasoning_dedup_buffer_caps_at_32_kib_and_deduplicates_full_ended_text() {
        let mut track = ReasoningTrack::default();
        let chunk = "思".repeat(5_000); // 15,000 bytes per chunk (3 bytes/char)
        assert_eq!(reconcile_bounded_reasoning(&mut track, &chunk, true), chunk);
        assert_eq!(reconcile_bounded_reasoning(&mut track, &chunk, true), chunk);
        assert_eq!(reconcile_bounded_reasoning(&mut track, &chunk, true), chunk);
        assert!(track.prefix.len() <= MAX_REASONING_TRACK_BYTES);
        assert_eq!(track.prefix.len(), (MAX_REASONING_TRACK_BYTES / 3) * 3);
        assert_eq!(track.emitted_bytes, 45_000);

        // Full `session.reasoning.ended` payload matching all 45,000 streamed bytes emits nothing.
        let full_streamed = format!("{chunk}{chunk}{chunk}");
        assert_eq!(
            reconcile_bounded_reasoning(&mut track, &full_streamed, false),
            ""
        );

        // If `ended` carries an extra unstreamed suffix past 45,000 bytes, only that suffix is emitted.
        let full_with_tail = format!("{full_streamed}tail");
        assert_eq!(
            reconcile_bounded_reasoning(&mut track, &full_with_tail, false),
            "tail"
        );
        assert_eq!(track.emitted_bytes, 45_004);
        assert_eq!(track.prefix.len(), MAX_REASONING_TRACK_BYTES);
    }
}
