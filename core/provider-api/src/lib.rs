// Provider 契约：编排核心与各协议适配器共同依赖的接口、命令、事件与共享交互类型。
// 契约 crate 不依赖具体协议与持久化实现，依赖方向由 Cargo 保证：核心与适配器只在此汇合。
use std::{collections::BTreeMap, future::Future, path::PathBuf, pin::Pin};

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use ts_rs::TS;
use uuid::Uuid;

// 契约导出文件名：本 crate 的 #[ts(export)] 类型合并写入 bindings/contracts.ts。
const CONTRACTS_FILE: &str = "contracts.ts";

pub type ProviderFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

// 适配器接口：描述自身能力，按实例配置探测可用性，为线程打开或恢复一条原生会话。
pub trait ProviderAdapter: Send + Sync {
    fn description(&self) -> ProviderDescription;
    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus>;
    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>>;

    // 归一化实例配置：空服务地址视为未设置；声明不支持服务地址的 Provider 拒绝非空值。协议专属连接规则由适配器覆写。
    fn normalize_settings(
        &self,
        mut settings: ProviderSettings,
    ) -> Result<ProviderSettings, String> {
        match settings.server_url.as_deref() {
            Some(url) if !url.trim().is_empty() => {
                if !self.description().supports_server_url {
                    return Err("此 Provider 不支持服务地址".into());
                }
            }
            _ => settings.server_url = None,
        }
        Ok(settings)
    }

    // 工作目录语义（按归一化后的配置裁决）：本地目录由 Runtime 规范化并校验存在，远端连接的目录由远端解释、仅需非空。
    fn workspace_binding(&self, _settings: &ProviderSettings) -> WorkspaceBinding {
        WorkspaceBinding::Local
    }
}

// 归一化后的工作目录归属。
#[derive(Debug, PartialEq, Eq)]
pub enum WorkspaceBinding {
    Local,
    Remote,
}

// 打开会话所需的上下文：工作目录、实例配置与可选的原生会话标识（恢复时提供）。
pub struct SessionContext {
    pub workspace: PathBuf,
    pub settings: ProviderSettings,
    pub native_session: Option<String>,
}

// 一条已打开的原生会话：命令入口与有序事件流。
pub struct ProviderSession {
    pub commands: mpsc::Sender<ProviderCommand>,
    pub events: mpsc::Receiver<ProviderEvent>,
}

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
    // 是否为轮次终态；终态之后不再接受该轮次的事件。
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Interrupted | Self::Failed)
    }

    // 持久化与线协议共用的字符串形式。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Stopping => "stopping",
            Self::Completed => "completed",
            Self::Interrupted => "interrupted",
            Self::Failed => "failed",
        }
    }

    // 从持久化的字符串还原；不匹配时返回 None，由调用方决定错误处理。
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "starting" => Some(Self::Starting),
            "running" => Some(Self::Running),
            "stopping" => Some(Self::Stopping),
            "completed" => Some(Self::Completed),
            "interrupted" => Some(Self::Interrupted),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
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
    // 校验回复与交互的匹配：Dismiss 恒可，审批要求选项命中，问答要求逐题合法且无缺漏。
    pub fn accepts(&self, reply: &InteractionReply) -> bool {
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

#[derive(Debug, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = CONTRACTS_FILE)]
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

// 事件顺序契约（Runtime 的 State 按此校验，违规事件被静默丢弃）：
// - SessionBound：每连接至多一次，先于该连接上的所有轮次事件
// - TurnStarted：每轮至多一次，先于该轮的 TextDelta 与 InteractionOpened
// - TextDelta：仅轮次存活期间；空文本无意义
// - InteractionOpened / InteractionClosed 成对；轮次终结后到达的 Opened 被丢弃
// - TurnFinished：每轮恰一次，终结该轮；在途交互随轮次终结而关闭
// - Disconnected：连接级终态，是本连接的最后一条事件
// 终态的唯一裁决规则见适配器共用的 turn 骨架：停止中一律 Interrupted。
#[derive(Debug, Deserialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = CONTRACTS_FILE)]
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
