//! ACP v1 structured session update and error translation: maps `agent_thought_chunk`,
//! `tool_call`, `tool_call_update`, `plan`, and JSON-RPC `Error` responses into Doot
//! `ProviderEvent`s and `ProviderFailure` payloads.

use std::collections::HashMap;

use agent_client_protocol::v1::schema::{
    self, ContentBlock, Plan, PlanEntryStatus, SessionUpdate, ToolCall, ToolCallContent,
    ToolCallLocation, ToolCallUpdate,
};
use serde_json::{Value, json};
use uuid::Uuid;

use doot_adapter_support::{
    failure::build_provider_failure,
    tools::{
        classify_tool_kind_with_hint, compact_title, extract_command_from_input,
        format_json_payload,
    },
};
use doot_provider_api::{
    PlanStep, PlanStepStatus, ProviderEvent, ProviderFailure, ToolCallStatus, ToolKind,
};

/// Upper bound on tracked emitted output prefix per ACP tool call for cumulative diffing (matches ADR 0004 64 KiB cap).
const MAX_EMITTED_OUTPUT_TRACK_BYTES: usize = 64 * 1024;

/// Per-tool call tracking state used to deduplicate starts, diff streamed output, and settle completions.
pub(super) struct TrackedTool {
    pub kind: ToolKind,
    pub tool_name: String,
    pub title: String,
    pub command: Option<String>,
    pub emitted_output: String,
    pub emitted_bytes: usize,
    pub completed: bool,
}

/// Active turn state carried by the ACP session loop for structured event ordering.
pub(super) struct Turn {
    pub id: Uuid,
    pub stopping: bool,
    pub started: bool,
    pub active_reasoning_id: Option<String>,
    pub reasoning_seq: usize,
    pub tools: HashMap<String, TrackedTool>,
}

impl Turn {
    /// Creates fresh per-turn tracking state for a newly submitted prompt.
    pub(super) fn new(id: Uuid) -> Self {
        Self {
            id,
            stopping: false,
            started: false,
            active_reasoning_id: None,
            reasoning_seq: 0,
            tools: HashMap::new(),
        }
    }

    /// Emits `TurnStarted` once on the first meaningful event from the agent.
    pub(super) fn ensure_started(&mut self, out: &mut Vec<ProviderEvent>) {
        if !self.started {
            self.started = true;
            out.push(ProviderEvent::TurnStarted { turn_id: self.id });
        }
    }

    /// Closes any currently open reasoning block when transitioning to another event type or turn end.
    pub(super) fn close_active_reasoning(&mut self, out: &mut Vec<ProviderEvent>) {
        if let Some(item_id) = self.active_reasoning_id.take() {
            out.push(ProviderEvent::ReasoningCompleted {
                turn_id: self.id,
                item_id,
            });
        }
    }
}

/// Translates one ACP `SessionUpdate` into zero or more ordered Doot `ProviderEvent`s.
pub(super) fn translate_update(turn: &mut Turn, update: SessionUpdate) -> Vec<ProviderEvent> {
    let mut out = Vec::new();
    match update {
        SessionUpdate::AgentThoughtChunk(chunk) => {
            if let ContentBlock::Text(text) = chunk.content
                && !text.text.is_empty()
            {
                turn.ensure_started(&mut out);
                let item_id = match &turn.active_reasoning_id {
                    Some(existing) => existing.clone(),
                    None => {
                        let id = format!("thought-{}", turn.reasoning_seq);
                        turn.reasoning_seq += 1;
                        turn.active_reasoning_id = Some(id.clone());
                        id
                    }
                };
                out.push(ProviderEvent::ReasoningDelta {
                    turn_id: turn.id,
                    item_id,
                    text: text.text,
                });
            }
        }
        SessionUpdate::AgentMessageChunk(chunk) => {
            if let ContentBlock::Text(text) = chunk.content
                && !text.text.is_empty()
            {
                turn.close_active_reasoning(&mut out);
                turn.ensure_started(&mut out);
                out.push(ProviderEvent::TextDelta {
                    turn_id: turn.id,
                    text: text.text,
                });
            }
        }
        SessionUpdate::ToolCall(tc) => {
            turn.close_active_reasoning(&mut out);
            turn.ensure_started(&mut out);
            handle_tool_call(turn, tc, &mut out);
        }
        SessionUpdate::ToolCallUpdate(upd) => {
            turn.close_active_reasoning(&mut out);
            turn.ensure_started(&mut out);
            handle_tool_call_update(turn, upd, &mut out);
        }
        SessionUpdate::Plan(plan) => {
            turn.close_active_reasoning(&mut out);
            turn.ensure_started(&mut out);
            handle_plan(turn, plan, &mut out);
        }
        _ => {}
    }
    out
}

