//! Live Pi RPC session loop: native session binding/verification, hot model and thinking-level
//! switching, `/compact` RPC handling, streaming event dispatch, and extension UI interactions.

use std::{path::PathBuf, time::Duration};

use serde_json::{Value, json};
use tokio::{sync::mpsc, time::timeout};
use uuid::Uuid;

use pamu_adapter_support::{
    process::JsonProcess,
    session,
    turn::{NativeOutcome, TurnDriver},
};
use pamu_provider_api::{
    InteractionReply, InteractionRequest, ProviderCommand, ProviderEvent, ProviderFailure,
    SessionContext, TurnInput,
};

use crate::{
    catalog::{
        ReportedModel, is_valid_thinking_level, parse_available_models, parse_compact_command,
        resolve_model_slug, rpc_request,
    },
    events::{build_pi_failure, build_prompt_payload, parse_started_tool},
    interaction,
    launch_args::pi_config,
    turn::Turn,
};

/// Timeout for startup `get_state` verification and in-session control RPCs (`set_model`, `set_thinking_level`).
const CONTROL_RPC_TIMEOUT: Duration = Duration::from_secs(15);

/// Opens a live Pi session, runs its event loop until shutdown or EOF, and emits `Disconnected`.
pub(crate) async fn run(
    mut process: JsonProcess,
    context: SessionContext,
    input: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
) {
    let init = initialize_session(&mut process, &context).await;
    let reason = match init {
        Ok(init_state) => {
            let mut session = Session {
                process,
                native_session: init_state.native_session,
                custom_models: init_state.custom_models,
                reported_models: Vec::new(),
                baseline_model: init_state.baseline_model,
                baseline_thinking: init_state.baseline_thinking,
                applied_model: None,
                applied_thinking: init_state.baseline_thinking_applied,
                events: events.clone(),
                turn: None,
            };
            let result = session.run(input).await;
            session.process.close().await;
            result.err().unwrap_or_else(|| "Pi 会话已关闭".into())
        }
        Err(reason) => {
            process.close().await;
            reason
        }
    };
    let _ = events.send(ProviderEvent::Disconnected { reason }).await;
}

/// Snapshot of verified startup state retrieved before entering the live turn loop.
struct InitialSessionState {
    native_session: String,
    custom_models: Vec<String>,
    baseline_model: Option<(String, String)>,
    baseline_thinking: Option<String>,
    baseline_thinking_applied: Option<String>,
}

/// Verifies `get_state` session file binding and captures baseline model/thinking defaults.
async fn initialize_session(
    process: &mut JsonProcess,
    context: &SessionContext,
) -> Result<InitialSessionState, String> {
    let state = timeout(
        CONTROL_RPC_TIMEOUT,
        rpc_request(process, json!({ "type": "get_state" })),
    )
    .await
    .map_err(|_| "Pi 会话初始化超时".to_string())??;

    let file = state["sessionFile"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| "Pi 未返回原生会话文件".to_string())?;
    let path = context.workspace.join(file);
    let path = dunce::canonicalize(&path).unwrap_or(path);
    let native_session = if let Some(expected) = context.native_session.as_ref() {
        let saved = PathBuf::from(expected);
        if dunce::canonicalize(&saved).unwrap_or(saved) != path {
            return Err("Pi 返回了未绑定的会话文件".into());
        }
        expected.clone()
    } else {
        path.into_os_string()
            .into_string()
            .map_err(|_| "Pi 会话文件路径无法用 UTF-8 表示".to_string())?
    };

    let baseline_model = state.get("model").and_then(|m| {
        let provider = m.get("provider")?.as_str()?.trim();
        let id = m.get("id")?.as_str()?.trim();
        (!provider.is_empty() && !id.is_empty()).then(|| (provider.to_string(), id.to_string()))
    });
    let baseline_thinking = state
        .get("thinkingLevel")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let custom_models: Vec<String> = pi_config(&context.settings)
        .map(|cfg| cfg.custom_models.clone())
        .unwrap_or_default();

    Ok(InitialSessionState {
        native_session,
        custom_models,
        baseline_model,
        baseline_thinking_applied: baseline_thinking.clone(),
        baseline_thinking,
    })
}

