//! Per-turn Pi streaming state: deduplicates assistant text, reasoning deltas, and tool call
//! lifecycles (start, cumulative output delta extraction, completion) before forwarding events.

use std::collections::{HashMap, HashSet};

use serde_json::Value;
use uuid::Uuid;

use doot_adapter_support::turn::{NativeOutcome, TurnDriver};
use doot_provider_api::{ProviderEvent, ProviderFailure, ToolKind};

use crate::events::{
    StartedTool, build_pi_failure, extract_incremental_output, parse_completed_tool,
    parse_started_tool,
};

/// Upper bound in bytes tracked per reasoning item to deduplicate streamed deltas against `message_end`.
const MAX_REASONING_TRACK_BYTES: usize = 32 * 1024;

/// Stateful tracker for one active Pi prompt or `/compact` turn.
pub(crate) struct Turn {
    pub driver: TurnDriver<Value>,
    pub prompt_id: String,
    pub is_compact: bool,
    pub message_ordinal: u64,
    reasoning_seen: HashMap<String, String>,
    completed_reasoning: HashSet<String>,
    started_tools: HashMap<String, ToolKind>,
    completed_tools: HashSet<String>,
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
            reasoning_seen: HashMap::new(),
            completed_reasoning: HashSet::new(),
            started_tools: HashMap::new(),
            completed_tools: HashSet::new(),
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
        let seen = self.reasoning_seen.entry(key.to_string()).or_default();
        let addition = if delta {
            text
        } else if let Some(tail) = text.strip_prefix(seen.as_str()) {
            tail
        } else if seen.is_empty() {
            text
        } else {
            ""
        };
        if addition.is_empty() {
            return None;
        }
        if seen.len() < MAX_REASONING_TRACK_BYTES {
            let remaining = MAX_REASONING_TRACK_BYTES - seen.len();
            let mut take = remaining.min(addition.len());
            while take > 0 && !addition.is_char_boundary(take) {
                take -= 1;
            }
            seen.push_str(&addition[..take]);
        }
        Some(ProviderEvent::ReasoningDelta {
            turn_id: self.driver.id(),
            item_id: key.to_string(),
            text: addition.to_string(),
        })
    }

    /// Produces `ReasoningCompleted` once for a reasoning block that emitted content.
    pub(crate) fn complete_reasoning(&mut self, key: &str) -> Option<ProviderEvent> {
        if !self.reasoning_seen.contains_key(key)
            || !self.completed_reasoning.insert(key.to_string())
        {
            return None;
        }
        Some(ProviderEvent::ReasoningCompleted {
            turn_id: self.driver.id(),
            item_id: key.to_string(),
        })
    }

    /// Registers a started tool call once per ID and returns `ToolCallStarted` on first sight.
    pub(crate) fn start_tool(&mut self, started: StartedTool) -> Option<ProviderEvent> {
        if self.started_tools.contains_key(&started.call_id) {
            return None;
        }
        self.started_tools
            .insert(started.call_id.clone(), started.kind);
        Some(ProviderEvent::ToolCallStarted {
            turn_id: self.driver.id(),
            call_id: started.call_id,
            kind: started.kind,
            tool_name: started.tool_name,
            title: started.title,
            command: started.command,
            input: started.input,
        })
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
        if let Some(chunk) = extract_incremental_output(&event["partialResult"], prev) {
            out.push(ProviderEvent::ToolCallOutputDelta {
                turn_id: self.driver.id(),
                call_id,
                chunk,
            });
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
            .started_tools
            .get(call_id)
            .copied()
            .unwrap_or(ToolKind::Other);
        let Some(completed) = parse_completed_tool(event, kind, self.driver.is_stopping()) else {
            return out;
        };
        if self.completed_tools.insert(completed.call_id.clone()) {
            out.push(ProviderEvent::ToolCallCompleted {
                turn_id: self.driver.id(),
                call_id: completed.call_id,
                status: completed.status,
                output: completed.output,
                result: completed.result,
                exit_code: completed.exit_code,
                error: completed.error,
            });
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
