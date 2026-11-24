/**
 * Pure projection layer translating raw ProviderStatus probe responses into explicit UI states.
 * Supports multi-provider readiness across Codex, Claude Code, and Google Antigravity.
 */
import { normalizePathInput } from "@/agent/shell";
import type { ProviderAuthStatus, ProviderStatus } from "@/agent/types";
import {
  CORE_PROVIDER_IDS,
  type CoreProviderId,
  isCoreProviderId,
} from "./providerCatalog";

export { normalizePathInput };

export type ProviderReadinessKind =
  | "checking"
  | "cli-missing"
  | "path-invalid"
  | "cli-unavailable"
  | "unauthenticated"
  | "auth-unknown"
  | "ready";

export interface ProviderReadiness {
  kind: ProviderReadinessKind;
  cliAvailable: boolean;
  canEnterWorkbench: boolean;
  version: string | null;
  executablePath: string | null;
  auth: ProviderAuthStatus | null;
  errorReason: string | null;
}

export type CoreReadinessMap = Record<CoreProviderId, ProviderReadiness>;

export interface ReadinessBadgeSpec {
  labelKey: string;
  dotClass: string;
  pillClass: string;
}

const CHECKING_READINESS: ProviderReadiness = {
  kind: "checking",
  cliAvailable: false,
  canEnterWorkbench: false,
  version: null,
  executablePath: null,
  auth: null,
  errorReason: null,
};

// Classifies an Unavailable failure reason into missing CLI, invalid custom path, or runtime prerequisite error.
function classifyUnavailableKind(
  reason: string,
  hasCustomPath: boolean,
): "cli-missing" | "path-invalid" | "cli-unavailable" {
  if (reason.includes("找不到可执行的")) return "path-invalid";
  if (reason.includes("在 PATH 中找不到")) return "cli-missing";
  if (hasCustomPath && reason.includes("无法启动")) return "path-invalid";
  return "cli-unavailable";
}

// Classifies a provider probe snapshot into an explicit, UI-ready state model.
export function deriveProviderReadiness(input: {
  status: ProviderStatus | undefined;
  isFetching: boolean;
  configuredPath: string | null;
  probeError: string | null;
}): ProviderReadiness {
  const { status, isFetching, configuredPath, probeError } = input;
  const hasCustomPath = Boolean(configuredPath?.trim());

  if ((isFetching && !status) || (!status && !probeError)) {
    return CHECKING_READINESS;
  }

  if (probeError) {
    return {
      ...CHECKING_READINESS,
      kind: classifyUnavailableKind(probeError, hasCustomPath),
      errorReason: probeError,
    };
  }

  if (!status || status.status === "unavailable") {
    const reason = status?.reason ?? "";
    return {
      ...CHECKING_READINESS,
      kind: classifyUnavailableKind(reason, hasCustomPath),
      errorReason: reason || null,
    };
  }

  const kind: ProviderReadinessKind =
    status.auth.status === "authenticated"
      ? "ready"
      : status.auth.status === "unauthenticated"
        ? "unauthenticated"
        : "auth-unknown";

  return {
    kind,
    cliAvailable: true,
    canEnterWorkbench: kind !== "unauthenticated",
    version: status.version,
    executablePath: status.executablePath,
    auth: status.auth,
    errorReason: null,
  };
}

// Maps ProviderReadiness kind to a semantic dot, pill surface, and localized status key.
export function readinessBadgeSpec(
  kind: ProviderReadinessKind,
): ReadinessBadgeSpec {
  switch (kind) {
    case "ready":
      return {
        labelKey: "provider.statusReady",
        dotClass: "bg-success",
        pillClass: "bg-success-surface text-success-surface-foreground",
      };
    case "unauthenticated":
      return {
        labelKey: "provider.statusUnauthenticated",
        dotClass: "bg-warning",
        pillClass: "bg-warning-surface text-warning-surface-foreground",
      };
    case "auth-unknown":
      return {
        labelKey: "provider.statusAuthUnknown",
        dotClass: "bg-warning",
        pillClass: "bg-warning-surface text-warning-surface-foreground",
      };
    case "path-invalid":
      return {
        labelKey: "provider.statusPathInvalid",
        dotClass: "bg-destructive",
        pillClass: "bg-destructive-surface text-destructive-surface-foreground",
      };
    case "cli-missing":
      return {
        labelKey: "provider.statusCliMissing",
        dotClass: "bg-destructive",
        pillClass: "bg-destructive-surface text-destructive-surface-foreground",
      };
    case "cli-unavailable":
      return {
        labelKey: "provider.statusUnavailable",
        dotClass: "bg-destructive",
        pillClass: "bg-destructive-surface text-destructive-surface-foreground",
      };
    case "checking":
      return {
        labelKey: "provider.statusChecking",
        dotClass: "bg-muted-foreground",
        pillClass: "bg-surface text-muted-foreground",
      };
  }
}

// Returns whether at least one core provider is launchable enough to enter the workbench.
export function hasAnyWorkbenchReadyProvider(
  readinessMap: CoreReadinessMap,
): boolean {
  return CORE_PROVIDER_IDS.some((id) => readinessMap[id].canEnterWorkbench);
}

// Picks the active provider for the composer: explicit user choice first, then first ready provider.
export function resolveActiveProviderId(
  preferred: string | null,
  readinessMap: CoreReadinessMap,
): CoreProviderId {
  if (isCoreProviderId(preferred)) {
    return preferred;
  }
  const authenticated = CORE_PROVIDER_IDS.find(
    (id) => readinessMap[id].kind === "ready",
  );
  if (authenticated) return authenticated;
  const usable = CORE_PROVIDER_IDS.find(
    (id) => readinessMap[id].canEnterWorkbench,
  );
  return usable ?? "codex";
}

// Reports whether first-launch startup is still waiting on initial probes before routing to Home or Onboarding.
export function isInitialOnboardingProbing(input: {
  hydrated: boolean;
  onboardingDismissed: boolean;
  readinessMap: CoreReadinessMap;
}): boolean {
  if (input.onboardingDismissed) return false;
  if (!input.hydrated) return true;
  const entries = CORE_PROVIDER_IDS.map((id) => input.readinessMap[id]);
  if (entries.some((entry) => entry.kind === "ready")) return false;
  return entries.some((entry) => entry.kind === "checking");
}

// Determines whether the first-launch onboarding stage should replace the home canvas.
export function shouldShowFirstLaunchOnboarding(input: {
  hydrated: boolean;
  onboardingDismissed: boolean;
  readinessMap: CoreReadinessMap;
}): boolean {
  if (!input.hydrated || input.onboardingDismissed) {
    return false;
  }
  const entries = CORE_PROVIDER_IDS.map((id) => input.readinessMap[id]);
  if (entries.some((entry) => entry.kind === "ready")) {
    return false;
  }
  if (entries.some((entry) => entry.kind === "checking")) {
    return false;
  }
  return true;
}
