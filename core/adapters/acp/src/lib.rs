// ACP adapter: connects each agent's `--acp` entry over agent-client-protocol. Multiple
// agents share this implementation through catalog declarations (AcpAgentDef), and the
// declaration list lives in the assembly crate's catalog.
mod catalog;
mod events;
mod policy;
mod transport;

use std::{
    collections::{HashMap, HashSet},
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
            AgentCapabilities, CancelNotification, ContentBlock, ImageContent, InitializeRequest,
            RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
            SelectedPermissionOutcome, SessionConfigId, SessionConfigOption,
            SessionConfigOptionValue, SessionModeId, SessionNotification, SessionUpdate,
            SetSessionConfigOptionRequest, SetSessionModeRequest, StopReason,
        },
    },
};
use tokio::{sync::mpsc, time::timeout};
use uuid::Uuid;

use doot_adapter_support::{
    attachments::{append_attachment_paths, read_inline_image_base64},
    process, session,
    turn::{NativeOutcome, terminal_status},
};
use doot_provider_api::{
    Interaction, InteractionOption, InteractionReply, InteractionRequest, PermissionMode,
    ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCatalog, ProviderCommand,
    ProviderDescription, ProviderEvent, ProviderFuture, ProviderSession, ProviderSettings,
    ProviderStatus, SessionContext, TurnInput, TurnStatus,
};
use catalog::{extract_catalog_from_config_options, extract_slash_commands};
use events::Turn;
use policy::{GateDecision, evaluate_permission_request, pick_read_only_mode_id};

// Onboarding declaration for one ACP agent: bin is the user-installed global command, and args select ACP mode.
pub struct AcpAgentDef {
    pub id: &'static str,
    pub name: &'static str,
    pub bin: &'static str,
    pub args: &'static [&'static str],
    pub version_timeout_secs: u64,
    pub windows_local_app_data_subpath: Option<&'static str>,
}

impl AcpAgentDef {
    /// Creates a standard ACP agent declaration with the default 6-second probe budget.
    pub const fn standard(
        id: &'static str,
        name: &'static str,
        bin: &'static str,
        args: &'static [&'static str],
    ) -> Self {
        Self {
            id,
            name,
            bin,
            args,
            version_timeout_secs: 6,
            windows_local_app_data_subpath: None,
        }
    }
}

pub struct AcpAdapter {
    def: &'static AcpAgentDef,
}

impl AcpAdapter {
    pub fn new(def: &'static AcpAgentDef) -> Self {
        Self { def }
    }
}

