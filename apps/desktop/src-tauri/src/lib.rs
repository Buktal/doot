//! Assembles the desktop host: plugin registration, managed state, and IPC commands.
//! Startup sequencing and window lifecycle are delegated to the `startup` module.

mod antigravity_auth;
mod codex_auth_watcher;
mod diagnostics_bundle_ipc;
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
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            startup::initialize(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            startup::main_window_ready,
            startup::report_ui_failure,
            exit::shell_request_exit,
            exit::shell_cancel_exit,
            exit::shell_confirm_exit,
            exit::shell_sync_unsaved_buffers,
            exit::shell_startup_recovery,
            shell_ipc::shell_get_settings,
            shell_ipc::shell_update_settings,
            shell_ipc::shell_get_terminal_shell_info,
            shell_ipc::shell_pick_terminal_shell,
            provider_instances::shell_list_provider_instances,
            provider_instances::shell_create_provider_instance,
            provider_instances::shell_update_provider_instance,
            provider_instances::shell_delete_provider_instance,
            provider_instances::shell_set_default_provider_instance,
            antigravity_auth::antigravity_start_login,
            antigravity_auth::antigravity_cancel_login,
            antigravity_auth::antigravity_logout,
            antigravity_auth::antigravity_refresh_models,
            installer::inspect_provider_install_plan,
            installer::start_provider_install,
            installer::start_provider_upgrade,
            installer::cancel_provider_install,
            installer::get_provider_install_status,
            shell_ipc::shell_host_info,
            shell_ipc::shell_open_log_dir,
            diagnostics_bundle_ipc::shell_preview_diagnostic_bundle,
            diagnostics_bundle_ipc::shell_export_diagnostic_bundle,
            updater_ipc::shell_get_update_state,
            updater_ipc::shell_check_for_updates,
            updater_ipc::shell_download_update,
            updater_ipc::shell_install_update_and_restart,
            shell_ipc::shell_pick_provider_executable,
            shell_ipc::shell_pick_workspace_directory,
            shell_ipc::shell_pick_attachments,
            shell_ipc::shell_open_provider_docs,
            shell_ipc::shell_open_external_url,
            shell_ipc::shell_open_workspace_path,
            shell_ipc::shell_reveal_workspace_path,
            ipc::agent_providers,
            ipc::agent_probe,
            ipc::agent_probe_instance,
            ipc::agent_list_provider_catalog,
            ipc::agent_list_instance_catalog,
            ipc::agent_workspaces,
            ipc::agent_register_workspace,
            ipc::agent_relocate_workspace,
            ipc::agent_remove_workspace,
            workspace_files_ipc::agent_search_workspace_files,
            workspace_files_ipc::agent_validate_workspace_references,
            workspace_files_ipc::agent_list_workspace_directory,
            workspace_files_ipc::agent_read_workspace_file_preview,
            workspace_files_ipc::agent_write_workspace_file,
            workspace_files_ipc::agent_watch_workspace_directories,
            git_ipc::agent_git_status,
            git_ipc::agent_git_diff,
            git_ipc::agent_git_stage_files,
            git_ipc::agent_git_unstage_files,
            git_ipc::agent_git_commit,
            git_ipc::agent_git_list_branches,
            git_ipc::agent_git_switch_branch,
            git_ipc::agent_git_create_branch,
            git_ipc::agent_git_watch_workspace,
            terminal_ipc::agent_terminal_create,
            terminal_ipc::agent_terminal_list,
            terminal_ipc::agent_terminal_attach,
            terminal_ipc::agent_terminal_detach,
            terminal_ipc::agent_terminal_ack,
            terminal_ipc::agent_terminal_write,
            terminal_ipc::agent_terminal_resize,
            terminal_ipc::agent_terminal_stop,
            terminal_ipc::agent_terminal_restart,
            terminal_ipc::agent_terminal_clear,
            terminal_ipc::agent_terminal_close,
            ipc::agent_threads,
            ipc::agent_search_threads,
            ipc::agent_create_thread,
            ipc::agent_set_thread_permission_mode,
            ipc::agent_set_thread_execution_settings,
            ipc::agent_rename_thread,
            ipc::agent_set_thread_pinned,
            ipc::agent_archive_thread,
            ipc::agent_restore_thread,
            ipc::agent_archived_threads,
            ipc::agent_preview_batch_thread_delete,
            ipc::agent_delete_archived_threads,
            ipc::agent_preview_thread_delete,
            ipc::agent_delete_thread,
            ipc::agent_storage_quota,
            ipc::agent_export_thread,
            ipc::agent_snapshot,
            ipc::agent_get_thread_history_page,
            ipc::agent_get_thread_history_around_turn,
            ipc::agent_get_turn_item_detail,
            ipc::agent_stage_attachment,
            ipc::agent_cancel_staged_attachment,
            ipc::agent_get_attachment_preview,
            ipc::agent_send,
            ipc::agent_interrupt,
            ipc::agent_respond,
            ipc::agent_subscribe,
            ipc::agent_unsubscribe,
        ])
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(startup::on_event),
        Err(_) => startup::show_host_initialization_failure(),
    }
}
