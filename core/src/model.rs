use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

// 过渡期再导出：契约类型已迁入 doot-provider-api，待各协议工作包迁出后改为直连引用。
pub use doot_provider_api::{
    Interaction, InteractionOption, InteractionReply, InteractionRequest, ProviderCapabilities,
    ProviderDescription, ProviderSettings, ProviderStatus, Question, QuestionAnswer, TurnStatus,
};

// 契约导出文件名：本 crate 面向界面的投影类型合并写入 bindings/contracts.ts。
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
pub struct Thread {
    pub id: Uuid,
    #[ts(type = "string")]
    pub workspace: PathBuf,
    pub provider: ProviderSettings,
    pub title: Option<String>,
    pub native_session: Option<String>,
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
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct ThreadEvent {
    #[ts(type = "number")]
    pub seq: i64,
    pub change: ThreadChange,
}
