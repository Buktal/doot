// ACP 适配器：经 agent-client-protocol 连接各家 agent 的 `--acp` 入口，
// 多家大厂 agent 以目录声明（AcpAgentDef）共用本实现；声明收编至 catalog 前，宿主从此处取用。
mod transport;

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use agent_client_protocol::{
    Client,
    schema::ProtocolVersion,
    v1::{
        self,
        schema::{
            AgentCapabilities, CancelNotification, ContentBlock, InitializeRequest,
            RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
            SelectedPermissionOutcome, SessionNotification, SessionUpdate, StopReason,
        },
    },
};
use tokio::{process::Child, sync::mpsc, time::timeout};
use uuid::Uuid;

use doot_adapter_support::{
    process, session,
    turn::{NativeOutcome, terminal_status},
};
use doot_provider_api::{
    Interaction, InteractionOption, InteractionReply, InteractionRequest, ProviderAdapter,
    ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderEvent, ProviderFuture,
    ProviderSession, ProviderSettings, ProviderStatus, SessionContext,
};

// 一家 ACP agent 的接入声明：bin 为用户安装的全局命令，args 进入 ACP 模式。
pub struct AcpAgentDef {
    pub id: &'static str,
    pub name: &'static str,
    pub bin: &'static str,
    pub args: &'static [&'static str],
}

// 大厂 ACP agent 清单；bin 与 ACP 参数取自 Kettu catalog 的实测声明。
pub const BIG_VENDOR_AGENTS: &[AcpAgentDef] = &[
    AcpAgentDef {
        id: "gemini",
        name: "Gemini CLI",
        bin: "gemini",
        args: &["--acp"],
    },
    AcpAgentDef {
        id: "copilot",
        name: "GitHub Copilot CLI",
        bin: "copilot",
        args: &["--acp"],
    },
    AcpAgentDef {
        id: "qwen",
        name: "Qwen Code",
        bin: "qwen",
        args: &["--acp"],
    },
    AcpAgentDef {
        id: "kimi",
        name: "Kimi Code",
        bin: "kimi",
        args: &["acp"],
    },
    AcpAgentDef {
        id: "codebuddy",
        name: "CodeBuddy Code",
        bin: "codebuddy",
        args: &["--acp"],
    },
    AcpAgentDef {
        id: "grok",
        name: "Grok CLI",
        bin: "grok",
        args: &["agent", "stdio"],
    },
    AcpAgentDef {
        id: "bob",
        name: "IBM Bob",
        bin: "bob",
        args: &["acp"],
    },
    AcpAgentDef {
        id: "mistral-vibe",
        name: "Mistral Vibe",
        bin: "vibe-acp",
        args: &[],
    },
    AcpAgentDef {
        id: "antigravity",
        name: "Google Antigravity",
        bin: "agy",
        args: &["acp"],
    },
    AcpAgentDef {
        id: "qoder",
        name: "Qoder CLI",
        bin: "qoder",
        args: &["--acp"],
    },
];

pub struct AcpAdapter {
    def: &'static AcpAgentDef,
}

impl AcpAdapter {
    pub fn new(def: &'static AcpAgentDef) -> Self {
        Self { def }
    }
}

// ACP v1 的请求权限是唯一交互通道；文本流、中断与恢复都在稳定面上。
const CAPABILITIES: ProviderCapabilities = ProviderCapabilities {
    text_streaming: true,
    interrupt: true,
    approval: true,
    question: false,
    resume: true,
};

