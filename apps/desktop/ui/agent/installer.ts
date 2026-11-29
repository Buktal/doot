/**
 * Built-in provider one-click install and in-place upgrade event guards and facade.
 * Consumes single-source contracts from `@doot/contracts` generated from Rust.
 */
import type {
  BuiltinInstallerDriver,
  InstallAction,
  InstallerSnapshot,
  InstallPlan,
  InstallStage,
  InstallTaskHandle,
  ManualUpdateGuidance,
  ProviderInstallProgressEvent,
} from "@doot/contracts";
import { isTauri } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { previewShellAdapter } from "./preview";
import { tauriShellAdapter } from "./tauri/shellAdapter";
import { getShellTransportOverride, type ShellTransport } from "./transport";

// Validates an InstallAction literal received across the Tauri event seam.
function isInstallAction(value: unknown): value is InstallAction {
  return value === "install" || value === "upgrade";
}

// Validates an InstallStage literal received across the Tauri event seam.
function isInstallStage(value: unknown): value is InstallStage {
  return (
    value === "queued" ||
    value === "running" ||
    value === "output" ||
    value === "succeeded" ||
    value === "failed" ||
    value === "cancelled"
  );
}

// Validates a ManualUpdateGuidance payload received from the desktop host.
export function isManualUpdateGuidance(
  value: unknown,
): value is ManualUpdateGuidance {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.manager === "string" &&
    typeof item.command === "string" &&
    typeof item.reason === "string"
  );
}

// Validates an incoming `doot://provider-install-progress` event payload before dispatching to UI state.
export function isProviderInstallProgressEvent(
  value: unknown,
): value is ProviderInstallProgressEvent {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.taskId === "string" &&
    typeof item.driver === "string" &&
    (item.instanceId === null || typeof item.instanceId === "string") &&
    isInstallAction(item.action) &&
    isInstallStage(item.stage) &&
    (item.message === null || typeof item.message === "string") &&
    (item.error === null || typeof item.error === "string") &&
    (item.manualFallback === null ||
      isManualUpdateGuidance(item.manualFallback)) &&
    typeof item.timestampMs === "number"
  );
}

// Returns whether an InstallStage represents a completed, failed, or cancelled terminal task state.
export function isTerminalInstallStage(stage: InstallStage): boolean {
  return stage === "succeeded" || stage === "failed" || stage === "cancelled";
}

// Resolves the active ShellTransport for installer commands and event subscriptions.
function resolveInstallerTransport(): ShellTransport {
  return (
    getShellTransportOverride() ??
    (isTauri() ? tauriShellAdapter : previewShellAdapter)
  );
}

// Inspects local CLI detection, detected source, and recommended action for a built-in provider.
export function inspectProviderInstallPlan(params: {
  driver: BuiltinInstallerDriver | string;
  instanceId?: string | null;
}): Promise<InstallPlan> {
  return resolveInstallerTransport().inspectProviderInstallPlan(params);
}

// Enqueues an official one-click install task on the global serial host queue.
export function startProviderInstall(params: {
  driver: BuiltinInstallerDriver | string;
  instanceId?: string | null;
}): Promise<InstallTaskHandle> {
  return resolveInstallerTransport().startProviderInstall(params);
}

// Enqueues a high-confidence in-place upgrade task on the global serial host queue.
export function startProviderUpgrade(params: {
  driver: BuiltinInstallerDriver | string;
  instanceId?: string | null;
}): Promise<InstallTaskHandle> {
  return resolveInstallerTransport().startProviderUpgrade(params);
}

// Cancels a queued or active installer task by ID, terminating its process tree when active.
export function cancelProviderInstall(taskId: string): Promise<boolean> {
  return resolveInstallerTransport().cancelProviderInstall(taskId);
}

// Reads the current global installer queue snapshot and bounded 64 KiB log tail.
export function getProviderInstallStatus(): Promise<InstallerSnapshot> {
  return resolveInstallerTransport().getProviderInstallStatus();
}

// Subscribes to throttled `doot://provider-install-progress` events from the desktop host.
export function subscribeProviderInstallProgress(
  onEvent: (event: ProviderInstallProgressEvent) => void,
): Promise<UnlistenFn> {
  return resolveInstallerTransport().subscribeProviderInstallProgress(onEvent);
}
