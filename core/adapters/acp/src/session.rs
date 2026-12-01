//! Active ACP v1 session loop, dynamic config/mode switching (including reset-to-default),
//! prompt block construction, and client-side permission forwarding.

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use agent_client_protocol::{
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

use pamu_adapter_support::{
    attachments::{append_attachment_paths, read_inline_image_base64},
    session,
    turn::{NativeOutcome, terminal_status},
};
use pamu_provider_api::{
    Interaction, InteractionOption, InteractionReply, InteractionRequest, PermissionMode,
    ProviderCapabilities, ProviderCommand, ProviderEvent, SessionContext, TurnInput, TurnStatus,
};

use crate::{
    HANDSHAKE,
    catalog::{
        AcpConfigCatalog, authenticate_if_configured, extract_catalog_from_config_options,
        extract_slash_commands, merge_generic_acp_custom_models,
    },
    events::{self, Turn},
    flavor::{
        ACP_MAX_INLINE_IMAGE_BYTES, ACP_MAX_INLINE_TOTAL_BYTES, AcpFlavor,
        negotiate_initialize_capabilities,
    },
    policy::{GateDecision, evaluate_permission_request, pick_read_only_mode_id},
};

type Peer = agent_client_protocol::Agent;
type Active = v1::ActiveSession<'static, Peer>;

/// Opened ACP session paired with advertised modes and session configuration options.
struct OpenedAcpSession {
    active: Active,
    available_modes: Vec<String>,
    default_mode: Option<String>,
    read_only_mode: Option<String>,
    has_mode_switching: bool,
    config_options: Option<Vec<SessionConfigOption>>,
}

/// Live state for one ACP connection driving sequential turns and permission responders.
struct AcpConversation {
    cx: v1::ConnectionTo<Peer>,
    flavor: Arc<dyn AcpFlavor>,
    context: SessionContext,
    events: mpsc::Sender<ProviderEvent>,
    dead: Arc<AtomicBool>,
    capabilities: AgentCapabilities,
    negotiated: ProviderCapabilities,
    supports_vision: bool,
    session: Option<Active>,
    default_acp_mode: Option<String>,
    read_only_acp_mode: Option<String>,
    applied_acp_mode: Option<String>,
    model_config_id: Option<SessionConfigId>,
    thought_config_id: Option<SessionConfigId>,
    default_model_id: Option<String>,
    default_effort: Option<String>,
    applied_model_id: Option<String>,
    applied_effort: Option<String>,
    model_overridden: bool,
    effort_overridden: bool,
    active_permission_mode: PermissionMode,
    turn: Option<Turn>,
    pending: HashMap<Uuid, agent_client_protocol::Responder<RequestPermissionResponse>>,
}

/// Runs the single-connection ACP v1 conversation loop: opens or resumes on the first `Start`,
/// negotiates live capabilities after `initialize`, applies per-turn settings, and relays updates.
pub(crate) async fn conversation(
    cx: v1::ConnectionTo<Peer>,
    flavor: Arc<dyn AcpFlavor>,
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
    authenticate_if_configured(&cx, &context.settings).await?;
    let negotiated = flavor.refine_capabilities(
        negotiate_initialize_capabilities(flavor.baseline_capabilities(), &capabilities),
        &capabilities,
    );
    let supports_vision = negotiated.image_inline;
    let active_permission_mode = context.permission_mode;

    session::emit(
        &events,
        "ACP",
        ProviderEvent::CapabilitiesUpdated {
            capabilities: negotiated,
        },
    )
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())?;

    let mut state = AcpConversation {
        cx,
        flavor,
        context,
        events,
        dead,
        capabilities,
        negotiated,
        supports_vision,
        session: None,
        default_acp_mode: None,
        read_only_acp_mode: None,
        applied_acp_mode: None,
        model_config_id: None,
        thought_config_id: None,
        default_model_id: None,
        default_effort: None,
        applied_model_id: None,
        applied_effort: None,
        model_overridden: false,
        effort_overridden: false,
        active_permission_mode,
        turn: None,
        pending: HashMap::new(),
    };

    loop {
        let next = async {
            match state.session.as_mut() {
                Some(active) => active.read_update().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            command = input.recv() => match command {
                Some(ProviderCommand::Start { turn_id, input: turn_input }) => {
                    if !state.handle_start(turn_id, turn_input).await? {
                        return Ok(());
                    }
                }
                Some(ProviderCommand::Respond { request_id, reply }) => {
                    state.handle_respond(request_id, reply)?;
                }
                Some(ProviderCommand::Interrupt { turn_id }) => {
                    state.handle_interrupt(turn_id)?;
                }
                Some(ProviderCommand::Shutdown) | None => return Ok(()),
            },
            message = next => {
                if !state.handle_session_message(message?).await? {
                    return Ok(());
                }
            }
        }
    }
}

impl AcpConversation {
    /// Opens or resumes the underlying ACP session on first use and captures initial config defaults.
    async fn ensure_session_open(&mut self) -> Result<(), agent_client_protocol::Error> {
        if self.session.is_some() {
            return Ok(());
        }
        let opened = match self.context.native_session.as_deref() {
            Some(native) => {
                restore(
                    &self.cx,
                    native,
                    &self.context.workspace,
                    &self.capabilities,
                )
                .await?
            }
            None => start(&self.cx, &self.context.workspace).await?,
        };
        self.apply_opened_session(opened, true).await
    }

    /// Emits `ProviderEvent::CapabilitiesUpdated` whenever newly negotiated capabilities differ from `self.negotiated`.
    async fn update_negotiated_capabilities(
        &mut self,
        next: ProviderCapabilities,
    ) -> Result<(), agent_client_protocol::Error> {
        if next != self.negotiated {
            self.negotiated = next;
            session::emit(
                &self.events,
                "ACP",
                ProviderEvent::CapabilitiesUpdated { capabilities: next },
            )
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())?;
        }
        Ok(())
    }

    /// Stores session metadata and initial default model/effort values from an opened or reopened session.
    async fn apply_opened_session(
        &mut self,
        opened: OpenedAcpSession,
        capture_defaults: bool,
    ) -> Result<(), agent_client_protocol::Error> {
        self.default_acp_mode = opened.default_mode;
        self.read_only_acp_mode = opened.read_only_mode;
        self.applied_acp_mode = self.default_acp_mode.clone();
        if !opened.available_modes.is_empty() {
            self.flavor
                .on_session_modes_observed(&self.context.settings, &opened.available_modes);
        }
        let mut parsed = extract_catalog_from_config_options(
            opened.config_options.as_deref(),
            self.supports_vision,
        );
        merge_generic_acp_custom_models(
            &mut parsed.models,
            &self.context.settings,
            self.supports_vision,
        );
        self.model_config_id = parsed.model_config_id;
        self.thought_config_id = parsed.thought_config_id;
        self.applied_model_id = parsed.current_model_id.clone();
        self.applied_effort = parsed.current_thought_level.clone();
        if capture_defaults {
            if self.default_model_id.is_none() {
                self.default_model_id = parsed.current_model_id;
            }
            if self.default_effort.is_none() {
                self.default_effort = parsed.current_thought_level;
            }
        }
        self.model_overridden = false;
        self.effort_overridden = false;
        let mut next_caps = self.negotiated;
        if !parsed.models.is_empty() {
            next_caps.model_catalog = true;
        }
        if self.model_config_id.is_some() {
            next_caps.hot_switch_model = true;
        }
        if opened.has_mode_switching {
            next_caps.hot_switch_permission = true;
        }
        self.update_negotiated_capabilities(next_caps).await?;
        if !parsed.models.is_empty() {
            session::emit(
                &self.events,
                "ACP",
                ProviderEvent::CatalogUpdated {
                    models: Some(parsed.models),
                    slash_commands: None,
                },
            )
            .await
            .map_err(|_| agent_client_protocol::Error::internal_error())?;
        }
        self.session = Some(opened.active);
        Ok(())
    }

    /// Synchronizes ACP session mode, model, and reasoning effort for the incoming turn.
    /// Restores recorded session defaults when `model_id` or `reasoning_effort` returns to `None`.
    async fn apply_turn_settings(&mut self, turn_input: &TurnInput) {
        self.active_permission_mode = turn_input.permission_mode;
        self.sync_acp_session_mode().await;

        let requested_model = trim_non_empty(turn_input.model_id.as_deref());
        let requested_effort = trim_non_empty(turn_input.reasoning_effort.as_deref());

        let model_reset_failed = !self.sync_model_option(requested_model.as_deref()).await;
        let effort_reset_failed = !self.sync_effort_option(requested_effort.as_deref()).await;

        // If resetting back to Default (`None`) could not be applied via config option RPC,
        // reopen the session via resume/load so the agent restores its default session state.
        if (model_reset_failed || effort_reset_failed)
            && let Some(native_id) = self.session.as_ref().map(|s| s.session_id().to_string())
            && let Ok(reopened) = restore(
                &self.cx,
                &native_id,
                &self.context.workspace,
                &self.capabilities,
            )
            .await
        {
            let _ = self.apply_opened_session(reopened, false).await;
            self.sync_acp_session_mode().await;
            if requested_model.is_some() {
                let _ = self.sync_model_option(requested_model.as_deref()).await;
            }
            if requested_effort.is_some() {
                let _ = self.sync_effort_option(requested_effort.as_deref()).await;
            }
        }
    }

    /// Applies `SetSessionModeRequest` according to the active flavor's permission-mode mapping.
    async fn sync_acp_session_mode(&mut self) {
        let desired_acp_mode = self.flavor.preferred_acp_session_mode(
            &self.context.settings,
            self.active_permission_mode,
            self.default_acp_mode.as_deref(),
            self.read_only_acp_mode.as_deref(),
        );
        if let (Some(open), Some(target_mode)) = (self.session.as_ref(), desired_acp_mode)
            && self.applied_acp_mode.as_deref() != Some(target_mode.as_str())
        {
            let req = SetSessionModeRequest::new(
                open.session_id().clone(),
                SessionModeId::from(target_mode.clone()),
            );
            if timeout(
                Duration::from_secs(5),
                self.cx.send_request(req).block_task(),
            )
            .await
            .is_ok_and(|res| res.is_ok())
            {
                self.applied_acp_mode = Some(target_mode);
            }
        }
    }

    /// Applies a model override or restores the recorded session default when `requested` is `None`.
    /// Returns `false` only when resetting back to Default (`None`) failed after a previous override.
    async fn sync_model_option(&mut self, requested: Option<&str>) -> bool {
        let target = match requested {
            Some(explicit) => Some(explicit.to_string()),
            None if self.model_overridden => match self.default_model_id.clone() {
                Some(default_id) => Some(default_id),
                None => return false,
            },
            None => return true,
        };
        let (Some(open), Some(config_id), Some(target_model)) =
            (self.session.as_ref(), self.model_config_id.clone(), target)
        else {
            return requested.is_some() || !self.model_overridden;
        };
        if self.applied_model_id.as_deref() == Some(target_model.as_str()) {
            self.model_overridden = requested.is_some();
            return true;
        }
        let req = SetSessionConfigOptionRequest::new(
            open.session_id().clone(),
            config_id,
            SessionConfigOptionValue::value_id(target_model.clone()),
        );
        match timeout(
            Duration::from_secs(5),
            self.cx.send_request(req).block_task(),
        )
        .await
        {
            Ok(Ok(resp)) => {
                self.applied_model_id = Some(target_model);
                self.model_overridden = requested.is_some();
                let parsed = extract_catalog_from_config_options(
                    Some(&resp.config_options),
                    self.supports_vision,
                );
                self.merge_config_update(parsed).await;
                true
            }
            _ => requested.is_some(),
        }
    }

    /// Applies a reasoning-effort override or restores the recorded session default when `requested` is `None`.
    /// Returns `false` only when resetting back to Default (`None`) failed after a previous override.
    async fn sync_effort_option(&mut self, requested: Option<&str>) -> bool {
        let target = match requested {
            Some(explicit) => Some(explicit.to_string()),
            None if self.effort_overridden => match self.default_effort.clone() {
                Some(default_effort) => Some(default_effort),
                None => return false,
            },
            None => return true,
        };
        let (Some(open), Some(config_id), Some(target_effort)) = (
            self.session.as_ref(),
            self.thought_config_id.clone(),
            target,
        ) else {
            return requested.is_some() || !self.effort_overridden;
        };
        if self.applied_effort.as_deref() == Some(target_effort.as_str()) {
            self.effort_overridden = requested.is_some();
            return true;
        }
        let req = SetSessionConfigOptionRequest::new(
            open.session_id().clone(),
            config_id,
            SessionConfigOptionValue::value_id(target_effort.clone()),
        );
        match timeout(
            Duration::from_secs(5),
            self.cx.send_request(req).block_task(),
        )
        .await
        {
            Ok(Ok(resp)) => {
                self.applied_effort = Some(target_effort);
                self.effort_overridden = requested.is_some();
                let parsed = extract_catalog_from_config_options(
                    Some(&resp.config_options),
                    self.supports_vision,
                );
                self.merge_config_update(parsed).await;
                true
            }
            _ => requested.is_some(),
        }
    }

    /// Merges updated config option identifiers, current values, and catalog models from an ACP response.
    async fn merge_config_update(&mut self, parsed: AcpConfigCatalog) {
        if parsed.model_config_id.is_some() {
            self.model_config_id = parsed.model_config_id;
        }
        if let Some(current_model) = parsed.current_model_id {
            if !self.model_overridden && self.default_model_id.is_none() {
                self.default_model_id = Some(current_model.clone());
            }
            self.applied_model_id = Some(current_model);
        }
        if parsed.thought_config_id.is_some() {
            self.thought_config_id = parsed.thought_config_id;
        }
        if let Some(current_effort) = parsed.current_thought_level {
            if !self.effort_overridden && self.default_effort.is_none() {
                self.default_effort = Some(current_effort.clone());
            }
            self.applied_effort = Some(current_effort);
        }
        if !parsed.models.is_empty() {
            let _ = session::emit(
                &self.events,
                "ACP",
                ProviderEvent::CatalogUpdated {
                    models: Some(parsed.models),
                    slash_commands: None,
                },
            )
            .await;
        }
    }

    /// Handles `ProviderCommand::Start`; returns `Ok(false)` when the subprocess is already dead.
    async fn handle_start(
        &mut self,
        turn_id: Uuid,
        turn_input: TurnInput,
    ) -> Result<bool, agent_client_protocol::Error> {
        if self.turn.is_some() {
            return Err(agent_client_protocol::Error::internal_error());
        }
        if self.dead.load(Ordering::Acquire) {
            // Process already dead: send no more prompts to the stale session; disconnect settles the turn.
            return Ok(false);
        }
        self.ensure_session_open().await?;
        self.apply_turn_settings(&turn_input).await;

        let native_session = self
            .session
            .as_ref()
            .expect("session was just opened")
            .session_id()
            .to_string();
        session::emit(
            &self.events,
            "ACP",
            ProviderEvent::SessionBound {
                turn_id,
                native_session,
            },
        )
        .await
        .map_err(|_| agent_client_protocol::Error::internal_error())?;

        let blocks = build_acp_prompt_blocks(&turn_input, self.supports_vision);
        self.session
            .as_mut()
            .expect("session was just opened")
            .send_prompt_blocks(blocks)?;
        self.turn = Some(Turn::new(turn_id));
        Ok(true)
    }

    /// Delivers a user interaction reply to a waiting ACP permission responder.
    fn handle_respond(
        &mut self,
        request_id: Uuid,
        reply: InteractionReply,
    ) -> Result<(), agent_client_protocol::Error> {
        if let Some(responder) = self.pending.remove(&request_id) {
            let outcome = match reply {
                InteractionReply::Choose { option_id } => {
                    RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(option_id))
                }
                _ => RequestPermissionOutcome::Cancelled,
            };
            responder.respond(RequestPermissionResponse::new(outcome))?;
        }
        Ok(())
    }

    /// Cancels an active turn by emitting `session/cancel` and resolving all pending permission prompts.
    fn handle_interrupt(&mut self, turn_id: Uuid) -> Result<(), agent_client_protocol::Error> {
        if let Some(active) = self
            .turn
            .as_mut()
            .filter(|turn| turn.id == turn_id && !turn.stopping)
        {
            active.stopping = true;
            if let Some(open) = self.session.as_ref() {
                open.connection()
                    .send_notification(CancelNotification::new(open.session_id().clone()))?;
            }
            for (_, responder) in self.pending.drain() {
                responder.respond(cancelled_response())?;
            }
        }
        Ok(())
    }

    /// Processes one incoming ACP session message; returns `Ok(false)` to wind down on process death.
    async fn handle_session_message(
        &mut self,
        message: v1::SessionMessage,
    ) -> Result<bool, agent_client_protocol::Error> {
        match message {
            v1::SessionMessage::PromptResponse(result) => self.handle_prompt_response(result).await,
            v1::SessionMessage::Message(dispatch) => {
                let mut update_opt: Option<SessionUpdate> = None;
                let mut perm_opt: Option<(
                    RequestPermissionRequest,
                    agent_client_protocol::Responder<RequestPermissionResponse>,
                )> = None;
                agent_client_protocol::util::MatchDispatch::new(dispatch.into_raw())
                    .if_notification(async |notification: SessionNotification| {
                        update_opt = Some(notification.update);
                        Ok(())
                    })
                    .await
                    .if_request(
                        async |request: RequestPermissionRequest,
                               responder: agent_client_protocol::Responder<
                            RequestPermissionResponse,
                        >| {
                            perm_opt = Some((request, responder));
                            Ok(())
                        },
                    )
                    .await
                    .otherwise_ignore()?;

                if let Some(update) = update_opt {
                    self.handle_session_update(update).await?;
                }
                if let Some((request, responder)) = perm_opt {
                    self.handle_permission_request(request, responder).await?;
                }
                Ok(true)
            }
            _ => Ok(true),
        }
    }

    /// Settles the active turn when `session/prompt` completes, fails, or is cancelled.
    async fn handle_prompt_response(
        &mut self,
        result: Result<v1::schema::PromptResponse, agent_client_protocol::Error>,
    ) -> Result<bool, agent_client_protocol::Error> {
        let Some(mut current) = self.turn.take() else {
            return Ok(true);
        };
        let mut closing_events = Vec::new();
        current.close_active_reasoning(&mut closing_events);
        for closing_event in closing_events {
            session::emit(&self.events, "ACP", closing_event)
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())?;
        }
        let (outcome, failure) = match result {
            Ok(response) => match response.stop_reason {
                StopReason::Cancelled => (NativeOutcome::Interrupted, None),
                _ => (NativeOutcome::Completed, None),
            },
            Err(_) if self.dead.load(Ordering::Acquire) => {
                // In-flight request failure caused by process death: let Disconnected rule the turn failed.
                return Ok(false);
            }
            Err(error) => {
                let structured = events::classify_acp_error(&error);
                let summary = structured.summary.clone();
                (NativeOutcome::Failed(summary), Some(structured))
            }
        };
        let (status, error) = terminal_status(current.stopping, outcome);
        session::emit(
            &self.events,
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
        Ok(true)
    }

    /// Translates an ACP `SessionUpdate` notification into catalog updates or structured turn events.
    async fn handle_session_update(
        &mut self,
        update: SessionUpdate,
    ) -> Result<(), agent_client_protocol::Error> {
        match update {
            SessionUpdate::AvailableCommandsUpdate(upd) => {
                let commands = extract_slash_commands(&upd);
                if !commands.is_empty() && !self.negotiated.slash_commands {
                    let mut next_caps = self.negotiated;
                    next_caps.slash_commands = true;
                    self.update_negotiated_capabilities(next_caps).await?;
                }
                session::emit(
                    &self.events,
                    "ACP",
                    ProviderEvent::CatalogUpdated {
                        models: None,
                        slash_commands: Some(commands),
                    },
                )
                .await
                .map_err(|_| agent_client_protocol::Error::internal_error())?;
            }
            SessionUpdate::ConfigOptionUpdate(upd) => {
                let parsed = extract_catalog_from_config_options(
                    Some(&upd.config_options),
                    self.supports_vision,
                );
                self.merge_config_update(parsed).await;
            }
            other => {
                let observed_tool = matches!(
                    other,
                    SessionUpdate::ToolCall(_) | SessionUpdate::ToolCallUpdate(_)
                );
                if observed_tool && !self.negotiated.tool_progress {
                    let mut next_caps = self.negotiated;
                    next_caps.tool_progress = true;
                    self.update_negotiated_capabilities(next_caps).await?;
                }
                let Some(current) = self.turn.as_mut() else {
                    return Ok(());
                };
                for event in events::translate_update(current, other) {
                    session::emit(&self.events, "ACP", event)
                        .await
                        .map_err(|_| agent_client_protocol::Error::internal_error())?;
                }
            }
        }
        Ok(())
    }

    /// Evaluates an incoming ACP permission request against the client permission gate before prompting.
    async fn handle_permission_request(
        &mut self,
        request: RequestPermissionRequest,
        responder: agent_client_protocol::Responder<RequestPermissionResponse>,
    ) -> Result<(), agent_client_protocol::Error> {
        let Some(current) = self.turn.as_mut().filter(|turn| !turn.stopping) else {
            responder.respond(cancelled_response())?;
            return Ok(());
        };
        match evaluate_permission_request(
            self.active_permission_mode,
            &self.context.workspace,
            &request,
        ) {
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
        self.pending.insert(interaction.id, responder);
        session::emit(
            &self.events,
            "ACP",
            ProviderEvent::InteractionOpened {
                request: interaction,
            },
        )
        .await
        .map_err(|_| agent_client_protocol::Error::internal_error())
    }
}

