/**
 * Desktop IPC facade for Google Antigravity in-app OAuth login, cancellation, logout,
 * and explicit per-model catalog refresh (`antigravity_auth.rs`).
 * Mirrors `apps/desktop/src-tauri/src/antigravity_auth.rs` event and command contracts.
 */
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ProviderAuthStatus, ProviderCatalogSnapshot } from "./types";

/** Tauri event channel emitted by `antigravity_auth.rs` during in-app OAuth login. */
export const ANTIGRAVITY_AUTH_EVENT = "doot://antigravity-auth-event";

interface PreviewAntigravityAuthHandlers {
  startLogin?: (instanceId: string) => Promise<AntigravityLoginStartResult>;
  cancelLogin?: (instanceId: string) => Promise<boolean>;
  logout?: (instanceId: string) => Promise<ProviderAuthStatus>;
  refreshModels?: (params: {
    instanceId: string;
    workspacePath: string;
  }) => Promise<ProviderCatalogSnapshot>;
}

const previewAuthListeners = new Set<(event: AntigravityAuthEvent) => void>();
let previewAuthHandlers: PreviewAntigravityAuthHandlers | null = null;

// Registers optional non-Tauri test interceptors for Antigravity auth and model-refresh commands.
export function setPreviewAntigravityAuthHandlers(
  handlers: PreviewAntigravityAuthHandlers | null,
): void {
  if (isTauri()) return;
  previewAuthHandlers = handlers;
}

// Emits a synthetic Antigravity auth event to registered non-Tauri preview listeners in tests.
export function emitPreviewAntigravityAuthEvent(
  event: AntigravityAuthEvent,
): void {
  if (isTauri()) return;
  for (const listener of previewAuthListeners) {
    listener(event);
  }
}

/** Immediate result returned when an Antigravity OAuth login flow starts. */
export interface AntigravityLoginStartResult {
  instanceId: string;
  started: boolean;
}

/** Tagged lifecycle event emitted over `doot://antigravity-auth-event`. */
export type AntigravityAuthEvent =
  | { type: "started"; instanceId: string }
  | { type: "authUrl"; instanceId: string; url: string }
  | { type: "hint"; instanceId: string; code: string; message: string }
  | { type: "completed"; instanceId: string; auth: ProviderAuthStatus }
  | { type: "cancelled"; instanceId: string }
  | { type: "failed"; instanceId: string; reason: string };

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

// Starts an in-app Google OAuth login flow for one configured Antigravity instance.
export function startAntigravityLogin(
  instanceId: string,
): Promise<AntigravityLoginStartResult> {
  if (!isTauri()) {
    if (previewAuthHandlers?.startLogin) {
      return previewAuthHandlers.startLogin(instanceId);
    }
    return Promise.resolve({ instanceId, started: false });
  }
  return invoke<AntigravityLoginStartResult>("antigravity_start_login", {
    instanceId,
  });
}

// Cancels an active in-app Antigravity OAuth login flow and terminates its child process tree.
export function cancelAntigravityLogin(instanceId: string): Promise<boolean> {
  if (!isTauri()) {
    if (previewAuthHandlers?.cancelLogin) {
      return previewAuthHandlers.cancelLogin(instanceId);
    }
    return Promise.resolve(false);
  }
  return invoke<boolean>("antigravity_cancel_login", { instanceId });
}

// Logs out an Antigravity instance, removing its isolated OAuth credentials and invalidating caches.
export function logoutAntigravity(
  instanceId: string,
): Promise<ProviderAuthStatus> {
  if (!isTauri()) {
    if (previewAuthHandlers?.logout) {
      return previewAuthHandlers.logout(instanceId);
    }
    return Promise.resolve({ status: "unauthenticated", detail: null });
  }
  return invoke<ProviderAuthStatus>("antigravity_logout", { instanceId });
}

// Forces a fresh per-model thought-level catalog probe for one Antigravity instance + workspace.
export function refreshAntigravityModels(params: {
  instanceId: string;
  workspacePath: string;
}): Promise<ProviderCatalogSnapshot> {
  if (!isTauri()) {
    if (previewAuthHandlers?.refreshModels) {
      return previewAuthHandlers.refreshModels(params);
    }
    return Promise.resolve({
      models: [],
      slashCommands: [],
      fetchedAt: null,
      stale: false,
      error: null,
    });
  }
  return invoke<ProviderCatalogSnapshot>("antigravity_refresh_models", {
    instanceId: params.instanceId,
    workspacePath: params.workspacePath,
  });
}

// Subscribes to live Antigravity OAuth login URL, hint, completion, cancel, and error events.
export function subscribeAntigravityAuthEvents(
  onEvent: (event: AntigravityAuthEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauri()) {
    previewAuthListeners.add(onEvent);
    return Promise.resolve(() => {
      previewAuthListeners.delete(onEvent);
    });
  }
  return listen<unknown>(ANTIGRAVITY_AUTH_EVENT, (event) => {
    if (isAntigravityAuthEvent(event.payload)) {
      onEvent(event.payload);
    }
  });
}
