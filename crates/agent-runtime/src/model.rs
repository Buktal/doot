use std::{collections::BTreeMap, path::PathBuf};

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

// 契约导出文件名：所有 #[ts(export, export_to = CONTRACTS_FILE)] 类型合并写入 bindings/contracts.ts，跨点共用一份。
pub(crate) const CONTRACTS_FILE: &str = "contracts.ts";

#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct ProviderSettings {
    pub provider: String,
    #[ts(type = "string | null")]
    pub executable_path: Option<PathBuf>,
    pub server_url: Option<String>,
}

#[derive(Clone, Copy, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct ProviderCapabilities {
    pub text_streaming: bool,
    pub interrupt: bool,
    pub approval: bool,
    pub question: bool,
    pub resume: bool,
}

#[derive(Clone, Copy, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct ProviderDescription {
    pub id: &'static str,
    pub name: &'static str,
    pub capabilities: ProviderCapabilities,
    pub supports_server_url: bool,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum ProviderStatus {
    Available {
        version: String,
        #[ts(type = "string | null")]
        executable_path: Option<PathBuf>,
    },
    Unavailable {
        reason: String,
    },
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateThread {
    pub workspace: PathBuf,
    pub provider: ProviderSettings,
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct Thread {
    pub id: Uuid,
    #[ts(type = "string")]
    pub workspace: PathBuf,
    pub provider: ProviderSettings,
    pub title: Option<String>,
    pub native_session: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum TurnStatus {
    Starting,
    Running,
    Stopping,
    Completed,
    Interrupted,
    Failed,
}

impl TurnStatus {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Interrupted | Self::Failed)
    }

    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Stopping => "stopping",
            Self::Completed => "completed",
            Self::Interrupted => "interrupted",
            Self::Failed => "failed",
        }
    }
}

impl rusqlite::types::FromSql for TurnStatus {
    fn column_result(value: rusqlite::types::ValueRef<'_>) -> rusqlite::types::FromSqlResult<Self> {
        use TurnStatus::*;
        match value.as_str()? {
            "starting" => Ok(Starting),
            "running" => Ok(Running),
            "stopping" => Ok(Stopping),
            "completed" => Ok(Completed),
            "interrupted" => Ok(Interrupted),
            "failed" => Ok(Failed),
            _ => Err(rusqlite::types::FromSqlError::InvalidType),
        }
    }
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

#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct InteractionOption {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct Question {
    pub id: String,
    pub prompt: String,
    pub options: Vec<InteractionOption>,
    pub multiple: bool,
    pub allows_text: bool,
    #[serde(default)]
    pub sensitive: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum Interaction {
    Approval {
        title: String,
        detail: String,
        options: Vec<InteractionOption>,
    },
    Question {
        questions: Vec<Question>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct InteractionRequest {
    pub id: Uuid,
    pub turn_id: Uuid,
    #[serde(flatten)]
    pub interaction: Interaction,
}

#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum QuestionAnswer {
    Choices { option_ids: Vec<String> },
    Text { text: String },
}

#[derive(Clone, Debug, Deserialize, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum InteractionReply {
    Choose {
        option_id: String,
    },
    Answer {
        answers: BTreeMap<String, QuestionAnswer>,
    },
    Dismiss,
}

impl Interaction {
    pub(super) fn accepts(&self, reply: &InteractionReply) -> bool {
        match (self, reply) {
            (_, InteractionReply::Dismiss) => true,
            (Self::Approval { options, .. }, InteractionReply::Choose { option_id }) => {
                options.iter().any(|option| option.id == *option_id)
            }
            (Self::Question { questions }, InteractionReply::Answer { answers }) => {
                answers.len() == questions.len()
                    && questions
                        .iter()
                        .all(|question| match answers.get(&question.id) {
                            Some(QuestionAnswer::Text { text }) => {
                                question.allows_text && !text.trim().is_empty()
                            }
                            Some(QuestionAnswer::Choices { option_ids }) => {
                                !option_ids.is_empty()
                                    && (question.multiple || option_ids.len() == 1)
                                    && option_ids.iter().all(|id| {
                                        question.options.iter().any(|option| &option.id == id)
                                    })
                            }
                            None => false,
                        })
            }
            _ => false,
        }
    }
}

#[derive(Clone, Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct ThreadSnapshot {
    pub thread: Thread,
    // 序号在线上是 JSON number，覆盖 ts-rs 对 i64 的 bigint 默认映射。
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
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct ThreadEvent {
    #[ts(type = "number")]
    pub seq: i64,
    pub change: ThreadChange,
}
