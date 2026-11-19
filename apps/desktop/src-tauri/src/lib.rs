mod ipc;

use doot_adapters::builtin_adapters;
use doot_agent_runtime::AgentRuntime;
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
            // Built-in provider selection and ACP declarations live in the assembly crate's catalog; the host only supplies resource paths.
            let runtime =
                AgentRuntime::open(&data_dir.join("agent.sqlite3"), builtin_adapters(bridge))?;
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
