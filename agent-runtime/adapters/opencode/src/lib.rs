// OpenCode 适配器：按需启动 `opencode serve` 或连接实例配置的 Server URL，
// 按版本选用 1.x / 2.x 协议模块，共用 HTTP / SSE 与进程监管。
mod http;
mod interaction;

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Weak},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use reqwest::Method;
use serde_json::{Value, json};
use tokio::{
    process::Child,
    sync::{Mutex, mpsc},
    time::timeout,
};
use uuid::Uuid;

use doot_adapter_support::{
    process, session,
    turn::{NativeOutcome, TurnDriver},
};
use doot_provider_api::{
    InteractionReply, InteractionRequest, ProviderAdapter, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderEvent, ProviderFuture, ProviderSession, ProviderSettings,
    ProviderStatus, SessionContext, WorkspaceBinding,
};
use http::{Endpoint, Generation, Sse};
use interaction::PendingRequest;

#[derive(Default)]
pub struct OpenCodeAdapter {
    local_servers: Arc<LocalServers>,
}

type LocalServers = Mutex<HashMap<PathBuf, Weak<LocalServer>>>;

struct LocalServer {
    endpoint: Endpoint,
    generation: Generation,
    child: Mutex<Child>,
}

impl ProviderAdapter for OpenCodeAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "opencode",
            name: "OpenCode",
            supports_server_url: true,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
                approval: true,
                question: true,
                resume: true,
            },
        }
    }

    // 连接规则：服务地址仅接受无凭据、无查询与片段的 http/https 主机，归一化后保存。
    fn normalize_settings(
        &self,
        mut settings: ProviderSettings,
    ) -> Result<ProviderSettings, String> {
        let Some(url) = settings
            .server_url
            .as_deref()
            .filter(|url| !url.trim().is_empty())
        else {
            settings.server_url = None;
            return Ok(settings);
        };
        let url = reqwest::Url::parse(url.trim()).map_err(|_| "服务地址格式无效".to_string())?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || url.host_str().is_none()
        {
            return Err("服务地址仅支持不含凭据与参数的 HTTP/HTTPS 地址".into());
        }
        settings.server_url = Some(url.into());
        Ok(settings)
    }

    // 远端连接的工作目录由远端解释；本机 serve 的目录由 Runtime 规范化校验。
    fn workspace_binding(&self, settings: &ProviderSettings) -> WorkspaceBinding {
        match settings.server_url.as_deref() {
            Some(url) if !url.trim().is_empty() => WorkspaceBinding::Remote,
            _ => WorkspaceBinding::Local,
        }
    }

    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        Box::pin(async move {
            let result = async {
                if let Some(url) = settings.server_url.as_deref().filter(|url| !url.is_empty()) {
                    let (_, version) = Endpoint::external(url)?.version(None).await?;
                    return Ok((version, None));
                }
                let path = http::locate(&settings)?;
                let version =
                    process::read_version(process::cli_command(&path)?, "OpenCode").await?;
                Generation::from_version(&version)?;
                Ok((version, Some(path)))
            }
            .await;
            match result {
                Ok((version, executable_path)) => ProviderStatus::Available {
                    version,
                    executable_path,
                },
                Err(reason) => ProviderStatus::Unavailable { reason },
            }
        })
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let servers = self.local_servers.clone();
        Box::pin(async move {
            let (commands, input) = mpsc::channel(64);
            let (output, events) = mpsc::channel(128);
            tokio::spawn(async move {
                let result = match open(context, output.clone(), &servers).await {
                    Ok((mut session, _server)) => session.run(input).await,
                    Err(reason) => Err(reason),
                };
                let reason = result.err().unwrap_or_else(|| "OpenCode 会话已关闭".into());
                let _ = output.send(ProviderEvent::Disconnected { reason }).await;
            });
            Ok(ProviderSession { commands, events })
        })
    }
}

