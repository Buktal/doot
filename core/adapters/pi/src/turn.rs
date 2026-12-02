//! Per-turn Pi streaming state: delegates text, bounded reasoning, and tool lifecycle
//! deduplication to `TurnDriver`, while retaining Pi's `truncation.totalBytes` sliding-window
//! output offset tracker and deferred `agent_settled` failure capture.

use std::collections::HashMap;

use serde_json::Value;
use uuid::Uuid;

use pamu_adapter_support::turn::{NativeOutcome, ToolCallStart, TurnDriver};
use pamu_provider_api::{ProviderEvent, ProviderFailure, ToolKind};

use crate::events::{
    build_pi_failure, extract_incremental_output, parse_completed_tool, parse_started_tool,
};

/// Stateful tracker for one active Pi prompt or `/compact` turn.
pub(crate) struct Turn {
    pub driver: TurnDriver<Value>,
    pub prompt_id: String,
    pub is_compact: bool,
    pub message_ordinal: u64,
    tool_output_bytes: HashMap<String, usize>,
    error: Option<String>,
    failure: Option<ProviderFailure>,
}

impl Turn {
    /// Initializes clean per-turn streaming and tool deduplication state.
    pub(crate) fn new(turn_id: Uuid, prompt_id: String, is_compact: bool) -> Self {
        Self {
            driver: TurnDriver::new(turn_id),
            prompt_id,
            is_compact,
            message_ordinal: 0,
            tool_output_bytes: HashMap::new(),
            error: None,
            failure: None,
        }
    }

    /// Formats a stable reasoning item key scoped to the current assistant message and content index.
    pub(crate) fn reasoning_key(&self, content_index: u64) -> String {
        format!("m{}:c{content_index}", self.message_ordinal)
    }

    /// Resets per-message text accumulation and advances the message ordinal for reasoning keys.
    pub(crate) fn on_assistant_message_start(&mut self) {
        self.driver.clear_text();
        self.message_ordinal += 1;
    }

    /// Records a classified turn-level failure retained until `agent_settled`.
    pub(crate) fn record_failure(&mut self, summary: String) {
        self.failure = Some(build_pi_failure(None, summary.clone(), None));
        self.error = Some(summary);
    }

    /// Consumes the recorded error and structured failure for terminal turn settlement.
    pub(crate) fn take_outcome(&mut self) -> (NativeOutcome, Option<ProviderFailure>) {
        let outcome = self
            .error
            .take()
            .map(NativeOutcome::Failed)
            .unwrap_or(NativeOutcome::Completed);
        (outcome, self.failure.take())
    }

    /// Appends or reconciles reasoning text for an item without duplicating deltas on `message_end`.
    pub(crate) fn push_reasoning(
        &mut self,
        key: &str,
        text: &str,
        delta: bool,
    ) -> Option<ProviderEvent> {
        self.driver.push_reasoning(key, text, delta)
    }

    /// Produces `ReasoningCompleted` once for a reasoning block that emitted content.
    pub(crate) fn complete_reasoning(&mut self, key: &str) -> Option<ProviderEvent> {
        self.driver.complete_reasoning(key)
    }

    /// Registers a started tool call once per ID and returns `ToolCallStarted` on first sight.
    pub(crate) fn start_tool(&mut self, started: ToolCallStart) -> Option<ProviderEvent> {
        self.driver.start_tool(started)
    }

    /// Processes `tool_execution_update`, returning optional synthesized start and incremental output delta.
    pub(crate) fn handle_tool_update(&mut self, event: &Value) -> Vec<ProviderEvent> {
        let Some(started) = parse_started_tool(event) else {
            return Vec::new();
        };
        let call_id = started.call_id.clone();
        let mut out = Vec::with_capacity(2);
        if let Some(ev) = self.start_tool(started) {
            out.push(ev);
        }
        let prev = self.tool_output_bytes.entry(call_id.clone()).or_insert(0);
        if let Some(chunk) = extract_incremental_output(&event["partialResult"], prev)
            && let Some(ev) = self.driver.push_tool_output_delta(&call_id, &chunk)
        {
            out.push(ev);
        }
        out
    }

    /// Processes `tool_execution_end`, returning optional synthesized start and `ToolCallCompleted`.
    pub(crate) fn handle_tool_end(&mut self, event: &Value) -> Vec<ProviderEvent> {
        let mut out = Vec::with_capacity(2);
        if let Some(started) = parse_started_tool(event)
            && let Some(ev) = self.start_tool(started)
        {
            out.push(ev);
        }
        let Some(call_id) = event["toolCallId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return out;
        };
        let kind = self
            .driver
            .tracked_tool(call_id)
            .map(|tracked| tracked.kind)
            .unwrap_or(ToolKind::Other);
        let Some(completed) = parse_completed_tool(event, kind, self.driver.is_stopping()) else {
            return out;
        };
        if let Some(ev) = self.driver.complete_tool(completed) {
            out.push(ev);
        }
        out
    }

    /// Finishes this turn according to the shared terminal-state rule with optional failure metadata.
    pub(crate) fn finish(
        self,
        outcome: NativeOutcome,
        failure: Option<ProviderFailure>,
    ) -> ProviderEvent {
        self.driver.finish_with_failure(outcome, failure)
    }
}
