// 会话共享辅助：中断截止、事件发射与交互选项构造，供各 Provider 适配器复用。
use std::time::Duration;

use tokio::sync::mpsc;

use crate::{model::InteractionOption, providers::ProviderEvent};

// Provider 确认中断的最长等待，超时由 Runtime 的中断监视兜底结束轮次。
pub(crate) const INTERRUPT_DEADLINE: Duration = Duration::from_secs(15);

pub(crate) async fn emit(
    events: &mpsc::Sender<ProviderEvent>,
    provider: &str,
    event: ProviderEvent,
) -> Result<(), String> {
    events
        .send(event)
        .await
        .map_err(|_| format!("Doot 已关闭 {provider} 会话"))
}

pub(crate) fn option(id: &str, label: &str, description: Option<&str>) -> InteractionOption {
    InteractionOption {
        id: id.into(),
        label: label.into(),
        description: description.map(str::to_string),
    }
}
