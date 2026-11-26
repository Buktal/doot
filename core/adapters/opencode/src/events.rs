//! OpenCode 2.x structured event translation: maps tool lifecycles (`session.tool.*`),
//! `todowrite` plans, and `session.execution.failed` error envelopes onto Doot `ProviderEvent`s.

use serde_json::Value;

use doot_adapter_support::{
    failure::build_provider_failure,
    tools::{
        classify_tool_kind_with_hint, compact_title, extract_command_from_input,
        format_json_payload,
    },
};
use doot_provider_api::{PlanStep, PlanStepStatus, ProviderFailure, ToolCallStatus, ToolKind};

/// Tracked metadata for an active OpenCode 2.x tool call so updates and completions stay consistent.
#[derive(Clone, Debug)]
pub(crate) struct TrackedTool {
    pub(crate) name: String,
    pub(crate) kind: ToolKind,
}

/// Normalized tool start or update fields derived from `session.tool.input.started` / `session.tool.called`.
pub(crate) struct ToolDescriptor {
    pub(crate) call_id: String,
    pub(crate) kind: ToolKind,
    pub(crate) tool_name: String,
    pub(crate) title: String,
    pub(crate) command: Option<String>,
    pub(crate) input: Option<String>,
}

/// Normalized completion payload derived from `session.tool.success` or `session.tool.failed`.
pub(crate) struct CompletedTool {
    pub(crate) call_id: String,
    pub(crate) status: ToolCallStatus,
    pub(crate) output: Option<String>,
    pub(crate) result: Option<String>,
    pub(crate) exit_code: Option<i32>,
    pub(crate) error: Option<String>,
}

/// Builds a `ToolDescriptor` from an OpenCode 2.x `session.tool.input.started` or `session.tool.called` event.
pub(crate) fn parse_tool_descriptor(
    data: &Value,
    fallback_name: Option<&str>,
) -> Option<ToolDescriptor> {
    let call_id = data["id"].as_str()?.trim().to_string();
    if call_id.is_empty() {
        return None;
    }
    let tool_name = data["name"]
        .as_str()
        .or(fallback_name)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("tool")
        .to_string();
    let kind = classify_tool_kind_with_hint(Some(&tool_name), data["kind"].as_str());
    let raw_input = data.get("input").unwrap_or(&Value::Null);
    let command = if kind == ToolKind::Command {
        extract_command_from_input(raw_input)
    } else {
        None
    };
    let title = derive_tool_title(&tool_name, kind, command.as_deref(), raw_input);
    let input = format_json_payload(raw_input);
    Some(ToolDescriptor {
        call_id,
        kind,
        tool_name,
        title,
        command,
        input,
    })
}

/// Extracts an incremental output chunk from a `session.tool.progress` event, if present.
pub(crate) fn extract_tool_progress_chunk(data: &Value) -> Option<String> {
    data["delta"]
        .as_str()
        .or_else(|| data["chunk"].as_str())
        .or_else(|| data["output"].as_str())
        .or_else(|| data["metadata"]["output"].as_str())
        .or_else(|| data["message"].as_str())
        .filter(|text| !text.is_empty())
        .map(ToOwned::to_owned)
}

