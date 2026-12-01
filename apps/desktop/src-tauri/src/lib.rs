//! Assembles the desktop host: plugin registration, managed state, and modular IPC command fragments.
//! Startup sequencing and window lifecycle are delegated to the `startup` module.

mod antigravity_auth;
mod codex_auth_watcher;
mod command_entry;
mod diagnostics_bundle_ipc;
mod dialog_ipc;
mod exit;
mod fs_atomic;
mod git_ipc;
mod installer;
mod ipc;
mod local_logs;
mod provider_instances;
mod run_marker;
mod secrets;
mod settings;
mod shell_ipc;
mod startup;
mod terminal_ipc;
mod updater;
mod updater_ipc;
mod window_state;
mod workspace_files_ipc;

/// Aggregated domain IPC command fragments registered into the desktop host invoke router.
const COMMAND_FRAGMENTS: &[&command_entry::CommandFragment] = &[
    &startup::COMMAND_FRAGMENT,
    &exit::COMMAND_FRAGMENT,
    &shell_ipc::COMMAND_FRAGMENT,
    &dialog_ipc::COMMAND_FRAGMENT,
    &provider_instances::COMMAND_FRAGMENT,
    &antigravity_auth::COMMAND_FRAGMENT,
    &installer::COMMAND_FRAGMENT,
    &diagnostics_bundle_ipc::COMMAND_FRAGMENT,
    &updater_ipc::COMMAND_FRAGMENT,
    &workspace_files_ipc::COMMAND_FRAGMENT,
    &git_ipc::COMMAND_FRAGMENT,
    &terminal_ipc::COMMAND_FRAGMENT,
    &ipc::COMMAND_FRAGMENT,
];

/// Builds the desktop host with the single-instance plugin registered before other plugins.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(startup::Startup::default())
        .manage(exit::ExitCoordinator::default())
        .manage(antigravity_auth::AntigravityAuthManager::default())
        .manage(installer::InstallerManager::default())
        .manage(diagnostics_bundle_ipc::DiagnosticBundlePreviewCache::default())
        .manage(diagnostics_bundle_ipc::ProviderProbeSummaryCache::default())
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            startup::activate(app)
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            startup::initialize(app.handle());
            Ok(())
        })
        .invoke_handler(command_entry::build_invoke_handler(COMMAND_FRAGMENTS))
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(startup::on_event),
        Err(_) => startup::show_host_initialization_failure(),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    /// Verifies all domain command fragments are non-empty, conflict-free, and register all 103 IPC commands.
    #[test]
    fn modular_command_fragments_cover_all_desktop_commands_without_duplicates() {
        let mut seen_commands = HashSet::new();

        assert_eq!(COMMAND_FRAGMENTS.len(), 13);
        for (index, fragment) in COMMAND_FRAGMENTS.iter().enumerate() {
            assert!(
                !fragment.names.is_empty(),
                "command fragment #{index} must not be empty"
            );
            for &name in fragment.names {
                assert!(
                    seen_commands.insert(name),
                    "duplicate command registered across fragments: {name}"
                );
                let owner = command_entry::resolve_fragment(COMMAND_FRAGMENTS, name);
                assert!(
                    owner.is_some_and(|owner| std::ptr::eq(owner, *fragment)),
                    "command {name} must resolve to its registering fragment"
                );
            }
        }

        assert_eq!(seen_commands.len(), 103);
        let dialogs_owner =
            command_entry::resolve_fragment(COMMAND_FRAGMENTS, "shell_pick_attachments")
                .expect("shell_pick_attachments must be registered");
        assert!(std::ptr::eq(dialogs_owner, &dialog_ipc::COMMAND_FRAGMENT));
        let terminal_owner =
            command_entry::resolve_fragment(COMMAND_FRAGMENTS, "agent_terminal_ack")
                .expect("agent_terminal_ack must be registered");
        assert!(std::ptr::eq(
            terminal_owner,
            &terminal_ipc::COMMAND_FRAGMENT
        ));
    }
}
