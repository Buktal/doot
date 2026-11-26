//! Manages active turn in-memory streaming state, delta coalescing, and snapshot/export projection.
//! High-frequency text, reasoning, and tool output deltas accumulate here and flush to
//! subscribers on a ~90ms batch window while SQLite checkpoints run on item boundaries,
//! every ~2 seconds, and on turn settlement.

use std::{
    collections::{BTreeSet, HashMap},
    time::Duration,
};

use uuid::Uuid;

use crate::{
    model::{
        ExecutionPlan, FailureDetail, PermissionMode, PlanStep, ThreadChange, ToolCallStatus,
        ToolKind, Turn, TurnAttachmentMeta, TurnItem, TurnItemDeltaField, TurnItemDetail,
        TurnQueueSummary, TurnStatus, WorkspaceReference,
    },
    storage::TurnCheckpoint,
};

use super::{
    extract_item_detail,
    failure::redact_secrets,
    project_item_for_snapshot,
    terminal::{
        MAX_STRUCTURED_ITEM_BYTES, MAX_TOOL_OUTPUT_BYTES, TerminalNormalizer,
        normalize_terminal_output, truncate_optional_head, truncate_utf8_head,
    },
};

/// Default coalescing interval (~80-100ms) for broadcasting high-frequency streaming deltas.
pub const STREAM_BATCH_INTERVAL: Duration = Duration::from_millis(90);

/// Default periodic interval (~2s) for checkpointing dirty live turn state to SQLite.
pub const STREAM_CHECKPOINT_INTERVAL: Duration = Duration::from_secs(2);

/// Timing configuration governing streaming batch broadcasts and periodic SQLite checkpoints.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StreamingConfig {
    pub batch_interval: Duration,
    pub checkpoint_interval: Duration,
}

impl Default for StreamingConfig {
    /// Returns the production ADR 0004 intervals (90ms batch push, 2s SQLite checkpoint).
    fn default() -> Self {
        Self {
            batch_interval: STREAM_BATCH_INTERVAL,
            checkpoint_interval: STREAM_CHECKPOINT_INTERVAL,
        }
    }
}

/// Coalesced streaming delta queued for the next batch broadcast window.
#[derive(Clone, Debug)]
enum PendingDelta {
    Text {
        item_id: String,
        text: String,
    },
    Reasoning {
        item_id: String,
        text: String,
        truncated: bool,
    },
    ToolOutput {
        item_id: String,
        text: String,
        replace: bool,
        truncated: bool,
    },
}

/// Holds the authoritative live in-memory state of one active turn prior to settlement.
/// All mutable fields stay encapsulated so status transitions, dirty tracking, and timer flags
/// cannot drift out of sync across callers.
pub(crate) struct LiveTurnState {
    turn_id: Uuid,
    prompt: String,
    status: TurnStatus,
    permission_mode: PermissionMode,
    attachments: Vec<TurnAttachmentMeta>,
    references: Vec<WorkspaceReference>,
    queue: Option<TurnQueueSummary>,
    response: String,
    error: Option<String>,
    failure: Option<FailureDetail>,
    started_at: i64,
    completed_at: Option<i64>,
    items: Vec<TurnItem>,
    item_index_by_id: HashMap<String, usize>,
    call_id_to_item_id: HashMap<String, String>,
    normalizers: HashMap<String, TerminalNormalizer>,
    next_text_seq: usize,
    next_reasoning_seq: usize,
    next_plan_seq: usize,
    active_reasoning_id: Option<String>,
    pending_deltas: Vec<PendingDelta>,
    dirty_item_indices: BTreeSet<usize>,
    dirty_for_disk: bool,
    latest_plan: Option<ExecutionPlan>,
    batch_timer_scheduled: bool,
    checkpoint_timer_scheduled: bool,
}