/// Converts an ACP JSON-RPC error into a structured `ProviderFailure`.
pub(super) fn classify_acp_error(error: &agent_client_protocol::Error) -> ProviderFailure {
    let numeric_code = i32::from(error.code);
    let mut code = Some(numeric_code.to_string());
    let mut http_status: Option<u16> = None;
    let mut detail: Option<String> = None;

    if let Some(data) = &error.data {
        if let Some(status) = data
            .get("httpStatusCode")
            .or_else(|| data.get("http_status_code"))
            .or_else(|| data.get("status"))
            .and_then(Value::as_u64)
            .and_then(|v| u16::try_from(v).ok())
        {
            http_status = Some(status);
        }
        if let Some(inner_code) = data
            .get("code")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            code = Some(inner_code.to_string());
        }
        detail = format_json_payload(data);
    }

    let summary = if error.message.trim().is_empty() {
        error.to_string()
    } else {
        error.message.clone()
    };
    build_provider_failure(code, http_status, summary, detail)
}

/// Registers a newly observed ACP tool call on the turn and emits `ToolCallStarted` once.
#[allow(clippy::too_many_arguments)]
fn register_started_tool(
    turn: &mut Turn,
    call_id: &str,
    name: Option<&str>,
    raw_title: Option<&str>,
    kind_hint: Option<&str>,
    raw_input: Option<&Value>,
    locations: &[ToolCallLocation],
    meta: Option<&serde_json::Map<String, Value>>,
    out: &mut Vec<ProviderEvent>,
) {
    if turn.tools.contains_key(call_id) {
        return;
    }
    let kind = classify_acp_tool(name, raw_title, kind_hint, raw_input, meta);
    let tool_name = name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(kind_hint)
        .unwrap_or("tool")
        .to_string();
    let command = if kind == ToolKind::Command {
        raw_input.and_then(extract_command_from_input)
    } else {
        None
    };
    let title = resolve_title(raw_title, command.as_deref(), locations, &tool_name);
    let input = build_input_payload(raw_input, locations);
    turn.tools.insert(
        call_id.to_string(),
        TrackedTool {
            kind,
            tool_name: tool_name.clone(),
            title: title.clone(),
            command: command.clone(),
            emitted_output: String::new(),
            emitted_bytes: 0,
            completed: false,
        },
    );
    out.push(ProviderEvent::ToolCallStarted {
        turn_id: turn.id,
        call_id: call_id.to_string(),
        kind,
        tool_name,
        title,
        command,
        input,
    });
}

/// Maps an ACP `tool_call` update onto `ToolCallStarted` (plus optional output/completion).
fn handle_tool_call(turn: &mut Turn, tc: ToolCall, out: &mut Vec<ProviderEvent>) {
    let call_id = tc.tool_call_id.to_string();
    let kind_str = acp_kind_str(tc.kind);
    register_started_tool(
        turn,
        &call_id,
        tc.name.as_deref(),
        Some(&tc.title),
        Some(kind_str),
        tc.raw_input.as_ref(),
        &tc.locations,
        tc.meta.as_ref(),
        out,
    );

    let content_text = extract_content_text(&tc.content);
    let raw_output = tc.raw_output.as_ref();
    let terminal_status = map_terminal_status(tc.status);
    if let Some(status) = terminal_status {
        finalize_tool(turn, &call_id, status, content_text, raw_output, out);
    } else if let Some(text) = content_text {
        emit_output_delta(turn, &call_id, &text, out);
    }
}

