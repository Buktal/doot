/**
 * Verifies per-workspace terminal tab lifecycle, cold-launch lazy creation, empty-workspace guard,
 * stable tab numbering & smallest-number reuse, workspace isolation, collapse keepalive vs close
 * termination, concurrency-cap inline notices, and drawer height persistence.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type CreateTerminalInput,
  MAX_ACTIVE_TERMINALS_GLOBAL,
  MAX_TERMINALS_PER_WORKSPACE,
  type TerminalSessionInfo,
} from "@doot/contracts";
import {
  TERMINAL_GLOBAL_LIMIT_ERROR_CODE,
  TERMINAL_NOT_FOUND_ERROR_CODE,
  TERMINAL_WORKSPACE_LIMIT_ERROR_CODE,
  TERMINAL_WRITE_TOO_LARGE_ERROR_CODE,
} from "@/agent/client";
import {
  allocateNextTabLabel,
  clampTerminalDrawerSize,
  classifyTerminalError,
  createTerminalStore,
  DEFAULT_TERMINAL_DRAWER_SIZE,
  formatShellDisplayName,
  getWorkspaceTerminalState,
  MAX_TERMINAL_DRAWER_SIZE,
  MIN_TERMINAL_DRAWER_SIZE,
  type TerminalStoreTransport,
} from "./terminalStore";

interface FakeTerminalBackend {
  transport: TerminalStoreTransport;
  sessions: Map<string, TerminalSessionInfo>;
  createCalls: CreateTerminalInput[];
  closeCalls: string[];
  stopCalls: string[];
  restartCalls: string[];
  clearCalls: string[];
  failNextCreateWith: Error | null;
}

// Creates a deterministic in-memory terminal transport enforcing 4/workspace and 8/global limits.
function createFakeTerminalBackend(): FakeTerminalBackend {
  const sessions = new Map<string, TerminalSessionInfo>();
  const createCalls: CreateTerminalInput[] = [];
  const closeCalls: string[] = [];
  const stopCalls: string[] = [];
  const restartCalls: string[] = [];
  const clearCalls: string[] = [];
  let seq = 1;

  const backend: FakeTerminalBackend = {
    sessions,
    createCalls,
    closeCalls,
    stopCalls,
    restartCalls,
    clearCalls,
    failNextCreateWith: null,
    transport: {
      async createTerminal(input) {
        createCalls.push(input);
        if (backend.failNextCreateWith) {
          const err = backend.failNextCreateWith;
          backend.failNextCreateWith = null;
          throw err;
        }
        const wsCount = [...sessions.values()].filter(
          (s) => s.workspaceId === input.workspaceId,
        ).length;
        if (wsCount >= MAX_TERMINALS_PER_WORKSPACE) {
          throw new Error(
            `${TERMINAL_WORKSPACE_LIMIT_ERROR_CODE} 当前工作区终端标签数量已达上限（最多 4 个）`,
          );
        }
        const activeGlobal = [...sessions.values()].filter(
          (s) => s.status === "running" || s.status === "starting",
        ).length;
        if (activeGlobal >= MAX_ACTIVE_TERMINALS_GLOBAL) {
          throw new Error(
            `${TERMINAL_GLOBAL_LIMIT_ERROR_CODE} 全局活跃终端数量已达上限（最多 8 个）`,
          );
        }
        const id = `term-${seq++}`;
        const now = Date.now();
        const session: TerminalSessionInfo = {
          terminalId: id,
          workspaceId: input.workspaceId,
          cwd: `/workspaces/${input.workspaceId}`,
          shell: input.shell ?? "pwsh.exe",
          label: input.label ?? input.workspaceId,
          status: "running",
          pid: 2000 + seq,
          exitCode: null,
          exitSignal: null,
          cols: input.cols ?? 80,
          rows: input.rows ?? 24,
          error: null,
          createdAt: now,
          updatedAt: now,
        };
        sessions.set(id, session);
        return { ...session };
      },
      async listTerminals(workspaceId) {
        return [...sessions.values()]
          .filter((s) => !workspaceId || s.workspaceId === workspaceId)
          .map((s) => ({ ...s }));
      },
      async stopTerminal(terminalId) {
        stopCalls.push(terminalId);
        const existing = sessions.get(terminalId);
        if (!existing) throw new Error("终端会话不存在");
        const updated: TerminalSessionInfo = {
          ...existing,
          status: "exited",
          pid: null,
          exitCode: 0,
          exitSignal: null,
          updatedAt: Date.now(),
        };
        sessions.set(terminalId, updated);
        return { ...updated };
      },
      async restartTerminal(terminalId) {
        restartCalls.push(terminalId);
        const existing = sessions.get(terminalId);
        if (!existing) throw new Error("终端会话不存在");
        const updated: TerminalSessionInfo = {
          ...existing,
          status: "running",
          pid: 3000 + seq++,
          exitCode: null,
          exitSignal: null,
          error: null,
          updatedAt: Date.now(),
        };
        sessions.set(terminalId, updated);
        return { ...updated };
      },
      async clearTerminal(terminalId) {
        clearCalls.push(terminalId);
      },
      async closeTerminal(terminalId) {
        closeCalls.push(terminalId);
        sessions.delete(terminalId);
      },
    },
  };
  return backend;
}

afterEach(() => {
  if (typeof window !== "undefined" && window.localStorage) {
    window.localStorage.clear();
  }
});

describe("terminalStore lifecycle & workspace isolation", () => {
  test("never auto-opens or auto-spawns on cold launch, and does not spawn when no workspace is selected", async () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore(backend.transport);

    // Cold launch defaults: closed, zero PTYs created.
    expect(store.getState().drawerOpen).toBe(false);
    expect(backend.createCalls).toHaveLength(0);

    // Opening with no workspace selected opens the empty state without calling createTerminal.
    await store.getState().openDrawerForWorkspace(null);
    expect(store.getState().drawerOpen).toBe(true);
    expect(backend.createCalls).toHaveLength(0);

    // Toggling closes cleanly.
    await store.getState().toggleDrawerForWorkspace(null);
    expect(store.getState().drawerOpen).toBe(false);
    expect(backend.createCalls).toHaveLength(0);
  });

  test("lazily creates the first tab on open, keeps PTYs alive on collapse and workspace switch, and collapses on closing last tab", async () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore(backend.transport);
    const wsA = { id: "ws-a", name: "Doot" };
    const wsB = { id: "ws-b", name: "Docs" };

    // Opening for Workspace A lazily creates its first tab.
    await store.getState().openDrawerForWorkspace(wsA);
    expect(store.getState().drawerOpen).toBe(true);
    expect(backend.createCalls).toHaveLength(1);
    const sliceA = getWorkspaceTerminalState(
      store.getState().byWorkspace,
      "ws-a",
    );
    expect(sliceA.tabs.map((t) => t.label)).toEqual(["Doot"]);
    expect(sliceA.activeTerminalId).toBe(sliceA.tabs[0]?.terminalId ?? null);

    // Collapsing drawer does NOT call closeTerminal — PTY stays alive in backend.
    await store.getState().toggleDrawerForWorkspace(wsA);
    expect(store.getState().drawerOpen).toBe(false);
    expect(backend.closeCalls).toHaveLength(0);
    expect(backend.sessions.size).toBe(1);

    // Re-opening drawer reuses existing tab instead of spawning a second PTY.
    await store.getState().openDrawerForWorkspace(wsA);
    expect(store.getState().drawerOpen).toBe(true);
    expect(backend.createCalls).toHaveLength(1);

    // Switching to blank Workspace B (sync only) never auto-spawns a PTY and leaves Workspace A alive.
    await store.getState().syncWorkspaceTerminals(wsB.id);
    expect(backend.createCalls).toHaveLength(1);
    expect(
      getWorkspaceTerminalState(store.getState().byWorkspace, "ws-b").tabs,
    ).toHaveLength(0);
    expect(
      getWorkspaceTerminalState(store.getState().byWorkspace, "ws-a").tabs,
    ).toHaveLength(1);

    // Explicitly creating a tab in Workspace B isolates it from Workspace A.
    const tabB = await store.getState().createTab(wsB);
    expect(tabB?.label).toBe("Docs");
    expect(
      getWorkspaceTerminalState(store.getState().byWorkspace, "ws-a").tabs,
    ).toHaveLength(1);
    expect(
      getWorkspaceTerminalState(store.getState().byWorkspace, "ws-b").tabs,
    ).toHaveLength(1);

    // Closing the only tab in Workspace B calls closeTerminal and collapses the drawer.
    if (!tabB) throw new Error("Expected tabB");
    await store.getState().closeTab("ws-b", tabB.terminalId);
    expect(backend.closeCalls).toEqual([tabB.terminalId]);
    expect(
      getWorkspaceTerminalState(store.getState().byWorkspace, "ws-b").tabs,
    ).toHaveLength(0);
    expect(store.getState().drawerOpen).toBe(false);
    // Workspace A's terminal remains untouched and alive in backend.
    expect(
      getWorkspaceTerminalState(store.getState().byWorkspace, "ws-a").tabs,
    ).toHaveLength(1);
    expect(backend.sessions.size).toBe(1);
  });

  test("preserves stable tab numbering without renaming remaining tabs and reuses smallest free positive integer", async () => {
    expect(allocateNextTabLabel("Doot", [])).toBe("Doot");
    expect(allocateNextTabLabel("Doot", ["Doot"])).toBe("Doot 2");
    expect(allocateNextTabLabel("Doot", ["Doot 2", "Doot 3"])).toBe("Doot");
    expect(allocateNextTabLabel("Doot", ["Doot", "Doot 3"])).toBe("Doot 2");
    expect(
      formatShellDisplayName("C:\\Program Files\\PowerShell\\7\\pwsh.exe"),
    ).toBe("pwsh");
    expect(formatShellDisplayName("/bin/zsh")).toBe("zsh");

    const backend = createFakeTerminalBackend();
    const store = createTerminalStore(backend.transport);
    const ws = { id: "ws-num", name: "Doot" };

    const t1 = await store.getState().createTab(ws);
    const t2 = await store.getState().createTab(ws);
    const t3 = await store.getState().createTab(ws);
    expect([t1?.label, t2?.label, t3?.label]).toEqual([
      "Doot",
      "Doot 2",
      "Doot 3",
    ]);

    // Close tab #2 ("Doot 2"): remaining tabs keep exact names ("Doot", "Doot 3").
    if (!t1 || !t2 || !t3) throw new Error("Expected 3 tabs");
    store.getState().setDrawerOpen(true);
    await store.getState().closeTab(ws.id, t2.terminalId);
    expect(
      getWorkspaceTerminalState(store.getState().byWorkspace, ws.id).tabs.map(
        (t) => t.label,
      ),
    ).toEqual(["Doot", "Doot 3"]);
    expect(store.getState().drawerOpen).toBe(true);

    // Close tab #1 ("Doot"): remaining tab stays "Doot 3".
    await store.getState().closeTab(ws.id, t1.terminalId);
    expect(
      getWorkspaceTerminalState(store.getState().byWorkspace, ws.id).tabs.map(
        (t) => t.label,
      ),
    ).toEqual(["Doot 3"]);

    // Creating new tabs reuses 1 ("Doot") then 2 ("Doot 2") before 4 ("Doot 4").
    const reused1 = await store.getState().createTab(ws);
    const reused2 = await store.getState().createTab(ws);
    const next4 = await store.getState().createTab(ws);
    expect([reused1?.label, reused2?.label, next4?.label]).toEqual([
      "Doot",
      "Doot 2",
      "Doot 4",
    ]);
  });

  test("surfaces inline workspace-limit and global-limit notices without closing existing tabs", async () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore(backend.transport);
    const ws1 = { id: "ws-1", name: "Alpha" };
    const ws2 = { id: "ws-2", name: "Beta" };
    const ws3 = { id: "ws-3", name: "Gamma" };

    // Fill workspace 1 to exact limit (4 tabs).
    for (let i = 0; i < MAX_TERMINALS_PER_WORKSPACE; i += 1) {
      expect(await store.getState().createTab(ws1)).not.toBeNull();
    }
    const existingIds = getWorkspaceTerminalState(
      store.getState().byWorkspace,
      ws1.id,
    ).tabs.map((t) => t.terminalId);
    expect(existingIds).toHaveLength(4);

    // 5th tab in workspace 1 triggers workspaceLimit inline notice without closing existing tabs.
    expect(await store.getState().createTab(ws1)).toBeNull();
    const slice1 = getWorkspaceTerminalState(
      store.getState().byWorkspace,
      ws1.id,
    );
    expect(slice1.notice?.kind).toBe("workspaceLimit");
    expect(slice1.tabs.map((t) => t.terminalId)).toEqual(existingIds);
    expect(backend.closeCalls).toHaveLength(0);

    // Fill workspace 2 with 4 tabs (reaching exact global cap of 8 active PTYs).
    for (let i = 0; i < MAX_TERMINALS_PER_WORKSPACE; i += 1) {
      expect(await store.getState().createTab(ws2)).not.toBeNull();
    }
    expect(backend.sessions.size).toBe(MAX_ACTIVE_TERMINALS_GLOBAL);

    // 9th global PTY in workspace 3 triggers globalLimit inline notice without evicting any existing tab.
    expect(await store.getState().createTab(ws3)).toBeNull();
    const slice3 = getWorkspaceTerminalState(
      store.getState().byWorkspace,
      ws3.id,
    );
    expect(slice3.notice?.kind).toBe("globalLimit");
    expect(backend.sessions.size).toBe(MAX_ACTIVE_TERMINALS_GLOBAL);
    expect(backend.closeCalls).toHaveLength(0);
  });

  test("retains actionable creationError on initial start failure and clears it on retry", async () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore(backend.transport);
    const ws = { id: "ws-err", name: "MovedRepo" };

    backend.failNextCreateWith = new Error("工作区目录不存在或已移动");
    await store.getState().openDrawerForWorkspace(ws);
    const failedSlice = getWorkspaceTerminalState(
      store.getState().byWorkspace,
      ws.id,
    );
    expect(failedSlice.tabs).toHaveLength(0);
    expect(failedSlice.creationError).toContain("工作区目录不存在");

    // Retry succeeds and clears creationError.
    const retried = await store.getState().createTab(ws);
    expect(retried).not.toBeNull();
    const recoveredSlice = getWorkspaceTerminalState(
      store.getState().byWorkspace,
      ws.id,
    );
    expect(recoveredSlice.creationError).toBeNull();
    expect(recoveredSlice.tabs).toHaveLength(1);
  });

  test("clamps drawer height preference cleanly", () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore(backend.transport);

    expect(store.getState().drawerSize).toBe(DEFAULT_TERMINAL_DRAWER_SIZE);
    store.getState().setDrawerSize(5);
    expect(store.getState().drawerSize).toBe(MIN_TERMINAL_DRAWER_SIZE);
    store.getState().setDrawerSize(99);
    expect(store.getState().drawerSize).toBe(MAX_TERMINAL_DRAWER_SIZE);
    expect(clampTerminalDrawerSize(Number.NaN)).toBe(
      DEFAULT_TERMINAL_DRAWER_SIZE,
    );
  });

  test("classifies >64 KiB write rejection, preserves retryable create error with existing tabs, and matches TERMINAL_NOT_FOUND_ERROR_CODE on closeTab", async () => {
    const backend = createFakeTerminalBackend();
    const store = createTerminalStore(backend.transport);
    const ws = { id: "ws-codes", name: "Codes" };

    const first = await store.getState().createTab(ws);
    expect(first).not.toBeNull();

    // Oversized paste error (>64 KiB) classifies cleanly as `writeTooLarge` and surfaces inline notice.
    const writeErr = new Error(
      `${TERMINAL_WRITE_TOO_LARGE_ERROR_CODE} 单次终端输入不能超过 64 KiB`,
    );
    expect(classifyTerminalError(writeErr).kind).toBe("writeTooLarge");
    store.getState().reportWriteError(ws.id, writeErr);
    expect(
      getWorkspaceTerminalState(store.getState().byWorkspace, ws.id).notice
        ?.kind,
    ).toBe("writeTooLarge");

    // Create failure when workspace already has existing tabs sets a retryable inline notice without losing existing tabs.
    backend.failNextCreateWith = new Error("工作区目录已被移动");
    expect(await store.getState().createTab(ws)).toBeNull();
    const afterFailedSecond = getWorkspaceTerminalState(
      store.getState().byWorkspace,
      ws.id,
    );
    expect(afterFailedSecond.tabs).toHaveLength(1);
    expect(afterFailedSecond.notice?.kind).toBe("error");
    expect(afterFailedSecond.notice?.retryable).toBe(true);
    expect(afterFailedSecond.notice?.message).toContain("工作区目录已被移动");

    // closeTab removes locally when host responds with `TERMINAL_NOT_FOUND_ERROR_CODE`,
    // and keeps the tab with an inline notice for non-not-found host failures.
    if (!first) throw new Error("Expected first tab");
    const flakyStore = createTerminalStore({
      ...backend.transport,
      async closeTerminal() {
        throw new Error("permission denied");
      },
    });
    await flakyStore.getState().syncWorkspaceTerminals(ws.id);
    await flakyStore.getState().closeTab(ws.id, first.terminalId);
    expect(
      getWorkspaceTerminalState(flakyStore.getState().byWorkspace, ws.id).tabs,
    ).toHaveLength(1);
    expect(
      getWorkspaceTerminalState(flakyStore.getState().byWorkspace, ws.id).notice
        ?.kind,
    ).toBe("error");

    const goneStore = createTerminalStore({
      ...backend.transport,
      async closeTerminal() {
        throw new Error(`${TERMINAL_NOT_FOUND_ERROR_CODE} already gone`);
      },
    });
    await goneStore.getState().syncWorkspaceTerminals(ws.id);
    await goneStore.getState().closeTab(ws.id, first.terminalId);
    expect(
      getWorkspaceTerminalState(goneStore.getState().byWorkspace, ws.id).tabs,
    ).toHaveLength(0);
  });
});
