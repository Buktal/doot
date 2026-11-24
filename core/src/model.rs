use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

// Transitional re-export: contract types now live in doot-provider-api; switch to direct imports once the protocol work packages migrate.
pub use doot_provider_api::{
    Interaction, InteractionOption, InteractionReply, InteractionRequest, ProviderAuthStatus,
    ProviderCapabilities, ProviderDescription, ProviderSettings, ProviderStatus, Question,
    QuestionAnswer, TurnStatus,
};

// Contract export file name: UI-facing projection types from this crate merge into bindings/contracts.ts.
pub(crate) const CONTRACTS_FILE: &str = "contracts.ts";

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateThread {
    pub workspace: PathBuf,
    pub provider: ProviderSettings,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct Workspace {
    pub id: Uuid,
    #[ts(type = "string")]
    pub path: PathBuf,
    pub name: String,
    pub available: bool,
    pub is_git_repo: bool,
    pub git_branch: Option<String>,
    #[ts(type = "number")]
    pub last_opened_at: i64,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct Thread {
    pub id: Uuid,
    pub workspace_id: Option<Uuid>,
    #[ts(type = "string")]
    pub workspace: PathBuf,
    pub provider: ProviderSettings,
    pub title: Option<String>,
    pub native_session: Option<String>,
    #[ts(type = "number")]
    pub updated_at: i64,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct Turn {
    pub id: Uuid,
    pub prompt: String,
    pub response: String,
    pub status: TurnStatus,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct ThreadSnapshot {
    pub thread: Thread,
    // Sequence numbers travel as JSON numbers; override ts-rs's default bigint mapping for i64.
    #[ts(type = "number")]
    pub seq: i64,
    pub turns: Vec<Turn>,
    pub requests: Vec<InteractionRequest>,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum ThreadChange {
    TurnAdded {
        turn: Turn,
    },
    TextDelta {
        turn_id: Uuid,
        text: String,
    },
    TurnState {
        turn_id: Uuid,
        status: TurnStatus,
        error: Option<String>,
    },
    InteractionOpened {
        request: InteractionRequest,
    },
    InteractionClosed {
        request_id: Uuid,
    },
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct ThreadEvent {
    #[ts(type = "number")]
    pub seq: i64,
    pub change: ThreadChange,
}

/// Tagged stream frame pushed from runtime IPC subscriptions to the desktop UI.
#[derive(Clone, Debug, Serialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum StreamMessage {
    Snapshot { snapshot: ThreadSnapshot },
    Event(ThreadEvent),
}

/// Summary of one in-flight turn reported before confirming desktop exit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct ActiveTurnSummary {
    pub thread_id: Uuid,
    pub thread_title: Option<String>,
    pub provider: String,
    pub turn_id: Uuid,
    pub status: TurnStatus,
    pub pending_requests: usize,
}

/// Discriminates pending user interaction categories reported before desktop exit.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum PendingInteractionKind {
    Approval,
    Question,
}

/// Summary of one pending user approval or question request blocking clean exit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct PendingInteractionSummary {
    pub thread_id: Uuid,
    pub thread_title: Option<String>,
    pub turn_id: Uuid,
    pub request_id: Uuid,
    pub kind: PendingInteractionKind,
    pub summary: String,
}

/// Snapshot of active turns and pending interactions queried by the desktop exit barrier.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct RuntimeExitSummary {
    pub shutting_down: bool,
    pub active_turns: Vec<ActiveTurnSummary>,
    pub pending_interactions: Vec<PendingInteractionSummary>,
}

impl RuntimeExitSummary {
    /// Returns whether any active turn or pending interaction requires user exit confirmation.
    pub fn has_pending_work(&self) -> bool {
        !self.active_turns.is_empty() || !self.pending_interactions.is_empty()
    }
}

/// Describes one unfinished turn reconciled to `interrupted` when reopening the database.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct ReconciledTurn {
    pub thread_id: Uuid,
    pub turn_id: Uuid,
    pub previous_status: TurnStatus,
    pub has_native_session: bool,
}
