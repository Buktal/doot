// Codex adapter: connects to `codex app-server` over stdio with version-negotiated JSON-RPC,
// covering multi-thread reuse, approval reverse requests, and native session resume.
mod interaction;
mod probe;

use std::{path::PathBuf, time::Duration};

use serde_json::{Value, json};
use tokio::{sync::mpsc, time::timeout};
use uuid::Uuid;

use doot_adapter_support::{
    process::{self, JsonProcess},
    session,
    turn::{NativeOutcome, TurnDriver},
};
use doot_provider_api::{
    InteractionReply, ProviderAdapter, ProviderCapabilities, ProviderCommand, ProviderDescription,
    ProviderEvent, ProviderFuture, ProviderSession, ProviderSettings, ProviderStatus,
    SessionContext,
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
            },
        }
    }

    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(probe::run_probe(settings))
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

struct Turn {
    driver: TurnDriver<PendingRequest>,
    start_request: u64,
    native: Option<String>,
    interrupt_request: Option<u64>,
}

struct Session {
    peer: Peer,
    native_session: String,
    turn: Option<Turn>,
    last_native_turn: Option<String>,
    events: mpsc::Sender<ProviderEvent>,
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
    let result = open(&mut peer, context).await;
    let reason = match result {
        Ok(native_session) => {
            let mut session = Session {
                peer,
                native_session,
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
                    Some(ProviderCommand::Start { turn_id, prompt }) => self.start(turn_id, prompt).await?,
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

    async fn start(&mut self, turn_id: Uuid, prompt: String) -> Result<(), String> {
        if self.turn.is_some() {
            return Err("Codex 已有正在执行的轮次".into());
        }
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session: self.native_session.clone(),
        })
        .await?;
        let start_request = self
            .peer
            .send(
                "turn/start",
                json!({
                    "threadId": self.native_session,
                    "input": [{ "type": "text", "text": prompt }],
                    "approvalPolicy": "untrusted",
                    "sandboxPolicy": { "type": "readOnly" },
                }),
            )
            .await?;
        self.turn = Some(Turn {
            driver: TurnDriver::new(turn_id),
            start_request,
            native: None,
            interrupt_request: None,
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
                Err(error) => self.finish(NativeOutcome::Failed(error)).await?,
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
                    Some("completed") => self.finish(NativeOutcome::Completed).await,
                    Some("interrupted") => self.finish(NativeOutcome::Interrupted).await,
                    _ => {
                        self.finish(NativeOutcome::Failed(
                            turn["error"]["message"]
                                .as_str()
                                .unwrap_or("Codex 未能完成本轮")
                                .into(),
                        ))
                        .await
                    }
                }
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

    // Authoritative full-text reconciliation: forward only the missing tail relative to the accumulated portion.
    async fn complete_item(&mut self, item: &Value) -> Result<(), String> {
        if item["type"].as_str() != Some("agentMessage") {
            return Ok(());
        }
        if let (Some(id), Some(text)) = (item["id"].as_str(), item["text"].as_str()) {
            self.push(id, text, false).await?;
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
    async fn finish(&mut self, outcome: NativeOutcome) -> Result<(), String> {
        if let Some(turn) = self.turn.take() {
            self.last_native_turn = turn.native;
            let event = turn.driver.finish(outcome);
            self.emit(event).await?;
        }
        Ok(())
    }

    async fn emit(&self, event: ProviderEvent) -> Result<(), String> {
        session::emit(&self.events, "Codex", event).await
    }
}