impl LiveTurnState {
    /// Initializes live in-memory tracking for a newly created turn.
    pub fn new(turn: &Turn) -> Self {
        Self {
            turn_id: turn.id,
            prompt: turn.prompt.clone(),
            status: turn.status,
            permission_mode: turn.permission_mode,
            attachments: turn.attachments.clone(),
            references: turn.references.clone(),
            queue: turn.queue.clone(),
            response: turn.response.clone(),
            error: turn.error.clone(),
            failure: turn.failure.clone(),
            started_at: turn.started_at,
            completed_at: turn.completed_at,
            items: turn.items.clone(),
            item_index_by_id: HashMap::new(),
            call_id_to_item_id: HashMap::new(),
            normalizers: HashMap::new(),
            next_text_seq: 0,
            next_reasoning_seq: 0,
            next_plan_seq: 0,
            active_reasoning_id: None,
            pending_deltas: Vec::new(),
            dirty_item_indices: BTreeSet::new(),
            dirty_for_disk: false,
            latest_plan: None,
            batch_timer_scheduled: false,
            checkpoint_timer_scheduled: false,
        }
    }

    /// Returns the turn identifier tracked by this live state.
    pub fn turn_id(&self) -> Uuid {
        self.turn_id
    }

    /// Updates live queue metadata when the turn is waiting on a workspace write lease.
    pub fn set_queue(&mut self, queue: Option<TurnQueueSummary>) {
        self.queue = queue;
    }

    /// Returns whether any high-frequency deltas are queued waiting for batch broadcast.
    pub fn has_pending_deltas(&self) -> bool {
        !self.pending_deltas.is_empty()
    }

    /// Returns whether this live turn has unpersisted changes awaiting a SQLite checkpoint.
    pub fn is_dirty_for_disk(&self) -> bool {
        self.dirty_for_disk
    }

    /// Returns the latest execution plan recorded during this live turn, if any.
    pub fn latest_plan(&self) -> Option<&ExecutionPlan> {
        self.latest_plan.as_ref()
    }

    /// Updates turn status, queue metadata, and terminal fields while marking the turn dirty for persistence.
    pub fn apply_status(
        &mut self,
        status: TurnStatus,
        queue: Option<TurnQueueSummary>,
        error: Option<String>,
        failure: Option<FailureDetail>,
        completed_at: Option<i64>,
    ) {
        self.status = status;
        self.queue = queue;
        self.error = error;
        self.failure = failure;
        self.completed_at = completed_at;
        self.dirty_for_disk = true;
    }

    /// Arms the batch flush timer if deltas are queued and no timer is already scheduled.
    pub fn try_arm_batch_timer(&mut self) -> bool {
        if !self.batch_timer_scheduled && !self.pending_deltas.is_empty() {
            self.batch_timer_scheduled = true;
            true
        } else {
            false
        }
    }

    /// Marks the pending batch flush timer as fired.
    pub fn clear_batch_timer(&mut self) {
        self.batch_timer_scheduled = false;
    }

    /// Arms the periodic checkpoint timer if state is dirty and no timer is already scheduled.
    pub fn try_arm_checkpoint_timer(&mut self) -> bool {
        if !self.checkpoint_timer_scheduled && self.dirty_for_disk {
            self.checkpoint_timer_scheduled = true;
            true
        } else {
            false
        }
    }

    /// Marks the pending checkpoint timer as fired and returns whether a flush is still needed.
    pub fn clear_checkpoint_timer(&mut self) -> bool {
        self.checkpoint_timer_scheduled = false;
        self.dirty_for_disk
    }

    /// Appends assistant response text into the trailing `AssistantText` item (creating one if needed).
    pub fn push_text_delta(&mut self, text: &str, now_ms: i64) {
        if text.is_empty() {
            return;
        }
        self.response.push_str(text);
        self.dirty_for_disk = true;

        let existing_len = self.items.len();
        let (index, item_id) = match self.items.last_mut() {
            Some(TurnItem::AssistantText {
                id, text: existing, ..
            }) => {
                existing.push_str(text);
                (existing_len - 1, id.clone())
            }
            _ => {
                let item_id = format!("text-{}-{}", self.turn_id, self.next_text_seq);
                self.next_text_seq += 1;
                let index = self.push_new_item(TurnItem::AssistantText {
                    id: item_id.clone(),
                    text: text.to_string(),
                    created_at: now_ms,
                });
                (index, item_id)
            }
        };
        self.dirty_item_indices.insert(index);

        if let Some(PendingDelta::Text {
            item_id: existing_id,
            text: existing_text,
        }) = self.pending_deltas.last_mut()
            && existing_id == &item_id
        {
            existing_text.push_str(text);
            return;
        }
        self.pending_deltas.push(PendingDelta::Text {
            item_id,
            text: text.to_string(),
        });
    }

