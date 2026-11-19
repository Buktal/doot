// 内置目录：已支持的 Provider、适配器选择与共用 ACP 协议的各家启动声明。
// 新增原生协议时新增工作包并在此注册；接入新的 ACP agent 时追加一条声明。
use std::{path::PathBuf, sync::Arc};

use doot_adapter_acp::{AcpAdapter, AcpAgentDef};
use doot_adapter_claude::ClaudeAdapter;
use doot_adapter_codex::CodexAdapter;
use doot_adapter_opencode::OpenCodeAdapter;
use doot_adapter_pi::PiAdapter;
use doot_provider_api::ProviderAdapter;

// 大厂与主流 ACP agent 清单；bin 与 ACP 参数取自 Kettu catalog 的实测声明。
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

// 装配全部内置 Provider：四个原生适配器加 ACP 目录声明；claude_bridge 为桌面打包携带的桥资源路径。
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
