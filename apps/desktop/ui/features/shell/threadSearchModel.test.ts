/**
 * Unit tests for workspace full-text search preview parity, highlight segmentation,
 * keyboard navigation stepping, shellStore jump staging, and race-free cross-page anchor jumps.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { searchPreviewThreads } from "@/agent/preview";
import {
  createThreadProjectionStore,
  type ThreadStreamTransport,
} from "@/agent/projection";
import {
  SEARCH_MAX_RESULTS,
  SEARCH_SNIPPET_MAX_CHARS,
} from "@/agent/runtimeConstants";
import type {
  StreamMessage,
  Thread,
  ThreadHistoryPage,
  ThreadSnapshot,
  Turn,
  Workspace,
} from "@/agent/types";
import { useShellStore } from "./shellStore";
import {
  buildSearchHighlightSegments,
  groupSearchHits,
  resolveDefaultSearchScope,
  stepSearchSelectionIndex,
} from "./threadSearchModel";

// Creates a minimal workspace fixture for preview search tests.
function makeWorkspace(id: string, name: string): Workspace {
  return {
    id,
    path: `D:/Work/${name}`,
    name,
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1_000,
  };
}

// Creates a minimal thread fixture for search and projection tests.
function makeThread(
  id: string,
  workspaceId: string,
  overrides: Partial<Thread> = {},
): Thread {
  return {
    id,
    workspaceId,
    workspace: `D:/Work/${workspaceId}`,
    provider: { provider: "codex", executablePath: null, serverUrl: null },
    instanceId: "codex",
    instanceDisplayName: "Codex",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: `Thread ${id}`,
    titleLocked: false,
    nativeSession: null,
    permissionMode: "read_only",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

// Creates a completed turn fixture with optional custom items.
function makeTurn(
  id: string,
  prompt: string,
  response: string,
  startedAt: number,
  items: Turn["items"] = [],
): Turn {
  return {
    id,
    prompt,
    response,
    status: "completed",
    permissionMode: "read_only",
    attachments: [],
    references: [],
    queue: null,
    error: null,
    items,
    failure: null,
    startedAt,
    completedAt: startedAt + 10,
  };
}

afterEach(() => {
  useShellStore.setState({
    activeView: "home",
    activeWorkspaceId: null,
    activeThreadId: null,
    searchDialogOpen: false,
    pendingSearchJump: null,
  });
});

describe("threadSearchModel helpers", () => {
  test("resolves default scope from active workspace presence", () => {
    expect(resolveDefaultSearchScope("ws-1")).toBe("current");
    expect(resolveDefaultSearchScope(null)).toBe("all");
  });

  test("segments CJK, multi-word, case-insensitive, and punctuation queries safely", () => {
    const exactSegments = buildSearchHighlightSegments(
      "检查 OAuth(v2) 认证流程与 OAUTH 回调",
      "oauth(v2) 认证",
    );
    expect(exactSegments.filter((s) => s.matched).map((s) => s.text)).toEqual([
      "OAuth(v2) 认证",
    ]);
    expect(exactSegments.map((s) => s.text).join("")).toBe(
      "检查 OAuth(v2) 认证流程与 OAUTH 回调",
    );

    const splitSegments = buildSearchHighlightSegments(
      "检查 OAuth(v2) 网关与 认证回调",
      "oauth(v2) 认证",
    );
    expect(splitSegments.filter((s) => s.matched).map((s) => s.text)).toEqual([
      "OAuth(v2)",
      "认证",
    ]);
  });

  test("groups title hits ahead of message hits and wraps keyboard selection cleanly", () => {
    const grouped = groupSearchHits([
      {
        threadId: "t1",
        workspaceId: "ws1",
        workspaceName: "Alpha",
        workspacePath: "/alpha",
        threadTitle: "Auth",
        turnId: "turn-1",
        kind: "assistant",
        snippet: "assistant hit",
        matchedAt: 100,
        threadUpdatedAt: 200,
      },
      {
        threadId: "t2",
        workspaceId: "ws1",
        workspaceName: "Alpha",
        workspacePath: "/alpha",
        threadTitle: "Auth Gateway",
        turnId: null,
        kind: "title",
        snippet: "Auth Gateway",
        matchedAt: 300,
        threadUpdatedAt: 300,
      },
    ]);
    expect(grouped.titleHits).toHaveLength(1);
    expect(grouped.messageHits).toHaveLength(1);
    expect(grouped.flatHits.map((hit) => hit.kind)).toEqual([
      "title",
      "assistant",
    ]);

    expect(stepSearchSelectionIndex(-1, 3, 1)).toBe(0);
    expect(stepSearchSelectionIndex(-1, 3, -1)).toBe(2);
    expect(stepSearchSelectionIndex(2, 3, 1)).toBe(0);
    expect(stepSearchSelectionIndex(0, 3, -1)).toBe(2);
    expect(stepSearchSelectionIndex(0, 0, 1)).toBe(-1);
  });
});

describe("searchPreviewThreads parity with Rust Runtime", () => {
  test("filters active-only workspace scope, tags short queries, excludes tool/reasoning noise, and caps snippets/hits", () => {
    const wsA = makeWorkspace("ws-a", "Alpha");
    const wsB = makeWorkspace("ws-b", "Beta");
    const activeA = makeThread("t-a", "ws-a", { title: "网关认证排查" });
    const activeB = makeThread("t-b", "ws-b", { title: "Beta Deploy" });
    const archivedA = makeThread("t-arch", "ws-a", {
      title: "Archived 认证",
      archivedAt: 5_000,
    });

    const turnsA: Turn[] = [
      makeTurn("turn-noise", "Check logs", "", 1_100, [
        {
          kind: "reasoning",
          id: "r-1",
          text: "SECRET_REASONING_ONLY",
          truncated: false,
          hasMoreDetail: false,
          createdAt: 1_100,
          completedAt: 1_105,
        },
        {
          kind: "tool_call",
          id: "tc-1",
          callId: "c-1",
          toolKind: "command",
          toolName: "bash",
          title: "Run",
          status: "completed",
          command: "cat SECRET_TOOL_CMD",
          input: null,
          inputTruncated: false,
          output: "SECRET_TOOL_OUTPUT",
          outputTruncated: false,
          result: null,
          resultTruncated: false,
          exitCode: 0,
          error: null,
          hasMoreDetail: false,
          startedAt: 1_101,
          completedAt: 1_104,
        },
        {
          kind: "assistant_text",
          id: "a-1",
          text: `${"前置文本🚀".repeat(60)}VisibleNeedleToken${"后续说明✨".repeat(60)}`,
          createdAt: 1_106,
        },
      ]),
    ];
    for (let i = 0; i < 55; i += 1) {
      turnsA.push(
        makeTurn(`turn-cap-${i}`, `capword-${i}`, `reply-${i}`, 2_000 + i),
      );
    }

    const turnsByThreadId = new Map<string, readonly Turn[]>([
      [activeA.id, turnsA],
      [
        activeB.id,
        [makeTurn("turn-b1", "Deploy checklist", "认证已通过", 1_500)],
      ],
      [
        archivedA.id,
        [makeTurn("turn-arch", "Archived prompt 认证", "Archived", 1_600)],
      ],
    ]);

    // Short 2-char CJK query degrades to short_scan and excludes archived threads.
    const shortRes = searchPreviewThreads({
      query: { query: "认证", workspaceId: null, limit: null },
      workspaces: [wsA, wsB],
      threads: [activeA, activeB, archivedA],
      turnsByThreadId,
    });
    expect(shortRes.mode).toBe("short_scan");
    expect(shortRes.degradedShortQuery).toBe(true);
    expect(shortRes.hits.some((hit) => hit.threadId === archivedA.id)).toBe(
      false,
    );
    expect(shortRes.hits.some((hit) => hit.threadId === activeA.id)).toBe(true);
    expect(shortRes.hits.some((hit) => hit.threadId === activeB.id)).toBe(true);

    // Current workspace filter isolates ws-a.
    const scopedRes = searchPreviewThreads({
      query: { query: "认证", workspaceId: "ws-a", limit: null },
      workspaces: [wsA, wsB],
      threads: [activeA, activeB, archivedA],
      turnsByThreadId,
    });
    expect(scopedRes.hits.every((hit) => hit.workspaceId === "ws-a")).toBe(
      true,
    );

    // Excluded tool/reasoning text never appears.
    for (const excluded of ["SECRET_REASONING_ONLY", "SECRET_TOOL_OUTPUT"]) {
      const excludedRes = searchPreviewThreads({
        query: { query: excluded, workspaceId: null, limit: null },
        workspaces: [wsA, wsB],
        threads: [activeA, activeB, archivedA],
        turnsByThreadId,
      });
      expect(excludedRes.hits).toHaveLength(0);
    }

    // Long snippet stays <= 240 Unicode code points and includes the needle.
    const snippetRes = searchPreviewThreads({
      query: { query: "VisibleNeedleToken", workspaceId: null, limit: null },
      workspaces: [wsA, wsB],
      threads: [activeA, activeB, archivedA],
      turnsByThreadId,
    });
    expect(snippetRes.mode).toBe("fts_trigram");
    expect(snippetRes.hits).toHaveLength(1);
    expect(snippetRes.hits[0]?.snippet).toContain("VisibleNeedleToken");
    expect(
      Array.from(snippetRes.hits[0]?.snippet ?? "").length,
    ).toBeLessThanOrEqual(SEARCH_SNIPPET_MAX_CHARS);

    // Return hit cap enforces 50 hits and sets truncated = true.
    const cappedRes = searchPreviewThreads({
      query: { query: "capword", workspaceId: null, limit: null },
      workspaces: [wsA, wsB],
      threads: [activeA, activeB, archivedA],
      turnsByThreadId,
    });
    expect(cappedRes.hits).toHaveLength(SEARCH_MAX_RESULTS);
    expect(cappedRes.truncated).toBe(true);
  });

  test("distinguishes exact 50 hits and exact 240-char snippets from over-cap truncation", () => {
    const ws = makeWorkspace("ws-exact", "Exact");
    const thread = makeThread("t-exact", "ws-exact", { title: "Boundary" });
    const exact240 = `Exact240Needle${"x".repeat(SEARCH_SNIPPET_MAX_CHARS - 14)}`;
    const over241 = `Over241Needle${"y".repeat(SEARCH_SNIPPET_MAX_CHARS + 1 - 13)}`;

    const exactTurns: Turn[] = [
      makeTurn("t-240", "p-240", exact240, 1_000),
      makeTurn("t-241", "p-241", over241, 1_001),
    ];
    for (let i = 0; i < SEARCH_MAX_RESULTS; i += 1) {
      exactTurns.push(
        makeTurn(`t-hit-${i}`, `exact50token-${i}`, "ok", 2_000 + i),
      );
    }

    const res240 = searchPreviewThreads({
      query: { query: "Exact240Needle", workspaceId: null, limit: null },
      workspaces: [ws],
      threads: [thread],
      turnsByThreadId: new Map([[thread.id, exactTurns]]),
    });
    expect(res240.hits).toHaveLength(1);
    expect(res240.hits[0]?.snippet).toBe(exact240);
    expect(res240.hits[0]?.snippet.includes("…")).toBe(false);

    const res241 = searchPreviewThreads({
      query: { query: "Over241Needle", workspaceId: null, limit: null },
      workspaces: [ws],
      threads: [thread],
      turnsByThreadId: new Map([[thread.id, exactTurns]]),
    });
    expect(res241.hits).toHaveLength(1);
    expect(
      Array.from(res241.hits[0]?.snippet ?? "").length,
    ).toBeLessThanOrEqual(SEARCH_SNIPPET_MAX_CHARS);
    expect(res241.hits[0]?.snippet.includes("…")).toBe(true);

    const at50 = searchPreviewThreads({
      query: { query: "exact50token", workspaceId: null, limit: null },
      workspaces: [ws],
      threads: [thread],
      turnsByThreadId: new Map([[thread.id, exactTurns]]),
    });
    expect(at50.hits).toHaveLength(SEARCH_MAX_RESULTS);
    expect(at50.truncated).toBe(false);

    const over51Turns = [
      ...exactTurns,
      makeTurn("t-hit-50", "exact50token-50", "ok", 3_000),
    ];
    const over51 = searchPreviewThreads({
      query: { query: "exact50token", workspaceId: null, limit: null },
      workspaces: [ws],
      threads: [thread],
      turnsByThreadId: new Map([[thread.id, over51Turns]]),
    });
    expect(over51.hits).toHaveLength(SEARCH_MAX_RESULTS);
    expect(over51.truncated).toBe(true);
  });
});

describe("cross-page search jump coordination", () => {
  test("openSearchHit exits Settings, selects the hit thread, and stages pendingSearchJump for message hits", () => {
    useShellStore.getState().setActiveView("settings");
    useShellStore.getState().setSearchDialogOpen(true);

    useShellStore.getState().openSearchHit({
      threadId: "t-target",
      workspaceId: "ws-2",
      turnId: "turn-5",
      query: "认证",
    });

    const state = useShellStore.getState();
    expect(state.activeView).toBe("home");
    expect(state.activeThreadId).toBe("t-target");
    expect(state.activeWorkspaceId).toBe("ws-2");
    expect(state.searchDialogOpen).toBe(false);
    expect(state.pendingSearchJump).toMatchObject({
      threadId: "t-target",
      turnId: "turn-5",
      query: "认证",
    });
  });

  test("activateThread with anchorTurnId loads buried turn after async initial snapshot without race", async () => {
    const thread = makeThread("t-long", "ws-1");
    const page1Turn = makeTurn(
      "turn-250",
      "latest prompt",
      "latest reply",
      250,
    );
    const buriedTurn = makeTurn("turn-5", "ancient prompt", "ancient reply", 5);

    const latestSnapshot: ThreadSnapshot = {
      thread,
      seq: 10,
      turns: [page1Turn],
      requests: [],
      plan: null,
      capabilities: null,
      olderCursor: "v1:250:turn-250",
      hasMoreHistory: true,
      totalTurnCount: 250,
    };
    const anchorPage: ThreadHistoryPage = {
      threadId: thread.id,
      seq: 10,
      turns: [buriedTurn],
      olderCursor: "v1:5:turn-5",
      hasMoreHistory: true,
      newerCursor: "v1:5:turn-5",
      hasNewerHistory: true,
      totalTurnCount: 250,
      anchorTurnId: buriedTurn.id,
    };

    const delivery: { onMessage: ((msg: StreamMessage) => void) | null } = {
      onMessage: null,
    };
    let anchorCalls = 0;

    const transport: ThreadStreamTransport = {
      subscribeThread: async (_threadId, onMessage) => {
        delivery.onMessage = onMessage;
        return {
          subscriptionId: "sub-1",
          unsubscribe: async () => {},
        };
      },
      fetchThreadSnapshot: async () => latestSnapshot,
      getThreadHistoryPage: async () => anchorPage,
      getThreadHistoryAroundTurn: async ({ turnId }) => {
        anchorCalls += 1;
        expect(turnId).toBe(buriedTurn.id);
        return anchorPage;
      },
      getTurnItemDetail: async () => {
        throw new Error("unused");
      },
    };

    const store = createThreadProjectionStore(transport);
    await store.getState().activateThread(thread.id, {
      anchorTurnId: buriedTurn.id,
    });

    // Simulate async Tauri IPC delivery of the initial latest-page snapshot.
    delivery.onMessage?.({ type: "snapshot", snapshot: latestSnapshot });
    await Promise.resolve();
    await Promise.resolve();

    const projection = store.getState().projections[thread.id];
    expect(anchorCalls).toBe(1);
    expect(projection?.anchoredTurnId).toBe(buriedTurn.id);
    expect(projection?.hasNewerHistory).toBe(true);
    expect(projection?.snapshot?.turns.map((turn) => turn.id)).toEqual([
      buriedTurn.id,
    ]);
  });
});