/// Maps an ACP `tool_call_update` onto progressive updates, output deltas, or completion.
fn handle_tool_call_update(turn: &mut Turn, upd: ToolCallUpdate, out: &mut Vec<ProviderEvent>) {
    let call_id = upd.tool_call_id.to_string();
    let fields = upd.fields;
    let kind_hint = fields.kind.map(acp_kind_str);

    // Ensure the tool call is registered even if an agent emits `tool_call_update` before `tool_call`.
    if !turn.tools.contains_key(&call_id) {
        let empty_locations: Vec<ToolCallLocation> = Vec::new();
        let locations = fields.locations.as_deref().unwrap_or(&empty_locations);
        register_started_tool(
            turn,
            &call_id,
            fields.name.as_deref(),
            fields.title.as_deref(),
            kind_hint,
            fields.raw_input.as_ref(),
            locations,
            upd.meta.as_ref(),
            out,
        );
    } else if let Some(tracked) = turn.tools.get_mut(&call_id) {
        let next_kind =
            if fields.kind.is_some() || fields.name.is_some() || fields.raw_input.is_some() {
                let resolved = classify_acp_tool(
                    fields.name.as_deref().or(Some(&tracked.tool_name)),
                    fields.title.as_deref().or(Some(&tracked.title)),
                    kind_hint,
                    fields.raw_input.as_ref(),
                    upd.meta.as_ref(),
                );
                (resolved != tracked.kind).then_some(resolved)
            } else {
                None
            };
        if let Some(k) = next_kind {
            tracked.kind = k;
        }
        let next_command = if tracked.kind == ToolKind::Command {
            fields
                .raw_input
                .as_ref()
                .and_then(extract_command_from_input)
                .filter(|c| tracked.command.as_deref() != Some(c.as_str()))
        } else {
            None
        };
        if let Some(ref c) = next_command {
            tracked.command = Some(c.clone());
        }
        let next_title = fields
            .title
            .as_deref()
            .map(compact_title)
            .filter(|t| !t.is_empty() && *t != tracked.title);
        if let Some(ref t) = next_title {
            tracked.title = t.clone();
        }
        let next_input = fields.raw_input.as_ref().and_then(format_json_payload);
        let next_status = match fields.status {
            Some(schema::ToolCallStatus::InProgress) => Some(ToolCallStatus::Running),
            _ => None,
        };
        if next_kind.is_some()
            || next_title.is_some()
            || next_command.is_some()
            || next_input.is_some()
            || next_status.is_some()
        {
            out.push(ProviderEvent::ToolCallUpdated {
                turn_id: turn.id,
                call_id: call_id.clone(),
                kind: next_kind,
                title: next_title,
                command: next_command,
                input: next_input,
                status: next_status,
            });
        }
    }

    let content_text = fields.content.as_deref().and_then(extract_content_text);
    let terminal_status = fields.status.and_then(map_terminal_status);
    if let Some(status) = terminal_status {
        finalize_tool(
            turn,
            &call_id,
            status,
            content_text,
            fields.raw_output.as_ref(),
            out,
        );
    } else if let Some(text) = content_text {
        emit_output_delta(turn, &call_id, &text, out);
    }
}

/// Emits incremental `ToolCallOutputDelta` by diffing cumulative ACP content against a bounded prefix.
fn emit_output_delta(
    turn: &mut Turn,
    call_id: &str,
    full_or_chunk: &str,
    out: &mut Vec<ProviderEvent>,
) {
    let Some(tracked) = turn.tools.get_mut(call_id) else {
        return;
    };
    if tracked.completed || full_or_chunk.is_empty() {
        return;
    }
    let chunk = if tracked.emitted_bytes > 0
        && full_or_chunk.starts_with(tracked.emitted_output.as_str())
        && full_or_chunk.len() >= tracked.emitted_bytes
        && full_or_chunk.is_char_boundary(tracked.emitted_bytes)
    {
        &full_or_chunk[tracked.emitted_bytes..]
    } else {
        full_or_chunk
    };
    if chunk.is_empty() {
        return;
    }
    tracked.emitted_bytes = tracked.emitted_bytes.saturating_add(chunk.len());
    if tracked.emitted_output.len() < MAX_EMITTED_OUTPUT_TRACK_BYTES {
        let remaining = MAX_EMITTED_OUTPUT_TRACK_BYTES - tracked.emitted_output.len();
        let mut take = remaining.min(chunk.len());
        while take > 0 && !chunk.is_char_boundary(take) {
            take -= 1;
        }
        tracked.emitted_output.push_str(&chunk[..take]);
    }
    out.push(ProviderEvent::ToolCallOutputDelta {
        turn_id: turn.id,
        call_id: call_id.to_string(),
        chunk: chunk.to_string(),
    });
}

