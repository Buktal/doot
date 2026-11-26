//! Active OpenCode 2.x session lifecycle: connecting to remote or shared local servers,
//! hot-switching models and 4-tier permission rules, dispatching prompts, attachments, and native
//! slash commands, and translating SSE frames into Doot `ProviderEvent`s.

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use reqwest::Method;
use serde_json::{Value, json};
use tokio::{sync::mpsc, time::timeout};
use uuid::Uuid;

use doot_adapter_support::{
    attachments::{append_attachment_paths, read_inline_image_base64},
    failure::build_provider_failure,
    session,
    turn::{NativeOutcome, TurnDriver},
};
use doot_provider_api::{
    InteractionReply, InteractionRequest, PermissionMode, ProviderCommand, ProviderEvent,
    ProviderFailure, SessionContext, TurnInput,
};

use crate::{
    OPENCODE_MAX_INLINE_IMAGE_BYTES, OPENCODE_MAX_INLINE_TOTAL_BYTES, catalog,
    events::{self, TrackedTool},
    http::{self, Endpoint, LocalServer, LocalServers, Sse},
    interaction::{self, PendingRequest},
    policy::{self, PermissionDecision},
};

/// Active per-turn streaming, reasoning, and tool deduplication state.
struct Turn {
    driver: TurnDriver<PendingRequest>,
    reasoning_seen: HashMap<String, String>,
    completed_reasoning: HashSet<String>,
    tools: HashMap<String, TrackedTool>,
    started_tools: HashSet<String>,
    completed_tools: HashSet<String>,
}

/// Stateful OpenCode 2.x session multiplexing Doot commands against `/api/event` SSE frames.
pub(crate) struct Session {
    api: Endpoint,
    stream: Sse,
    id: String,
    workspace: PathBuf,
    directory: String,
    active_permission_mode: PermissionMode,
    active_model: (Option<String>, Option<String>),
    known_commands: Option<HashSet<String>>,
    events: mpsc::Sender<ProviderEvent>,
    turn: Option<Turn>,
}

/// Opens or resumes an OpenCode 2.x session against a remote server or shared local server.
pub(crate) async fn open(
    context: SessionContext,
    events: mpsc::Sender<ProviderEvent>,
    servers: &LocalServers,
) -> Result<(Session, Option<Arc<LocalServer>>), String> {
    let (api, server) = if let Some(url) = http::effective_server_url(&context.settings) {
        let api = Endpoint::external(url, context.settings.runtime.server_password.as_deref())?;
        api.probe_v2_version().await.map_err(|error| error.message)?;
        (api, None)
    } else {
        let server = http::acquire_local_server(servers, &context.settings, &context.workspace)
            .await
            .map_err(|error| error.message)?;
        (server.endpoint.clone(), Some(server))
    };

    let directory = context
        .workspace
        .to_str()
        .ok_or("工作目录无法用 UTF-8 表示")?
        .to_string();
    let stream = api.events().await?;

    let initial_model_ref = context
        .model_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|model_id| catalog::parse_model_ref(model_id, context.reasoning_effort.as_deref()))
        .transpose()?;

    let permissions = policy::session_permission_rules(context.permission_mode);
    let response = if let Some(id) = context.native_session.as_deref() {
        let existing = api.call(Method::GET, &["api", "session", id], None).await?;
        let _ = api
            .call(
                Method::PATCH,
                &["api", "session", id],
                Some(json!({ "permissions": permissions })),
            )
            .await;
        if let Some(ref model_ref) = initial_model_ref {
            let _ = apply_session_model(&api, id, model_ref).await;
        }
        existing
    } else {
        let mut body = json!({
            "location": { "directory": directory },
            "permissions": permissions,
        });
        if let Some(model_ref) = initial_model_ref {
            body["model"] = model_ref;
        }
        api.call(Method::POST, &["api", "session"], Some(body))
            .await?
    };

    let id = response["id"]
        .as_str()
        .ok_or("OpenCode 未返回原生会话 ID")?;
    if context
        .native_session
        .as_deref()
        .is_some_and(|expected| expected != id)
    {
        return Err("OpenCode 返回了未绑定的会话".into());
    }

    let session = Session {
        api,
        stream,
        id: id.into(),
        workspace: context.workspace,
        directory,
        active_permission_mode: context.permission_mode,
        active_model: (context.model_id, context.reasoning_effort),
        known_commands: None,
        events,
        turn: None,
    };
    Ok((session, server))
}

impl Session {
    /// Drives the bidirectional command and SSE loop until `Shutdown` or unrecoverable disconnect.
    pub(crate) async fn run(
        &mut self,
        mut input: mpsc::Receiver<ProviderCommand>,
    ) -> Result<(), String> {
        loop {
            tokio::select! {
                command = input.recv() => match command {
                    Some(ProviderCommand::Start { turn_id, input }) => self.start(turn_id, input).await?,
                    Some(ProviderCommand::Interrupt { turn_id }) => self.interrupt(turn_id).await?,
                    Some(ProviderCommand::Respond { request_id, reply }) => self.respond(request_id, reply).await?,
                    Some(ProviderCommand::Shutdown) | None => {
                        if let Some(id) = self.turn.as_ref().map(|turn| turn.driver.id()) {
                            let _ = timeout(Duration::from_secs(2), self.interrupt(id)).await;
                        }
                        return Ok(());
                    }
                },
                frame = self.stream.next() => match frame? {
                    Some(event) => self.receive(event).await?,
                    None if self.turn.is_none() => self.stream = self.api.events().await?,
                    None => return Err("OpenCode 事件流断开。可从已保存会话继续。".into()),
                },
            }
        }
    }

