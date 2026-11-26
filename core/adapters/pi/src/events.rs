//! Pi RPC event translation and prompt payload helpers: maps `tool_execution_*` events,
//! cumulative tool output deltas, reasoning text extraction, inline image attachments, and
//! structured `ProviderFailure` classification onto Doot contracts.

use std::collections::HashSet;

use serde_json::{Value, json};

use doot_adapter_support::{
    attachments::{append_attachment_paths, read_inline_image_base64},
    failure::build_provider_failure,
    tools::{classify_tool_kind, compact_title, extract_command_from_input, format_json_payload},
};
use doot_provider_api::{ProviderFailure, ToolCallStatus, ToolKind, TurnInput};

use crate::{PI_MAX_INLINE_IMAGE_BYTES, PI_MAX_INLINE_TOTAL_BYTES};

/// Normalized fields extracted when a Pi tool execution begins.
pub(crate) struct StartedTool {
    pub call_id: String,
    pub kind: ToolKind,
    pub tool_name: String,
    pub title: String,
    pub command: Option<String>,
    pub input: Option<String>,
}

/// Normalized completion payload extracted from a Pi `tool_execution_end` event.
pub(crate) struct CompletedTool {
    pub call_id: String,
    pub status: ToolCallStatus,
    pub output: Option<String>,
    pub result: Option<String>,
    pub exit_code: Option<i32>,
    pub error: Option<String>,
}

/// Builds a Pi `prompt` RPC frame with inline raster images (within byte budgets) and appended
/// local path notes that keep leading `/command` tokens intact.
pub(crate) fn build_prompt_payload(prompt_id: &str, input: &TurnInput) -> Value {
    let mut remaining_inline = PI_MAX_INLINE_TOTAL_BYTES;
    let mut inlined_ids: HashSet<&str> = HashSet::new();
    let mut images = Vec::new();

    for attachment in &input.attachments {
        if let Some((mime_type, data)) = read_inline_image_base64(
            attachment,
            PI_MAX_INLINE_IMAGE_BYTES,
            &mut remaining_inline,
        ) {
            inlined_ids.insert(attachment.id.as_str());
            images.push(json!({
                "type": "image",
                "data": data,
                "mimeType": mime_type,
            }));
        }
    }

    let message = append_attachment_paths(&input.prompt, &input.attachments, &inlined_ids);
    if images.is_empty() {
        json!({
            "type": "prompt",
            "id": prompt_id,
            "message": message,
        })
    } else {
        json!({
            "type": "prompt",
            "id": prompt_id,
            "message": message,
            "images": images,
        })
    }
}

/// Parses a Pi `tool_execution_start` (or fallback `update`/`end`) event into a `StartedTool`.
pub(crate) fn parse_started_tool(event: &Value) -> Option<StartedTool> {
    let call_id = event["toolCallId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let tool_name = event["toolName"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("tool")
        .to_string();
    let kind = classify_tool_kind(&tool_name);
    let args = &event["args"];
    let command = if kind == ToolKind::Command {
        extract_command_from_input(args)
    } else {
        None
    };
    let title = derive_tool_title(&tool_name, kind, args, command.as_deref());
    let input = format_json_payload(args);
    Some(StartedTool {
        call_id,
        kind,
        tool_name,
        title,
        command,
        input,
    })
}

/// Extracts only the newly appended UTF-8 suffix from Pi's cumulative `partialResult` payload.
pub(crate) fn extract_incremental_output(
    partial_result: &Value,
    previous_bytes: &mut usize,
) -> Option<String> {
    let text = extract_content_text(&partial_result["content"]);
    if text.is_empty() {
        return None;
    }
    let tail = text.as_bytes();
    let total_bytes = partial_result["details"]["truncation"]["totalBytes"]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or(tail.len());
    let prev = *previous_bytes;
    *previous_bytes = total_bytes;
    if total_bytes <= prev {
        return None;
    }
    let delta_bytes = total_bytes - prev;
    let mut start = tail.len().saturating_sub(delta_bytes);
    while start < tail.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    let chunk = &text[start..];
    (!chunk.is_empty()).then(|| chunk.to_string())
}

/// Parses a Pi `tool_execution_end` event into a Doot `CompletedTool` payload.
pub(crate) fn parse_completed_tool(
    event: &Value,
    kind: ToolKind,
    stopping: bool,
) -> Option<CompletedTool> {
    let call_id = event["toolCallId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let is_error = event["isError"].as_bool() == Some(true);
    let result_value = &event["result"];
    let exit_code = extract_exit_code(result_value);
    let text = extract_content_text(&result_value["content"]);
    let structured_text = if text.is_empty() {
        format_json_payload(&result_value["structuredContent"])
            .or_else(|| format_json_payload(result_value))
    } else {
        Some(text.clone())
    };

    let status = if is_error {
        if stopping {
            ToolCallStatus::Interrupted
        } else {
            ToolCallStatus::Failed
        }
    } else if kind == ToolKind::Command && exit_code.is_some_and(|code| code != 0) {
        ToolCallStatus::Failed
    } else {
        ToolCallStatus::Completed
    };

    let (output, result) = if kind == ToolKind::Command {
        ((!text.is_empty()).then_some(text.clone()), None)
    } else if status == ToolCallStatus::Failed {
        (None, None)
    } else {
        (None, structured_text.clone())
    };

    let error = if status == ToolCallStatus::Failed {
        if !text.trim().is_empty() {
            Some(text.trim().to_string())
        } else if let Some(code) = exit_code {
            Some(format!("命令退出码 {code}"))
        } else {
            Some("工具执行失败".into())
        }
    } else {
        None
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

/// Builds a classified `ProviderFailure` from Pi RPC or assistant error text.
pub(crate) fn build_pi_failure(
    code: Option<String>,
    summary: impl Into<String>,
    detail: Option<String>,
) -> ProviderFailure {
    build_provider_failure(code, None, summary, detail)
}

/// Extracts concatenated plain text from a Pi `content` block array or string.
pub(crate) fn extract_content_text(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.to_string();
    }
    let Some(blocks) = content.as_array() else {
        return String::new();
    };
    let mut out = String::new();
    for block in blocks {
        if block["type"].as_str() == Some("text")
            && let Some(text) = block["text"].as_str()
        {
            out.push_str(text);
        }
    }
    out
}

/// Derives a concise display title for a Pi tool call from its arguments and kind.
fn derive_tool_title(
    tool_name: &str,
    kind: ToolKind,
    args: &Value,
    command: Option<&str>,
) -> String {
    if let Some(cmd) = command {
        let compacted = compact_title(cmd);
        if !compacted.is_empty() {
            return compacted;
        }
    }
    if matches!(kind, ToolKind::FileRead | ToolKind::FileChange)
        && let Some(path) = args
            .get("path")
            .or_else(|| args.get("file_path"))
            .or_else(|| args.get("filePath"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        return compact_title(path);
    }
    compact_title(tool_name)
}

/// Extracts an optional process exit code from Pi's tool result `details` or `structuredContent`.
fn extract_exit_code(result: &Value) -> Option<i32> {
    result["structuredContent"]["exit_code"]
        .as_i64()
        .or_else(|| result["details"]["exitCode"].as_i64())
        .or_else(|| result["details"]["exit_code"].as_i64())
        .and_then(|v| i32::try_from(v).ok())
}
