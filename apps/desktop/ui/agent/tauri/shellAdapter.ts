/**
 * Tauri desktop shell adapter implementing `ShellTransport`.
 * Encapsulates all `@tauri-apps/api` shell, dialog, window, menu, and exit-lifecycle calls.
 */
import {
  ANTIGRAVITY_AUTH_EVENT,
  type AntigravityLoginStartResult,
  type DesktopSettings,
  type DesktopUpdateInstallOutcome,
  type DesktopUpdateState,
  type DiagnosticBundleExportResult,
  type DiagnosticBundlePreview,
  EXIT_PROMPT_EVENT,
  EXIT_SETTLING_EVENT,
  type HostInfo,
  type InstallerSnapshot,
  type InstallPlan,
  type InstallTaskHandle,
  MENU_ACTION_EVENT,
  type MenuAction,
  PROVIDER_AUTH_CHANGED_EVENT,
  PROVIDER_INSTALL_PROGRESS_EVENT,
  type ProviderAuthStatus,
  type ProviderCatalogSnapshot,
  type ProviderInstanceConfig,
  type ReconciledTurn,
  type TerminalShellInfo,
  UPDATER_STATE_EVENT,
} from "@doot/contracts";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isAntigravityAuthEvent } from "../antigravityAuth";
import { isProviderInstallProgressEvent } from "../installer";
import {
  isDesktopUpdateState,
  isProviderAuthChangedEvent,
  isRuntimeExitSummary,
} from "../shell";
import type { ShellTransport } from "../transport";
import { invokeHostCommand } from "./invokeCommand";

// Validates that an incoming menu action matches a known application command.
function isMenuAction(value: unknown): value is MenuAction {
  return (
    value === "open-settings" ||
    value === "open-about" ||
    value === "toggle-sidebar"
  );
}

