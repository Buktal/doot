/**
 * Built-in provider one-click install and in-place upgrade contracts, event guards, and facade.
 * Mirrors the single Rust source of truth in `apps/desktop/src-tauri/src/installer/types.rs`.
 */
import { isTauri } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { previewShellAdapter } from "./preview";
import { tauriShellAdapter } from "./tauri/shellAdapter";
import type { ShellTransport } from "./transport";
import type { ProviderStatus } from "./types";

/** Event channel emitted by the desktop host for throttled install/upgrade progress updates. */
export const PROVIDER_INSTALL_PROGRESS_EVENT =
  "doot://provider-install-progress";

export type BuiltinInstallerDriver =
  | "claude"
  | "codex"
  | "antigravity"
  | "opencode"
  | "pi";

export type InstallAction = "install" | "upgrade";

export type InstallStage =
  | "queued"
  | "running"
  | "output"
  | "succeeded"
  | "failed"
  | "cancelled";

export type InstallSourceKind =
  | "not_installed"
  | "cli_self_update"
  | "npm_global"
  | "pnpm_global"
  | "bun_global"
  | "homebrew_formula"
  | "homebrew_cask"
  | "manual_external";

export type RecommendedInstallAction = "install" | "upgrade" | "manual_only";

export interface ManualUpdateGuidance {
  manager: string;
  command: string;
  reason: string;
}

export interface InstallPlan {
  driver: string;
  instanceId: string | null;
  installed: boolean;
  binaryPath: string | null;
  resolvedPath: string | null;
  source: InstallSourceKind;
  recommendedAction: RecommendedInstallAction;
  installChannelLabel: string;
  manualGuidance: ManualUpdateGuidance | null;
}

export interface InstallTaskHandle {
  taskId: string;
  driver: string;
  instanceId: string | null;
  action: InstallAction;
  stage: InstallStage;
  queuePosition: number;
}

export interface InstallTaskSummary {
  taskId: string;
  driver: string;
  instanceId: string | null;
  action: InstallAction;
  stage: InstallStage;
  lastMessage: string | null;
  error: string | null;
  manualFallback: ManualUpdateGuidance | null;
  startedAtMs: number;
  updatedAtMs: number;
}

export interface InstallerSnapshot {
  active: InstallTaskSummary | null;
  queued: InstallTaskSummary[];
  recent: InstallTaskSummary | null;
  logLines: string[];
  logTruncated: boolean;
}

export interface ProviderInstallProgressEvent {
  taskId: string;
  driver: string;
  instanceId: string | null;
  action: InstallAction;
  stage: InstallStage;
  message: string | null;
  error: string | null;
  manualFallback: ManualUpdateGuidance | null;
  refreshedStatus: ProviderStatus | null;
  timestampMs: number;
}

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
  return isTauri() ? tauriShellAdapter : previewShellAdapter;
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