/// Builds a `CompletedTool` from an OpenCode 2.x `session.tool.success` event.
pub(crate) fn parse_tool_success(data: &Value, tracked: Option<&TrackedTool>) -> Option<CompletedTool> {
    let call_id = data["id"].as_str()?.trim().to_string();
    if call_id.is_empty() {
        return None;
    }
    let kind = tracked.map(|t| t.kind).unwrap_or(ToolKind::Other);
    let text = extract_tool_content_text(data);
    let metadata = &data["metadata"];
    let exit_code = metadata["exit"]
        .as_i64()
        .or_else(|| metadata["exitCode"].as_i64())
        .or_else(|| metadata["exit_code"].as_i64())
        .and_then(|value| i32::try_from(value).ok());

    // OpenCode 2.x emits `session.tool.success` for shell commands even when exit code is non-zero.
    let failed_command = kind == ToolKind::Command && exit_code.is_some_and(|code| code != 0);
    let status = if failed_command {
        ToolCallStatus::Failed
    } else {
        ToolCallStatus::Completed
    };
    let error = if failed_command {
        exit_code.map(|code| format!("命令退出码 {code}"))
    } else {
        None
    };
    let (output, result) = if kind == ToolKind::Command {
        (text, None)
    } else {
        (None, text)
    };
    Some(CompletedTool {
        call_id,
        status,
        output,
        result,
        exit_code,
        error,
    })
}

/// Builds a `CompletedTool` from an OpenCode 2.x `session.tool.failed` event.
pub(crate) fn parse_tool_failed(data: &Value) -> Option<CompletedTool> {
    let call_id = data["id"].as_str()?.trim().to_string();
    if call_id.is_empty() {
        return None;
    }
    let error_type = data["error"]["type"].as_str().unwrap_or_default();
    let status = if error_type.eq_ignore_ascii_case("aborted") {
        ToolCallStatus::Interrupted
    } else {
        ToolCallStatus::Failed
    };
    let message = data["error"]["message"]
        .as_str()
        .or_else(|| data["error"].as_str())
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or("工具执行失败")
        .to_string();
    let exit_code = data["metadata"]["exit"]
        .as_i64()
        .or_else(|| data["metadata"]["exitCode"].as_i64())
        .and_then(|value| i32::try_from(value).ok());
    Some(CompletedTool {
        call_id,
        status,
        output: None,
        result: None,
        exit_code,
        error: Some(message),
    })
}

