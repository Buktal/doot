//! Turn input dispatch, model switching, prompt payload construction, and SSE event handlers
//! for an active OpenCode 2.x session.

use std::time::Duration;

use reqwest::Method;
use serde_json::{Value, json};
use uuid::Uuid;

use pamu_adapter_support::{
    attachments::prepare_prompt_attachments,
    turn::{NativeOutcome, ToolCallCompletion, ToolCallStart},
};
use pamu_provider_api::{InteractionRequest, ProviderEvent, TurnInput};

use super::Session;
use crate::{
    OPENCODE_MAX_INLINE_IMAGE_BYTES, OPENCODE_MAX_INLINE_TOTAL_BYTES, catalog, events,
    http::{self, Endpoint},
    interaction::{self, PendingRequest},
    policy::{self, PermissionDecision},
};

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
                    .and_then(|t| data["id"].as_str().and_then(|id| t.driver.tracked_tool(id)))
                    .map(|t| t.tool_name.clone());
                if let Some(desc) = events::parse_tool_descriptor(data, fallback_name.as_deref()) {
                    if let Some(steps) = events::parse_todo_plan(
                        &desc.tool_name,
                        data.get("input").unwrap_or(&Value::Null),
                    ) {
                        self.started().await?;
                        if let Some(turn_id) = self.turn.as_ref().map(|t| t.driver.id()) {
                            self.emit(ProviderEvent::PlanUpdated {
                                turn_id,
                                explanation: None,
                                steps,
                            })
                            .await?;
                        }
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
                    .and_then(|t| data["id"].as_str().and_then(|id| t.driver.tracked_tool(id)))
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
                if let Some(native_id) = native_id
                    && let Some(turn) = self.turn.as_mut()
                    && let Some(request_id) = turn.driver.find_request_where(|r| r.id == native_id)
                {
                    turn.driver.take_request(request_id);
                    self.emit(ProviderEvent::InteractionClosed { request_id })
                        .await?;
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
        interaction: pamu_provider_api::Interaction,
        pending: PendingRequest,
    ) -> Result<(), String> {
        let Some(turn) = self.turn.as_mut() else {
            return Ok(());
        };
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
    async fn on_tool_started(&mut self, desc: ToolCallStart) -> Result<(), String> {
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.start_tool(desc));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ToolCallUpdated` with full input/title/command once arguments arrive (or starts if unseen).
    async fn on_tool_called(&mut self, desc: ToolCallStart) -> Result<(), String> {
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.start_or_update_tool(desc));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ToolCallOutputDelta` for incremental tool progress output.
    async fn on_tool_progress(&mut self, call_id: &str, chunk: String) -> Result<(), String> {
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_tool_output_delta(call_id, &chunk));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ToolCallCompleted` once per tool call ID.
    async fn on_tool_completed(&mut self, done: ToolCallCompletion) -> Result<(), String> {
        self.started().await?;
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.complete_tool(done));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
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
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_reasoning(item_id, text, delta));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ReasoningCompleted` once for a finished reasoning block.
    async fn complete_reasoning(&mut self, item_id: &str) -> Result<(), String> {
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.complete_reasoning(item_id));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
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
    let prepared = prepare_prompt_attachments(
        &input.prompt,
        &input.attachments,
        true,
        OPENCODE_MAX_INLINE_IMAGE_BYTES,
        OPENCODE_MAX_INLINE_TOTAL_BYTES,
    );
    let files: Vec<Value> = prepared
        .inline_images
        .into_iter()
        .map(|image| {
            json!({
                "uri": image.data_uri(),
                "name": image.file_name,
                "mime": image.mime_type,
            })
        })
        .collect();

    let mut payload = json!({ "text": prepared.prompt_text });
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