    /// Starts one turn, hot-switching permission rules and model selection when changed, then sends prompt or command.
    async fn start(&mut self, turn_id: Uuid, input: TurnInput) -> Result<(), String> {
        if self.turn.is_some() {
            return Err("OpenCode 已有正在执行的轮次".into());
        }
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session: self.id.clone(),
        })
        .await?;

        // Hot-switch session permission rules whenever the thread's permission mode changes.
        if input.permission_mode != self.active_permission_mode {
            let rules = policy::session_permission_rules(input.permission_mode);
            self.api
                .call(
                    Method::PATCH,
                    &["api", "session", &self.id],
                    Some(json!({ "permissions": rules })),
                )
                .await?;
            self.active_permission_mode = input.permission_mode;
        }

        // Hot-switch model and reasoning effort whenever requested settings differ from the active session.
        let desired_model = (
            input
                .model_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(ToOwned::to_owned),
            input
                .reasoning_effort
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(ToOwned::to_owned),
        );
        if desired_model.0.is_some() && desired_model != self.active_model {
            let model_ref = match catalog::parse_model_ref(
                desired_model.0.as_deref().unwrap_or_default(),
                desired_model.1.as_deref(),
            ) {
                Ok(value) => value,
                Err(error) => {
                    let failure = build_provider_failure(
                        Some("invalid_request".into()),
                        None,
                        error.clone(),
                        None,
                    );
                    let driver = TurnDriver::<PendingRequest>::new(turn_id);
                    self.emit(driver.finish_with_failure(NativeOutcome::Failed(error), Some(failure)))
                        .await?;
                    return Ok(());
                }
            };
            apply_session_model(&self.api, &self.id, &model_ref).await?;
            self.active_model = desired_model;
        }

        self.turn = Some(Turn {
            driver: TurnDriver::new(turn_id),
            reasoning_seen: HashMap::new(),
            completed_reasoning: HashSet::new(),
            tools: HashMap::new(),
            started_tools: HashSet::new(),
            completed_tools: HashSet::new(),
        });

        if let Err(err) = self.dispatch_turn_input(&input).await {
            let failure = build_provider_failure(None, err.status, err.message.clone(), None);
            self.finish(NativeOutcome::Failed(err.message), Some(failure))
                .await?;
        }
        Ok(())
    }

    /// Dispatches a turn either as a native OpenCode 2.x slash command (`/compact` or `/cmd`) or as a prompt.
    async fn dispatch_turn_input(&mut self, input: &TurnInput) -> Result<(), http::HttpError> {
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

    /// Sends an OpenCode 2.x interrupt request for the active turn and settles immediately if already idle.
    async fn interrupt(&mut self, turn_id: Uuid) -> Result<(), String> {
        let Some(turn) = self
            .turn
            .as_mut()
            .filter(|turn| turn.driver.id() == turn_id && !turn.driver.is_stopping())
        else {
            return Ok(());
        };
        turn.driver.mark_stopping();
        let response = self
            .api
            .call(
                Method::POST,
                &["api", "session", &self.id, "interrupt"],
                None,
            )
            .await?;
        if response["interrupted"] == false || response == false {
            self.finish(NativeOutcome::Interrupted, None).await?;
        }
        Ok(())
    }

    /// Forwards a user interaction reply to the matching OpenCode 2.x permission or form endpoint.
    async fn respond(&mut self, request_id: Uuid, reply: InteractionReply) -> Result<(), String> {
        let Some(request) = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.take_request(request_id))
        else {
            return Ok(());
        };
        interaction::reply(&self.api, &self.id, request, reply).await
    }

    /// Handles one OpenCode 2.x SSE event envelope belonging to this session.
    async fn receive(&mut self, event: Value) -> Result<(), String> {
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
                    if let Some(steps) =
                        events::parse_todo_plan(&desc.tool_name, data.get("input").unwrap_or(&Value::Null))
                    {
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
                let _ = interaction::reply_permission(
                    &self.api,
                    &self.id,
                    request_id,
                    "once",
                    None,
                )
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

    /// Appends or reconciles a reasoning block and forwards any resulting `ReasoningDelta`.
    async fn push_reasoning(&mut self, item_id: &str, text: &str, delta: bool) -> Result<(), String> {
        if text.is_empty() {
            return Ok(());
        }
        self.started().await?;
        let turn = self.turn.as_mut().expect("active turn");
        let turn_id = turn.driver.id();
        let seen = turn.reasoning_seen.entry(item_id.to_string()).or_default();
        let next = if delta {
            text
        } else {
            text.strip_prefix(seen.as_str()).unwrap_or("")
        };
        if next.is_empty() {
            return Ok(());
        }
        seen.push_str(next);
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

    /// Emits `TurnStarted` once on the first meaningful event of the active turn.
    async fn started(&mut self) -> Result<(), String> {
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.mark_started());
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Settles the active turn using the single terminal-state rule and attaches optional failure detail.
    async fn finish(
        &mut self,
        outcome: NativeOutcome,
        failure: Option<ProviderFailure>,
    ) -> Result<(), String> {
        if let Some(turn) = self.turn.take() {
            let event = turn.driver.finish_with_failure(outcome, failure);
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Sends one `ProviderEvent` to the runtime channel.
    async fn emit(&self, event: ProviderEvent) -> Result<(), String> {
        session::emit(&self.events, "OpenCode", event).await
    }
}

/// Switches the active session model via `POST /api/session/{id}/model`, falling back to `PATCH /api/session/{id}`.
async fn apply_session_model(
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
    let msg_id = data["assistantMessageID"]
        .as_str()
        .unwrap_or("assistant");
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
