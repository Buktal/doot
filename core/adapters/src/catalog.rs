//! Built-in adapter catalog converged per ADR 0002: five first-class built-in providers
//! (`claude`, `codex`, `antigravity`, `opencode`, `pi`) plus one generic ACP (`acp`) driver.

use std::{path::PathBuf, sync::Arc};

use pamu_adapter_acp::AcpAdapter;
use pamu_adapter_antigravity as antigravity_adapter;
use pamu_adapter_claude::ClaudeAdapter;
use pamu_adapter_codex::CodexAdapter;
use pamu_adapter_opencode::OpenCodeAdapter;
use pamu_adapter_pi::PiAdapter;
use pamu_provider_api::ProviderAdapter;

/// Canonical driver IDs for the five first-class built-in providers that ship with default instances.
pub const BUILTIN_DRIVERS: &[&str] = &["claude", "codex", "antigravity", "opencode", "pi"];

/// Canonical driver IDs exposed by the converged runtime catalog (5 built-ins + 1 generic ACP).
pub const ALL_DRIVERS: &[&str] = &["claude", "codex", "antigravity", "opencode", "pi", "acp"];

/// Assembles all six converged provider adapters; `claude_bridge` is the bundled SDK bridge resource path.
pub fn builtin_adapters(claude_bridge: PathBuf) -> Vec<Arc<dyn ProviderAdapter>> {
    vec![
        Arc::new(ClaudeAdapter::new(claude_bridge)),
        Arc::new(CodexAdapter),
        Arc::new(antigravity_adapter::adapter()),
        Arc::new(OpenCodeAdapter::default()),
        Arc::new(PiAdapter),
        Arc::new(AcpAdapter::generic()),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies the converged catalog exposes exactly the 5 built-in drivers + 1 generic ACP driver
    /// and contains none of the retired 17 static vendor ACP declarations.
    #[test]
    fn catalog_exposes_only_five_builtins_and_generic_acp() {
        let adapters = builtin_adapters(PathBuf::from("claude-bridge.mjs"));
        let ids: Vec<&str> = adapters.iter().map(|a| a.description().id).collect();
        assert_eq!(ids, ALL_DRIVERS);
        for retired in [
            "gemini", "copilot", "qwen", "kimi", "cursor", "deepseek", "grok",
        ] {
            assert!(
                !ids.contains(&retired),
                "retired hardcoded ACP vendor {retired} must not be registered"
            );
        }
    }
}
