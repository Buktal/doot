// Session sharing helpers: event emission and interaction option construction, reused by provider adapters.
use tokio::sync::mpsc;

use doot_provider_api::{InteractionOption, ProviderEvent};

pub async fn emit(
    events: &mpsc::Sender<ProviderEvent>,
    provider: &str,
    event: ProviderEvent,
) -> Result<(), String> {
    events
        .send(event)
        .await
        .map_err(|_| format!("Doot 已关闭 {provider} 会话"))
}

pub fn option(id: &str, label: &str, description: Option<&str>) -> InteractionOption {
    InteractionOption {
        id: id.into(),
        label: label.into(),
        description: description.map(str::to_string),
    }
}
