//! Codex app-server structured event translation: maps reasoning deltas, tool item lifecycles
//! (`commandExecution`, `fileChange`, `mcpToolCall`, `webSearch`, dynamic/collab tools),
//! `turn/plan/updated` plans, and `codexErrorInfo` failures onto Doot `ProviderEvent`s.

use serde_json::{Value, json};
use uuid::Uuid;

use doot_adapter_support::{
    failure::build_provider_failure,
    tools::{
        classify_tool_kind, classify_tool_kind_with_hint, compact_title,
        extract_command_from_input, format_json_payload,
    },
};
use doot_provider_api::{
    PlanStep, PlanStepStatus, ProviderEvent, ProviderFailure, ToolCallStatus, ToolKind,
};

/// Normalized fields extracted when a Codex tool item starts or is reconciled.
pub(super) struct StartedTool {
    pub call_id: String,
    pub kind: ToolKind,
    pub tool_name: String,
    pub title: String,
    pub command: Option<String>,
    pub input: Option<String>,
}

/// Normalized completion payload extracted from a Codex `item/completed` tool item.
pub(super) struct CompletedTool {
    pub call_id: String,
    pub status: ToolCallStatus,
    pub output: Option<String>,
    pub result: Option<String>,
    pub exit_code: Option<i32>,
    pub error: Option<String>,
}

/// Returns whether a Codex item type represents a tool invocation.
pub(super) fn is_tool_item_type(item_type: &str) -> bool {
    matches!(
        item_type,
        "commandExecution"
            | "fileChange"
            | "mcpToolCall"
            | "webSearch"
            | "collabToolCall"
            | "dynamicToolCall"
    )
}

/// Extracts reasoning text from a Codex `reasoning` item, honoring the already-streamed channel when present.
pub(super) fn extract_reasoning_text(item: &Value, prefer_content_only: bool) -> String {
    if prefer_content_only {
        let content = join_string_array(&item["content"]);
        if !content.is_empty() {
            return content;
        }
    }
    let summary = join_string_array(&item["summary"]);
    if !summary.is_empty() {
        return summary;
    }
    join_string_array(&item["content"])
}

