/**
 * Unit tests for the frontend terminal transport seam, preview terminal simulator bounds,
 * and v4 `terminalShell` settings/shell-info precedence.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  MAX_ACTIVE_TERMINALS_GLOBAL,
  MAX_TERMINALS_PER_WORKSPACE,
  TERMINAL_MAX_WRITE_BYTES,
  type TerminalStreamEvent,
} from "@doot/contracts";
import {
  attachTerminal,
  clearTerminal,
  closeTerminal,
  createTerminal,
  listTerminals,
  registerWorkspace,
  resizeTerminal,
  restartTerminal,
  stopTerminal,
  writeTerminal,
} from "./client";
import { hasCommandFailureCode } from "./errors";
import {
  emitPreviewTerminalExit,
  emitPreviewTerminalOutput,
  emitPreviewTerminalResync,
  resetPreviewRuntimeData,
  resetPreviewSettings,
  resetPreviewTerminalState,
  seedPreviewTerminalShellInfo,
} from "./preview";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
  getDesktopSettings,
  getTerminalShellInfo,
  updateDesktopSettings,
} from "./shell";

afterEach(() => {
  resetPreviewTerminalState();
  resetPreviewRuntimeData();
  resetPreviewSettings();
});

describe("frontend terminal transport facade and preview adapter", () => {
  test("supports full lifecycle: create, attach snapshot+deltas, write, resize, stop, restart, clear, close", async () => {
    const ws = await registerWorkspace("/work/doot");
    const session = await createTerminal({
      workspaceId: ws.id,
      cwd: null,
      shell: null,
      label: null,
      cols: 100,
      rows: 30,
    });
    expect(session.status).toBe("running");
    expect(session.label).toBe("doot");
    expect(session.cols).toBe(100);
    expect(session.rows).toBe(30);

    const events: TerminalStreamEvent[] = [];
    const handle = await attachTerminal(session.terminalId, (event) => {
      events.push(event);
    });
    expect(events[0]?.type).toBe("snapshot");

    await writeTerminal({
      terminalId: session.terminalId,
      data: "echo 你好\n",
    });
    emitPreviewTerminalOutput(session.terminalId, "你好\r\n");
    expect(
      events.some((e) => e.type === "output" && e.data === "你好\r\n"),
    ).toBe(true);

    const resized = await resizeTerminal({
      terminalId: session.terminalId,
      cols: 120,
      rows: 40,
    });
    expect(resized.cols).toBe(120);
    expect(resized.rows).toBe(40);

    emitPreviewTerminalResync(session.terminalId, 300_000);
    expect(events.some((e) => e.type === "resyncRequired")).toBe(true);

    emitPreviewTerminalExit(session.terminalId, 42);
    const listedAfterExit = await listTerminals(ws.id);
    expect(listedAfterExit[0]?.status).toBe("exited");
    expect(listedAfterExit[0]?.exitCode).toBe(42);

    const restarted = await restartTerminal(session.terminalId);
    expect(restarted.status).toBe("running");
    expect(restarted.exitCode).toBeNull();

    await clearTerminal(session.terminalId);
    expect(events.some((e) => e.type === "cleared")).toBe(true);

    const stopped = await stopTerminal(session.terminalId);
    expect(stopped.status).toBe("exited");

    await handle.detach();
    await closeTerminal(session.terminalId);
    expect(await listTerminals(ws.id)).toHaveLength(0);
  });

  test("enforces 4-per-workspace, 8-global-active, and 64 KiB write bounds", async () => {
    const ws1 = await registerWorkspace("/work/one");
    const ws2 = await registerWorkspace("/work/two");
    const ws3 = await registerWorkspace("/work/three");

    for (let i = 0; i < MAX_TERMINALS_PER_WORKSPACE; i += 1) {
      await createTerminal({
        workspaceId: ws1.id,
        cwd: null,
        shell: null,
        label: null,
        cols: null,
        rows: null,
      });
    }
    let wsLimitErr: unknown;
    try {
      await createTerminal({
        workspaceId: ws1.id,
        cwd: null,
        shell: null,
        label: null,
        cols: null,
        rows: null,
      });
    } catch (error) {
      wsLimitErr = error;
    }
    expect(
      hasCommandFailureCode(wsLimitErr, "terminal_workspace_limit_reached"),
    ).toBe(true);

    for (let i = 0; i < MAX_TERMINALS_PER_WORKSPACE; i += 1) {
      await createTerminal({
        workspaceId: ws2.id,
        cwd: null,
        shell: null,
        label: null,
        cols: null,
        rows: null,
      });
    }
    expect(await listTerminals()).toHaveLength(MAX_ACTIVE_TERMINALS_GLOBAL);
    let globalLimitErr: unknown;
    try {
      await createTerminal({
        workspaceId: ws3.id,
        cwd: null,
        shell: null,
        label: null,
        cols: null,
        rows: null,
      });
    } catch (error) {
      globalLimitErr = error;
    }
    expect(
      hasCommandFailureCode(globalLimitErr, "terminal_global_limit_reached"),
    ).toBe(true);

    const first = (await listTerminals(ws1.id))[0];
    if (!first) {
      throw new Error("expected first terminal in workspace 1");
    }
    let writeLimitErr: unknown;
    try {
      await writeTerminal({
        terminalId: first.terminalId,
        data: "a".repeat(TERMINAL_MAX_WRITE_BYTES + 1),
      });
    } catch (error) {
      writeLimitErr = error;
    }
    expect(
      hasCommandFailureCode(writeLimitErr, "terminal_write_too_large"),
    ).toBe(true);
  });

  test("persists terminalShell setting and reflects env override > settings > auto-detect precedence", async () => {
    seedPreviewTerminalShellInfo({ autoDetectedShell: "/bin/zsh" });
    expect((await getDesktopSettings()).terminalShell).toBeNull();
    expect((await getTerminalShellInfo()).source).toBe("autoDetected");
    expect((await getTerminalShellInfo()).effectiveShell).toBe("/bin/zsh");

    const updated = await updateDesktopSettings({
      terminalShell: '  "/usr/local/bin/bash"  ',
    });
    expect(updated.terminalShell).toBe("/usr/local/bin/bash");
    expect((await getTerminalShellInfo()).source).toBe("settings");
    expect((await getTerminalShellInfo()).effectiveShell).toBe(
      "/usr/local/bin/bash",
    );

    seedPreviewTerminalShellInfo({ envOverride: "/opt/custom/fish" });
    const envInfo = await getTerminalShellInfo();
    expect(envInfo.source).toBe("envOverride");
    expect(envInfo.effectiveShell).toBe("/opt/custom/fish");
    expect(envInfo.envOverride).toBe("/opt/custom/fish");

    const cleared = applySettingsPatch(updated, { terminalShell: null });
    expect(cleared.terminalShell).toBeNull();
    expect(DEFAULT_DESKTOP_SETTINGS.terminalShell).toBeNull();
  });
});
