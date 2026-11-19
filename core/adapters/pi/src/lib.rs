// Pi 适配器：经 stdio 连接 `pi --mode rpc`，连接前把内嵌的审批扩展物化到临时目录
// 并经 `--extension` 注入；覆盖原生会话文件绑定、恢复与扩展界面请求。
mod interaction;

use std::{path::PathBuf, sync::OnceLock, time::Duration};

use serde_json::{Value, json};
use tokio::{sync::mpsc, time::timeout};
use uuid::Uuid;

use doot_adapter_support::{
    process::{self, JsonProcess},
    session,
    turn::{NativeOutcome, TurnDriver},
};
use doot_provider_api::{
    InteractionReply, InteractionRequest, ProviderAdapter, ProviderCapabilities, ProviderCommand,
    ProviderDescription, ProviderEvent, ProviderFuture, ProviderSession, ProviderSettings,
    ProviderStatus, SessionContext,
};

// 审批扩展在 Pi 进程内加载；源码内嵌本包，启动前物化到临时目录经 --extension 注入。
// 扩展用纯 JS 编写并保持 .js 后缀，避免游离于 tsconfig 之外的 .ts 触发编辑器误报。
const EXTENSION_SOURCE: &str = include_str!("extension.js");

pub struct PiAdapter;

impl ProviderAdapter for PiAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "pi",
            name: "Pi",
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
        Box::pin(async move {
            let result = async {
                let path = locate(&settings)?;
                let version = process::read_version(process::cli_command(&path)?, "Pi").await?;
                Ok((path, version))
            }
            .await;
            match result {
                Ok((executable_path, version)) => ProviderStatus::Available {
                    executable_path: Some(executable_path),
                    version,
                },
                Err(reason) => ProviderStatus::Unavailable { reason },
            }
        })
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        Box::pin(async move {
            let path = locate(&context.settings)?;
            let extension = materialize_extension()?;
            let mut command = process::cli_command(&path)?;
            command
                .args(["--mode", "rpc", "--extension"])
                .arg(extension)
                .current_dir(&context.workspace);
            if let Some(native_session) = context.native_session.as_ref() {
                command.arg("--session").arg(native_session);
            }
            let process = JsonProcess::spawn(command)?;
            let (commands, input) = mpsc::channel(64);
            let (output, events) = mpsc::channel(128);
            tokio::spawn(run(process, context, input, output));
            Ok(ProviderSession { commands, events })
        })
    }
}

// 物化结果按进程缓存；失败也缓存，避免每次连接重复写入或重复报错。
fn materialize_extension() -> Result<PathBuf, String> {
    static MATERIALIZED: OnceLock<Result<PathBuf, String>> = OnceLock::new();
    MATERIALIZED
        .get_or_init(|| {
            let path = std::env::temp_dir().join("doot-pi-approval-extension.js");
            std::fs::write(&path, EXTENSION_SOURCE)
                .map_err(|error| format!("写入 Pi 审批扩展失败：{error}"))
                .map(|_| path)
        })
        .clone()
}

fn locate(settings: &ProviderSettings) -> Result<PathBuf, String> {
    process::resolve_executable("pi", settings.executable_path.as_deref(), |path| {
        process::npm_entry(
            path,
            &[
                "@earendil-works/pi-coding-agent/dist/bundle/cli.js",
                "@earendil-works/pi-coding-agent/dist/cli.js",
            ],
        )
    })
}