    /// Appends reasoning text to an open reasoning item while enforcing the 32 KiB head-kept bound.
    /// Never mutates a completed reasoning item; allocates a new ordered item when needed and returns `Some(item)`.
    pub fn push_reasoning_delta(
        &mut self,
        raw_item_id: &str,
        chunk: &str,
        now_ms: i64,
    ) -> Option<TurnItem> {
        if chunk.is_empty() {
            return None;
        }
        let target_index = self.resolve_open_reasoning_index(raw_item_id);
        let Some(index) = target_index else {
            let item_id = self.allocate_reasoning_id(raw_item_id);
            let (bounded, truncated) = truncate_utf8_head(chunk, MAX_STRUCTURED_ITEM_BYTES);
            let item = TurnItem::Reasoning {
                id: item_id.clone(),
                text: bounded,
                truncated,
                has_more_detail: false,
                created_at: now_ms,
                completed_at: None,
            };
            let idx = self.push_new_item(item.clone());
            self.active_reasoning_id = Some(item_id);
            self.dirty_item_indices.insert(idx);
            self.dirty_for_disk = true;
            return Some(item);
        };

        let TurnItem::Reasoning {
            id,
            text,
            truncated,
            ..
        } = &mut self.items[index]
        else {
            return None;
        };

        if *truncated {
            // Already hit the 32 KiB head cap; discard additional reasoning bytes silently.
            return None;
        }

        let remaining = MAX_STRUCTURED_ITEM_BYTES.saturating_sub(text.len());
        let (to_append, did_truncate) = truncate_utf8_head(chunk, remaining);
        if to_append.is_empty() && !did_truncate {
            return None;
        }
        text.push_str(&to_append);
        if did_truncate {
            *truncated = true;
        }
        let item_id = id.clone();
        let now_truncated = *truncated;
        self.dirty_item_indices.insert(index);
        self.dirty_for_disk = true;

        self.enqueue_reasoning_delta(item_id, to_append, now_truncated);
        None
    }

    /// Marks an open reasoning item completed and returns the updated item if it existed.
    pub fn complete_reasoning(&mut self, raw_item_id: &str, now_ms: i64) -> Option<TurnItem> {
        let index = self.resolve_open_reasoning_index(raw_item_id)?;
        let item_id = self.items[index].id().to_string();
        let TurnItem::Reasoning { completed_at, .. } = &mut self.items[index] else {
            return None;
        };
        if completed_at.is_some() {
            return None;
        }
        *completed_at = Some(now_ms);
        if self.active_reasoning_id.as_deref() == Some(item_id.as_str()) {
            self.active_reasoning_id = None;
        }
        self.dirty_item_indices.insert(index);
        self.dirty_for_disk = true;
        Some(self.items[index].clone())
    }