/// Builds a `StartedTool` descriptor from a Codex tool item payload.
pub(super) fn parse_started_tool(item: &Value) -> Option<StartedTool> {
    let item_type = item["type"].as_str()?;
    if !is_tool_item_type(item_type) {
        return None;
    }
    let call_id = item["id"].as_str()?.to_string();
    match item_type {
        "commandExecution" => {
            let command = extract_codex_command(item);
            let title = command
                .as_deref()
                .map(compact_title)
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| "Command".into());
            let input = build_command_input(item, command.as_deref());
            Some(StartedTool {
                call_id,
                kind: classify_tool_kind("commandExecution"),
                tool_name: "commandExecution".into(),
                title,
                command,
                input,
            })
        }
        "fileChange" => {
            let paths = extract_file_change_paths(item);
            let title = summarize_file_paths(&paths);
            let input = format_json_payload(&item["changes"]);
            Some(StartedTool {
                call_id,
                kind: classify_tool_kind("fileChange"),
                tool_name: "fileChange".into(),
                title,
                command: None,
                input,
            })
        }
        "mcpToolCall" => {
            let server = item["server"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let tool = item["tool"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let tool_name = match (server, tool) {
                (Some(s), Some(t)) => format!("mcp__{s}__{t}"),
                (None, Some(t)) => format!("mcp__{t}"),
                _ => "mcpToolCall".into(),
            };
            let title = match (server, tool) {
                (Some(s), Some(t)) => compact_title(&format!("{s}/{t}")),
                (None, Some(t)) => compact_title(t),
                _ => "MCP tool".into(),
            };
            let input = format_json_payload(&item["arguments"]);
            Some(StartedTool {
                call_id,
                kind: ToolKind::Mcp,
                tool_name,
                title,
                command: None,
                input,
            })
        }
        "webSearch" => {
            let query = item["query"]
                .as_str()
                .or_else(|| item["action"]["query"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let title = query
                .map(compact_title)
                .unwrap_or_else(|| "Web search".into());
            let input = format_json_payload(&item["action"]).or_else(|| query.map(str::to_string));
            Some(StartedTool {
                call_id,
                kind: classify_tool_kind("webSearch"),
                tool_name: "webSearch".into(),
                title,
                command: None,
                input,
            })
        }
        _ => {
            let tool_name = item["tool"]
                .as_str()
                .or_else(|| item["name"].as_str())
                .unwrap_or(item_type)
                .to_string();
            let kind = classify_tool_kind_with_hint(Some(&tool_name), Some(item_type));
            let raw_input = if !item["arguments"].is_null() {
                &item["arguments"]
            } else {
                &item["input"]
            };
            let command = if kind == ToolKind::Command {
                extract_command_from_input(raw_input)
            } else {
                None
            };
            let title = command
                .as_deref()
                .map(compact_title)
                .unwrap_or_else(|| compact_title(&tool_name));
            Some(StartedTool {
                call_id,
                kind,
                tool_name,
                title,
                command,
                input: format_json_payload(raw_input),
            })
        }
    }
}

/// Builds a `CompletedTool` payload from a completed Codex tool item.
pub(super) fn parse_completed_tool(item: &Value) -> Option<CompletedTool> {
    let item_type = item["type"].as_str()?;
    if !is_tool_item_type(item_type) {
        return None;
    }
    let call_id = item["id"].as_str()?.to_string();
    let raw_status = item["status"].as_str();
    let error_msg = extract_item_error(item);

    match item_type {
        "commandExecution" => {
            let exit_code = item["exitCode"]
                .as_i64()
                .or_else(|| item["exit_code"].as_i64())
                .and_then(|v| i32::try_from(v).ok());
            let output = item["aggregatedOutput"]
                .as_str()
                .or_else(|| item["output"].as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let mut status = map_tool_status(raw_status);
            if status == ToolCallStatus::Completed && exit_code.is_some_and(|code| code != 0) {
                status = ToolCallStatus::Failed;
            }
            let error = if status == ToolCallStatus::Failed {
                error_msg.or_else(|| exit_code.map(|code| format!("命令退出码 {code}")))
            } else {
                None
            };
            Some(CompletedTool {
                call_id,
                status,
                output,
                result: None,
                exit_code,
                error,
            })
        }
        "fileChange" => {
            let status = map_tool_status(raw_status);
            let result = if status == ToolCallStatus::Failed {
                None
            } else {
                format_file_change_result(item)
            };
            let error = if status == ToolCallStatus::Failed {
                error_msg.or_else(|| Some("文件修改失败".into()))
            } else {
                None
            };
            Some(CompletedTool {
                call_id,
                status,
                output: None,
                result,
                exit_code: None,
                error,
            })
        }
        "mcpToolCall" => {
            let mut status = map_tool_status(raw_status);
            if error_msg.is_some() && status == ToolCallStatus::Completed {
                status = ToolCallStatus::Failed;
            }
            let result = if status == ToolCallStatus::Failed {
                None
            } else {
                format_json_payload(&item["result"])
            };
            Some(CompletedTool {
                call_id,
                status,
                output: None,
                result,
                exit_code: None,
                error: if status == ToolCallStatus::Failed {
                    error_msg.or_else(|| Some("MCP 工具调用失败".into()))
                } else {
                    None
                },
            })
        }
        "webSearch" => {
            let status = map_tool_status(raw_status);
            let result = format_json_payload(&item["results"])
                .or_else(|| format_json_payload(&item["action"]));
            Some(CompletedTool {
                call_id,
                status,
                output: None,
                result,
                exit_code: None,
                error: error_msg,
            })
        }
        _ => {
            let mut status = map_tool_status(raw_status);
            if error_msg.is_some() && status == ToolCallStatus::Completed {
                status = ToolCallStatus::Failed;
            }
            let result = if status == ToolCallStatus::Failed {
                None
            } else {
                format_json_payload(&item["result"])
                    .or_else(|| format_json_payload(&item["output"]))
            };
            Some(CompletedTool {
                call_id,
                status,
                output: None,
                result,
                exit_code: None,
                error: if status == ToolCallStatus::Failed {
                    error_msg
                } else {
                    None
                },
            })
        }
    }
}

/// Translates a Codex `turn/plan/updated` notification payload into `ProviderEvent::PlanUpdated`.
pub(super) fn parse_plan_update(turn_id: Uuid, params: &Value) -> Option<ProviderEvent> {
    let entries = params["plan"].as_array()?;
    let steps = entries
        .iter()
        .enumerate()
        .filter_map(|(idx, entry)| {
            let content = entry["step"]
                .as_str()
                .or_else(|| entry["content"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let id = entry["id"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| (idx + 1).to_string());
            let status = match entry["status"].as_str().unwrap_or("pending") {
                "completed" | "done" => PlanStepStatus::Completed,
                "inProgress" | "in_progress" | "running" => PlanStepStatus::InProgress,
                _ => PlanStepStatus::Pending,
            };
            Some(PlanStep {
                id,
                content: content.to_string(),
                status,
            })
        })
        .collect();
    let explanation = params["explanation"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    Some(ProviderEvent::PlanUpdated {
        turn_id,
        explanation,
        steps,
    })
}

/// Parses a Codex error object (`turn.error` or `error` notification) into a structured `ProviderFailure`.
pub(super) fn parse_codex_failure(error_value: &Value, fallback_summary: &str) -> ProviderFailure {
    let summary = error_value["message"]
        .as_str()
        .or_else(|| error_value.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_summary)
        .to_string();
    let (code, http_status) = parse_codex_error_info(&error_value["codexErrorInfo"]);
    let detail = error_value["additionalDetails"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| format_json_payload(&error_value["codexErrorInfo"]));
    build_provider_failure(code, http_status, summary, detail)
}

/// Extracts the symbolic error code and optional HTTP status from Codex's `codexErrorInfo` union.
fn parse_codex_error_info(info: &Value) -> (Option<String>, Option<u16>) {
    if let Some(code) = info.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        return (Some(code.to_string()), None);
    }
    let Some(map) = info.as_object() else {
        return (None, None);
    };
    let Some((key, body)) = map.iter().next() else {
        return (None, None);
    };
    let http_status = body
        .get("httpStatusCode")
        .or_else(|| body.get("http_status_code"))
        .and_then(Value::as_u64)
        .and_then(|n| u16::try_from(n).ok());
    (Some(key.clone()), http_status)
}

/// Maps Codex item status strings onto Doot's `ToolCallStatus`.
fn map_tool_status(raw: Option<&str>) -> ToolCallStatus {
    match raw.unwrap_or("completed") {
        "inProgress" | "in_progress" | "running" | "pending" => ToolCallStatus::Running,
        "failed" | "declined" | "error" => ToolCallStatus::Failed,
        "interrupted" | "cancelled" | "canceled" => ToolCallStatus::Interrupted,
        _ => ToolCallStatus::Completed,
    }
}

/// Extracts a shell command line from a Codex `commandExecution` item (string or argv array).
fn extract_codex_command(item: &Value) -> Option<String> {
    if let Some(cmd) = item["command"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(cmd.to_string());
    }
    if let Some(parts) = item["command"].as_array() {
        let joined: Vec<&str> = parts.iter().filter_map(Value::as_str).collect();
        if !joined.is_empty() {
            return Some(joined.join(" "));
        }
    }
    None
}

/// Builds a compact JSON input payload for a `commandExecution` item.
fn build_command_input(item: &Value, command: Option<&str>) -> Option<String> {
    let cwd = item["cwd"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match (command, cwd) {
        (Some(cmd), Some(dir)) => format_json_payload(&json!({ "command": cmd, "cwd": dir })),
        (Some(cmd), None) => Some(cmd.to_string()),
        _ => None,
    }
}

/// Extracts unique file paths referenced by a Codex `fileChange` item.
fn extract_file_change_paths(item: &Value) -> Vec<String> {
    item["changes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|change| {
            change["path"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .collect()
}

/// Produces a concise display title summarizing one or more changed file paths.
fn summarize_file_paths(paths: &[String]) -> String {
    match paths {
        [] => "File change".into(),
        [only] => compact_title(only),
        [first, rest @ ..] => compact_title(&format!("{first} (+{} files)", rest.len())),
    }
}

/// Formats a readable completion result summarizing the patches applied by a `fileChange` item.
fn format_file_change_result(item: &Value) -> Option<String> {
    let changes = item["changes"].as_array()?;
    if changes.is_empty() {
        return None;
    }
    let lines: Vec<String> = changes
        .iter()
        .filter_map(|change| {
            let path = change["path"].as_str()?;
            let kind = change["kind"]
                .as_str()
                .or_else(|| change["kind"]["type"].as_str())
                .unwrap_or("update");
            Some(format!("{kind}: {path}"))
        })
        .collect();
    if lines.is_empty() {
        format_json_payload(&item["changes"])
    } else {
        Some(lines.join("\n"))
    }
}

/// Extracts a human-readable error message from a Codex item's `error` field.
fn extract_item_error(item: &Value) -> Option<String> {
    let err = item.get("error")?;
    if err.is_null() {
        return None;
    }
    err["message"]
        .as_str()
        .or_else(|| err.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| format_json_payload(err))
}

/// Joins non-empty string entries from a JSON array with newline separators.
fn join_string_array(value: &Value) -> String {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}