/// Emits `ToolCallCompleted` once for a tracked tool call, separating command output and structured results.
fn finalize_tool(
    turn: &mut Turn,
    call_id: &str,
    mut status: ToolCallStatus,
    content_text: Option<String>,
    raw_output: Option<&Value>,
    out: &mut Vec<ProviderEvent>,
) {
    let Some(tracked) = turn.tools.get_mut(call_id) else {
        return;
    };
    if tracked.completed {
        return;
    }
    tracked.completed = true;

    let exit_code = raw_output.and_then(extract_exit_code);
    let raw_error = raw_output.and_then(extract_raw_error);
    let raw_text = raw_output.and_then(extract_raw_output_text);
    let combined_text = content_text.or(raw_text);

    if tracked.kind == ToolKind::Command
        && status == ToolCallStatus::Completed
        && exit_code.is_some_and(|code| code != 0)
    {
        status = ToolCallStatus::Failed;
    }

    let (output, result, error) = if tracked.kind == ToolKind::Command {
        let error = if status == ToolCallStatus::Failed {
            raw_error
                .or_else(|| combined_text.clone())
                .or_else(|| exit_code.map(|c| format!("命令退出码 {c}")))
                .or_else(|| Some("命令执行失败".into()))
        } else {
            None
        };
        (combined_text, None, error)
    } else if status == ToolCallStatus::Failed {
        let error = raw_error
            .or(combined_text)
            .or_else(|| Some("工具调用失败".into()));
        (None, None, error)
    } else {
        let result = combined_text.or_else(|| raw_output.and_then(format_json_payload));
        (None, result, None)
    };

    out.push(ProviderEvent::ToolCallCompleted {
        turn_id: turn.id,
        call_id: call_id.to_string(),
        status,
        output,
        result,
        exit_code: if tracked.kind == ToolKind::Command {
            exit_code
        } else {
            None
        },
        error,
    });
}

/// Translates an ACP `plan` update into `ProviderEvent::PlanUpdated`.
fn handle_plan(turn: &Turn, plan: Plan, out: &mut Vec<ProviderEvent>) {
    let steps = plan
        .entries
        .into_iter()
        .enumerate()
        .filter_map(|(idx, entry)| {
            let content = entry.content.trim().to_string();
            if content.is_empty() {
                return None;
            }
            let status = match entry.status {
                PlanEntryStatus::Completed => PlanStepStatus::Completed,
                PlanEntryStatus::InProgress => PlanStepStatus::InProgress,
                _ => PlanStepStatus::Pending,
            };
            Some(PlanStep {
                id: (idx + 1).to_string(),
                content,
                status,
            })
        })
        .collect();
    out.push(ProviderEvent::PlanUpdated {
        turn_id: turn.id,
        explanation: None,
        steps,
    });
}

/// Maps ACP `schema::ToolKind` to the canonical lowercase string expected by `classify_tool_kind`.
fn acp_kind_str(kind: schema::ToolKind) -> &'static str {
    match kind {
        schema::ToolKind::Read => "read",
        schema::ToolKind::Edit => "edit",
        schema::ToolKind::Delete => "delete",
        schema::ToolKind::Move => "move",
        schema::ToolKind::Search => "search",
        schema::ToolKind::Execute => "execute",
        schema::ToolKind::Think => "think",
        schema::ToolKind::Fetch => "fetch",
        schema::ToolKind::SwitchMode => "switch_mode",
        _ => "other",
    }
}

