//! Serializes a thread's complete persisted history (all turns, items, and plan)
//! into Markdown (`.md`) or structured JSON (`.json`) independent of UI snapshot pagination.

use std::{collections::HashMap, fmt::Write};

use serde::Serialize;
use uuid::Uuid;

use crate::{
    AgentRuntime, RuntimeError,
    model::{
        ExecutionPlan, ExportedThreadContent, PlanStepStatus, Thread, ThreadExportFormat, Turn,
        TurnItem, TurnStatus,
    },
    store::{Store, read_turn},
    turn_items::{legacy_text_item_id, synthesize_legacy_failure_detail},
    workspace::now_epoch_millis,
};

/// Current JSON schema version embedded in single-thread JSON exports.
const THREAD_EXPORT_SCHEMA_VERSION: u32 = 1;

/// Maximum stem character length for suggested export filenames before extension.
const MAX_EXPORT_FILENAME_STEM_CHARS: usize = 60;

/// Full unpaginated thread payload assembled from SQLite and optional live memory state.
pub(crate) struct FullThreadExportRecord {
    pub thread: Thread,
    pub plan: Option<ExecutionPlan>,
    pub turns: Vec<Turn>,
}

/// Top-level structured document serialized for `.json` single-thread exports.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonThreadExport<'a> {
    schema_version: u32,
    exported_at: i64,
    thread: &'a Thread,
    plan: Option<&'a ExecutionPlan>,
    turn_count: usize,
    turns: &'a [Turn],
}

impl Store {
    /// Loads a thread, its execution plan, and every persisted turn/item in chronological order
    /// without applying UI snapshot pagination or 4 KiB preview truncation.
    pub(crate) fn load_full_thread_for_export(
        &self,
        thread_id: Uuid,
    ) -> Result<FullThreadExportRecord, RuntimeError> {
        let thread = self.thread(thread_id)?;
        let plan = self.thread_plan(thread_id)?;

        let mut item_stmt = self.connection.prepare(
            "SELECT turn_id, payload_json
             FROM turn_items
             WHERE thread_id = ?
             ORDER BY turn_id, ordinal ASC",
        )?;
        let mut items_by_turn: HashMap<Uuid, Vec<TurnItem>> = HashMap::new();
        let item_rows = item_stmt.query_map([thread_id], |row| {
            let turn_id: Uuid = row.get(0)?;
            let payload_json: String = row.get(1)?;
            let item: TurnItem = serde_json::from_str(&payload_json)
                .map_err(|_| rusqlite::types::FromSqlError::InvalidType)?;
            Ok((turn_id, item))
        })?;
        for row in item_rows {
            let (turn_id, item) = row?;
            items_by_turn.entry(turn_id).or_default().push(item);
        }

        let mut turn_stmt = self.connection.prepare(
            "SELECT id, prompt, response, status, error, started_at, completed_at, failure_json
             FROM turns
             WHERE thread_id = ?
             ORDER BY rowid ASC",
        )?;
        let raw_turns = turn_stmt
            .query_map([thread_id], read_turn)?
            .collect::<Result<Vec<_>, _>>()?;
        let turns = raw_turns
            .into_iter()
            .map(|mut turn| {
                let mut items = items_by_turn.remove(&turn.id).unwrap_or_default();
                if items.is_empty() && !turn.response.is_empty() {
                    items.push(TurnItem::AssistantText {
                        id: legacy_text_item_id(turn.id),
                        text: turn.response.clone(),
                        created_at: turn.started_at,
                    });
                }
                if turn.status == TurnStatus::Failed
                    && turn.failure.is_none()
                    && let Some(error_text) = turn.error.as_deref()
                {
                    turn.failure = Some(synthesize_legacy_failure_detail(turn.id, error_text));
                }
                turn.items = items;
                turn
            })
            .collect();

        Ok(FullThreadExportRecord {
            thread,
            plan,
            turns,
        })
    }
}

impl AgentRuntime {
    /// Exports one thread's complete chronological history (active or archived) as Markdown or JSON.
    /// Always permitted while storage quota is exceeded so users can back up data before deleting.
    pub async fn export_thread_content(
        &self,
        thread_id: Uuid,
        format: ThreadExportFormat,
    ) -> Result<ExportedThreadContent, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        if state.deleting_threads.contains(&thread_id) {
            return Err(RuntimeError::ThreadNotFound);
        }
        state.flush_pending_deltas(thread_id)?;
        let mut record = state.store.load_full_thread_for_export(thread_id)?;
        if let Some(live) = state.live_turns.get(&thread_id) {
            let live_turn = live.to_snapshot_turn();
            if let Some(slot) = record.turns.iter_mut().find(|turn| turn.id == live_turn.id) {
                *slot = live_turn;
            } else {
                record.turns.push(live_turn);
            }
            if let Some(plan) = &live.latest_plan {
                record.plan = Some(plan.clone());
            }
        }
        drop(state);