async fn open(
    context: SessionContext,
    events: mpsc::Sender<ProviderEvent>,
    servers: &LocalServers,
) -> Result<(Session, Option<Arc<LocalServer>>), String> {
    let (mut api, server, generation) = if let Some(url) = context.settings.server_url.as_deref() {
        let api = Endpoint::external(url)?;
        let (generation, _) = api.version(None).await?;
        (api, None, generation)
    } else {
        let path = http::locate(&context.settings)?;
        let mut servers = servers.lock().await;
        let existing = servers.get(&path).and_then(Weak::upgrade);
        let server = if let Some(server) = existing
            && server.child.lock().await.try_wait().ok() == Some(None)
        {
            server
        } else {
            let (endpoint, child, generation) = http::launch(&path, &context.workspace).await?;
            let server = Arc::new(LocalServer {
                endpoint,
                generation,
                child: Mutex::new(child),
            });
            servers.insert(path, Arc::downgrade(&server));
            server
        };
        (
            server.endpoint.clone(),
            Some(server.clone()),
            server.generation,
        )
    };
    let directory = context
        .workspace
        .to_str()
        .ok_or("工作目录无法用 UTF-8 表示")?;
    if generation == Generation::V1 {
        api.directory = Some(directory.into());
    }
    let stream = api.events(generation).await?;
    let mut route = generation.session_route();
    let response = if let Some(id) = context.native_session.as_deref() {
        route.push(id);
        api.call(Method::GET, &route, None).await?
    } else {
        let body = match generation {
            Generation::V1 => json!({}),
            Generation::V2 => json!({ "location": { "directory": directory } }),
        };
        api.call(Method::POST, &route, Some(body)).await?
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
        generation,
        id: id.into(),
        events,
        turn: None,
    };
    Ok((session, server))
}

struct Session {
    api: Endpoint,
    stream: Sse,
    generation: Generation,
    id: String,
    events: mpsc::Sender<ProviderEvent>,
    turn: Option<Turn>,
}

struct Turn {
    driver: TurnDriver<PendingRequest>,
    user_message: Option<String>,
}

impl Session {
    async fn run(&mut self, mut input: mpsc::Receiver<ProviderCommand>) -> Result<(), String> {
        loop {
            tokio::select! {
                command = input.recv() => match command {
                    Some(ProviderCommand::Start { turn_id, prompt }) => self.start(turn_id, prompt).await?,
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
                    None if self.turn.is_none() => self.stream = self.api.events(self.generation).await?,
                    None => return Err("OpenCode 事件流断开。可从已保存会话继续。".into()),
                },
            }
        }
    }