// Request permission is ACP v1's only interaction channel; text streaming, interrupts, and resume all sit on the stable surface.
const CAPABILITIES: ProviderCapabilities = ProviderCapabilities {
    text_streaming: true,
    interrupt: true,
    approval: true,
    question: false,
    resume: true,
    image_inline: true,
    pdf_inline: false,
    max_inline_attachment_bytes: Some(20 * 1024 * 1024),
    max_inline_total_bytes: Some(50 * 1024 * 1024),
    model_catalog: true,
    slash_commands: true,
    hot_switch_model: true,
    hot_switch_permission: true,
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
        let def = self.def;
        Box::pin(async move {
            let result = async {
                let path = locate(def, &settings)?;
                let deadline = Duration::from_secs(def.version_timeout_secs.max(1));
                let version =
                    process::read_version_within(process::cli_command(&path)?, def.name, deadline)
                        .await?;
                Ok::<_, String>((path, version))
            }
            .await;
            match result {
                Ok((executable_path, version)) => ProviderStatus::Available {
                    executable_path: Some(executable_path),
                    version,
                    auth: ProviderAuthStatus::Unknown { detail: None },
                },
                Err(reason) => ProviderStatus::Unavailable { reason },
            }
        })
    }

    fn list_catalog(
        &self,
        workspace: std::path::PathBuf,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ProviderCatalog, String>> {
        let def = self.def;
        Box::pin(async move { catalog::run_list_catalog(def, workspace, settings).await })
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let def = self.def;
        Box::pin(async move {
            let path = locate(def, &context.settings)?;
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

/// Resolves an ACP agent executable from a custom override, PATH, or declared vendor install dirs.
fn locate(def: &AcpAgentDef, settings: &ProviderSettings) -> Result<std::path::PathBuf, String> {
    let mut fallbacks = Vec::new();
    if let (Some(subpath), Some(dir)) = (
        def.windows_local_app_data_subpath,
        process::local_app_data_dir(),
    ) {
        fallbacks.push(dir.join(subpath));
    }
    if let Some(dir) = process::local_bin_dir() {
        fallbacks.push(dir);
    }
    process::resolve_executable_with_fallbacks(
        def.bin,
        settings.executable_path.as_deref(),
        &fallbacks,
        |path| {
            process::native_entry(path)
                .or_else(|| process::node_script_entry(path))
                .or_else(|| process::cmd_shim_entry(path))
        },
    )
}

async fn run(
    mut child: process::ManagedChild,
    stdin: tokio::process::ChildStdin,
    stdout: tokio::process::ChildStdout,
    context: SessionContext,
    input: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
) {
    // Flag subprocess exit immediately: the session side uses it to reject new turns and
    // defer failure to the disconnect path, avoiding prompts sent to a dead session and
    // disconnects misreported as protocol errors.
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
    // The protocol connection does not terminate on subprocess exit (the outbound side stays
    // open), so it races the process exit; after death, keep a short window for the session
    // side to wind down and for messages already in flight through the pipe (such as
    // approval requests) to still arrive.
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
        let _ = child.kill_tree().await;
    }

    let _ = events.send(ProviderEvent::Disconnected { reason }).await;
}

const HANDSHAKE: Duration = Duration::from_secs(15);

type Peer = agent_client_protocol::Agent;
type Active = v1::ActiveSession<'static, Peer>;

// Single-connection session: the first Start opens or resumes the ACP session, then drives
// turns by command. Responders for approval requests wait in pending and are filled with the
// protocol response when the user replies or the turn is interrupted.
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
    let supports_vision = capabilities.prompt_capabilities.image;

    let mut session: Option<Active> = None;
    let mut default_acp_mode: Option<String> = None;
    let mut read_only_acp_mode: Option<String> = None;
    let mut applied_acp_mode: Option<String> = None;
    let mut model_config_id: Option<SessionConfigId> = None;
    let mut thought_config_id: Option<SessionConfigId> = None;
    let mut applied_model_id: Option<String> = None;
    let mut applied_effort: Option<String> = None;
    let mut active_permission_mode = context.permission_mode;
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
                Some(ProviderCommand::Start { turn_id, input: turn_input }) => {
                    if turn.is_some() {
                        return Err(agent_client_protocol::Error::internal_error());
                    }
                    if dead.load(Ordering::Acquire) {
                        // Process already dead: send no more prompts to the stale session; the disconnect path marks the turn failed after exit.
                        return Ok(());
                    }
                    if session.is_none() {
                        let opened = match context.native_session.as_deref() {
                            Some(native) => restore(&cx, native, &context.workspace, &capabilities).await?,
                            None => start(&cx, &context.workspace).await?,
                        };
                        default_acp_mode = opened.default_mode;
                        read_only_acp_mode = opened.read_only_mode;
                        applied_acp_mode = default_acp_mode.clone();
                        let parsed = extract_catalog_from_config_options(
                            opened.config_options.as_deref(),
                            supports_vision,
                        );
                        model_config_id = parsed.model_config_id;
                        thought_config_id = parsed.thought_config_id;
                        applied_model_id = parsed.current_model_id;
                        applied_effort = parsed.current_thought_level;
                        if !parsed.models.is_empty() {
                            session::emit(
                                &events,
                                "ACP",
                                ProviderEvent::CatalogUpdated {
                                    models: Some(parsed.models),
                                    slash_commands: None,
                                },
                            )
                            .await
                            .map_err(|_| agent_client_protocol::Error::internal_error())?;
                        }
                        session = Some(opened.active);
                    }
                    active_permission_mode = turn_input.permission_mode;
                    let desired_acp_mode = if active_permission_mode == PermissionMode::ReadOnly {
                        read_only_acp_mode.clone()
                    } else {
                        default_acp_mode.clone()
                    };
                    if let (Some(open), Some(target_mode)) = (session.as_ref(), desired_acp_mode)
                        && applied_acp_mode.as_deref() != Some(target_mode.as_str())
                    {
                        let req = SetSessionModeRequest::new(
                            open.session_id().clone(),
                            SessionModeId::from(target_mode.clone()),
                        );
                        if timeout(Duration::from_secs(5), cx.send_request(req).block_task())
                            .await
                            .is_ok_and(|res| res.is_ok())
                        {
                            applied_acp_mode = Some(target_mode);
                        }
                    }
                    if let (Some(open), Some(config_id), Some(target_model)) = (
                        session.as_ref(),
                        model_config_id.clone(),
                        turn_input
                            .model_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                    ) && applied_model_id.as_deref() != Some(target_model.as_str())
                    {
                        let req = SetSessionConfigOptionRequest::new(
                            open.session_id().clone(),
                            config_id,
                            SessionConfigOptionValue::value_id(target_model.clone()),
                        );
                        if let Ok(Ok(resp)) =
                            timeout(Duration::from_secs(5), cx.send_request(req).block_task()).await
                        {
                            applied_model_id = Some(target_model);
                            let parsed = extract_catalog_from_config_options(
                                Some(&resp.config_options),
                                supports_vision,
                            );
                            if parsed.model_config_id.is_some() {
                                model_config_id = parsed.model_config_id;
                            }
                            if parsed.thought_config_id.is_some() {
                                thought_config_id = parsed.thought_config_id;
                            }
                            if !parsed.models.is_empty() {
                                let _ = session::emit(
                                    &events,
                                    "ACP",
                                    ProviderEvent::CatalogUpdated {
                                        models: Some(parsed.models),
                                        slash_commands: None,
                                    },
                                )
                                .await;
                            }
                        }
                    }
                    if let (Some(open), Some(config_id), Some(target_effort)) = (
                        session.as_ref(),
                        thought_config_id.clone(),
                        turn_input
                            .reasoning_effort
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                    ) && applied_effort.as_deref() != Some(target_effort.as_str())
                    {
                        let req = SetSessionConfigOptionRequest::new(
                            open.session_id().clone(),
                            config_id,
                            SessionConfigOptionValue::value_id(target_effort.clone()),
                        );
                        if timeout(Duration::from_secs(5), cx.send_request(req).block_task())
                            .await
                            .is_ok_and(|res| res.is_ok())
                        {
                            applied_effort = Some(target_effort);
                        }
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
                    let blocks = build_acp_prompt_blocks(
                        &turn_input,
                        capabilities.prompt_capabilities.image,
                    );
                    session
                        .as_mut()
                        .expect("session was just opened")
                        .send_prompt_blocks(blocks)?;
                    turn = Some(Turn::new(turn_id));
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
                        let Some(mut current) = turn.take() else {
                            continue;
                        };
                        let mut closing_events = Vec::new();
                        current.close_active_reasoning(&mut closing_events);
                        for closing_event in closing_events {
                            session::emit(&events, "ACP", closing_event)
                                .await
                                .map_err(|_| agent_client_protocol::Error::internal_error())?;
                        }
                        let (outcome, failure) = match result {
                            Ok(response) => match response.stop_reason {
                                StopReason::Cancelled => (NativeOutcome::Interrupted, None),
                                _ => (NativeOutcome::Completed, None),
                            },
                            Err(_) if dead.load(Ordering::Acquire) => {
                                // In-flight request failure caused by process death: the error
                                // detail is less accurate than the disconnect reason, so do not
                                // finish here; Disconnected rules the turn failed on process exit.
                                return Ok(());
                            }
                            Err(error) => {
                                let structured = events::classify_acp_error(&error);
                                let summary = structured.summary.clone();
                                (NativeOutcome::Failed(summary), Some(structured))
                            }
                        };
                        let (status, error) = terminal_status(current.stopping, outcome);
                        session::emit(
                            &events,
                            "ACP",
                            ProviderEvent::TurnFinished {
                                turn_id: current.id,
                                status,
                                error,
                                failure: if status == TurnStatus::Failed {
                                    failure
                                } else {
                                    None
                                },
                            },
                        )
                        .await
                        .map_err(|_| agent_client_protocol::Error::internal_error())?;
                    }
                    v1::SessionMessage::Message(dispatch) => {
                        agent_client_protocol::util::MatchDispatch::new(dispatch.into_raw())
                            .if_notification(
                                async |notification: SessionNotification| {
                                    map_update(
                                        &mut turn,
                                        &events,
                                        notification.update,
                                        supports_vision,
                                        &mut model_config_id,
                                        &mut thought_config_id,
                                        &mut applied_model_id,
                                        &mut applied_effort,
                                    )
                                    .await
                                },
                            )
                            .await
                            .if_request(
                                async |request: RequestPermissionRequest,
                                       responder: agent_client_protocol::Responder<RequestPermissionResponse>| {
                                    open_permission(
                                        &mut turn,
                                        active_permission_mode,
                                        &context.workspace,
                                        &mut pending,
                                        &events,
                                        request,
                                        responder,
                                    )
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

/// Maximum per-image and total inline byte caps for ACP `ContentBlock::Image` delivery.
const ACP_MAX_INLINE_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
const ACP_MAX_INLINE_TOTAL_BYTES: u64 = 50 * 1024 * 1024;

/// Builds ACP prompt blocks: text with appended claimed paths plus `ContentBlock::Image` when negotiated.
fn build_acp_prompt_blocks(input: &TurnInput, supports_image: bool) -> Vec<ContentBlock> {
    let mut remaining_inline = ACP_MAX_INLINE_TOTAL_BYTES;
    let mut inlined_ids: HashSet<&str> = HashSet::new();
    let mut image_blocks = Vec::new();

    if supports_image {
        for attachment in &input.attachments {
            if let Some((mime, b64)) = read_inline_image_base64(
                attachment,
                ACP_MAX_INLINE_IMAGE_BYTES,
                &mut remaining_inline,
            ) {
                inlined_ids.insert(attachment.id.as_str());
                image_blocks.push(ContentBlock::Image(ImageContent::new(b64, mime)));
            }
        }
    }

    let prompt_text = append_attachment_paths(&input.prompt, &input.attachments, &inlined_ids);
    let mut blocks = Vec::with_capacity(1 + image_blocks.len());
    blocks.push(ContentBlock::from(prompt_text));
    blocks.extend(image_blocks);
    blocks
}

fn cancelled_response() -> RequestPermissionResponse {
    RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
}

/// Opened ACP session paired with advertised modes and session configuration options.
struct OpenedAcpSession {
    active: Active,
    default_mode: Option<String>,
    read_only_mode: Option<String>,
    config_options: Option<Vec<SessionConfigOption>>,
}

/// Extracts default and read-only session mode IDs from an ACP `SessionModeState` if advertised.
fn extract_session_modes(
    modes: Option<&v1::schema::SessionModeState>,
) -> (Option<String>, Option<String>) {
    let Some(state) = modes else {
        return (None, None);
    };
    let default_mode = Some(state.current_mode_id.to_string());
    let mode_ids: Vec<String> = state
        .available_modes
        .iter()
        .map(|mode| mode.id.to_string())
        .collect();
    let read_only_mode = pick_read_only_mode_id(&mode_ids);
    (default_mode, read_only_mode)
}

async fn start(
    cx: &v1::ConnectionTo<Peer>,
    workspace: &std::path::Path,
) -> Result<OpenedAcpSession, agent_client_protocol::Error> {
    timeout(HANDSHAKE, async {
        cx.build_session(workspace)
            .block_task()
            .start_session()
            .await
            .map(|setup| {
                let (default_mode, read_only_mode) = extract_session_modes(setup.response.modes.as_ref());
                OpenedAcpSession {
                    active: setup.session,
                    default_mode,
                    read_only_mode,
                    config_options: setup.response.config_options,
                }
            })
    })
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())?
}

// Resume prefers session/resume (no history replay; Doot keeps its own thread records);
// falls back to session/load without requesting replay when the agent does not declare the
// capability, and errors when both are missing.
async fn restore(
    cx: &v1::ConnectionTo<Peer>,
    native: &str,
    workspace: &std::path::Path,
    capabilities: &AgentCapabilities,
) -> Result<OpenedAcpSession, agent_client_protocol::Error> {
    timeout(HANDSHAKE, async {
        let native = native.to_string();
        if capabilities.session_capabilities.resume.is_some() {
            cx.resume_session(native, workspace)
                .block_task()
                .start_session()
                .await
                .map(|setup| {
                    let (default_mode, read_only_mode) =
                        extract_session_modes(setup.response.modes.as_ref());
                    OpenedAcpSession {
                        active: setup.session,
                        default_mode,
                        read_only_mode,
                        config_options: setup.response.config_options,
                    }
                })
        } else if capabilities.load_session {
            cx.load_session(native, workspace)
                .block_task()
                .start_session()
                .await
                .map(|setup| {
                    let (default_mode, read_only_mode) =
                        extract_session_modes(setup.response.modes.as_ref());
                    OpenedAcpSession {
                        active: setup.session,
                        default_mode,
                        read_only_mode,
                        config_options: setup.response.config_options,
                    }
                })
        } else {
            Err(agent_client_protocol::Error::internal_error())
        }
    })
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())?
}

#[allow(clippy::too_many_arguments)]
async fn map_update(
    turn: &mut Option<Turn>,
    events: &mpsc::Sender<ProviderEvent>,
    update: SessionUpdate,
    supports_vision: bool,
    model_config_id: &mut Option<SessionConfigId>,
    thought_config_id: &mut Option<SessionConfigId>,
    applied_model_id: &mut Option<String>,
    applied_effort: &mut Option<String>,
) -> Result<(), agent_client_protocol::Error> {
    match update {
        SessionUpdate::AvailableCommandsUpdate(upd) => {
            let commands = extract_slash_commands(&upd);
            session::emit(
                events,
                "ACP",
                ProviderEvent::CatalogUpdated {
                    models: None,
                    slash_commands: Some(commands),
                },
            )
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())?;
            return Ok(());
        }
        SessionUpdate::ConfigOptionUpdate(upd) => {
            let parsed =
                extract_catalog_from_config_options(Some(&upd.config_options), supports_vision);
            if parsed.model_config_id.is_some() {
                *model_config_id = parsed.model_config_id;
            }
            if parsed.current_model_id.is_some() {
                *applied_model_id = parsed.current_model_id;
            }
            if parsed.thought_config_id.is_some() {
                *thought_config_id = parsed.thought_config_id;
            }
            if parsed.current_thought_level.is_some() {
                *applied_effort = parsed.current_thought_level;
            }
            if !parsed.models.is_empty() {
                session::emit(
                    events,
                    "ACP",
                    ProviderEvent::CatalogUpdated {
                        models: Some(parsed.models),
                        slash_commands: None,
                    },
                )
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())?;
            }
            return Ok(());
        }
        other => {
            let Some(current) = turn.as_mut() else {
                return Ok(());
            };
            for event in events::translate_update(current, other) {
                session::emit(events, "ACP", event)
                    .await
                    .map_err(|_| agent_client_protocol::Error::internal_error())?;
            }
        }
    }
    Ok(())
}

/// Evaluates an incoming ACP permission request against the client permission gate before prompting.
async fn open_permission(
    turn: &mut Option<Turn>,
    permission_mode: PermissionMode,
    workspace: &std::path::Path,
    pending: &mut HashMap<Uuid, agent_client_protocol::Responder<RequestPermissionResponse>>,
    events: &mpsc::Sender<ProviderEvent>,
    request: RequestPermissionRequest,
    responder: agent_client_protocol::Responder<RequestPermissionResponse>,
) -> Result<(), agent_client_protocol::Error> {
    let Some(current) = turn.as_mut().filter(|turn| !turn.stopping) else {
        responder.respond(cancelled_response())?;
        return Ok(());
    };
    match evaluate_permission_request(permission_mode, workspace, &request) {
        GateDecision::Respond(response) => {
            responder.respond(response)?;
            return Ok(());
        }
        GateDecision::PromptUser => {}
    }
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