async fn run(
    mut process: JsonProcess,
    context: SessionContext,
    input: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
) {
    let result = native_session(&mut process, context).await;
    let reason = match result {
        Ok(native_session) => {
            let mut session = Session {
                process,
                native_session,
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

async fn native_session(
    process: &mut JsonProcess,
    context: SessionContext,
) -> Result<String, String> {
    let id = Uuid::new_v4();
    process
        .send(&json!({ "type": "get_state", "id": id }))
        .await?;
    let id = id.to_string();
    let file = timeout(Duration::from_secs(15), async {
        loop {
            let event: Value = process.receive().await?.ok_or("Pi 进程已退出")?;
            if event["type"] == "response" && event["id"].as_str() == Some(&id) {
                if event["success"] != true {
                    return Err(error_text(&event));
                }
                return event["data"]["sessionFile"]
                    .as_str()
                    .map(str::to_string)
                    .ok_or_else(|| "Pi 未返回原生会话文件".into());
            }
            if event["type"] == "extension_ui_request" && interaction::is_interactive(&event) {
                process.send(&interaction::cancel(&event["id"])).await?;
            }
        }
    })
    .await
    .map_err(|_| "Pi 会话初始化超时".to_string())??;
    let path = context.workspace.join(file);
    let path = dunce::canonicalize(&path).unwrap_or(path);
    if let Some(expected) = context.native_session {
        let saved = PathBuf::from(&expected);
        if dunce::canonicalize(&saved).unwrap_or(saved) != path {
            return Err("Pi 返回了未绑定的会话文件".into());
        }
        return Ok(expected);
    }
    path.into_os_string()
        .into_string()
        .map_err(|_| "Pi 会话文件路径无法用 UTF-8 表示".into())
}

struct Session {
    process: JsonProcess,
    native_session: String,
    events: mpsc::Sender<ProviderEvent>,
    turn: Option<Turn>,
}

struct Turn {
    driver: TurnDriver<Value>,
    prompt_id: String,
    error: Option<String>,
}

impl Session {
    async fn run(&mut self, mut input: mpsc::Receiver<ProviderCommand>) -> Result<(), String> {
        loop {
            tokio::select! {
                command = input.recv() => match command {
                    Some(ProviderCommand::Start { turn_id, prompt }) => self.start(turn_id, prompt).await?,
                    Some(ProviderCommand::Respond { request_id, reply }) => self.respond(request_id, reply).await?,
                    Some(ProviderCommand::Interrupt { turn_id }) => self.interrupt(turn_id).await?,
                    Some(ProviderCommand::Shutdown) | None => return Ok(()),
                },
                event = self.process.receive::<Value>() => self.receive(event?.ok_or("Pi 进程已退出")?).await?,
            }
        }
    }

    async fn start(&mut self, turn_id: Uuid, prompt: String) -> Result<(), String> {
        if self.turn.is_some() {
            return Err("Pi 已有正在执行的轮次".into());
        }
        self.emit(ProviderEvent::SessionBound {
            turn_id,
            native_session: self.native_session.clone(),
        })
        .await?;
        let prompt_id = Uuid::new_v4().to_string();
        self.process
            .send(&json!({ "type": "prompt", "id": prompt_id, "message": prompt }))
            .await?;
        self.turn = Some(Turn {
            driver: TurnDriver::new(turn_id),
            prompt_id,
            error: None,
        });
        Ok(())
    }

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

    async fn receive(&mut self, event: Value) -> Result<(), String> {
        let kind = event["type"].as_str().unwrap_or_default();
        if kind == "extension_ui_request" {
            return self.request(event).await;
        }
        let Some(turn) = self.turn.as_mut() else {
            return Ok(());
        };
        match kind {
            "response"
                if event["id"].as_str() == Some(&turn.prompt_id) && event["success"] != true =>
            {
                let error = error_text(&event);
                self.finish(NativeOutcome::Failed(error)).await?;
            }
            "agent_start" => {
                let started = turn.driver.mark_started();
                if let Some(started) = started {
                    self.emit(started).await?;
                }
            }
            "message_start" if event["message"]["role"] == "assistant" => turn.driver.clear_text(),
            "message_update" if event["assistantMessageEvent"]["type"] == "text_delta" => {
                let delta = &event["assistantMessageEvent"];
                if let (Some(index), Some(text)) =
                    (delta["contentIndex"].as_u64(), delta["delta"].as_str())
                {
                    let key = index.to_string();
                    let text = text.to_string();
                    self.push(&key, &text, true).await?;
                }
            }
            "message_end" if event["message"]["role"] == "assistant" => {
                let message = &event["message"];
                if message["stopReason"] == "error" {
                    turn.error = message["errorMessage"]
                        .as_str()
                        .map(str::to_string)
                        .or_else(|| Some("Pi 模型请求失败".into()));
                }
                let blocks: Vec<(String, String)> = message["content"]
                    .as_array()
                    .map(|blocks| {
                        blocks
                            .iter()
                            .enumerate()
                            .filter(|(_, block)| block["type"] == "text")
                            .map(|(index, block)| {
                                (
                                    index.to_string(),
                                    block["text"].as_str().unwrap_or("").into(),
                                )
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                for (key, text) in blocks {
                    self.push(&key, &text, false).await?;
                }
            }
            "agent_settled" => {
                let outcome = turn
                    .error
                    .take()
                    .map(NativeOutcome::Failed)
                    .unwrap_or(NativeOutcome::Completed);
                self.finish(outcome).await?;
            }
            _ => {}
        }
        Ok(())
    }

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

    // 追加或对账文本块，转发骨架产生的 TextDelta。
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

    // 按终态唯一规则收尾当前轮次。
    async fn finish(&mut self, outcome: NativeOutcome) -> Result<(), String> {
        if let Some(turn) = self.turn.take() {
            let event = turn.driver.finish(outcome);
            self.emit(event).await?;
        }
        Ok(())
    }

    async fn emit(&self, event: ProviderEvent) -> Result<(), String> {
        session::emit(&self.events, "Pi", event).await
    }
}

fn error_text(event: &Value) -> String {
    event["error"].as_str().unwrap_or("Pi RPC 请求失败").into()
}
