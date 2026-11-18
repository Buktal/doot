mod ipc;

use std::sync::Arc;

use doot_adapter_acp::{AcpAdapter, BIG_VENDOR_AGENTS};
use doot_adapter_claude::ClaudeAdapter;
use doot_adapter_codex::CodexAdapter;
use doot_adapter_opencode::OpenCodeAdapter;
use doot_adapter_pi::PiAdapter;
use doot_agent_runtime::AgentRuntime;
use doot_provider_api::ProviderAdapter;
use tauri::{Manager, RunEvent, path::BaseDirectory};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            let bridge = app
                .path()
                .resolve("providers/claude-bridge.mjs", BaseDirectory::Resource)?;
            let claude: Arc<dyn ProviderAdapter> = Arc::new(ClaudeAdapter::new(bridge));
            let codex: Arc<dyn ProviderAdapter> = Arc::new(CodexAdapter);
            let pi: Arc<dyn ProviderAdapter> = Arc::new(PiAdapter);
            let opencode: Arc<dyn ProviderAdapter> = Arc::new(OpenCodeAdapter::default());
            let mut adapters: Vec<Arc<dyn ProviderAdapter>> = vec![claude, codex, opencode, pi];
            // 大厂 agent 经 ACP 统一接入：每家一条 catalog 声明，运行时行为由同一 adapter 提供。
            for def in BIG_VENDOR_AGENTS {
                adapters.push(Arc::new(AcpAdapter::new(def)));
            }
            let runtime = AgentRuntime::open(&data_dir.join("agent.sqlite3"), adapters)?;
            app.manage(runtime);
            app.manage(ipc::IpcSubscriptions::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ipc::agent_providers,
            ipc::agent_probe,
            ipc::agent_threads,
            ipc::agent_create_thread,
            ipc::agent_snapshot,
            ipc::agent_send,
            ipc::agent_interrupt,
            ipc::agent_respond,
            ipc::agent_subscribe,
            ipc::agent_unsubscribe,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Doot")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                let runtime = app.state::<AgentRuntime>();
                tauri::async_runtime::block_on(runtime.shutdown());
            }
        });
}
