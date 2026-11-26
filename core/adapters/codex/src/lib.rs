// Codex adapter: connects to `codex app-server` over stdio with version-negotiated JSON-RPC,
// covering multi-thread reuse, structured reasoning/tool/plan events, approval reverse requests,
// and native session resume.
mod catalog;
mod events;
mod interaction;
mod probe;

use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    time::Duration,
};

use serde_json::{Value, json};
use tokio::{sync::mpsc, time::timeout};
use uuid::Uuid;

use doot_adapter_support::{
    attachments::{append_attachment_paths, read_inline_image_base64},
    failure::build_provider_failure,
    process::{self, JsonProcess},
    session,
    turn::{NativeOutcome, TurnDriver},
};
use doot_provider_api::{
    InteractionReply, PermissionMode, ProviderAdapter, ProviderCapabilities, ProviderCatalog,
    ProviderCommand, ProviderDescription, ProviderEvent, ProviderFailure, ProviderFuture,
    ProviderSession, ProviderSettings, ProviderStatus, SessionContext, ToolKind, TurnInput,
};
use interaction::PendingRequest;

pub struct CodexAdapter;

impl ProviderAdapter for CodexAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "codex",
            name: "Codex",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
                approval: true,
                question: true,
                resume: true,
                image_inline: true,
                pdf_inline: false,
                max_inline_attachment_bytes: Some(20 * 1024 * 1024),
                max_inline_total_bytes: Some(50 * 1024 * 1024),
                model_catalog: true,
                slash_commands: false,
                hot_switch_model: true,
                hot_switch_permission: true,
            },
        }
    }

    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(probe::run_probe(settings))
    }

    fn list_catalog(
        &self,
        workspace: PathBuf,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ProviderCatalog, String>> {
        Box::pin(catalog::run_list_catalog(workspace, settings))
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        Box::pin(async move {
            let path = locate(&context.settings)?;
            let mut command = process::cli_command(&path)?;
            command.arg("app-server").current_dir(&context.workspace);
            let process = JsonProcess::spawn(command)?;
            let (commands, input) = mpsc::channel(64);
            let (output, events) = mpsc::channel(128);
            tokio::spawn(run(process, context, input, output));
            Ok(ProviderSession { commands, events })
        })
    }
}

pub(crate) fn locate(settings: &ProviderSettings) -> Result<PathBuf, String> {
    let mut fallbacks = Vec::new();
    if let Some(dir) = process::local_app_data_dir() {
        fallbacks.push(
            dir.join("Programs")
                .join("OpenAI")
                .join("Codex")
                .join("bin"),
        );
    }
    if let Some(dir) = process::local_bin_dir() {
        fallbacks.push(dir);
    }
    process::resolve_executable_with_fallbacks(
        "codex",
        settings.executable_path.as_deref(),
        &fallbacks,
        |path| process::npm_entry(path, &["@openai/codex/bin/codex.js"]),
    )
}

pub(crate) struct Peer {
    pub(crate) process: JsonProcess,
    next_request: u64,
}

impl Peer {
    /// Creates a new JSON-RPC peer wrapping an active `codex app-server` process.
    pub(crate) fn new(process: JsonProcess) -> Self {
        Self {
            process,
            next_request: 0,
        }
    }

    async fn send(&mut self, method: &str, params: Value) -> Result<u64, String> {
        self.next_request += 1;
        let id = self.next_request;
        self.process
            .send(&json!({ "id": id, "method": method, "params": params }))
            .await?;
        Ok(id)
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.call_within(method, params, Duration::from_secs(20))
            .await
    }