    /// Starts (or idempotently updates) a tool call item with 32 KiB head-bounded input.
    #[allow(clippy::too_many_arguments)]
    pub fn start_tool_call(
        &mut self,
        call_id: String,
        tool_kind: ToolKind,
        tool_name: String,
        title: String,
        command: Option<String>,
        input: Option<String>,
        now_ms: i64,
    ) -> TurnItem {
        let (bounded_input, input_truncated) =
            truncate_optional_head(input.as_deref(), MAX_STRUCTURED_ITEM_BYTES);
        if let Some(existing_id) = self.call_id_to_item_id.get(&call_id).cloned()
            && let Some(&index) = self.item_index_by_id.get(&existing_id)
        {
            if let TurnItem::ToolCall {
                tool_kind: cur_kind,
                tool_name: cur_name,
                title: cur_title,
                command: cur_cmd,
                input: cur_input,
                input_truncated: cur_input_trunc,
                ..
            } = &mut self.items[index]
            {
                *cur_kind = tool_kind;
                *cur_name = tool_name;
                *cur_title = title;
                if command.is_some() {
                    *cur_cmd = command;
                }
                if bounded_input.is_some() {
                    *cur_input = bounded_input;
                    *cur_input_trunc = input_truncated;
                }
            }
            self.dirty_item_indices.insert(index);
            self.dirty_for_disk = true;
            return self.items[index].clone();
        }

        let item_id = format!("tool-{call_id}");
        self.call_id_to_item_id
            .insert(call_id.clone(), item_id.clone());
        self.normalizers.insert(
            item_id.clone(),
            TerminalNormalizer::new(MAX_TOOL_OUTPUT_BYTES),
        );
        let item = TurnItem::ToolCall {
            id: item_id,
            call_id,
            tool_kind,
            tool_name,
            title,
            status: ToolCallStatus::Running,
            command,
            input: bounded_input,
            input_truncated,
            output: None,
            output_truncated: false,
            result: None,
            result_truncated: false,
            exit_code: None,
            error: None,
            has_more_detail: false,
            started_at: now_ms,
            completed_at: None,
        };
        let idx = self.push_new_item(item.clone());
        self.dirty_item_indices.insert(idx);
        self.dirty_for_disk = true;
        item
    }

    /// Updates progressive metadata, input, or status on an existing tool call item.
    #[allow(clippy::too_many_arguments)]
    pub fn update_tool_call(
        &mut self,
        call_id: &str,
        kind: Option<ToolKind>,
        title: Option<String>,
        command: Option<String>,
        input: Option<String>,
        status: Option<ToolCallStatus>,
        now_ms: i64,
    ) -> Option<TurnItem> {
        let item_id = self.call_id_to_item_id.get(call_id)?.clone();
        let &index = self.item_index_by_id.get(&item_id)?;
        let TurnItem::ToolCall {
            tool_kind: cur_kind,
            title: cur_title,
            command: cur_cmd,
            input: cur_input,
            input_truncated: cur_input_trunc,
            status: cur_status,
            completed_at: cur_completed,
            ..
        } = &mut self.items[index]
        else {
            return None;
        };

        if let Some(new_kind) = kind {
            *cur_kind = new_kind;
        }
        if let Some(new_title) = title {
            *cur_title = new_title;
        }
        if let Some(new_command) = command {
            *cur_cmd = Some(new_command);
        }
        if let Some(new_input) = input {
            let (bounded, truncated) = truncate_utf8_head(&new_input, MAX_STRUCTURED_ITEM_BYTES);
            *cur_input = Some(bounded);
            *cur_input_trunc = truncated;
        }
        if let Some(new_status) = status {
            *cur_status = new_status;
            if new_status != ToolCallStatus::Running && cur_completed.is_none() {
                *cur_completed = Some(now_ms);
            }
        }
        self.dirty_item_indices.insert(index);
        self.dirty_for_disk = true;
        Some(self.items[index].clone())
    }

    /// Feeds one raw streaming output chunk through the tool's terminal normalizer and queues a coalesced delta.
    pub fn push_tool_output_delta(&mut self, call_id: &str, chunk: &str) -> bool {
        if chunk.is_empty() {
            return false;
        }
        let Some(item_id) = self.call_id_to_item_id.get(call_id).cloned() else {
            return false;
        };
        let Some(&index) = self.item_index_by_id.get(&item_id) else {
            return false;
        };
        let normalizer = self
            .normalizers
            .entry(item_id.clone())
            .or_insert_with(|| TerminalNormalizer::new(MAX_TOOL_OUTPUT_BYTES));
        let delta = normalizer.push(chunk);
        if !delta.changed {
            return false;
        }
        let full_output = normalizer.output().to_string();
        let is_truncated = normalizer.is_truncated();

        if let TurnItem::ToolCall {
            output,
            output_truncated,
            ..
        } = &mut self.items[index]
        {
            *output = Some(full_output.clone());
            *output_truncated = is_truncated;
        }
        self.dirty_item_indices.insert(index);
        self.dirty_for_disk = true;

        self.enqueue_tool_output_delta(
            item_id,
            delta.text,
            delta.replace,
            is_truncated,
            &full_output,
        );
        true
    }

