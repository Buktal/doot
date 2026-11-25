//! Pure `TurnItem` snapshot-preview projection, on-demand detail extraction, and legacy M1 fallbacks.
//! Keeps historical `ThreadSnapshot` payloads bounded to `<= 4 KiB` previews while preserving
//! full retained payloads (up to 64 KiB / 32 KiB) for `get_turn_item_detail`.

use uuid::Uuid;

use crate::{
    diagnostics::ERROR_ID_PREFIX,
    failure::{DEFAULT_TURN_FAILURE_SUMMARY, build_failure_detail, redact_secrets},
    model::{FailureDetail, ToolCallStatus, TurnItem, TurnItemDetail},
    terminal::{
        MAX_SNAPSHOT_PREVIEW_BYTES, truncate_ansi_tail, truncate_optional_head, truncate_utf8_head,
    },
};

/// Returns the deterministic item identifier synthesized for a legacy M1 plain-text turn response.
pub(crate) fn legacy_text_item_id(turn_id: Uuid) -> String {
    format!("legacy-text-{turn_id}")
}

/// Projects one `TurnItem` for inclusion in a `ThreadSnapshot`.
/// Actively running items keep their full live buffer; completed items cap large payloads to `<= 4 KiB` previews.
pub(crate) fn project_item_for_snapshot(item: &TurnItem, is_live_turn: bool) -> TurnItem {
    let mut projected = item.clone();
    match &mut projected {
        TurnItem::AssistantText { .. } | TurnItem::PlanUpdate { .. } | TurnItem::Failure { .. } => {
        }
        TurnItem::Reasoning {
            text,
            has_more_detail,
            completed_at,
            ..
        } => {
            if is_live_turn && completed_at.is_none() {
                *has_more_detail = false;
            } else {
                let (preview, more) = truncate_utf8_head(text, MAX_SNAPSHOT_PREVIEW_BYTES);
                *text = preview;
                *has_more_detail = more;
            }
        }
        TurnItem::ToolCall {
            status,
            input,
            output,
            result,
            error,
            has_more_detail,
            ..
        } => {
            if is_live_turn && *status == ToolCallStatus::Running {
                *has_more_detail = false;
            } else {
                let (input_preview, input_more) =
                    truncate_optional_head(input.as_deref(), MAX_SNAPSHOT_PREVIEW_BYTES);
                let (output_preview, output_more) = preview_optional_ansi_tail(output.as_deref());
                let (result_preview, result_more) =
                    truncate_optional_head(result.as_deref(), MAX_SNAPSHOT_PREVIEW_BYTES);
                let (error_preview, error_more) =
                    truncate_optional_head(error.as_deref(), MAX_SNAPSHOT_PREVIEW_BYTES);
                *input = input_preview;
                *output = output_preview;
                *result = result_preview;
                *error = error_preview;
                *has_more_detail = input_more || output_more || result_more || error_more;
            }
        }
    }
    projected
}

/// Extracts the full retained payload from a reasoning or tool-call item for on-demand IPC retrieval.
pub(crate) fn extract_item_detail(item: &TurnItem) -> Option<TurnItemDetail> {
    match item {
        TurnItem::Reasoning {
            id,
            text,
            truncated,
            ..
        } => Some(TurnItemDetail::Reasoning {
            item_id: id.clone(),
            text: text.clone(),
            truncated: *truncated,
        }),
        TurnItem::ToolCall {
            id,
            input,
            input_truncated,
            output,
            output_truncated,
            result,
            result_truncated,
            error,
            ..
        } => Some(TurnItemDetail::ToolCall {
            item_id: id.clone(),
            input: input.clone(),
            input_truncated: *input_truncated,
            output: output.clone(),
            output_truncated: *output_truncated,
            result: result.clone(),
            result_truncated: *result_truncated,
            error: error.clone(),
        }),
        TurnItem::AssistantText { .. } | TurnItem::PlanUpdate { .. } | TurnItem::Failure { .. } => {
            None
        }
    }
}

/// Synthesizes a structured `FailureDetail` for legacy M1 failed turns lacking `failure_json`.
pub(crate) fn synthesize_legacy_failure_detail(turn_id: Uuid, error_text: &str) -> FailureDetail {
    let (body, error_id) = match error_text.rsplit_once(ERROR_ID_PREFIX) {
        Some((prefix, id_part)) => match Uuid::parse_str(id_part.trim()) {
            Ok(parsed) => (prefix, parsed),
            Err(_) => (error_text, turn_id),
        },
        None => (error_text, turn_id),
    };
    build_failure_detail(
        None,
        Some(&redact_secrets(body)),
        DEFAULT_TURN_FAILURE_SUMMARY,
        error_id,
    )
}

/// Builds a `<= 4 KiB` ANSI-safe tail preview for an optional terminal output field.
fn preview_optional_ansi_tail(value: Option<&str>) -> (Option<String>, bool) {
    match value {
        Some(text) => {
            let (preview, more) = truncate_ansi_tail(text, MAX_SNAPSHOT_PREVIEW_BYTES);
            (Some(preview), more)
        }
        None => (None, false),
    }
}