    /// Sends a JSON-RPC request and awaits its matching response within a caller-supplied deadline.
    pub(crate) async fn call_within(
        &mut self,
        method: &str,
        params: Value,
        deadline: Duration,
    ) -> Result<Value, String> {
        let id = self.send(method, params).await?;
        timeout(deadline, async {
            loop {
                let frame: Value = self.process.receive().await?.ok_or("Codex 进程已退出")?;
                if frame.get("method").is_none() && frame["id"].as_u64() == Some(id) {
                    return unpack(frame);
                }
                if let Some(id) = frame.get("id").filter(|_| frame.get("method").is_some()) {
                    self.reject(id).await?;
                }
            }
        })
        .await
        .map_err(|_| format!("Codex 的 {method} 请求超时"))?
    }

    async fn reject(&mut self, id: &Value) -> Result<(), String> {
        self.process
            .send(&json!({
                "id": id,
                "error": { "code": -32601, "message": "This interaction is unavailable" },
            }))
            .await
    }
}

fn unpack(frame: Value) -> Result<Value, String> {
    if let Some(error) = frame.get("error") {
        return Err(error["message"].as_str().unwrap_or("Codex 请求失败").into());
    }
    Ok(frame.get("result").cloned().unwrap_or(Value::Null))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReasoningChannel {
    Summary,
    Content,
}

struct Turn {
    driver: TurnDriver<PendingRequest>,
    start_request: u64,
    native: Option<String>,
    interrupt_request: Option<u64>,
    reasoning_seen: HashMap<String, String>,
    reasoning_channel: HashMap<String, ReasoningChannel>,
    completed_reasoning: HashSet<String>,
    started_tools: HashSet<String>,
    completed_tools: HashSet<String>,
    last_failure: Option<ProviderFailure>,
}

struct Session {
    peer: Peer,
    workspace: PathBuf,
    native_session: String,
    last_permission_mode: Option<PermissionMode>,
    turn: Option<Turn>,
    last_native_turn: Option<String>,
    events: mpsc::Sender<ProviderEvent>,
}

/// Maximum per-image and cumulative inline byte budgets for Codex `turn/start` data URL images.
const CODEX_MAX_INLINE_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const CODEX_MAX_INLINE_TOTAL_BYTES: u64 = 50 * 1024 * 1024;

/// Builds Codex `turn/start` `input` items: text with appended claimed paths plus data URL image blocks.
fn build_codex_turn_input(input: &TurnInput) -> Vec<Value> {
    let mut remaining_inline = CODEX_MAX_INLINE_TOTAL_BYTES;
    let mut inlined_ids: HashSet<&str> = HashSet::new();
    let mut image_items = Vec::new();

    for attachment in &input.attachments {
        if let Some((mime, b64)) = read_inline_image_base64(
            attachment,
            CODEX_MAX_INLINE_IMAGE_BYTES,
            &mut remaining_inline,
        ) {
            inlined_ids.insert(attachment.id.as_str());
            image_items.push(json!({
                "type": "image",
                "url": format!("data:{mime};base64,{b64}"),
            }));
        }
    }

    let prompt_text = append_attachment_paths(&input.prompt, &input.attachments, &inlined_ids);
    let mut items = Vec::with_capacity(1 + image_items.len());
    items.push(json!({ "type": "text", "text": prompt_text }));
    items.extend(image_items);
    items
}

/// Maps a Doot `PermissionMode` to Codex app-server's per-turn `(approvalPolicy, sandboxPolicy)` pair.
fn codex_turn_policy(mode: PermissionMode) -> (Value, Value) {
    match mode {
        PermissionMode::ReadOnly => (json!("untrusted"), json!({ "type": "readOnly" })),
        PermissionMode::Ask => (json!("untrusted"), json!({ "type": "workspaceWrite" })),
        PermissionMode::AutoEdit => (json!("on-request"), json!({ "type": "workspaceWrite" })),
        PermissionMode::FullAccess => (
            // Preserve user interaction prompts (`mcp_elicitations`) while allowing tool execution without blocking.
            json!({
                "granular": {
                    "mcp_elicitations": true,
                    "request_permissions": false,
                    "rules": false,
                    "sandbox_approval": false,
                    "skill_approval": false,
                }
            }),
            json!({ "type": "dangerFullAccess" }),
        ),
    }
}

async fn run(
    process: JsonProcess,
    context: SessionContext,
    input: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
) {
    let mut peer = Peer {
        process,
        next_request: 0,
    };
    let workspace = context.workspace.clone();
    let result = open(&mut peer, context).await;
    let reason = match result {
        Ok(native_session) => {
            let mut session = Session {
                peer,
                workspace,
                native_session,
                last_permission_mode: None,
                turn: None,
                last_native_turn: None,
                events: events.clone(),
            };
            let result = session.run(input).await;
            session.peer.process.close().await;
            result.err().unwrap_or_else(|| "Codex 会话已关闭".into())
        }
        Err(error) => {
            peer.process.close().await;
            error
        }
    };
    let _ = events.send(ProviderEvent::Disconnected { reason }).await;
}

async fn open(peer: &mut Peer, context: SessionContext) -> Result<String, String> {
    peer.call(
        "initialize",
        json!({
            "clientInfo": { "name": "doot", "title": "Doot", "version": env!("CARGO_PKG_VERSION") },
            "capabilities": { "experimentalApi": true },
        }),
    )
    .await?;
    peer.process
        .send(&json!({ "method": "initialized" }))
        .await?;
    let cwd = context.workspace;
    let result = match context.native_session.as_ref() {
        Some(id) => {
            peer.call("thread/resume", json!({ "threadId": id, "cwd": cwd }))
                .await?
        }
        None => peer.call("thread/start", json!({ "cwd": cwd })).await?,
    };
    let native_session = result["thread"]["id"]
        .as_str()
        .ok_or("Codex 未返回原生线程 ID")?;
    if context
        .native_session
        .is_some_and(|id| native_session != id)
    {
        return Err("Codex 返回了未绑定的线程".into());
    }
    Ok(native_session.into())
}

impl Session {
    async fn run(&mut self, mut input: mpsc::Receiver<ProviderCommand>) -> Result<(), String> {
        loop {
            tokio::select! {
                command = input.recv() => match command {
                    Some(ProviderCommand::Start { turn_id, input }) => self.start(turn_id, input).await?,
                    Some(ProviderCommand::Interrupt { turn_id }) => self.interrupt(turn_id).await?,
                    Some(ProviderCommand::Respond { request_id, reply }) => self.respond(request_id, reply).await?,
                    Some(ProviderCommand::Shutdown) | None => return Ok(()),
                },
                frame = self.peer.process.receive::<Value>() => {
                    self.receive(frame?.ok_or("Codex 进程已退出")?).await?;
                },
            }
        }
    }

    async fn start(&mut self, turn_id: Uuid, input: TurnInput) -> Result<(), String> {
        if self.turn.is_some() {
            return Err("Codex 已有正在执行的轮次".into());
        }
        // Invalidate session-level cached approvals whenever permission mode changes between turns.
        if self
            .last_permission_mode
            .is_some_and(|prev| prev != input.permission_mode)
        {
            self.peer
                .call(
                    "thread/resume",
                    json!({
                        "threadId": self.native_session,
                        "cwd": self.workspace,
                    }),
                )
                .await?;
        }
        self.last_permission_mode = Some(input.permission_mode);
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session: self.native_session.clone(),
        })
        .await?;
        let (approval_policy, sandbox_policy) = codex_turn_policy(input.permission_mode);
        let codex_input = build_codex_turn_input(&input);
        let mut params = json!({
            "threadId": self.native_session,
            "input": codex_input,
            "approvalPolicy": approval_policy,
            "sandboxPolicy": sandbox_policy,
        });
        if let Some(model_id) = input.model_id.as_deref().filter(|v| !v.trim().is_empty()) {
            params["model"] = json!(model_id);
        }
        if let Some(effort) = input
            .reasoning_effort
            .as_deref()
            .filter(|v| !v.trim().is_empty())
        {
            params["effort"] = json!(effort);
        }
        let start_request = self.peer.send("turn/start", params).await?;
        self.turn = Some(Turn {
            driver: TurnDriver::new(turn_id),
            start_request,
            native: None,
            interrupt_request: None,
            reasoning_seen: HashMap::new(),
            reasoning_channel: HashMap::new(),
            completed_reasoning: HashSet::new(),
            started_tools: HashSet::new(),
            completed_tools: HashSet::new(),
            last_failure: None,
        });
        Ok(())
    }

    async fn interrupt(&mut self, id: Uuid) -> Result<(), String> {
        let Some(turn) = self.turn.as_mut().filter(|turn| turn.driver.id() == id) else {
            return Ok(());
        };
        if !turn.driver.mark_stopping() {
            return Ok(());
        }
        if let Some(native) = turn
            .native
            .as_ref()
            .filter(|_| turn.interrupt_request.is_none())
        {
            turn.interrupt_request = Some(
                self.peer
                    .send(
                        "turn/interrupt",
                        json!({
                            "threadId": self.native_session,
                            "turnId": native,
                        }),
                    )
                    .await?,
            );
        }
        Ok(())
    }

    async fn respond(&mut self, request_id: Uuid, reply: InteractionReply) -> Result<(), String> {
        let Some(request) = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.take_request(request_id))
        else {
            return Ok(());
        };
        let Some(result) = request.result(reply) else {
            return self.peer.reject(&request.native_id).await;
        };
        self.peer
            .process
            .send(&json!({ "id": request.native_id, "result": result }))
            .await
    }

    async fn receive(&mut self, frame: Value) -> Result<(), String> {
        if let Some(method) = frame["method"].as_str() {
            let params = &frame["params"];
            if let Some(id) = frame.get("id") {
                return self.request(id, method, params).await;
            }
            if params["threadId"].as_str() == Some(&self.native_session) {
                self.notification(method, params).await?;
            }
            return Ok(());
        }
        let Some(turn) = self.turn.as_ref() else {
            return Ok(());
        };
        let request_id = frame["id"].as_u64();
        if request_id == Some(turn.start_request) {
            match unpack(frame) {
                Ok(response) => self.started(&response["turn"]).await?,
                Err(error) => {
                    let failure = build_provider_failure(None, None, error.clone(), None);
                    self.finish(NativeOutcome::Failed(error), Some(failure))
                        .await?
                }
            }
        } else if request_id.is_some() && request_id == turn.interrupt_request {
            unpack(frame)?;
        }
        Ok(())
    }

    async fn request(&mut self, id: &Value, method: &str, params: &Value) -> Result<(), String> {
        if params["threadId"].as_str() != Some(&self.native_session) {
            return self.peer.reject(id).await;
        }
        let Some(turn) = self.turn.as_mut().filter(|turn| {
            params["turnId"].as_str() == turn.native.as_deref() && !turn.driver.is_stopping()
        }) else {
            return self.peer.reject(id).await;
        };
        let Some((interaction, pending)) = interaction::decode(id.clone(), method, params) else {
            return self.peer.reject(id).await;
        };
        let request = doot_provider_api::InteractionRequest {
            id: Uuid::new_v4(),
            turn_id: turn.driver.id(),
            interaction,
        };
        turn.driver.open_request(request.id, pending);
        self.emit(ProviderEvent::InteractionOpened { request })
            .await
    }

    async fn notification(&mut self, method: &str, params: &Value) -> Result<(), String> {
        match method {
            "turn/started" => self.started(&params["turn"]).await,
            "turn/completed" if self.matches_turn(params["turn"]["id"].as_str()) => {
                let turn = &params["turn"];
                if let Some(items) = turn["items"].as_array() {
                    for item in items {
                        self.complete_item(item).await?;
                    }
                }
                match turn["status"].as_str() {
                    Some("completed") => self.finish(NativeOutcome::Completed, None).await,
                    Some("interrupted") => self.finish(NativeOutcome::Interrupted, None).await,
                    _ => {
                        let fallback_failure =
                            self.turn.as_mut().and_then(|t| t.last_failure.take());
                        let failure = if !turn["error"].is_null() {
                            events::parse_codex_failure(&turn["error"], "Codex 未能完成本轮")
                        } else if let Some(captured) = fallback_failure {
                            captured
                        } else {
                            build_provider_failure(None, None, "Codex 未能完成本轮", None)
                        };
                        let summary = failure.summary.clone();
                        self.finish(NativeOutcome::Failed(summary), Some(failure))
                            .await
                    }
                }
            }
            "turn/plan/updated" if self.matches_turn(params["turnId"].as_str()) => {
                let Some(turn_id) = self.turn.as_ref().map(|t| t.driver.id()) else {
                    return Ok(());
                };
                if let Some(event) = events::parse_plan_update(turn_id, params) {
                    self.emit(event).await?;
                }
                Ok(())
            }
            "item/started" if self.matches_turn(params["turnId"].as_str()) => {
                self.start_item(&params["item"]).await
            }
            "item/reasoning/summaryTextDelta" if self.matches_turn(params["turnId"].as_str()) => {
                if let (Some(item), Some(text)) =
                    (params["itemId"].as_str(), params["delta"].as_str())
                {
                    self.push_reasoning(item, text, true, Some(ReasoningChannel::Summary))
                        .await?;
                }
                Ok(())
            }
            "item/reasoning/textDelta" if self.matches_turn(params["turnId"].as_str()) => {
                if let (Some(item), Some(text)) =
                    (params["itemId"].as_str(), params["delta"].as_str())
                {
                    self.push_reasoning(item, text, true, Some(ReasoningChannel::Content))
                        .await?;
                }
                Ok(())
            }
            "item/commandExecution/outputDelta" if self.matches_turn(params["turnId"].as_str()) => {
                if let (Some(item), Some(chunk)) =
                    (params["itemId"].as_str(), params["delta"].as_str())
                {
                    self.push_tool_output(item, chunk, ToolKind::Command, "commandExecution")
                        .await?;
                }
                Ok(())
            }
            "item/fileChange/outputDelta" if self.matches_turn(params["turnId"].as_str()) => {
                if let (Some(item), Some(chunk)) =
                    (params["itemId"].as_str(), params["delta"].as_str())
                {
                    self.push_tool_output(item, chunk, ToolKind::FileChange, "fileChange")
                        .await?;
                }
                Ok(())
            }
            "item/agentMessage/delta" if self.matches_turn(params["turnId"].as_str()) => {
                if let (Some(item), Some(text)) =
                    (params["itemId"].as_str(), params["delta"].as_str())
                {
                    self.push(item, text, true).await?;
                }
                Ok(())
            }
            "item/completed" if self.matches_turn(params["turnId"].as_str()) => {
                self.complete_item(&params["item"]).await
            }
            "error" => {
                // Retain the latest structured turn error so `turn/completed` inherits code/HTTP info.
                let matches = params["turnId"]
                    .as_str()
                    .is_none_or(|id| self.matches_turn(Some(id)));
                if matches && let Some(turn) = self.turn.as_mut() {
                    turn.last_failure = Some(events::parse_codex_failure(
                        &params["error"],
                        "Codex 执行失败",
                    ));
                }
                Ok(())
            }
            "serverRequest/resolved" => {
                let resolved = self.turn.as_mut().and_then(|turn| {
                    let id = turn
                        .driver
                        .find_request_where(|request| request.native_id == params["requestId"])?;
                    turn.driver.take_request(id).map(|_| id)
                });
                if let Some(request_id) = resolved {
                    self.emit(ProviderEvent::InteractionClosed { request_id })
                        .await?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    async fn started(&mut self, value: &Value) -> Result<(), String> {
        let Some(native) = value["id"].as_str() else {
            return Ok(());
        };
        let Some(turn) = self.turn.as_mut().filter(|turn| turn.native.is_none()) else {
            return Ok(());
        };
        if Some(native) == self.last_native_turn.as_deref() {
            return Ok(());
        }
        turn.native = Some(native.into());
        let started = turn.driver.mark_started();
        let stopping = turn.driver.is_stopping();
        let id = turn.driver.id();
        if let Some(started) = started {
            self.emit(started).await?;
        }
        if stopping {
            self.interrupt(id).await?;
        }
        Ok(())
    }

    fn matches_turn(&self, native: Option<&str>) -> bool {
        native.is_some()
            && self
                .turn
                .as_ref()
                .is_some_and(|turn| turn.native.as_deref() == native)
    }

    /// Handles an `item/started` notification for reasoning and tool items.
    async fn start_item(&mut self, item: &Value) -> Result<(), String> {
        let Some(item_type) = item["type"].as_str() else {
            return Ok(());
        };
        if item_type == "reasoning" {
            if let Some(id) = item["id"].as_str() {
                let prefer_content = self.turn.as_ref().is_some_and(|t| {
                    t.reasoning_channel.get(id) == Some(&ReasoningChannel::Content)
                });
                let text = events::extract_reasoning_text(item, prefer_content);
                if !text.is_empty() {
                    self.push_reasoning(id, &text, false, None).await?;
                }
            }
            return Ok(());
        }
        if let Some(started) = events::parse_started_tool(item) {
            self.emit_tool_started(started).await?;
        }
        Ok(())
    }

    // Authoritative item completion: reconciles assistant text, reasoning blocks, and tool calls without duplicates.
    async fn complete_item(&mut self, item: &Value) -> Result<(), String> {
        let Some(item_type) = item["type"].as_str() else {
            return Ok(());
        };
        if item_type == "agentMessage" {
            if let (Some(id), Some(text)) = (item["id"].as_str(), item["text"].as_str()) {
                self.push(id, text, false).await?;
            }
            return Ok(());
        }
        if item_type == "reasoning" {
            if let Some(id) = item["id"].as_str() {
                let prefer_content = self.turn.as_ref().is_some_and(|t| {
                    t.reasoning_channel.get(id) == Some(&ReasoningChannel::Content)
                });
                let text = events::extract_reasoning_text(item, prefer_content);
                if !text.is_empty() {
                    self.push_reasoning(id, &text, false, None).await?;
                }
                self.complete_reasoning(id).await?;
            }
            return Ok(());
        }
        if events::is_tool_item_type(item_type) {
            if let Some(started) = events::parse_started_tool(item) {
                self.emit_tool_started(started).await?;
            }
            if let Some(completed) = events::parse_completed_tool(item) {
                let event = self.turn.as_mut().and_then(|turn| {
                    if !turn.completed_tools.insert(completed.call_id.clone()) {
                        return None;
                    }
                    Some(ProviderEvent::ToolCallCompleted {
                        turn_id: turn.driver.id(),
                        call_id: completed.call_id,
                        status: completed.status,
                        output: completed.output,
                        result: completed.result,
                        exit_code: completed.exit_code,
                        error: completed.error,
                    })
                });
                if let Some(event) = event {
                    self.emit(event).await?;
                }
            }
        }
        Ok(())
    }

    /// Emits `ToolCallStarted` once per call ID so late or repeated items never duplicate rows.
    async fn emit_tool_started(&mut self, started: events::StartedTool) -> Result<(), String> {
        let event = self.turn.as_mut().and_then(|turn| {
            if !turn.started_tools.insert(started.call_id.clone()) {
                return None;
            }
            Some(ProviderEvent::ToolCallStarted {
                turn_id: turn.driver.id(),
                call_id: started.call_id,
                kind: started.kind,
                tool_name: started.tool_name,
                title: started.title,
                command: started.command,
                input: started.input,
            })
        });
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Appends or reconciles reasoning text for an item, keeping summary/content streams separated within a 32 KiB tracker.
    async fn push_reasoning(
        &mut self,
        key: &str,
        text: &str,
        delta: bool,
        channel: Option<ReasoningChannel>,
    ) -> Result<(), String> {
        const MAX_REASONING_TRACK_BYTES: usize = 32 * 1024;
        let event = self.turn.as_mut().and_then(|turn| {
            if let Some(incoming) = channel {
                match turn.reasoning_channel.get(key).copied() {
                    Some(existing) if existing != incoming => return None,
                    None => {
                        turn.reasoning_channel.insert(key.to_string(), incoming);
                    }
                    _ => {}
                }
            }
            let seen = turn.reasoning_seen.entry(key.to_string()).or_default();
            let addition = if delta {
                text
            } else if let Some(tail) = text.strip_prefix(seen.as_str()) {
                tail
            } else if seen.is_empty() {
                text
            } else {
                ""
            };
            if addition.is_empty() {
                return None;
            }
            if seen.len() < MAX_REASONING_TRACK_BYTES {
                let remaining = MAX_REASONING_TRACK_BYTES - seen.len();
                let mut take = remaining.min(addition.len());
                while take > 0 && !addition.is_char_boundary(take) {
                    take -= 1;
                }
                seen.push_str(&addition[..take]);
            }
            Some(ProviderEvent::ReasoningDelta {
                turn_id: turn.driver.id(),
                item_id: key.to_string(),
                text: addition.to_string(),
            })
        });
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Emits `ReasoningCompleted` once for a reasoning item that received text.
    async fn complete_reasoning(&mut self, key: &str) -> Result<(), String> {
        let event = self.turn.as_mut().and_then(|turn| {
            if !turn.reasoning_seen.contains_key(key)
                || !turn.completed_reasoning.insert(key.to_string())
            {
                return None;
            }
            Some(ProviderEvent::ReasoningCompleted {
                turn_id: turn.driver.id(),
                item_id: key.to_string(),
            })
        });
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    /// Forwards a streaming tool output chunk, starting the tool call first if no `item/started` arrived.
    async fn push_tool_output(
        &mut self,
        call_id: &str,
        chunk: &str,
        fallback_kind: ToolKind,
        fallback_name: &str,
    ) -> Result<(), String> {
        if chunk.is_empty() {
            return Ok(());
        }
        self.emit_tool_started(events::StartedTool {
            call_id: call_id.to_string(),
            kind: fallback_kind,
            tool_name: fallback_name.to_string(),
            title: fallback_name.to_string(),
            command: None,
            input: None,
        })
        .await?;
        if let Some(turn_id) = self.turn.as_ref().map(|t| t.driver.id()) {
            self.emit(ProviderEvent::ToolCallOutputDelta {
                turn_id,
                call_id: call_id.to_string(),
                chunk: chunk.to_string(),
            })
            .await?;
        }
        Ok(())
    }

    // Appends to or reconciles a text block, forwarding the TextDelta produced by the skeleton.
    async fn push(&mut self, key: &str, text: &str, delta: bool) -> Result<(), String> {
        let event = self
            .turn
            .as_mut()
            .and_then(|turn| turn.driver.push_text(key, text, delta));
        if let Some(event) = event {
            self.emit(event).await?;
        }
        Ok(())
    }

    // Finishes: saves the native turn reference and emits TurnFinished by the single terminal-state rule.
    async fn finish(
        &mut self,
        outcome: NativeOutcome,
        failure: Option<ProviderFailure>,
    ) -> Result<(), String> {
        if let Some(turn) = self.turn.take() {
            self.last_native_turn = turn.native;
            let event = turn.driver.finish_with_failure(outcome, failure);
            self.emit(event).await?;
        }
        Ok(())
    }

    async fn emit(&self, event: ProviderEvent) -> Result<(), String> {
        session::emit(&self.events, "Codex", event).await
    }
}
