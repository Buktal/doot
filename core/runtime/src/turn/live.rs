//! Manages active turn in-memory lifecycle state, streaming batch configuration,
//! SQLite checkpoint assembly, settlement, and snapshot/export projection.
//! High-frequency text, reasoning, and tool delta coalescing live in sibling `delta.rs`.

use std::{
    collections::{BTreeSet, HashMap},
    time::Duration,
};

use uuid::Uuid;

use crate::{
    model::{
        ExecutionPlan, FailureDetail, PermissionMode, PlanStep, ThreadChange, ToolCallStatus, Turn,
        TurnAttachmentMeta, TurnItem, TurnItemDetail, TurnQueueSummary, TurnStatus,
        WorkspaceReference,
    },
    storage::TurnCheckpoint,
};

use super::{
    delta::PendingDeltaQueue, extract_item_detail, project_item_for_snapshot,
    terminal::TerminalNormalizer,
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

/// Holds the authoritative live in-memory state of one active turn prior to settlement.
/// All mutable fields stay encapsulated within `core/runtime/src/turn/` so status transitions and
/// dirty tracking cannot drift out of sync across callers.
pub(crate) struct LiveTurnState {
    pub(super) turn_id: Uuid,
    prompt: String,
    status: TurnStatus,
    permission_mode: PermissionMode,
    attachments: Vec<TurnAttachmentMeta>,
    references: Vec<WorkspaceReference>,
    queue: Option<TurnQueueSummary>,
    pub(super) response: String,
    error: Option<String>,
    failure: Option<FailureDetail>,
    started_at: i64,
    completed_at: Option<i64>,
    pub(super) items: Vec<TurnItem>,
    pub(super) item_index_by_id: HashMap<String, usize>,
    pub(super) call_id_to_item_id: HashMap<String, String>,
    pub(super) normalizers: HashMap<String, TerminalNormalizer>,
    pub(super) next_text_seq: usize,
    pub(super) next_reasoning_seq: usize,
    next_plan_seq: usize,
    pub(super) active_reasoning_id: Option<String>,
    pub(super) pending_deltas: PendingDeltaQueue,
    pub(super) dirty_item_indices: BTreeSet<usize>,
    pub(super) dirty_for_disk: bool,
    latest_plan: Option<ExecutionPlan>,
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
            pending_deltas: PendingDeltaQueue::default(),
            dirty_item_indices: BTreeSet::new(),
            dirty_for_disk: false,
            latest_plan: None,
        }
    }

    /// Returns the turn identifier tracked by this live state.
    pub fn turn_id(&self) -> Uuid {
        self.turn_id
    }

    /// Returns the current lifecycle status tracked by this live state.
    pub fn status(&self) -> TurnStatus {
        self.status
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
        self.pending_deltas.drain_changes(self.turn_id)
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
            checkpoint: None,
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
            checkpoint: None,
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
    pub(super) fn push_new_item(&mut self, item: TurnItem) -> usize {
        let idx = self.items.len();
        self.item_index_by_id.insert(item.id().to_string(), idx);
        self.items.push(item);
        idx
    }
}
