/**
 * Desktop IPC facade for Google Antigravity in-app OAuth login, cancellation, logout,
 * and explicit per-model catalog refresh.
 * Consumes single-source contracts from `@doot/contracts` and delegates through `ShellTransport`.
 */
import type {
  AntigravityAuthEvent,
  AntigravityLoginStartResult,
  ProviderAuthStatus,
  ProviderCatalogSnapshot,
} from "@doot/contracts";
import { isTauri } from "@tauri-apps/api/core";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { previewShellAdapter } from "./preview";
import { tauriShellAdapter } from "./tauri/shellAdapter";
import { getShellTransportOverride, type ShellTransport } from "./transport";

// Validates a ProviderAuthStatus payload embedded inside a completed auth event.
function isProviderAuthStatus(value: unknown): value is ProviderAuthStatus {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (record.status === "authenticated") {
    return (
      (record.label === null || typeof record.label === "string") &&
      (record.account === null || typeof record.account === "string")
    );
  }
  if (record.status === "unauthenticated" || record.status === "unknown") {
    return record.detail === null || typeof record.detail === "string";
  }
  return false;
}

// Runtime type guard validating incoming `doot://antigravity-auth-event` payloads.
export function isAntigravityAuthEvent(
  value: unknown,
): value is AntigravityAuthEvent {
  if (!value || typeof value !== "object") return false;
  const payload = value as Record<string, unknown>;
  if (typeof payload.instanceId !== "string") return false;
  switch (payload.type) {
    case "started":
    case "cancelled":
      return true;
    case "authUrl":
      return typeof payload.url === "string";
    case "hint":
      return (
        typeof payload.code === "string" && typeof payload.message === "string"
      );
    case "completed":
      return isProviderAuthStatus(payload.auth);
    case "failed":
      return typeof payload.reason === "string";
    default:
      return false;
  }
}

// Resolves the active ShellTransport for Antigravity auth commands and event subscriptions.
function resolveAuthTransport(): ShellTransport {
  return (
    getShellTransportOverride() ??
    (isTauri() ? tauriShellAdapter : previewShellAdapter)
  );
}

// Starts an in-app Google OAuth login flow for one configured Antigravity instance.
export function startAntigravityLogin(
  instanceId: string,
): Promise<AntigravityLoginStartResult> {
  return resolveAuthTransport().startAntigravityLogin(instanceId);
}

// Cancels an active in-app Antigravity OAuth login flow and terminates its child process tree.
export function cancelAntigravityLogin(instanceId: string): Promise<boolean> {
  return resolveAuthTransport().cancelAntigravityLogin(instanceId);
}

// Logs out an Antigravity instance, removing its isolated OAuth credentials and invalidating caches.
export function logoutAntigravity(
  instanceId: string,
): Promise<ProviderAuthStatus> {
  return resolveAuthTransport().logoutAntigravity(instanceId);
}

// Forces a fresh per-model thought-level catalog probe for one Antigravity instance + workspace.
export function refreshAntigravityModels(params: {
  instanceId: string;
  workspacePath: string;
}): Promise<ProviderCatalogSnapshot> {
  return resolveAuthTransport().refreshAntigravityModels(params);
}

// Subscribes to live Antigravity OAuth login URL, hint, completion, cancel, and error events.
export function subscribeAntigravityAuthEvents(
  onEvent: (event: AntigravityAuthEvent) => void,
): Promise<UnlistenFn> {
  return resolveAuthTransport().subscribeAntigravityAuthEvents(onEvent);
}
