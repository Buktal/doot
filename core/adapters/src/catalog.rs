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
    AcpAgentDef {
        id: "gemini",
        name: "Gemini CLI",
        bin: "gemini",
        args: &["--acp"],
    },
    AcpAgentDef {
        id: "copilot",
        name: "GitHub Copilot CLI",
        bin: "copilot",
        args: &["--acp"],
    },
    AcpAgentDef {
        id: "qwen",
        name: "Qwen Code",
        bin: "qwen",
        args: &["--acp"],
    },
    AcpAgentDef {
        id: "kimi",
        name: "Kimi Code",
        bin: "kimi",
        args: &["acp"],
    },
    AcpAgentDef {
        id: "codebuddy",
        name: "CodeBuddy Code",
        bin: "codebuddy",
        args: &["--acp"],
    },
    AcpAgentDef {
        id: "grok",
        name: "Grok CLI",
        bin: "grok",
        args: &["agent", "stdio"],
    },
    AcpAgentDef {
        id: "bob",
        name: "IBM Bob",
        bin: "bob",
        args: &["acp"],
    },
    AcpAgentDef {
        id: "mistral-vibe",
        name: "Mistral Vibe",
        bin: "vibe-acp",
        args: &[],
    },
    AcpAgentDef {
        id: "antigravity",
        name: "Google Antigravity",
        bin: "agy",
        args: &["acp"],
    },
    AcpAgentDef {
        id: "qoder",
        name: "Qoder CLI",
        bin: "qoder",
        args: &["--acp"],
    },
    AcpAgentDef {
        id: "cursor",
        name: "Cursor CLI",
        bin: "cursor-agent",
        args: &["acp"],
    },
    AcpAgentDef {
        id: "amp",
        name: "Amp",
        bin: "amp-acp",
        args: &[],
    },
    AcpAgentDef {
        id: "junie",
        name: "Junie",
        bin: "junie",
        args: &["--acp=true"],
    },
    AcpAgentDef {
        id: "minimax",
        name: "MiniMax Code",
        bin: "mcode",
        args: &["acp"],
    },
    AcpAgentDef {
        id: "deepseek",
        name: "DeepSeek Harness",
        bin: "dsh",
        args: &["--profile", "acp"],
    },
    AcpAgentDef {
        id: "omp",
        name: "Oh My Pi",
        bin: "omp",
        args: &["acp"],
    },
    AcpAgentDef {
        id: "hermes",
        name: "Hermes Agent",
        bin: "hermes",
        args: &["acp"],
    },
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