    /// Finalizes a tool call item with normalized output, bounded structured result, exit code, and redacted error.
    #[allow(clippy::too_many_arguments)]
    pub fn complete_tool_call(
        &mut self,
        call_id: &str,
        status: ToolCallStatus,
        output: Option<String>,
        result: Option<String>,
        exit_code: Option<i32>,
        error: Option<String>,
        now_ms: i64,
    ) -> Option<TurnItem> {
        let item_id = self.call_id_to_item_id.get(call_id)?.clone();
        let &index = self.item_index_by_id.get(&item_id)?;
        let TurnItem::ToolCall {
            status: cur_status,
            output: cur_output,
            output_truncated: cur_output_trunc,
            result: cur_result,
            result_truncated: cur_result_trunc,
            exit_code: cur_exit,
            error: cur_error,
            completed_at: cur_completed,
            ..
        } = &mut self.items[index]
        else {
            return None;
        };

        *cur_status = status;
        *cur_completed = Some(now_ms);
        if exit_code.is_some() {
            *cur_exit = exit_code;
        }
        if let Some(err_text) = error {
            let redacted = redact_secrets(&err_text);
            let (bounded, _) = truncate_utf8_head(&redacted, MAX_STRUCTURED_ITEM_BYTES);
            *cur_error = Some(bounded);
        }
        // Only apply completion-supplied terminal output when no streaming chunks were already captured.
        if cur_output.as_deref().is_none_or(str::is_empty)
            && let Some(raw_output) = output.filter(|text| !text.is_empty())
        {
            let (normalized, truncated) = normalize_terminal_output(&raw_output);
            *cur_output = Some(normalized);
            *cur_output_trunc = truncated;
        }
        if let Some(raw_result) = result {
            let (bounded, truncated) = truncate_utf8_head(&raw_result, MAX_STRUCTURED_ITEM_BYTES);
            *cur_result = Some(bounded);
            *cur_result_trunc = truncated;
        }

        self.normalizers.remove(&item_id);
        self.dirty_item_indices.insert(index);
        self.dirty_for_disk = true;
        Some(self.items[index].clone())
    }

    /// Records a thread-level execution plan update and appends a corresponding `PlanUpdate` turn item.
    pub fn record_plan_update(
        &mut self,
        explanation: Option<String>,
        steps: Vec<PlanStep>,
        now_ms: i64,
    ) -> (ExecutionPlan, TurnItem) {
        let plan = ExecutionPlan {
            explanation: explanation.clone(),
            steps: steps.clone(),
            updated_at: now_ms,
        };
        let item_id = format!("plan-{}-{}", self.turn_id, self.next_plan_seq);
        self.next_plan_seq += 1;
        let item = TurnItem::PlanUpdate {
            id: item_id,
            explanation,
            steps,
            created_at: now_ms,
        };
        let idx = self.push_new_item(item.clone());
        self.dirty_item_indices.insert(idx);
        self.dirty_for_disk = true;
        self.latest_plan = Some(plan.clone());
        (plan, item)
    }

    /// Appends a structured `Failure` turn item when a turn reaches `TurnStatus::Failed`.
    pub fn record_failure_item(&mut self, detail: FailureDetail, now_ms: i64) -> TurnItem {
        let item = TurnItem::Failure {
            id: format!("failure-{}", detail.error_id),
            detail,
            created_at: now_ms,
        };
        let idx = self.push_new_item(item.clone());
        self.dirty_item_indices.insert(idx);
        self.dirty_for_disk = true;
        item
    }