/// Trims an optional setting string, returning `None` when absent or blank.
fn trim_non_empty(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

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

/// Constructs a cancelled ACP permission response.
fn cancelled_response() -> RequestPermissionResponse {
    RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled)
}

/// Extracts advertised mode IDs, default/read-only mode IDs, and whether mode switching is advertised.
fn extract_session_modes(
    modes: Option<&v1::schema::SessionModeState>,
) -> (Vec<String>, Option<String>, Option<String>, bool) {
    let Some(state) = modes else {
        return (Vec::new(), None, None, false);
    };
    let default_mode = Some(state.current_mode_id.to_string());
    let mode_ids: Vec<String> = state
        .available_modes
        .iter()
        .map(|mode| mode.id.to_string())
        .collect();
    let has_mode_switching = mode_ids.len() > 1;
    let read_only_mode = pick_read_only_mode_id(&mode_ids);
    (mode_ids, default_mode, read_only_mode, has_mode_switching)
}

/// Opens a fresh ACP session bound to `workspace`.
async fn start(
    cx: &v1::ConnectionTo<Peer>,
    workspace: &Path,
) -> Result<OpenedAcpSession, agent_client_protocol::Error> {
    timeout(HANDSHAKE, async {
        cx.build_session(workspace)
            .block_task()
            .start_session()
            .await
            .map(|setup| {
                let (available_modes, default_mode, read_only_mode, has_mode_switching) =
                    extract_session_modes(setup.response.modes.as_ref());
                OpenedAcpSession {
                    active: setup.session,
                    available_modes,
                    default_mode,
                    read_only_mode,
                    has_mode_switching,
                    config_options: setup.response.config_options,
                }
            })
    })
    .await
    .map_err(|_| agent_client_protocol::Error::internal_error())?
}

/// Resumes an existing ACP session via `session/resume`, falling back to `session/load`.
async fn restore(
    cx: &v1::ConnectionTo<Peer>,
    native: &str,
    workspace: &Path,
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
                    let (available_modes, default_mode, read_only_mode, has_mode_switching) =
                        extract_session_modes(setup.response.modes.as_ref());
                    OpenedAcpSession {
                        active: setup.session,
                        available_modes,
                        default_mode,
                        read_only_mode,
                        has_mode_switching,
                        config_options: setup.response.config_options,
                    }
                })
        } else if capabilities.load_session {
            cx.load_session(native, workspace)
                .block_task()
                .start_session()
                .await
                .map(|setup| {
                    let (available_modes, default_mode, read_only_mode, has_mode_switching) =
                        extract_session_modes(setup.response.modes.as_ref());
                    OpenedAcpSession {
                        active: setup.session,
                        available_modes,
                        default_mode,
                        read_only_mode,
                        has_mode_switching,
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
