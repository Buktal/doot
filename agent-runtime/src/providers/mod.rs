// 各协议适配器实现；接口与命令、事件等契约已迁入 doot-provider-api，此处过渡期再导出。
pub mod acp;
pub mod claude;
pub mod codex;
pub mod opencode;
pub mod pi;
pub(crate) mod turn;

pub use doot_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, ProviderFuture, ProviderSession,
    SessionContext,
};