impl ProviderAdapter for AcpAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.def.id,
            name: self.def.name,
            supports_server_url: false,
            capabilities: CAPABILITIES,
        }
    }

    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        let bin = self.def.bin;
        Box::pin(async move {
            let result = async {
                let path = locate(bin, &settings)?;
                let version = process::read_version(process::cli_command(&path)?, bin).await?;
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
        let def = self.def;
        Box::pin(async move {
            let path = locate(def.bin, &context.settings)?;
            let mut command = process::cli_command(&path)?;
            command.args(def.args).current_dir(&context.workspace);
            let (child, stdin, stdout) = process::spawn_piped(command)?;
            let (commands, input) = mpsc::channel(64);
            let (output, events) = mpsc::channel(128);
            tokio::spawn(run(child, stdin, stdout, context, input, output));
            Ok(ProviderSession { commands, events })
        })
    }
}

fn locate(bin: &str, settings: &ProviderSettings) -> Result<std::path::PathBuf, String> {
    process::resolve_executable(bin, settings.executable_path.as_deref(), |path| {
        process::native_entry(path).or_else(|| process::node_script_entry(path))
    })
}

async fn run(
    mut child: Child,
    stdin: tokio::process::ChildStdin,
    stdout: tokio::process::ChildStdout,
    context: SessionContext,
    input: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
) {
    // 子进程退出即刻立牌：会话侧据此拒收新轮次并把失败交回断连路径，
    // 避免对着已死会话发 prompt、把断连误报成协议错误。
    let dead = Arc::new(AtomicBool::new(false));
    let peer = transport::bridge(stdin, stdout);
    let session_dead = dead.clone();
    let mut protocol = Box::pin(Client.v1().name("Doot").connect_with(peer, async |cx| {
        conversation(cx, context, input, events.clone(), session_dead).await
    }));
    let mut exited = Box::pin(async {
        let status = child.wait().await;
        dead.store(true, Ordering::Release);
        status
    });
    // 协议连接在子进程退出后不会自行终止（出向仍开放），与进程退出竞速；
    // 进程死后保留短暂窗口，让会话侧收尾，管道里已在途的消息（如审批请求）仍可送达。
    let reason = tokio::select! {
        outcome = &mut protocol => match outcome {
            Ok(()) => "ACP 会话已关闭".to_string(),
            Err(error) => format!("ACP 连接中断：{error}"),
        },
        status = &mut exited => {
            let _ = timeout(Duration::from_secs(1), &mut protocol).await;
            match status {
                Ok(status) => format!("ACP 进程已退出：{status}"),
                Err(error) => format!("ACP 进程状态未知：{error}"),
            }
        }
    };
    drop(exited);
    if timeout(Duration::from_secs(4), child.wait()).await.is_err() {
        let _ = child.kill().await;
    }

    let _ = events.send(ProviderEvent::Disconnected { reason }).await;
}

const HANDSHAKE: Duration = Duration::from_secs(15);

type Peer = agent_client_protocol::Agent;
type Active = v1::ActiveSession<'static, Peer>;

struct Turn {
    id: Uuid,
    stopping: bool,
    started: bool,
}

// 单连接会话：首个 Start 建立或恢复 ACP 会话，之后按命令驱动轮次。
// 审批请求的应答器暂存在 pending，用户回复或中断时回填协议响应。
async fn conversation(
    cx: v1::ConnectionTo<Peer>,
    context: SessionContext,
    mut input: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
    dead: Arc<AtomicBool>,
) -> Result<(), agent_client_protocol::Error> {
    let initialize = timeout(HANDSHAKE, async {
        cx.send_request(InitializeRequest::new(ProtocolVersion::V1))
            .block_task()
            .await
    })
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())??;
    let capabilities = initialize.agent_capabilities;

    let mut session: Option<Active> = None;
    let mut turn: Option<Turn> = None;
    let mut pending: HashMap<Uuid, agent_client_protocol::Responder<RequestPermissionResponse>> =
        HashMap::new();
    loop {
        let next = async {
            match session.as_mut() {
                Some(active) => active.read_update().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            command = input.recv() => match command {
                Some(ProviderCommand::Start { turn_id, prompt }) => {
                    if turn.is_some() {
                        return Err(agent_client_protocol::Error::internal_error());
                    }
                    if dead.load(Ordering::Acquire) {
                        // 进程已死：不再对旧会话发 prompt，退出后由断连路径判定轮次失败。
                        return Ok(());
                    }
                    if session.is_none() {
                        let opened = match context.native_session.as_deref() {
                            Some(native) => restore(&cx, native, &context.workspace, &capabilities).await?,
                            None => start(&cx, &context.workspace).await?,
                        };
                        session = Some(opened);
                    }
                    let native_session = session
                        .as_ref()
                        .expect("session was just opened")
                        .session_id()
                        .to_string();
                    session::emit(
                        &events,
                        "ACP",
                        ProviderEvent::SessionBound {
                            turn_id,
                            native_session,
                        },
                    )
                    .await
                    .map_err(|_| agent_client_protocol::Error::internal_error())?;
                    session
                        .as_mut()
                        .expect("session was just opened")
                        .send_prompt(prompt)?;
                    turn = Some(Turn { id: turn_id, stopping: false, started: false });
                }
                Some(ProviderCommand::Respond { request_id, reply }) => {
                    if let Some(responder) = pending.remove(&request_id) {
                        let outcome = match reply {
                            InteractionReply::Choose { option_id } => {
                                RequestPermissionOutcome::Selected(
                                    SelectedPermissionOutcome::new(option_id),
                                )
                            }
                            _ => RequestPermissionOutcome::Cancelled,
                        };
                        responder.respond(RequestPermissionResponse::new(outcome))?;
                    }
                }
                Some(ProviderCommand::Interrupt { turn_id }) => {
                    if let Some(active) = turn.as_mut().filter(|turn| turn.id == turn_id && !turn.stopping) {
                        active.stopping = true;
                        if let Some(open) = session.as_ref() {
                            open.connection()
                                .send_notification(CancelNotification::new(open.session_id().clone()))?;
                        }
                        for (_, responder) in pending.drain() {
                            responder.respond(cancelled_response())?;
                        }
                    }
                }
                Some(ProviderCommand::Shutdown) | None => return Ok(()),
            },
            message = next => {
                let message = message?;
                match message {
                    v1::SessionMessage::PromptResponse(result) => {
                        let Some(current) = turn.take() else {
                            continue;
                        };
                        let (status, error) = terminal_status(
                            current.stopping,
                            match result {
                                Ok(response) => match response.stop_reason {
                                    StopReason::Cancelled => NativeOutcome::Interrupted,
                                    _ => NativeOutcome::Completed,
                                },
                                Err(_) if dead.load(Ordering::Acquire) => {
                                    // 进程死亡导致的在途请求失败：错误细节不如断连原因准确，
                                    // 不在此收尾，交由 Disconnected 把轮次判为进程退出失败。
                                    return Ok(());
                                }
                                Err(error) => NativeOutcome::Failed(error.to_string()),
                            },
                        );
                        session::emit(
                            &events,
                            "ACP",
                            ProviderEvent::TurnFinished {
                                turn_id: current.id,
                                status,
                                error,
                            },
                        )
                        .await
                        .map_err(|_| agent_client_protocol::Error::internal_error())?;
                    }
                    v1::SessionMessage::Message(dispatch) => {
                        agent_client_protocol::util::MatchDispatch::new(dispatch.into_raw())
                            .if_notification(
                                async |notification: SessionNotification| {
                                    map_update(&mut turn, &events, notification.update).await
                                },
                            )
                            .await
                            .if_request(
                                async |request: RequestPermissionRequest,
                                       responder: agent_client_protocol::Responder<RequestPermissionResponse>| {
                                    open_permission(&mut turn, &mut pending, &events, request, responder)
                                        .await
                                },
                            )
                            .await
                            .otherwise_ignore()?;
                    }
                    _ => {}
                }
            }
        }
    }
}

fn cancelled_response() -> RequestPermissionResponse {
    RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
}

async fn start(
    cx: &v1::ConnectionTo<Peer>,
    workspace: &std::path::Path,
) -> Result<Active, agent_client_protocol::Error> {
    timeout(HANDSHAKE, async {
        cx.build_session(workspace)
            .block_task()
            .start_session()
            .await
            .map(|setup| setup.session)
    })
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())?
}

