/**
 * Unit tests for multi-provider readiness projection across Codex, Claude Code, and Antigravity.
 * Verifies missing CLI, invalid path, prerequisite failures, auth states, selection, and onboarding gates.
 */
import { describe, expect, test } from "bun:test";
import {
  type CoreReadinessMap,
  deriveProviderReadiness,
  hasAnyWorkbenchReadyProvider,
  isInitialOnboardingProbing,
  normalizePathInput,
  resolveActiveProviderId,
  shouldShowFirstLaunchOnboarding,
} from "./providerReadiness";

const MISSING = deriveProviderReadiness({
  status: { status: "unavailable", reason: "在 PATH 中找不到 codex" },
  isFetching: false,
  configuredPath: null,
  probeError: null,
});

const CHECKING = deriveProviderReadiness({
  status: undefined,
  isFetching: true,
  configuredPath: null,
  probeError: null,
});

const UNAUTH = deriveProviderReadiness({
  status: {
    status: "available",
    version: "1.0.0",
    executablePath: "/usr/bin/cli",
    auth: { status: "unauthenticated", detail: null },
  },
  isFetching: false,
  configuredPath: null,
  probeError: null,
});

const UNKNOWN = deriveProviderReadiness({
  status: {
    status: "available",
    version: "1.5.9",
    executablePath: "/usr/bin/agy",
    auth: { status: "unknown", detail: null },
  },
  isFetching: false,
  configuredPath: null,
  probeError: null,
});

const READY = deriveProviderReadiness({
  status: {
    status: "available",
    version: "2.1.0",
    executablePath: "/usr/bin/claude",
    auth: {
      status: "authenticated",
      label: "Claude Max",
      account: "dev@example.com",
    },
  },
  isFetching: false,
  configuredPath: null,
  probeError: null,
});

describe("normalizePathInput", () => {
  test("trims whitespace and strips matching quotes", () => {
    expect(normalizePathInput("   ")).toBeNull();
    expect(normalizePathInput('  "C:\\Tools\\codex.exe"  ')).toBe(
      "C:\\Tools\\codex.exe",
    );
    expect(normalizePathInput("'/usr/local/bin/agy'")).toBe(
      "/usr/local/bin/agy",
    );
  });
});

describe("deriveProviderReadiness", () => {
  test("distinguishes missing CLI, invalid custom path, and prerequisite failures", () => {
    expect(MISSING.kind).toBe("cli-missing");
    expect(MISSING.cliAvailable).toBe(false);

    const invalid = deriveProviderReadiness({
      status: {
        status: "unavailable",
        reason: "找不到可执行的 claude：C:\\bad\\claude.exe",
      },
      isFetching: false,
      configuredPath: "C:\\bad\\claude.exe",
      probeError: null,
    });
    expect(invalid.kind).toBe("path-invalid");

    const nodeTooOld = deriveProviderReadiness({
      status: {
        status: "unavailable",
        reason: "Claude SDK 需要 Node.js 24 或更新的版本，当前为 v20.11.0",
      },
      isFetching: false,
      configuredPath: null,
      probeError: null,
    });
    expect(nodeTooOld.kind).toBe("cli-unavailable");
    expect(nodeTooOld.cliAvailable).toBe(false);
  });

  test("keeps launchable CLI separate from unauthenticated, unknown, and authenticated states", () => {
    expect(UNAUTH.kind).toBe("unauthenticated");
    expect(UNAUTH.cliAvailable).toBe(true);
    expect(UNAUTH.canEnterWorkbench).toBe(false);

    expect(UNKNOWN.kind).toBe("auth-unknown");
    expect(UNKNOWN.cliAvailable).toBe(true);
    expect(UNKNOWN.canEnterWorkbench).toBe(true);

    expect(READY.kind).toBe("ready");
    expect(READY.cliAvailable).toBe(true);
    expect(READY.canEnterWorkbench).toBe(true);
  });
});

describe("multi-provider onboarding and selection", () => {
  test("skips onboarding immediately if any core provider is already ready", () => {
    const map: CoreReadinessMap = {
      codex: CHECKING,
      claude: READY,
      antigravity: MISSING,
    };
    expect(
      isInitialOnboardingProbing({
        hydrated: true,
        onboardingDismissed: false,
        readinessMap: map,
      }),
    ).toBe(false);
    expect(
      shouldShowFirstLaunchOnboarding({
        hydrated: true,
        onboardingDismissed: false,
        readinessMap: map,
      }),
    ).toBe(false);
    expect(resolveActiveProviderId(null, map)).toBe("claude");
  });

  test("holds in initial probing gate while none are ready and one is checking", () => {
    const map: CoreReadinessMap = {
      codex: MISSING,
      claude: CHECKING,
      antigravity: MISSING,
    };
    expect(
      isInitialOnboardingProbing({
        hydrated: true,
        onboardingDismissed: false,
        readinessMap: map,
      }),
    ).toBe(true);
    expect(
      shouldShowFirstLaunchOnboarding({
        hydrated: true,
        onboardingDismissed: false,
        readinessMap: map,
      }),
    ).toBe(false);
  });

  test("allows entering workbench when Antigravity CLI is launchable with unknown auth", () => {
    const map: CoreReadinessMap = {
      codex: MISSING,
      claude: UNAUTH,
      antigravity: UNKNOWN,
    };
    expect(hasAnyWorkbenchReadyProvider(map)).toBe(true);
    expect(resolveActiveProviderId(null, map)).toBe("antigravity");
    expect(resolveActiveProviderId("claude", map)).toBe("claude");
    expect(
      shouldShowFirstLaunchOnboarding({
        hydrated: true,
        onboardingDismissed: false,
        readinessMap: map,
      }),
    ).toBe(true);
  });
});
