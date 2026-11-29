/**
 * Behavior tests for the frontend installer facade, runtime progress event validation,
 * and browser-preview adapter contract.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import type { ProviderInstallProgressEvent } from "@doot/contracts";
import {
  getProviderInstallStatus,
  inspectProviderInstallPlan,
  isProviderInstallProgressEvent,
  isTerminalInstallStage,
  startProviderInstall,
  subscribeProviderInstallProgress,
} from "./installer";
import {
  emitPreviewInstallProgressEvent,
  resetPreviewInstallerState,
  setPreviewInstallPlanHandler,
} from "./preview";

describe("provider installer facade", () => {
  beforeEach(() => {
    resetPreviewInstallerState();
  });

  test("validates well-formed progress events and rejects malformed payloads", () => {
    const valid: ProviderInstallProgressEvent = {
      taskId: "task-1",
      driver: "claude",
      instanceId: "claude",
      action: "upgrade",
      stage: "failed",
      message: "Managed by Nix",
      error: "Managed by Nix",
      manualFallback: {
        manager: "Nix",
        command: "nix profile upgrade 'claude'",
        reason: "Managed by Nix",
      },
      refreshedStatus: null,
      timestampMs: 1700000000000,
    };

    expect(isProviderInstallProgressEvent(valid)).toBe(true);
    expect(isProviderInstallProgressEvent(null)).toBe(false);
    expect(isProviderInstallProgressEvent({ ...valid, stage: "unknown" })).toBe(
      false,
    );
    expect(
      isProviderInstallProgressEvent({
        ...valid,
        manualFallback: { manager: "Nix" },
      }),
    ).toBe(false);

    expect(isTerminalInstallStage("queued")).toBe(false);
    expect(isTerminalInstallStage("running")).toBe(false);
    expect(isTerminalInstallStage("output")).toBe(false);
    expect(isTerminalInstallStage("succeeded")).toBe(true);
    expect(isTerminalInstallStage("failed")).toBe(true);
    expect(isTerminalInstallStage("cancelled")).toBe(true);
  });

  test("supports install plan inspection, subscription, and preview fallback cleanly", async () => {
    setPreviewInstallPlanHandler(async (params) => ({
      driver: params.driver,
      instanceId: params.instanceId ?? null,
      installed: true,
      binaryPath: "/nix/store/demo/bin/claude",
      resolvedPath: "/nix/store/demo/bin/claude",
      source: "manual_external",
      recommendedAction: "manual_only",
      installChannelLabel: "Official Shell Installer",
      manualGuidance: {
        manager: "Nix",
        command: "nix profile upgrade 'claude'",
        reason: "Read-only Nix store",
      },
    }));

    const plan = await inspectProviderInstallPlan({
      driver: "claude",
      instanceId: "claude",
    });
    expect(plan.recommendedAction).toBe("manual_only");
    expect(plan.manualGuidance?.manager).toBe("Nix");

    const received: ProviderInstallProgressEvent[] = [];
    const unlisten = await subscribeProviderInstallProgress((ev) => {
      received.push(ev);
    });

    emitPreviewInstallProgressEvent({
      taskId: "t-42",
      driver: "pi",
      instanceId: "pi",
      action: "install",
      stage: "output",
      message: "added 1 package",
      error: null,
      manualFallback: null,
      refreshedStatus: null,
      timestampMs: Date.now(),
    });
    expect(received).toHaveLength(1);
    expect(received[0]?.message).toBe("added 1 package");

    await startProviderInstall({ driver: "pi", instanceId: "pi" });
    const snapshot = await getProviderInstallStatus();
    expect(snapshot.recent?.driver).toBe("pi");

    unlisten();
  });
});