/// Classifies an ACP tool call using MCP metadata/input heuristics plus the shared Rust classifier.
fn classify_acp_tool(
    name: Option<&str>,
    title: Option<&str>,
    acp_kind: Option<&str>,
    raw_input: Option<&Value>,
    meta: Option<&schema::Meta>,
) -> ToolKind {
    // Recognize MCP calls tagged via ACP metadata, proxied `ServerName`/`ToolName`, or MCP title prefixes.
    if let Some(m) = meta
        && m.get("is_mcp_tool_call").and_then(Value::as_bool) == Some(true)
    {
        return ToolKind::Mcp;
    }
    if let Some(input) = raw_input
        && input.get("ServerName").and_then(Value::as_str).is_some()
        && input.get("ToolName").and_then(Value::as_str).is_some()
    {
        return ToolKind::Mcp;
    }
    if let Some(t) = title.map(str::trim) {
        let lower = t.to_ascii_lowercase();
        if lower.starts_with("mcp tool ")
            || lower.starts_with("run mcp_")
            || lower.starts_with("running mcp_")
            || lower.starts_with("mcp__")
        {
            return ToolKind::Mcp;
        }
    }
    classify_tool_kind_with_hint(name, acp_kind)
}

/// Maps terminal ACP `ToolCallStatus` variants; returns `None` for non-terminal states.
fn map_terminal_status(status: schema::ToolCallStatus) -> Option<ToolCallStatus> {
    match status {
        schema::ToolCallStatus::Completed => Some(ToolCallStatus::Completed),
        schema::ToolCallStatus::Failed => Some(ToolCallStatus::Failed),
        _ => None,
    }
}

/// Chooses the cleanest concise display title from ACP title, command, locations, and tool name.
fn resolve_title(
    title: Option<&str>,
    command: Option<&str>,
    locations: &[ToolCallLocation],
    tool_name: &str,
) -> String {
    if let Some(t) = title.map(compact_title).filter(|t| !t.is_empty()) {
        return t;
    }
    if let Some(cmd) = command.map(compact_title).filter(|t| !t.is_empty()) {
        return cmd;
    }
    if let Some(loc) = locations.first() {
        return compact_title(&loc.path.to_string_lossy());
    }
    compact_title(tool_name)
}

/// Builds a readable tool input string from ACP `raw_input` or `locations`.
fn build_input_payload(
    raw_input: Option<&Value>,
    locations: &[ToolCallLocation],
) -> Option<String> {
    if let Some(formatted) = raw_input.and_then(format_json_payload) {
        return Some(formatted);
    }
    if locations.is_empty() {
        return None;
    }
    let paths: Vec<String> = locations
        .iter()
        .map(|loc| match loc.line {
            Some(line) => format!("{}:{line}", loc.path.display()),
            None => loc.path.display().to_string(),
        })
        .collect();
    format_json_payload(&json!({ "locations": paths }))
}

/// Extracts displayable text from ACP `ToolCallContent` blocks (text blocks and file diffs).
fn extract_content_text(blocks: &[ToolCallContent]) -> Option<String> {
    let mut parts = Vec::new();
    for block in blocks {
        match block {
            ToolCallContent::Content(content) => {
                if let ContentBlock::Text(text) = &content.content
                    && !text.text.is_empty()
                {
                    parts.push(text.text.clone());
                }
            }
            ToolCallContent::Diff(diff) => {
                parts.push(format!("Updated {}", diff.path.display()));
            }
            _ => {}
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n"))
    }
}

/// Extracts an integer exit code from ACP `rawOutput` JSON if present.
fn extract_exit_code(raw: &Value) -> Option<i32> {
    for key in ["exitCode", "exit_code", "returnCode", "return_code"] {
        if let Some(code) = raw.get(key).and_then(Value::as_i64) {
            return i32::try_from(code).ok();
        }
    }
    None
}

/// Extracts an error message from ACP `rawOutput` JSON if present.
fn extract_raw_error(raw: &Value) -> Option<String> {
    raw.get("error")
        .and_then(|v| {
            v.as_str()
                .or_else(|| v.get("message").and_then(Value::as_str))
        })
        .or_else(|| raw.get("stderr").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Extracts output text from ACP `rawOutput` JSON across common field names.
fn extract_raw_output_text(raw: &Value) -> Option<String> {
    if let Some(s) = raw.as_str().filter(|s| !s.is_empty()) {
        return Some(s.to_string());
    }
    for key in [
        "combinedOutput",
        "combined_output",
        "aggregatedOutput",
        "output",
        "stdout",
        "text",
    ] {
        if let Some(text) = raw
            .get(key)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            return Some(text.to_string());
        }
    }
    None
}