    /// Settles any still-running tool calls and open reasoning blocks when the turn ends.
    pub fn settle_open_items(&mut self, terminal_status: TurnStatus, now_ms: i64) -> Vec<TurnItem> {
        let settled_tool_status = match terminal_status {
            TurnStatus::Completed => ToolCallStatus::Completed,
            TurnStatus::Interrupted => ToolCallStatus::Interrupted,
            _ => ToolCallStatus::Failed,
        };
        let mut updated = Vec::new();
        for (idx, item) in self.items.iter_mut().enumerate() {
            match item {
                TurnItem::ToolCall {
                    status,
                    completed_at,
                    ..
                } if *status == ToolCallStatus::Running => {
                    *status = settled_tool_status;
                    *completed_at = Some(now_ms);
                    self.dirty_item_indices.insert(idx);
                    self.dirty_for_disk = true;
                    updated.push(item.clone());
                }
                TurnItem::Reasoning { completed_at, .. } if completed_at.is_none() => {
                    *completed_at = Some(now_ms);
                    self.dirty_item_indices.insert(idx);
                    self.dirty_for_disk = true;
                    updated.push(item.clone());
                }
                _ => {}
            }
        }
        updated
    }

    /// Drains queued high-frequency deltas into ordered, coalesced `ThreadChange` events.
    pub fn drain_pending_changes(&mut self) -> Vec<ThreadChange> {
        let mut changes = Vec::with_capacity(self.pending_deltas.len());
        for pending in self.pending_deltas.drain(..) {
            match pending {
                PendingDelta::Text { item_id, text } => {
                    changes.push(ThreadChange::TextDelta {
                        turn_id: self.turn_id,
                        item_id,
                        text,
                    });
                }
                PendingDelta::Reasoning {
                    item_id,
                    text,
                    truncated,
                } => {
                    changes.push(ThreadChange::TurnItemDelta {
                        turn_id: self.turn_id,
                        item_id,
                        field: TurnItemDeltaField::ReasoningText,
                        text,
                        replace: false,
                        truncated,
                    });
                }
                PendingDelta::ToolOutput {
                    item_id,
                    text,
                    replace,
                    truncated,
                } => {
                    changes.push(ThreadChange::TurnItemDelta {
                        turn_id: self.turn_id,
                        item_id,
                        field: TurnItemDeltaField::ToolOutput,
                        text,
                        replace,
                        truncated,
                    });
                }
            }
        }
        changes
    }

    /// Collects all items modified since the last SQLite write as `(ordinal, item)` pairs.
    pub fn collect_dirty_items(&self) -> Vec<(i64, TurnItem)> {
        self.dirty_item_indices
            .iter()
            .filter_map(|&idx| self.items.get(idx).cloned().map(|item| (idx as i64, item)))
            .collect()
    }

    /// Builds a `TurnCheckpoint` borrowing this live turn and the provided dirty item slice.
    pub fn as_checkpoint<'a>(&'a self, dirty_items: &'a [(i64, TurnItem)]) -> TurnCheckpoint<'a> {
        TurnCheckpoint {
            turn_id: self.turn_id,
            response: &self.response,
            status: self.status,
            error: self.error.as_deref(),
            failure: self.failure.as_ref(),
            completed_at: self.completed_at,
            items: dirty_items,
            plan: self.latest_plan.as_ref(),
        }
    }

    /// Marks the current live state as flushed to SQLite.
    pub fn mark_persisted(&mut self) {
        self.dirty_item_indices.clear();
        self.dirty_for_disk = false;
    }

    /// Builds the `Turn` representation overlaid onto `ThreadSnapshot` while this turn is active
    /// (applying `<= 4 KiB` preview truncation to already-completed items).
    pub fn to_snapshot_turn(&self) -> Turn {
        let is_live = !self.status.is_terminal();
        Turn {
            id: self.turn_id,
            prompt: self.prompt.clone(),
            response: self.response.clone(),
            status: self.status,
            permission_mode: self.permission_mode,
            attachments: self.attachments.clone(),
            references: self.references.clone(),
            queue: self.queue.clone(),
            error: self.error.clone(),
            items: self
                .items
                .iter()
                .map(|item| project_item_for_snapshot(item, is_live))
                .collect(),
            failure: self.failure.clone(),
            started_at: self.started_at,
            completed_at: self.completed_at,
        }
    }