/** Concrete Tauri adapter for desktop settings, native dialogs, window chrome, and exit barriers. */
export const tauriShellAdapter: ShellTransport = {
  getDesktopSettings: () =>
    invokeHostCommand<DesktopSettings>("shell_get_settings"),
  updateDesktopSettings: (patch) =>
    invokeHostCommand<DesktopSettings>("shell_update_settings", { patch }),
  getTerminalShellInfo: () =>
    invokeHostCommand<TerminalShellInfo>("shell_get_terminal_shell_info"),
  pickTerminalShell: () =>
    invokeHostCommand<string | null>("shell_pick_terminal_shell"),
  listProviderInstances: () =>
    invokeHostCommand<ProviderInstanceConfig[]>(
      "shell_list_provider_instances",
    ),
  createProviderInstance: (input) =>
    invokeHostCommand<ProviderInstanceConfig>(
      "shell_create_provider_instance",
      { input },
    ),
  updateProviderInstance: (input) =>
    invokeHostCommand<ProviderInstanceConfig>(
      "shell_update_provider_instance",
      { input },
    ),
  deleteProviderInstance: async (instanceId) => {
    await invokeHostCommand("shell_delete_provider_instance", { instanceId });
  },
  setDefaultProviderInstance: (instanceId) =>
    invokeHostCommand<DesktopSettings>("shell_set_default_provider_instance", {
      instanceId,
    }),
  startAntigravityLogin: (instanceId) =>
    invokeHostCommand<AntigravityLoginStartResult>("antigravity_start_login", {
      instanceId,
    }),
  cancelAntigravityLogin: (instanceId) =>
    invokeHostCommand<boolean>("antigravity_cancel_login", { instanceId }),
  logoutAntigravity: (instanceId) =>
    invokeHostCommand<ProviderAuthStatus>("antigravity_logout", { instanceId }),
  refreshAntigravityModels: (params) =>
    invokeHostCommand<ProviderCatalogSnapshot>("antigravity_refresh_models", {
      instanceId: params.instanceId,
      workspacePath: params.workspacePath,
    }),
  subscribeAntigravityAuthEvents: (onEvent) =>
    listen<unknown>(ANTIGRAVITY_AUTH_EVENT, (event) => {
      if (isAntigravityAuthEvent(event.payload)) {
        onEvent(event.payload);
      }
    }),
  subscribeProviderAuthChanged: (onEvent) =>
    listen<unknown>(PROVIDER_AUTH_CHANGED_EVENT, (event) => {
      if (isProviderAuthChangedEvent(event.payload)) {
        onEvent(event.payload);
      }
    }),
  inspectProviderInstallPlan: (params) =>
    invokeHostCommand<InstallPlan>("inspect_provider_install_plan", {
      driver: params.driver,
      instanceId: params.instanceId ?? null,
    }),
  startProviderInstall: (params) =>
    invokeHostCommand<InstallTaskHandle>("start_provider_install", {
      driver: params.driver,
      instanceId: params.instanceId ?? null,
    }),
  startProviderUpgrade: (params) =>
    invokeHostCommand<InstallTaskHandle>("start_provider_upgrade", {
      driver: params.driver,
      instanceId: params.instanceId ?? null,
    }),
  cancelProviderInstall: (taskId) =>
    invokeHostCommand<boolean>("cancel_provider_install", { taskId }),
  getProviderInstallStatus: () =>
    invokeHostCommand<InstallerSnapshot>("get_provider_install_status"),
  subscribeProviderInstallProgress: (onEvent) =>
    listen<unknown>(PROVIDER_INSTALL_PROGRESS_EVENT, (event) => {
      if (isProviderInstallProgressEvent(event.payload)) {
        onEvent(event.payload);
      }
    }),
  pickProviderExecutable: () =>
    invokeHostCommand<string | null>("shell_pick_provider_executable"),
  pickWorkspaceDirectory: () =>
    invokeHostCommand<string | null>("shell_pick_workspace_directory"),
  pickAttachments: () => invokeHostCommand<string[]>("shell_pick_attachments"),
  subscribeDragDrop: (onEvent) =>
    getCurrentWindow().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === "leave") {
        onEvent({ type: "leave" });
        return;
      }
      if (payload.type === "over") {
        onEvent({
          type: "over",
          paths: [],
          position: payload.position,
        });
        return;
      }
      onEvent({
        type: payload.type,
        paths: payload.paths,
        position: payload.position,
      });
    }),
  openProviderDocs: async (providerId) => {
    await invokeHostCommand("shell_open_provider_docs", { providerId });
  },
  openExternalUrl: async (url) => {
    await invokeHostCommand("shell_open_external_url", { url });
  },
  openWorkspacePath: async (params) => {
    await invokeHostCommand("shell_open_workspace_path", {
      workspaceId: params.workspaceId,
      relativePath: params.relativePath,
    });
  },
  revealWorkspacePath: async (params) => {
    await invokeHostCommand("shell_reveal_workspace_path", {
      workspaceId: params.workspaceId,
      relativePath: params.relativePath,
    });
  },
  getHostInfo: () => invokeHostCommand<HostInfo>("shell_host_info"),
  openLocalLogDir: async () => {
    await invokeHostCommand("shell_open_log_dir");
  },
  previewDiagnosticBundle: () =>
    invokeHostCommand<DiagnosticBundlePreview>(
      "shell_preview_diagnostic_bundle",
    ),
  exportDiagnosticBundle: () =>
    invokeHostCommand<DiagnosticBundleExportResult>(
      "shell_export_diagnostic_bundle",
    ),
  getUpdateState: () =>
    invokeHostCommand<DesktopUpdateState>("shell_get_update_state"),
  checkForUpdates: () =>
    invokeHostCommand<DesktopUpdateState>("shell_check_for_updates"),
  downloadUpdate: () =>
    invokeHostCommand<DesktopUpdateState>("shell_download_update"),
  installUpdateAndRestart: (options) =>
    invokeHostCommand<DesktopUpdateInstallOutcome>(
      "shell_install_update_and_restart",
      {
        confirmed: options?.confirmed ?? false,
      },
    ),
  subscribeUpdateState: (onState) =>
    listen<unknown>(UPDATER_STATE_EVENT, (event) => {
      if (isDesktopUpdateState(event.payload)) {
        onState(event.payload);
      }
    }),
  minimizeWindow: async () => {
    await getCurrentWindow().minimize();
  },
  toggleMaximizeWindow: async () => {
    const current = getCurrentWindow();
    await current.toggleMaximize();
    return current.isMaximized();
  },
  closeWindow: async () => {
    await getCurrentWindow().close();
  },
  subscribeWindowMaximized: async (onChange) => {
    const current = getCurrentWindow();
    onChange(await current.isMaximized());
    return current.onResized(async () => {
      onChange(await current.isMaximized());
    });
  },
  subscribeMenuActions: (onAction) =>
    listen<unknown>(MENU_ACTION_EVENT, (event) => {
      if (isMenuAction(event.payload)) {
        onAction(event.payload);
      }
    }),
  getStartupRecovery: () =>
    invokeHostCommand<ReconciledTurn[]>("shell_startup_recovery"),
  requestAppExit: async () => {
    await invokeHostCommand("shell_request_exit");
  },
  cancelAppExit: async () => {
    await invokeHostCommand("shell_cancel_exit");
  },
  confirmAppExit: async () => {
    await invokeHostCommand("shell_confirm_exit");
  },
  syncUnsavedBuffers: async (files) => {
    await invokeHostCommand("shell_sync_unsaved_buffers", { files });
  },
  subscribeExitPrompt: (onPrompt) =>
    listen<unknown>(EXIT_PROMPT_EVENT, (event) => {
      if (isRuntimeExitSummary(event.payload)) {
        onPrompt(event.payload);
      }
    }),
  subscribeExitSettling: (onSettling) =>
    listen<unknown>(EXIT_SETTLING_EVENT, () => {
      onSettling();
    }),
};
