// Turn state machine skeleton: text block accumulation reconciled against authoritative
// full text, pending interaction bookkeeping, single-shot TurnStarted semantics, and the
// single terminal-state rule, reused by native adapters.
use std::collections::HashMap;

use uuid::Uuid;

use pamu_provider_api::{ProviderEvent, ProviderFailure, TurnStatus};

// The turn's outcome fact as reported by the native side; terminal states are ruled by TurnDriver's single rule.
pub enum NativeOutcome {
    Completed,
    Interrupted,
    Failed(String),
}

// Single terminal-state rule: stopping always resolves to Interrupted, otherwise follow the native fact of failure/interruption/completion.
pub fn terminal_status(stopping: bool, outcome: NativeOutcome) -> (TurnStatus, Option<String>) {
    if stopping {
        return (TurnStatus::Interrupted, None);
    }
    match outcome {
        NativeOutcome::Failed(error) => (TurnStatus::Failed, Some(error)),
        NativeOutcome::Interrupted => (TurnStatus::Interrupted, None),
        NativeOutcome::Completed => (TurnStatus::Completed, None),
    }
}

pub struct TurnDriver<P> {
    id: Uuid,
    stopping: bool,
    started: bool,
    blocks: HashMap<String, String>,
    requests: HashMap<Uuid, P>,
}

impl<P> TurnDriver<P> {
    // Creates an empty skeleton keyed by the Pamu turn ID.
    pub fn new(id: Uuid) -> Self {
        Self {
            id,
            stopping: false,
            started: false,
            blocks: HashMap::new(),
            requests: HashMap::new(),
        }
    }

    pub fn id(&self) -> Uuid {
        self.id
    }

    // Marks stopping and returns whether this is the first mark.
    pub fn mark_stopping(&mut self) -> bool {
        let first = !self.stopping;
        self.stopping = true;
        first
    }

    pub fn is_stopping(&self) -> bool {
        self.stopping
    }

    // Emits TurnStarted on the first real output; repeated calls emit nothing.
    pub fn mark_started(&mut self) -> Option<ProviderEvent> {
        if self.started {
            return None;
        }
        self.started = true;
        Some(ProviderEvent::TurnStarted { turn_id: self.id })
    }

    pub fn has_started(&self) -> bool {
        self.started
    }

    // delta=true appends the increment; false reconciles the accumulated portion against the
    // authoritative full text, forwarding only the missing tail and dropping when the native
    // side rewrites instead of appending. Returns the TextDelta to emit.
    pub fn push_text(&mut self, key: &str, text: &str, delta: bool) -> Option<ProviderEvent> {
        let seen = self.blocks.entry(key.to_string()).or_default();
        let text = if delta {
            text
        } else {
            text.strip_prefix(seen.as_str()).unwrap_or("")
        };
        if text.is_empty() {
            return None;
        }
        seen.push_str(text);
        Some(ProviderEvent::TextDelta {
            turn_id: self.id,
            text: text.to_string(),
        })
    }

    // Clears all text block accumulation (when a new assistant message starts).
    pub fn clear_text(&mut self) {
        self.blocks.clear();
    }

    // Registers the adapter-side payload of a pending interaction.
    pub fn open_request(&mut self, id: Uuid, payload: P) {
        self.requests.insert(id, payload);
    }

    // Takes and deregisters a pending interaction.
    pub fn take_request(&mut self, id: Uuid) -> Option<P> {
        self.requests.remove(&id)
    }

    // Finds the Pamu-side ID of a pending interaction by payload trait.
    pub fn find_request_where(&self, predicate: impl Fn(&P) -> bool) -> Option<Uuid> {
        self.requests
            .iter()
            .find(|(_, payload)| predicate(payload))
            .map(|(id, _)| *id)
    }

    // Rules the terminal state and produces TurnFinished; pending interactions clear with the skeleton.
    pub fn finish(self, outcome: NativeOutcome) -> ProviderEvent {
        self.finish_with_failure(outcome, None)
    }

    // Rules the terminal state and attaches structured failure details when the turn finishes as failed.
    pub fn finish_with_failure(
        self,
        outcome: NativeOutcome,
        failure: Option<ProviderFailure>,
    ) -> ProviderEvent {
        let (status, error) = terminal_status(self.stopping, outcome);
        ProviderEvent::TurnFinished {
            turn_id: self.id,
            status,
            error,
            failure: if status == TurnStatus::Failed {
                failure
            } else {
                None
            },
        }
    }
}