    /// Builds the full unprojected `Turn` representation for single-thread export so completed
    /// tool outputs and reasoning items retain their full payloads rather than 4 KiB previews.
    pub fn to_full_turn(&self) -> Turn {
        Turn {
            id: self.turn_id,
            prompt: self.prompt.clone(),
            response: self.response.clone(),
            status: self.status,
            permission_mode: self.permission_mode,
            attachments: self.attachments.clone(),
            references: self.references.clone(),
            queue: self.queue.clone(),
            error: self.error.clone(),
            items: self.items.clone(),
            failure: self.failure.clone(),
            started_at: self.started_at,
            completed_at: self.completed_at,
        }
    }

    /// Looks up the full in-memory retained payload for an item inside this live turn.
    pub fn get_item_detail(&self, item_id: &str) -> Option<TurnItemDetail> {
        let &index = self.item_index_by_id.get(item_id)?;
        extract_item_detail(&self.items[index])
    }

    /// Inserts a new `TurnItem` at the end of `items` and indexes it by its stable identifier.
    fn push_new_item(&mut self, item: TurnItem) -> usize {
        let idx = self.items.len();
        self.item_index_by_id.insert(item.id().to_string(), idx);
        self.items.push(item);
        idx
    }

    /// Resolves an open (not yet completed) reasoning item index matching `raw_item_id`.
    fn resolve_open_reasoning_index(&self, raw_item_id: &str) -> Option<usize> {
        let trimmed = raw_item_id.trim();
        let candidate_id = if trimmed.is_empty() {
            self.active_reasoning_id.clone()?
        } else {
            format!("reasoning-{trimmed}")
        };
        let &index = self.item_index_by_id.get(&candidate_id)?;
        match &self.items[index] {
            TurnItem::Reasoning {
                completed_at: None, ..
            } => Some(index),
            _ => None,
        }
    }

    /// Allocates a fresh unique reasoning item identifier without colliding with completed items.
    fn allocate_reasoning_id(&mut self, raw_item_id: &str) -> String {
        let trimmed = raw_item_id.trim();
        if !trimmed.is_empty() {
            let preferred = format!("reasoning-{trimmed}");
            if !self.item_index_by_id.contains_key(&preferred) {
                return preferred;
            }
        }
        loop {
            let seq = self.next_reasoning_seq;
            self.next_reasoning_seq += 1;
            let id = if trimmed.is_empty() {
                format!("reasoning-{}-{seq}", self.turn_id)
            } else {
                format!("reasoning-{trimmed}-{seq}")
            };
            if !self.item_index_by_id.contains_key(&id) {
                return id;
            }
        }
    }

    /// Coalesces an append-only reasoning delta with any pending delta for the same reasoning item.
    fn enqueue_reasoning_delta(&mut self, item_id: String, text: String, truncated: bool) {
        if let Some(PendingDelta::Reasoning {
            text: existing_text,
            truncated: existing_trunc,
            ..
        }) = self.pending_deltas.iter_mut().rev().find(
            |entry| matches!(entry, PendingDelta::Reasoning { item_id: id, .. } if id == &item_id),
        ) {
            existing_text.push_str(&text);
            *existing_trunc = truncated;
            return;
        }
        self.pending_deltas.push(PendingDelta::Reasoning {
            item_id,
            text,
            truncated,
        });
    }

    /// Coalesces a tool output delta with any pending delta for the same tool call item.
    fn enqueue_tool_output_delta(
        &mut self,
        item_id: String,
        text: String,
        replace: bool,
        truncated: bool,
        full_output: &str,
    ) {
        if let Some(PendingDelta::ToolOutput {
            text: existing_text,
            replace: existing_replace,
            truncated: existing_trunc,
            ..
        }) = self.pending_deltas.iter_mut().rev().find(
            |entry| matches!(entry, PendingDelta::ToolOutput { item_id: id, .. } if id == &item_id),
        ) {
            if !replace && !*existing_replace {
                existing_text.push_str(&text);
            } else {
                *existing_text = full_output.to_string();
                *existing_replace = true;
            }
            *existing_trunc = truncated;
            return;
        }
        self.pending_deltas.push(PendingDelta::ToolOutput {
            item_id,
            text,
            replace,
            truncated,
        });
    }
}