        let exported_at = now_epoch_millis();
        let content = match format {
            ThreadExportFormat::Markdown => format_thread_markdown(&record, exported_at),
            ThreadExportFormat::Json => format_thread_json(&record, exported_at)?,
        };
        let suggested_file_name =
            sanitize_export_file_name(record.thread.title.as_deref(), thread_id, format);

        Ok(ExportedThreadContent {
            thread_id,
            format,
            suggested_file_name,
            content,
            turn_count: record.turns.len() as u64,
        })
    }
}

/// Serializes the full thread record into a pretty-printed JSON payload.
fn format_thread_json(
    record: &FullThreadExportRecord,
    exported_at: i64,
) -> Result<String, RuntimeError> {
    let payload = JsonThreadExport {
        schema_version: THREAD_EXPORT_SCHEMA_VERSION,
        exported_at,
        thread: &record.thread,
        plan: record.plan.as_ref(),
        turn_count: record.turns.len(),
        turns: &record.turns,
    };
    serde_json::to_string_pretty(&payload)
        .map_err(|error| RuntimeError::Io(std::io::Error::other(error.to_string())))
}

/// Renders the full thread record into a readable Markdown transcript.
fn format_thread_markdown(record: &FullThreadExportRecord, exported_at: i64) -> String {
    let mut out = String::new();
    let title = record
        .thread
        .title
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("Untitled Thread");
    let status_label = if record.thread.archived_at.is_some() {
        "Archived"
    } else {
        "Active"
    };

    let _ = writeln!(out, "# {title}\n");
    let _ = writeln!(out, "- **Thread ID**: `{}`", record.thread.id);
    let _ = writeln!(out, "- **Status**: {status_label}");
    let _ = writeln!(out, "- **Provider**: `{}`", record.thread.provider.provider);
    let _ = writeln!(
        out,
        "- **Workspace**: `{}`",
        record.thread.workspace.display()
    );
    if let Some(native_session) = &record.thread.native_session {
        let _ = writeln!(out, "- **Native Session**: `{native_session}`");
    }
    let _ = writeln!(
        out,
        "- **Created At**: {}",
        format_epoch_utc(record.thread.created_at)
    );
    let _ = writeln!(
        out,
        "- **Updated At**: {}",
        format_epoch_utc(record.thread.updated_at)
    );
    if let Some(archived_at) = record.thread.archived_at {
        let _ = writeln!(out, "- **Archived At**: {}", format_epoch_utc(archived_at));
    }
    let _ = writeln!(out, "- **Exported At**: {}", format_epoch_utc(exported_at));
    let _ = writeln!(out, "- **Total Turns**: {}\n", record.turns.len());

    if let Some(plan) = &record.plan {
        append_plan_markdown(&mut out, plan);
    }

    for (index, turn) in record.turns.iter().enumerate() {
        append_turn_markdown(&mut out, index + 1, turn);
    }
    out
}

/// Maps a `PlanStepStatus` to its Markdown checklist checkbox marker.
fn format_plan_step_status(status: PlanStepStatus) -> &'static str {
    match status {
        PlanStepStatus::Completed => "x",
        PlanStepStatus::InProgress => "-",
        PlanStepStatus::Pending => " ",
    }
}

/// Appends the latest thread-level execution plan checklist to a Markdown export.
fn append_plan_markdown(out: &mut String, plan: &ExecutionPlan) {
    let _ = writeln!(out, "## Execution Plan\n");
    if let Some(explanation) = plan
        .explanation
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let _ = writeln!(out, "{explanation}\n");
    }
    for step in &plan.steps {
        let marker = format_plan_step_status(step.status);
        let _ = writeln!(out, "- [{marker}] {}", step.content);
    }
    out.push('\n');
}

/// Appends one chronological turn (metadata, prompt, ordered items, and errors) to a Markdown export.
fn append_turn_markdown(out: &mut String, ordinal: usize, turn: &Turn) {
    let _ = writeln!(out, "---\n");
    let _ = writeln!(out, "## Turn {ordinal}\n");
    let _ = writeln!(out, "- **Turn ID**: `{}`", turn.id);
    let _ = writeln!(out, "- **Status**: `{}`", turn.status.as_str());
    let _ = writeln!(
        out,
        "- **Started At**: {}",
        format_epoch_utc(turn.started_at)
    );
    if let Some(completed_at) = turn.completed_at {
        let _ = writeln!(
            out,
            "- **Completed At**: {}",
            format_epoch_utc(completed_at)
        );
    }
    out.push('\n');

    let _ = writeln!(out, "### User\n\n{}\n", turn.prompt);
    let _ = writeln!(out, "### Assistant\n");

    let mut wrote_text = false;
    for item in &turn.items {
        append_turn_item_markdown(out, item, &mut wrote_text);
    }
    if !wrote_text && !turn.response.trim().is_empty() {
        let _ = writeln!(out, "{}\n", turn.response);
    }
    if let Some(error) = turn
        .error
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let _ = writeln!(out, "> **Error**: {error}\n");
    }
}