    fn route<'a>(&'a self, suffix: &'a [&'a str]) -> Vec<&'a str> {
        let mut route = self.generation.session_route();
        route.push(&self.id);
        route.extend(suffix);
        route
    }

    async fn start(&mut self, turn_id: Uuid, prompt: String) -> Result<(), String> {
        if self.turn.is_some() {
            return Err("OpenCode 已有正在执行的轮次".into());
        }
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session: self.id.clone(),
        })
        .await?;
        let mut user_message = None;
        match self.generation {
            Generation::V1 => {
                let millis = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis();
                let id = format!(
                    "msg_{millis:012x}{}",
                    &Uuid::new_v4().simple().to_string()[..14]
                );
                self.api
                    .call(
                        Method::POST,
                        &self.route(&["prompt_async"]),
                        Some(json!({
                            "messageID": id,
                            "parts": [{ "type": "text", "text": prompt }],
                        })),
                    )
                    .await?;
                user_message = Some(id);
            }
            Generation::V2 => {
                self.api
                    .call(
                        Method::POST,
                        &self.route(&["prompt"]),
                        Some(json!({ "text": prompt })),
                    )
                    .await?;
            }
        }
        self.turn = Some(Turn {
            driver: TurnDriver::new(turn_id),
            user_message,
        });
        Ok(())
    }

    async fn interrupt(&mut self, turn_id: Uuid) -> Result<(), String> {
        let Some(turn) = self
            .turn
            .as_mut()
            .filter(|turn| turn.driver.id() == turn_id && !turn.driver.is_stopping())
        else {
            return Ok(());
        };
        turn.driver.mark_stopping();
        let operation = if self.generation == Generation::V1 {
            "abort"
        } else {
            "interrupt"
        };
        let response = self
            .api
            .call(Method::POST, &self.route(&[operation]), None)
            .await?;
        if response["interrupted"] == false || response == false {
            self.finish(NativeOutcome::Interrupted).await?;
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
        interaction::reply(&self.api, &self.id, self.generation, request, reply).await
    }

    async fn receive(&mut self, event: Value) -> Result<(), String> {
        let event = event.get("payload").unwrap_or(&event);
        let kind = event["type"].as_str().unwrap_or_default();
        let data = match self.generation {
            Generation::V1 => &event["properties"],
            Generation::V2 => &event["data"],
        };
        let session = data["sessionID"]
            .as_str()
            .or_else(|| data["part"]["sessionID"].as_str())
            .or_else(|| data["form"]["sessionID"].as_str());
        if session != Some(self.id.as_str()) || self.turn.is_none() {
            return Ok(());
        }
        match kind {
            "session.status" if data["status"]["type"] == "busy" => self.started().await?,
            "session.execution.started" => self.started().await?,
            "session.idle" => self.settle_if_active().await?,
            "session.status" if data["status"]["type"] == "idle" => self.settle_if_active().await?,
            "session.execution.succeeded" => self.finish(NativeOutcome::Completed).await?,
            "session.execution.interrupted" => self.finish(NativeOutcome::Interrupted).await?,
            "session.execution.failed" | "session.error" => {
                let error = data["error"]["message"]
                    .as_str()
                    .or_else(|| data["error"]["data"]["message"].as_str())
                    .or_else(|| data["error"].as_str())
                    .unwrap_or("OpenCode 未能完成本轮");
                self.finish(NativeOutcome::Failed(error.into())).await?;
            }
            "message.part.delta" if data["field"] == "text" && self.is_assistant(data) => {
                if let (Some(key), Some(text)) = (data["partID"].as_str(), data["delta"].as_str()) {
                    self.text(key, text, true).await?;
                }
            }
            "message.part.updated"
                if data["part"]["type"] == "text" && self.is_assistant(&data["part"]) =>
            {
                if let (Some(key), Some(text)) =
                    (data["part"]["id"].as_str(), data["part"]["text"].as_str())
                {
                    self.text(key, text, false).await?;
                }
            }
            "session.text.delta" | "session.text.ended" => {
                let key = format!("{}:{}", data["assistantMessageID"], data["ordinal"]);
                let delta = kind == "session.text.delta";
                let field = if delta { "delta" } else { "text" };
                if let Some(text) = data[field].as_str() {
                    self.text(&key, text, delta).await?;
                }
            }
            "permission.asked" | "question.asked" | "form.created" => {
                if let Some((interaction, pending)) =
                    interaction::decode(kind, data, self.generation)
                {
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
                        .await?;
                }
            }
            "permission.replied" | "question.replied" | "question.rejected" | "form.replied"
            | "form.cancelled" => {
                let native_id = data["requestID"]
                    .as_str()
                    .or_else(|| data["formID"].as_str());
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

    fn is_assistant(&self, data: &Value) -> bool {
        data["messageID"].as_str().is_some_and(|id| {
            self.turn
                .as_ref()
                .is_some_and(|turn| Some(id) != turn.user_message.as_deref())
        })
    }

    // 追加或对账文本块：先确保 TurnStarted，再转发骨架产生的 TextDelta。
    async fn text(&mut self, key: &str, text: &str, delta: bool) -> Result<(), String> {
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

    // 首个实际输出时发出 TurnStarted，由骨架保证单次。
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

    // 空闲结算：停止中按中断收尾，已开始的轮次按完成收尾。
    async fn settle_if_active(&mut self) -> Result<(), String> {
        if let Some(turn) = self.turn.as_ref() {
            if turn.driver.is_stopping() {
                return self.finish(NativeOutcome::Interrupted).await;
            }
            if turn.driver.has_started() {
                return self.finish(NativeOutcome::Completed).await;
            }
        }
        Ok(())
    }

    // 按终态唯一规则收尾当前轮次。
    async fn finish(&mut self, outcome: NativeOutcome) -> Result<(), String> {
        if let Some(turn) = self.turn.take() {
            let event = turn.driver.finish(outcome);
            self.emit(event).await?;
        }
        Ok(())
    }

    async fn emit(&self, event: ProviderEvent) -> Result<(), String> {
        session::emit(&self.events, "OpenCode", event).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(url: Option<&str>) -> ProviderSettings {
        ProviderSettings {
            provider: "opencode".into(),
            executable_path: None,
            server_url: url.map(Into::into),
        }
    }

    // 连接规则契约：合法地址归一化保存，非法形态逐类拒绝，空值视为未设置。
    #[test]
    fn normalizes_and_rejects_server_urls() {
        let adapter = OpenCodeAdapter::default();
        let ok = adapter
            .normalize_settings(settings(Some(" http://127.0.0.1:4096 ")))
            .unwrap();
        assert_eq!(ok.server_url.as_deref(), Some("http://127.0.0.1:4096/"));
        assert_eq!(
            adapter.workspace_binding(&ok),
            WorkspaceBinding::Remote,
            "远端地址应按远端语义处理工作目录"
        );

        let empty = adapter.normalize_settings(settings(Some("  "))).unwrap();
        assert_eq!(empty.server_url, None);
        assert_eq!(adapter.workspace_binding(&empty), WorkspaceBinding::Local);

        for invalid in [
            "ftp://127.0.0.1",
            "http://user:pass@127.0.0.1",
            "http://127.0.0.1/?x=1",
            "http://127.0.0.1/#frag",
            "http://",
            "not a url",
        ] {
            assert!(
                adapter.normalize_settings(settings(Some(invalid))).is_err(),
                "应拒绝无效服务地址：{invalid}"
            );
        }
    }
}
