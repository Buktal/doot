// Built-in catalog: supported providers, adapter selection, and per-agent launch declarations
// for those sharing the ACP protocol. A new native protocol adds a work package and registers
// here; a new ACP agent appends one declaration.
use std::{path::PathBuf, sync::Arc};

use doot_adapter_acp::{AcpAdapter, AcpAgentDef};
use doot_adapter_claude::ClaudeAdapter;
use doot_adapter_codex::CodexAdapter;
use doot_adapter_opencode::OpenCodeAdapter;
use doot_adapter_pi::PiAdapter;
use doot_provider_api::ProviderAdapter;

// Vendor and mainstream ACP agent list; binary names and ACP arguments come from field-tested declarations in the Kettu catalog.
pub const ACP_AGENTS: &[AcpAgentDef] = &[
    AcpAgentDef::standard("gemini", "Gemini CLI", "gemini", &["--acp"]),
    AcpAgentDef::standard("copilot", "GitHub Copilot CLI", "copilot", &["--acp"]),
    AcpAgentDef::standard("qwen", "Qwen Code", "qwen", &["--acp"]),
    AcpAgentDef::standard("kimi", "Kimi Code", "kimi", &["acp"]),
    AcpAgentDef::standard("codebuddy", "CodeBuddy Code", "codebuddy", &["--acp"]),
    AcpAgentDef::standard("grok", "Grok CLI", "grok", &["agent", "stdio"]),
    AcpAgentDef::standard("bob", "IBM Bob", "bob", &["acp"]),
    AcpAgentDef::standard("mistral-vibe", "Mistral Vibe", "vibe-acp", &[]),
    // Antigravity's one-file binary unpacks on cold start and installs under %LOCALAPPDATA%\agy\bin on Windows.
    AcpAgentDef {
        id: "antigravity",
        name: "Google Antigravity",
        bin: "agy",
        args: &["acp"],
        version_timeout_secs: 12,
        windows_local_app_data_subpath: Some("agy\\bin"),
    },
    AcpAgentDef::standard("qoder", "Qoder CLI", "qoder", &["--acp"]),
    AcpAgentDef::standard("cursor", "Cursor CLI", "cursor-agent", &["acp"]),
    AcpAgentDef::standard("amp", "Amp", "amp-acp", &[]),
    AcpAgentDef::standard("junie", "Junie", "junie", &["--acp=true"]),
    AcpAgentDef::standard("minimax", "MiniMax Code", "mcode", &["acp"]),
    AcpAgentDef::standard("deepseek", "DeepSeek Harness", "dsh", &["--profile", "acp"]),
    AcpAgentDef::standard("omp", "Oh My Pi", "omp", &["acp"]),
    AcpAgentDef::standard("hermes", "Hermes Agent", "hermes", &["acp"]),
];

// Assembles all built-in providers: four native adapters plus the ACP catalog declarations; claude_bridge is the bridge resource path bundled with the desktop package.
pub fn builtin_adapters(claude_bridge: PathBuf) -> Vec<Arc<dyn ProviderAdapter>> {
    let mut adapters: Vec<Arc<dyn ProviderAdapter>> = vec![
        Arc::new(ClaudeAdapter::new(claude_bridge)),
        Arc::new(CodexAdapter),
        Arc::new(OpenCodeAdapter::default()),
        Arc::new(PiAdapter),
    ];
    for def in ACP_AGENTS {
        adapters.push(Arc::new(AcpAdapter::new(def)));
    }
    adapters
}