/// Appends one structured `TurnItem` entry to a Markdown export.
fn append_turn_item_markdown(out: &mut String, item: &TurnItem, wrote_text: &mut bool) {
    match item {
        TurnItem::AssistantText { text, .. } => {
            if !text.is_empty() {
                *wrote_text = true;
                let _ = writeln!(out, "{text}\n");
            }
        }
        TurnItem::Reasoning { text, .. } => {
            if !text.trim().is_empty() {
                let _ = writeln!(out, "#### Reasoning\n\n{text}\n");
            }
        }
        TurnItem::ToolCall {
            title,
            tool_name,
            status,
            command,
            input,
            output,
            result,
            exit_code,
            error,
            ..
        } => {
            let label = if title.trim().is_empty() {
                tool_name.as_str()
            } else {
                title.as_str()
            };
            let _ = writeln!(out, "#### Tool: {label} (`{}`)\n", status.as_str());
            if let Some(cmd) = command.as_deref().filter(|value| !value.trim().is_empty()) {
                let _ = writeln!(out, "```sh\n{cmd}\n```\n");
            }
            if let Some(raw_input) = input.as_deref().filter(|value| !value.trim().is_empty()) {
                let _ = writeln!(out, "**Input**:\n\n```text\n{raw_input}\n```\n");
            }
            if let Some(raw_output) = output.as_deref().filter(|value| !value.trim().is_empty()) {
                let _ = writeln!(out, "**Output**:\n\n```text\n{raw_output}\n```\n");
            }
            if let Some(raw_result) = result.as_deref().filter(|value| !value.trim().is_empty()) {
                let _ = writeln!(out, "**Result**:\n\n```text\n{raw_result}\n```\n");
            }
            if let Some(code) = exit_code {
                let _ = writeln!(out, "- Exit code: `{code}`\n");
            }
            if let Some(err) = error.as_deref().filter(|value| !value.trim().is_empty()) {
                let _ = writeln!(out, "> Tool error: {err}\n");
            }
        }
        TurnItem::PlanUpdate {
            explanation, steps, ..
        } => {
            let _ = writeln!(out, "#### Plan Update\n");
            if let Some(note) = explanation
                .as_deref()
                .filter(|value| !value.trim().is_empty())
            {
                let _ = writeln!(out, "{note}\n");
            }
            for step in steps {
                let marker = format_plan_step_status(step.status);
                let _ = writeln!(out, "- [{marker}] {}", step.content);
            }
            out.push('\n');
        }
        TurnItem::Failure { detail, .. } => {
            let _ = writeln!(
                out,
                "> **Failure ({:?})**: {}\n",
                detail.category, detail.summary
            );
            if let Some(raw) = detail
                .raw_detail
                .as_deref()
                .filter(|value| !value.trim().is_empty())
            {
                let _ = writeln!(out, "```text\n{raw}\n```\n");
            }
        }
    }
}

/// Builds a cross-platform safe filename from an optional thread title and export format.
pub(crate) fn sanitize_export_file_name(
    title: Option<&str>,
    thread_id: Uuid,
    format: ThreadExportFormat,
) -> String {
    let ext = match format {
        ThreadExportFormat::Markdown => "md",
        ThreadExportFormat::Json => "json",
    };
    let mut stem = String::new();
    let mut prev_sep = false;
    if let Some(raw) = title {
        for ch in raw.trim().chars() {
            if stem.chars().count() >= MAX_EXPORT_FILENAME_STEM_CHARS {
                break;
            }
            let invalid = ch.is_control()
                || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*');
            if invalid || ch.is_whitespace() {
                if !stem.is_empty() && !prev_sep {
                    stem.push('-');
                    prev_sep = true;
                }
            } else {
                stem.push(ch);
                prev_sep = false;
            }
        }
    }
    let cleaned = stem.trim_matches(['-', '.', ' ']);
    if cleaned.is_empty() {
        let short_id = &thread_id.to_string()[..8];
        format!("doot-thread-{short_id}.{ext}")
    } else {
        format!("{cleaned}.{ext}")
    }
}

/// Formats an epoch millisecond timestamp as an ISO-8601 UTC string (`YYYY-MM-DDTHH:MM:SSZ`).
fn format_epoch_utc(epoch_ms: i64) -> String {
    if epoch_ms <= 0 {
        return "1970-01-01T00:00:00Z".into();
    }
    let total_secs = epoch_ms / 1000;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant's civil-from-days conversion from Unix epoch day count.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}
