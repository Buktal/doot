/**
 * Tauri desktop shell adapter implementing `ShellTransport`.
 * Encapsulates all `@tauri-apps/api` shell, dialog, window, menu, and exit-lifecycle calls.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ANTIGRAVITY_AUTH_EVENT,
  type AntigravityLoginStartResult,
  isAntigravityAuthEvent,
} from "../antigravityAuth";
import {
  type InstallerSnapshot,
  type InstallPlan,
  type InstallTaskHandle,
  isProviderInstallProgressEvent,
  PROVIDER_INSTALL_PROGRESS_EVENT,
} from "../installer";
import type { DesktopSettings, HostInfo, MenuAction } from "../shell";
import {
  isDesktopUpdateState,
  isProviderAuthChangedEvent,
  isRuntimeExitSummary,
  PROVIDER_AUTH_CHANGED_EVENT,
  UPDATER_STATE_EVENT,
} from "../shell";
import type { ShellTransport } from "../transport";
import type {
  DesktopUpdateInstallOutcome,
  DesktopUpdateState,
  DiagnosticBundleExportResult,
  DiagnosticBundlePreview,
  ProviderAuthStatus,
  ProviderCatalogSnapshot,
  ProviderInstanceConfig,
  ReconciledTurn,
  TerminalShellInfo,
} from "../types";

const MENU_ACTION_EVENT = "doot://menu-action";
const EXIT_PROMPT_EVENT = "doot://exit-requested";
const EXIT_SETTLING_EVENT = "doot://exit-settling";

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
  getDesktopSettings: () => invoke<DesktopSettings>("shell_get_settings"),
  updateDesktopSettings: (patch) =>
    invoke<DesktopSettings>("shell_update_settings", { patch }),
  getTerminalShellInfo: () =>
    invoke<TerminalShellInfo>("shell_get_terminal_shell_info"),
  pickTerminalShell: () => invoke<string | null>("shell_pick_terminal_shell"),
  listProviderInstances: () =>
    invoke<ProviderInstanceConfig[]>("shell_list_provider_instances"),
  createProviderInstance: (input) =>
    invoke<ProviderInstanceConfig>("shell_create_provider_instance", { input }),
  updateProviderInstance: (input) =>
    invoke<ProviderInstanceConfig>("shell_update_provider_instance", { input }),
  deleteProviderInstance: async (instanceId) => {
    await invoke("shell_delete_provider_instance", { instanceId });
  },
  setDefaultProviderInstance: (instanceId) =>
    invoke<DesktopSettings>("shell_set_default_provider_instance", {
      instanceId,
    }),
  startAntigravityLogin: (instanceId) =>
    invoke<AntigravityLoginStartResult>("antigravity_start_login", {
      instanceId,
    }),
  cancelAntigravityLogin: (instanceId) =>
    invoke<boolean>("antigravity_cancel_login", { instanceId }),
  logoutAntigravity: (instanceId) =>
    invoke<ProviderAuthStatus>("antigravity_logout", { instanceId }),
  refreshAntigravityModels: (params) =>
    invoke<ProviderCatalogSnapshot>("antigravity_refresh_models", {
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
    invoke<InstallPlan>("inspect_provider_install_plan", {
      driver: params.driver,
      instanceId: params.instanceId ?? null,
    }),
  startProviderInstall: (params) =>
    invoke<InstallTaskHandle>("start_provider_install", {
      driver: params.driver,
      instanceId: params.instanceId ?? null,
    }),
  startProviderUpgrade: (params) =>
    invoke<InstallTaskHandle>("start_provider_upgrade", {
      driver: params.driver,
      instanceId: params.instanceId ?? null,
    }),
  cancelProviderInstall: (taskId) =>
    invoke<boolean>("cancel_provider_install", { taskId }),
  getProviderInstallStatus: () =>
    invoke<InstallerSnapshot>("get_provider_install_status"),
  subscribeProviderInstallProgress: (onEvent) =>
    listen<unknown>(PROVIDER_INSTALL_PROGRESS_EVENT, (event) => {
      if (isProviderInstallProgressEvent(event.payload)) {
        onEvent(event.payload);
      }
    }),
  pickProviderExecutable: () =>
    invoke<string | null>("shell_pick_provider_executable"),
  pickWorkspaceDirectory: () =>
    invoke<string | null>("shell_pick_workspace_directory"),
  pickAttachments: () => invoke<string[]>("shell_pick_attachments"),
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
    await invoke("shell_open_provider_docs", { providerId });
  },
  openExternalUrl: async (url) => {
    await invoke("shell_open_external_url", { url });
  },
  openWorkspacePath: async (params) => {
    await invoke("shell_open_workspace_path", {
      workspaceId: params.workspaceId,
      relativePath: params.relativePath,
    });
  },
  revealWorkspacePath: async (params) => {
    await invoke("shell_reveal_workspace_path", {
      workspaceId: params.workspaceId,
      relativePath: params.relativePath,
    });
  },
  getHostInfo: () => invoke<HostInfo>("shell_host_info"),
  openLocalLogDir: async () => {
    await invoke("shell_open_log_dir");
  },
  previewDiagnosticBundle: () =>
    invoke<DiagnosticBundlePreview>("shell_preview_diagnostic_bundle"),
  exportDiagnosticBundle: () =>
    invoke<DiagnosticBundleExportResult>("shell_export_diagnostic_bundle"),
  getUpdateState: () => invoke<DesktopUpdateState>("shell_get_update_state"),
  checkForUpdates: () => invoke<DesktopUpdateState>("shell_check_for_updates"),
  downloadUpdate: () => invoke<DesktopUpdateState>("shell_download_update"),
  installUpdateAndRestart: (options) =>
    invoke<DesktopUpdateInstallOutcome>("shell_install_update_and_restart", {
      confirmed: options?.confirmed ?? false,
    }),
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
  getStartupRecovery: () => invoke<ReconciledTurn[]>("shell_startup_recovery"),
  requestAppExit: async () => {
    await invoke("shell_request_exit");
  },
  cancelAppExit: async () => {
    await invoke("shell_cancel_exit");
  },
  confirmAppExit: async () => {
    await invoke("shell_confirm_exit");
  },
  syncUnsavedBuffers: async (files) => {
    await invoke("shell_sync_unsaved_buffers", { files });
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