/// Active Pi RPC session multiplexing runtime commands against Pi stdout events.
struct Session {
    process: JsonProcess,
    native_session: String,
    custom_models: Vec<String>,
    reported_models: Vec<ReportedModel>,
    baseline_model: Option<(String, String)>,
    baseline_thinking: Option<String>,
    applied_model: Option<String>,
    applied_thinking: Option<String>,
    events: mpsc::Sender<ProviderEvent>,
    turn: Option<Turn>,
}

impl Session {
    /// Runs the bidirectional command and RPC event loop until `Shutdown` or EOF.
    async fn run(&mut self, mut input: mpsc::Receiver<ProviderCommand>) -> Result<(), String> {
        loop {
            tokio::select! {
                command = input.recv() => match command {
                    Some(ProviderCommand::Start { turn_id, input }) => self.start(turn_id, input).await?,
                    Some(ProviderCommand::Respond { request_id, reply }) => self.respond(request_id, reply).await?,
                    Some(ProviderCommand::Interrupt { turn_id }) => self.interrupt(turn_id).await?,
                    Some(ProviderCommand::Shutdown) | None => return Ok(()),
                },
                event = self.process.receive::<Value>() => self.receive(event?.ok_or("Pi 进程已退出")?).await?,
            }
        }
    }

    /// Applies hot model/thinking switches and dispatches a `prompt` or `compact` RPC turn.
    async fn start(&mut self, turn_id: Uuid, input: TurnInput) -> Result<(), String> {
        if self.turn.is_some() {
            return Err("Pi 已有正在执行的轮次".into());
        }
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session: self.native_session.clone(),
        })
        .await?;

        if let Err(error) = self
            .apply_model_and_thinking(input.model_id.as_deref(), input.reasoning_effort.as_deref())
            .await
        {
            let failure = build_pi_failure(None, error.clone(), None);
            let driver = TurnDriver::<Value>::new(turn_id);
            let event = driver.finish_with_failure(NativeOutcome::Failed(error), Some(failure));
            self.emit(event).await?;
            return Ok(());
        }

        let prompt_id = Uuid::new_v4().to_string();
        if let Some(custom_instructions) = parse_compact_command(&input.prompt) {
            let mut payload = json!({ "type": "compact", "id": prompt_id });
            if let Some(instructions) = custom_instructions {
                payload["customInstructions"] = Value::String(instructions);
            }
            self.process.send(&payload).await?;
            self.turn = Some(Turn::new(turn_id, prompt_id, true));
            return Ok(());
        }

        let payload = build_prompt_payload(&prompt_id, &input);
        self.process.send(&payload).await?;
        self.turn = Some(Turn::new(turn_id, prompt_id, false));
        Ok(())
    }

    /// Hot-switches Pi's active model (`set_model`) and thinking level (`set_thinking_level`) in-session.
    async fn apply_model_and_thinking(
        &mut self,
        model_id: Option<&str>,
        reasoning_effort: Option<&str>,
    ) -> Result<(), String> {
        let requested_model = model_id.map(str::trim).filter(|s| !s.is_empty());
        let requested_thinking = reasoning_effort
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());

        match requested_model {
            Some(slug) if self.applied_model.as_deref() != Some(slug) => {
                if !self
                    .reported_models
                    .iter()
                    .any(|m| format!("{}/{}", m.provider, m.model_id) == slug)
                {
                    self.refresh_reported_models().await;
                }
                let (provider, id) = resolve_model_slug(slug, &self.reported_models)
                    .ok_or_else(|| format!("Pi 模型标识 '{slug}' 必须为 provider/model 格式"))?;
                self.send_set_model(&provider, &id, "Pi 切换模型超时")
                    .await?;
                self.applied_model = Some(slug.to_string());
                // Pi resets thinking level to the newly selected model's default on `set_model`.
                self.applied_thinking = None;
            }
            None if self.applied_model.is_some() => {
                if let Some((provider, id)) = self.baseline_model.clone() {
                    self.send_set_model(&provider, &id, "Pi 恢复默认模型超时")
                        .await?;
                }
                self.applied_model = None;
                self.applied_thinking = None;
            }
            _ => {}
        }

        match requested_thinking {
            Some(level)
                if is_valid_thinking_level(&level)
                    && self.applied_thinking.as_deref() != Some(level.as_str()) =>
            {
                self.send_set_thinking(&level, "Pi 切换思考强度超时")
                    .await?;
                self.applied_thinking = Some(level);
            }
            None if self.baseline_thinking.is_some()
                && self.applied_thinking != self.baseline_thinking =>
            {
                if let Some(level) = self.baseline_thinking.clone()
                    && is_valid_thinking_level(&level)
                {
                    self.send_set_thinking(&level, "Pi 恢复思考强度超时")
                        .await?;
                    self.applied_thinking = Some(level);
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Sends one correlated `set_model` RPC request within the control timeout budget.
    async fn send_set_model(
        &mut self,
        provider: &str,
        model_id: &str,
        timeout_msg: &str,
    ) -> Result<(), String> {
        timeout(
            CONTROL_RPC_TIMEOUT,
            rpc_request(
                &mut self.process,
                json!({ "type": "set_model", "provider": provider, "modelId": model_id }),
            ),
        )
        .await
        .map_err(|_| timeout_msg.to_string())??;
        Ok(())
    }

    /// Sends one correlated `set_thinking_level` RPC request within the control timeout budget.
    async fn send_set_thinking(&mut self, level: &str, timeout_msg: &str) -> Result<(), String> {
        timeout(
            CONTROL_RPC_TIMEOUT,
            rpc_request(
                &mut self.process,
                json!({ "type": "set_thinking_level", "level": level }),
            ),
        )
        .await
        .map_err(|_| timeout_msg.to_string())??;
        Ok(())
    }

    /// Best-effort refreshes `reported_models` from Pi so multi-slash model slugs match accurately.
    async fn refresh_reported_models(&mut self) {
        if let Ok(Ok(data)) = timeout(
            Duration::from_secs(5),
            rpc_request(&mut self.process, json!({ "type": "get_available_models" })),
        )
        .await
        {
            let (models, reported) = parse_available_models(&data, None, &self.custom_models);
            if !reported.is_empty() {
                self.reported_models = reported;
            }
            if !models.is_empty() {
                let _ = self
                    .emit(ProviderEvent::CatalogUpdated {
                        models: Some(models),
                        slash_commands: None,
                    })
                    .await;
            }
        }
    }

    /// Sends an RPC `abort` command for the currently active turn.
    async fn interrupt(&mut self, id: Uuid) -> Result<(), String> {
        if let Some(turn) = self
            .turn
            .as_mut()
            .filter(|turn| turn.driver.id() == id && !turn.driver.is_stopping())
        {
            turn.driver.mark_stopping();
            self.process
                .send(&json!({ "type": "abort", "id": Uuid::new_v4() }))
                .await?;
        }
        Ok(())
    }

    /// Forwards the user's reply to a pending extension UI interaction request.
    async fn respond(&mut self, request_id: Uuid, reply: InteractionReply) -> Result<(), String> {
        let Some(id) = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.take_request(request_id))
        else {
            return Ok(());
        };
        self.process.send(&interaction::response(&id, reply)).await
    }

    /// Routes one incoming Pi RPC event line onto `ProviderEvent`s.
    async fn receive(&mut self, event: Value) -> Result<(), String> {
        let kind = event["type"].as_str().unwrap_or_default();
        if kind == "extension_ui_request" {
            return self.request(event).await;
        }
        if self.turn.is_none() {
            return Ok(());
        }
        match kind {
            "response" => self.handle_response(&event).await?,
            "compaction_start" => self.handle_compaction_start().await?,
            "compaction_end" => self.handle_compaction_end(&event).await?,
            "agent_start" => {
                if let Some(ev) = self.turn.as_mut().and_then(|t| t.driver.mark_started()) {
                    self.emit(ev).await?;
                }
            }
            "message_start" if event["message"]["role"] == "assistant" => {
                if let Some(turn) = self.turn.as_mut() {
                    turn.on_assistant_message_start();
                }
            }
            "message_update" => self.handle_message_update(&event).await?,
            "message_end" if event["message"]["role"] == "assistant" => {
                self.handle_message_end(&event["message"]).await?;
            }
            "tool_execution_start" => {
                if let Some(started) = parse_started_tool(&event)
                    && let Some(ev) = self.turn.as_mut().and_then(|t| t.start_tool(started))
                {
                    self.emit(ev).await?;
                }
            }
            "tool_execution_update" => {
                let events = self
                    .turn
                    .as_mut()
                    .map(|t| t.handle_tool_update(&event))
                    .unwrap_or_default();
                for ev in events {
                    self.emit(ev).await?;
                }
            }
            "tool_execution_end" => {
                let events = self
                    .turn
                    .as_mut()
                    .map(|t| t.handle_tool_end(&event))
                    .unwrap_or_default();
                for ev in events {
                    self.emit(ev).await?;
                }
            }
            "auto_retry_end" if event["success"] != true => {
                let message = event["finalError"]
                    .as_str()
                    .unwrap_or("Pi 自动重试失败")
                    .to_string();
                if let Some(turn) = self.turn.as_mut() {
                    turn.record_failure(message);
                }
            }
            "agent_settled" => {
                let (outcome, failure) = self
                    .turn
                    .as_mut()
                    .map(Turn::take_outcome)
                    .unwrap_or((NativeOutcome::Completed, None));
                self.finish(outcome, failure).await?;
            }
            _ => {}
        }
        Ok(())
    }

    /// Handles RPC responses matching the active turn's `prompt` or `compact` command.
    async fn handle_response(&mut self, event: &Value) -> Result<(), String> {
        let matches_prompt = self
            .turn
            .as_ref()
            .is_some_and(|turn| event["id"].as_str() == Some(&turn.prompt_id));
        if matches_prompt && event["success"] != true {
            let error = error_text(event);
            let failure = build_pi_failure(None, error.clone(), None);
            self.finish(NativeOutcome::Failed(error), Some(failure))
                .await?;
        }
        Ok(())
    }

    /// Marks a manual `/compact` turn started once Pi begins compaction.
    async fn handle_compaction_start(&mut self) -> Result<(), String> {
        let started = self
            .turn
            .as_mut()
            .filter(|turn| turn.is_compact)
            .and_then(|turn| turn.driver.mark_started());
        if let Some(started) = started {
            self.emit(started).await?;
        }
        Ok(())
    }

    /// Settles a manual `/compact` turn on `compaction_end`.
    async fn handle_compaction_end(&mut self, event: &Value) -> Result<(), String> {
        if !self.turn.as_ref().is_some_and(|turn| turn.is_compact) {
            return Ok(());
        }
        if let Some(started) = self.turn.as_mut().and_then(|t| t.driver.mark_started()) {
            self.emit(started).await?;
        }
        if event["aborted"] == true {
            self.finish(NativeOutcome::Interrupted, None).await?;
        } else if let Some(result) = event.get("result").filter(|v| !v.is_null()) {
            if let Some(summary) = result.get("summary").and_then(Value::as_str)
                && !summary.trim().is_empty()
            {
                self.push_text("compact", summary, true).await?;
            }
            self.finish(NativeOutcome::Completed, None).await?;
        } else {
            let msg = event["errorMessage"]
                .as_str()
                .unwrap_or("Pi 上下文压缩失败")
                .to_string();
            let failure = build_pi_failure(None, msg.clone(), None);
            self.finish(NativeOutcome::Failed(msg), Some(failure))
                .await?;
        }
        Ok(())
    }

    /// Translates `message_update` streaming text and thinking deltas/completions.
    async fn handle_message_update(&mut self, event: &Value) -> Result<(), String> {
        let delta = &event["assistantMessageEvent"];
        let delta_type = delta["type"].as_str().unwrap_or_default();
        let content_index = delta["contentIndex"].as_u64().unwrap_or(0);
        match delta_type {
            "text_delta" => {
                if let Some(text) = delta["delta"].as_str() {
                    self.push_text(&content_index.to_string(), text, true)
                        .await?;
                }
            }
            "thinking_delta" => {
                if let Some(text) = delta["delta"].as_str() {
                    let ev = self.turn.as_mut().and_then(|t| {
                        let key = t.reasoning_key(content_index);
                        t.push_reasoning(&key, text, true)
                    });
                    if let Some(ev) = ev {
                        self.emit(ev).await?;
                    }
                }
            }
            "thinking_end" => {
                let mut pending = Vec::with_capacity(2);
                if let Some(turn) = self.turn.as_mut() {
                    let key = turn.reasoning_key(content_index);
                    if let Some(full) = delta["thinking"]
                        .as_str()
                        .or_else(|| delta["content"].as_str())
                        .filter(|s| !s.is_empty())
                        && let Some(ev) = turn.push_reasoning(&key, full, false)
                    {
                        pending.push(ev);
                    }
                    if let Some(ev) = turn.complete_reasoning(&key) {
                        pending.push(ev);
                    }
                }
                for ev in pending {
                    self.emit(ev).await?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// Reconciles assistant text, reasoning blocks, and `stopReason == "error"` on `message_end`.
    async fn handle_message_end(&mut self, message: &Value) -> Result<(), String> {
        if message["stopReason"] == "error" {
            let summary = message["errorMessage"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Pi 模型请求失败")
                .to_string();
            if let Some(turn) = self.turn.as_mut() {
                turn.record_failure(summary);
            }
        }
        let Some(blocks) = message["content"].as_array() else {
            return Ok(());
        };
        let mut pending = Vec::new();
        if let Some(turn) = self.turn.as_mut() {
            for (index, block) in blocks.iter().enumerate() {
                match block["type"].as_str() {
                    Some("thinking") => {
                        let key = turn.reasoning_key(index as u64);
                        let text = block["thinking"]
                            .as_str()
                            .or_else(|| block["text"].as_str())
                            .unwrap_or("");
                        if !text.is_empty()
                            && let Some(ev) = turn.push_reasoning(&key, text, false)
                        {
                            pending.push(ev);
                        }
                        if let Some(ev) = turn.complete_reasoning(&key) {
                            pending.push(ev);
                        }
                    }
                    Some("text") => {
                        let text = block["text"].as_str().unwrap_or("");
                        if let Some(ev) = turn.driver.push_text(&index.to_string(), text, false) {
                            pending.push(ev);
                        }
                    }
                    _ => {}
                }
            }
        }
        for ev in pending {
            self.emit(ev).await?;
        }
        Ok(())
    }

    /// Translates an interactive `extension_ui_request` into `InteractionOpened` or cancels it when idle.
    async fn request(&mut self, event: Value) -> Result<(), String> {
        if !interaction::is_interactive(&event) {
            return Ok(());
        }
        let id = &event["id"];
        let Some(turn) = self.turn.as_mut().filter(|turn| !turn.driver.is_stopping()) else {
            return self.process.send(&interaction::cancel(id)).await;
        };
        let request = InteractionRequest {
            id: Uuid::new_v4(),
            turn_id: turn.driver.id(),
            interaction: interaction::decode(&event),
        };
        turn.driver.open_request(request.id, id.clone());
        self.emit(ProviderEvent::InteractionOpened { request })
            .await
    }

    /// Appends to or reconciles an assistant text block, emitting any resulting `TextDelta`.
    async fn push_text(&mut self, key: &str, text: &str, delta: bool) -> Result<(), String> {
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_text(key, text, delta));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Finishes the current turn according to the shared terminal-state rule with optional failure metadata.
    async fn finish(
        &mut self,
        outcome: NativeOutcome,
        failure: Option<ProviderFailure>,
    ) -> Result<(), String> {
        if let Some(turn) = self.turn.take() {
            self.emit(turn.finish(outcome, failure)).await?;
        }
        Ok(())
    }

    /// Forwards one `ProviderEvent` to the runtime channel.
    async fn emit(&self, event: ProviderEvent) -> Result<(), String> {
        session::emit(&self.events, "Pi", event).await
    }
}

/// Extracts a human-readable error message from a failed Pi RPC response frame.
fn error_text(event: &Value) -> String {
    event["error"].as_str().unwrap_or("Pi RPC 请求失败").into()
}