/// Parses an OpenCode 2.x `todowrite` tool input payload into Doot `PlanStep` entries.
pub(crate) fn parse_todo_plan(tool_name: &str, input: &Value) -> Option<Vec<PlanStep>> {
    if !tool_name.eq_ignore_ascii_case("todowrite") {
        return None;
    }
    let todos = input.get("todos")?.as_array()?;
    let mut steps = Vec::with_capacity(todos.len());
    for (index, item) in todos.iter().enumerate() {
        let Some(content) = item["content"]
            .as_str()
            .map(str::trim)
            .filter(|text| !text.is_empty())
        else {
            continue;
        };
        let status = match item["status"].as_str().unwrap_or("pending") {
            "in_progress" => PlanStepStatus::InProgress,
            "completed" => PlanStepStatus::Completed,
            _ => PlanStepStatus::Pending,
        };
        let id = item["id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("todo-{index}"));
        steps.push(PlanStep {
            id,
            content: content.to_string(),
            status,
        });
    }
    (!steps.is_empty()).then_some(steps)
}

/// Translates an OpenCode 2.x `session.execution.failed` payload into a summary and `ProviderFailure`.
pub(crate) fn parse_execution_failure(data: &Value) -> (String, ProviderFailure) {
    let error = &data["error"];
    let raw_code = error["type"]
        .as_str()
        .or_else(|| error["code"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let http_status = error["status"]
        .as_u64()
        .and_then(|value| u16::try_from(value).ok());
    let raw_message = error["message"]
        .as_str()
        .or_else(|| error["data"]["message"].as_str())
        .or_else(|| error.as_str());
    let response_body = error["response"]["body"]
        .as_str()
        .or_else(|| error["body"].as_str());

    let summary = readable_provider_error(raw_message, http_status, response_body)
        .unwrap_or_else(|| "OpenCode 未能完成本轮".into());
    let normalized_code = normalize_opencode_error_code(raw_code, http_status);
    let detail = response_body
        .map(str::trim)
        .filter(|text| !text.is_empty() && *text != summary.as_str())
        .map(ToOwned::to_owned);
    let failure = build_provider_failure(normalized_code, http_status, summary.clone(), detail);
    (summary, failure)
}

/// Normalizes OpenCode 2.x error type tags (e.g. `provider.rate-limit`, `provider.quota`) for classification.
fn normalize_opencode_error_code(raw_code: Option<&str>, http_status: Option<u16>) -> Option<String> {
    let code = raw_code?;
    match code.to_ascii_lowercase().as_str() {
        "provider.rate-limit" => Some("rate_limit_exceeded".into()),
        // OpenCode tags empty balance as `provider.quota` with HTTP 402; usage limits are 429.
        "provider.quota" if http_status != Some(402) => Some("quota_exceeded".into()),
        "provider.auth" | "unauthorizederror" => Some("authentication_failed".into()),
        "provider.network" | "provider.timeout" => Some("network_error".into()),
        _ => Some(code.to_string()),
    }
}

/// Recovers a readable error message when OpenCode emits `<none>` alongside an HTML error page or HTTP status.
fn readable_provider_error(
    raw_message: Option<&str>,
    http_status: Option<u16>,
    response_body: Option<&str>,
) -> Option<String> {
    if let Some(text) = raw_message.map(str::trim)
        && !text.is_empty()
        && !text.eq_ignore_ascii_case("<none>")
    {
        return Some(text.to_string());
    }
    if let Some(body) = response_body
        && let Some(title) = extract_html_title(body)
    {
        return Some(match http_status {
            Some(status) => format!("{title} (HTTP {status})"),
            None => title,
        });
    }
    http_status.map(|status| format!("OpenCode 模型提供方请求失败（HTTP {status}）"))
}

/// Extracts a concise `<title>...</title>` string from an HTML upstream error body.
fn extract_html_title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let open = lower.find("<title")?;
    let after_open = html[open..].find('>')? + open + 1;
    let close = lower[after_open..].find("</title>")? + after_open;
    let collapsed: String = html[after_open..close]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    (!collapsed.is_empty()).then_some(collapsed)
}

/// Joins all text content parts from a `session.tool.success` payload, falling back to `data.output`.
fn extract_tool_content_text(data: &Value) -> Option<String> {
    if let Some(parts) = data.get("content").and_then(Value::as_array) {
        let joined: Vec<&str> = parts
            .iter()
            .filter(|part| part["type"].as_str() == Some("text"))
            .filter_map(|part| part["text"].as_str())
            .filter(|text| !text.is_empty())
            .collect();
        if !joined.is_empty() {
            return Some(joined.join("\n"));
        }
    }
    data["output"]
        .as_str()
        .filter(|text| !text.is_empty())
        .map(ToOwned::to_owned)
}

/// Derives a concise single-line title from tool name, classification, command, or input paths/queries.
fn derive_tool_title(
    tool_name: &str,
    kind: ToolKind,
    command: Option<&str>,
    input: &Value,
) -> String {
    if let Some(cmd) = command {
        let compacted = compact_title(cmd);
        if !compacted.is_empty() {
            return compacted;
        }
    }
    let hint = match kind {
        ToolKind::FileRead | ToolKind::FileChange => {
            first_input_string(input, &["filePath", "file_path", "path", "file"])
        }
        ToolKind::Search => {
            first_input_string(input, &["pattern", "query", "path", "filePath"])
        }
        ToolKind::Web => first_input_string(input, &["query", "url", "pattern"]),
        _ => first_input_string(input, &["description", "path", "filePath"]),
    };
    if let Some(text) = hint {
        let compacted = compact_title(text);
        if !compacted.is_empty() {
            return compacted;
        }
    }
    compact_title(tool_name)
}

/// Returns the first non-empty string field found among `keys` in a JSON object.
fn first_input_string<'a>(input: &'a Value, keys: &[&str]) -> Option<&'a str> {
    let map = input.as_object()?;
    keys.iter().find_map(|key| {
        map.get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
    })
}
