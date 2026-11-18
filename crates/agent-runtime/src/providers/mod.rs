pub mod acp;
pub mod claude;
pub mod codex;
pub mod opencode;
pub mod pi;
pub(crate) mod turn;

use std::{future::Future, path::PathBuf, pin::Pin};

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use ts_rs::TS;
use uuid::Uuid;

use super::model::{
    InteractionReply, InteractionRequest, ProviderDescription, ProviderSettings, ProviderStatus,
    TurnStatus,
};

pub type ProviderFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

pub trait ProviderAdapter: Send + Sync {
    fn description(&self) -> ProviderDescription;
    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus>;
    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>>;
}

pub struct SessionContext {
    pub workspace: PathBuf,
    pub settings: ProviderSettings,
    pub native_session: Option<String>,
}

pub struct ProviderSession {
    pub commands: mpsc::Sender<ProviderCommand>,
    pub events: mpsc::Receiver<ProviderEvent>,
}

#[derive(Debug, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = crate::model::CONTRACTS_FILE)]
pub enum ProviderCommand {
    Start {
        turn_id: Uuid,
        prompt: String,
    },
    Interrupt {
        turn_id: Uuid,
    },
    Respond {
        request_id: Uuid,
        reply: InteractionReply,
    },
    Shutdown,
}

// 事件顺序契约（lib.rs 的 State 按此校验，违规事件被静默丢弃）：
// - SessionBound：每连接至多一次，先于该连接上的所有轮次事件
// - TurnStarted：每轮至多一次，先于该轮的 TextDelta 与 InteractionOpened
// - TextDelta：仅轮次存活期间；空文本无意义
// - InteractionOpened / InteractionClosed 成对；轮次终结后到达的 Opened 被丢弃
// - TurnFinished：每轮恰一次，终结该轮；在途交互随轮次终结而关闭
// - Disconnected：连接级终态，是本连接的最后一条事件
// 终态的唯一裁决规则见 turn::terminal_status：停止中一律 Interrupted。
#[derive(Debug, Deserialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = crate::model::CONTRACTS_FILE)]
pub enum ProviderEvent {
    SessionBound {
        turn_id: Uuid,
        native_session: String,
    },
    TurnStarted {
        turn_id: Uuid,
    },
    TextDelta {
        turn_id: Uuid,
        text: String,
    },
    InteractionOpened {
        request: InteractionRequest,
    },
    InteractionClosed {
        request_id: Uuid,
    },
    TurnFinished {
        turn_id: Uuid,
        status: TurnStatus,
        error: Option<String>,
    },
    Disconnected {
        reason: String,
    },
}