// 恢复优先走 session/resume（不重放历史，Doot 自有线程记录）；
// agent 未声明该能力时退回 session/load 且不要求重放，两者都缺则报错。
async fn restore(
    cx: &v1::ConnectionTo<Peer>,
    native: &str,
    workspace: &std::path::Path,
    capabilities: &AgentCapabilities,
) -> Result<Active, agent_client_protocol::Error> {
    timeout(HANDSHAKE, async {
        let native = native.to_string();
        if capabilities.session_capabilities.resume.is_some() {
            cx.resume_session(native, workspace)
                .block_task()
                .start_session()
                .await
                .map(|setup| setup.session)
        } else if capabilities.load_session {
            cx.load_session(native, workspace)
                .block_task()
                .start_session()
                .await
                .map(|setup| setup.session)
        } else {
            Err(agent_client_protocol::Error::internal_error())
        }
    })
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())?
}

async fn map_update(
    turn: &mut Option<Turn>,
    events: &mpsc::Sender<ProviderEvent>,
    update: SessionUpdate,
) -> Result<(), agent_client_protocol::Error> {
    // 工具调用、计划、用量等 update 已在 wire 上，Doot UI 尚未消费，暂不映射。
    let SessionUpdate::AgentMessageChunk(chunk) = update else {
        return Ok(());
    };
    let ContentBlock::Text(text) = chunk.content else {
        return Ok(());
    };
    let Some(current) = turn.as_mut() else {
        return Ok(());
    };
    if text.text.is_empty() {
        return Ok(());
    }
    let turn_id = current.id;
    if !current.started {
        current.started = true;
        session::emit(events, "ACP", ProviderEvent::TurnStarted { turn_id })
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())?;
    }
    session::emit(
        events,
        "ACP",
        ProviderEvent::TextDelta {
            turn_id,
            text: text.text,
        },
    )
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())
}

async fn open_permission(
    turn: &mut Option<Turn>,
    pending: &mut HashMap<Uuid, agent_client_protocol::Responder<RequestPermissionResponse>>,
    events: &mpsc::Sender<ProviderEvent>,
    request: RequestPermissionRequest,
    responder: agent_client_protocol::Responder<RequestPermissionResponse>,
) -> Result<(), agent_client_protocol::Error> {
    let Some(current) = turn.as_mut().filter(|turn| !turn.stopping) else {
        responder.respond(cancelled_response())?;
        return Ok(());
    };
    let fields = &request.tool_call.fields;
    let title = fields
        .title
        .clone()
        .or_else(|| fields.name.clone())
        .unwrap_or_else(|| "ACP 工具调用".into());
    let detail = fields
        .raw_input
        .as_ref()
        .map(|input| serde_json::to_string_pretty(input).unwrap_or_default())
        .unwrap_or_default();
    let interaction = InteractionRequest {
        id: Uuid::new_v4(),
        turn_id: current.id,
        interaction: Interaction::Approval {
            title,
            detail,
            options: request
                .options
                .iter()
                .map(|option| InteractionOption {
                    id: option.option_id.to_string(),
                    label: option.name.clone(),
                    description: None,
                })
                .collect(),
        },
    };
    pending.insert(interaction.id, responder);
    session::emit(
        events,
        "ACP",
        ProviderEvent::InteractionOpened {
            request: interaction,
        },
    )
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())
}
