/**
 * Behavior tests for the read-only thread projection reducer and store.
 * Verifies snapshot replacement, strict seq continuity, gap recovery, 20-thread LRU eviction, and active subscription lifecycle.
 */
import { describe, expect, test } from "bun:test";
import {
  applyStreamMessage,
  MAX_CACHED_THREAD_PROJECTIONS,
} from "./projection";
import {
  createThreadProjectionStore,
  type ThreadStreamTransport,
} from "./projectionStore";
import type { StreamMessage, ThreadSnapshot, Turn, TurnStatus } from "./types";

// Builds a minimal deterministic ThreadSnapshot fixture for projection tests.
function makeSnapshot(
  threadId: string,
  seq: number,
  turns: Turn[] = [],
  title: string | null = null,
): ThreadSnapshot {
  return {
    thread: {
      id: threadId,
      workspaceId: "ws-1",
      workspace: "D:\\Project\\Doot",
      provider: { provider: "claude", executablePath: null, serverUrl: null },
      title,
      nativeSession: null,
      updatedAt: 1_000 + seq,
    },
    seq,
    turns,
    requests: [],
  };
}

// Builds a minimal Turn fixture with sensible defaults.
function makeTurn(
  id: string,
  prompt: string,
  response = "",
  status: TurnStatus = "starting",
  error: string | null = null,
): Turn {
  return { id, prompt, response, status, error };
}

// Creates a controllable fake stream transport to drive subscription events and snapshot recovery.
function createFakeTransport() {
  const listeners = new Map<string, (message: StreamMessage) => void>();
  const subscribeCalls: string[] = [];
  const unsubscribeCalls: string[] = [];
  const snapshotCalls: string[] = [];
  const snapshots = new Map<string, ThreadSnapshot>();
  let failNextSubscribe: Error | null = null;

  const transport: ThreadStreamTransport = {
    async subscribeThread(threadId, onMessage) {
      subscribeCalls.push(threadId);
      if (failNextSubscribe) {
        const error = failNextSubscribe;
        failNextSubscribe = null;
        throw error;
      }
      listeners.set(threadId, onMessage);
      const initial = snapshots.get(threadId);
      if (initial) {
        onMessage({ type: "snapshot", snapshot: initial });
      }
      return {
        subscriptionId: `sub-${subscribeCalls.length}`,
        async unsubscribe() {
          unsubscribeCalls.push(threadId);
          if (listeners.get(threadId) === onMessage) {
            listeners.delete(threadId);
          }
        },
      };
    },
    async fetchThreadSnapshot(threadId) {
      snapshotCalls.push(threadId);
      const found = snapshots.get(threadId);
      if (!found) {
        throw new Error(`Missing snapshot for ${threadId}`);
      }
      return found;
    },
  };

  return {
    transport,
    subscribeCalls,
    unsubscribeCalls,
    snapshotCalls,
    snapshots,
    push(threadId: string, message: StreamMessage) {
      listeners.get(threadId)?.(message);
    },
    failNext(error: Error) {
      failNextSubscribe = error;
    },
  };
}

describe("applyStreamMessage", () => {
  test("replaces state completely on snapshot without merging old turns", () => {
    const stale = makeSnapshot("t1", 5, [
      makeTurn("old-turn", "old", "stale", "completed"),
    ]);
    const authoritative = makeSnapshot("t1", 2, [
      makeTurn("new-turn", "fresh", "ok", "completed"),
    ]);

    const result = applyStreamMessage(stale, {
      type: "snapshot",
      snapshot: authoritative,
    });

    expect(result.kind).toBe("replaced");
    if (result.kind === "replaced") {
      expect(result.snapshot).toEqual(authoritative);
      expect(result.snapshot.turns.map((turn) => turn.id)).toEqual([
        "new-turn",
      ]);
    }
  });

  test("applies strictly contiguous events, ignores stale seq, and flags gaps without mutating", () => {
    const base = makeSnapshot("t1", 0);

    const added = applyStreamMessage(base, {
      type: "event",
      seq: 1,
      change: { type: "turnAdded", turn: makeTurn("u1", "Hello Claude") },
    });
    expect(added.kind).toBe("applied");
    if (added.kind !== "applied") return;
    expect(added.snapshot.seq).toBe(1);
    expect(added.snapshot.turns).toHaveLength(1);
    expect(added.snapshot.thread.title).toBe("Hello Claude");

    const delta = applyStreamMessage(added.snapshot, {
      type: "event",
      seq: 2,
      change: { type: "textDelta", turnId: "u1", text: "Hi there" },
    });
    expect(delta.kind).toBe("applied");
    if (delta.kind !== "applied") return;
    expect(delta.snapshot.turns[0]?.response).toBe("Hi there");

    // Stale duplicate event must be ignored without changing snapshot.
    const stale = applyStreamMessage(delta.snapshot, {
      type: "event",
      seq: 2,
      change: { type: "textDelta", turnId: "u1", text: " duplicate" },
    });
    expect(stale.kind).toBe("ignored-stale");
    if (stale.kind === "ignored-stale") {
      expect(stale.snapshot.turns[0]?.response).toBe("Hi there");
    }

    // Gap event (seq 4 when current is 2) must not guess or mutate.
    const gap = applyStreamMessage(delta.snapshot, {
      type: "event",
      seq: 4,
      change: { type: "textDelta", turnId: "u1", text: " skipped" },
    });
    expect(gap).toEqual({
      kind: "gap-detected",
      expectedSeq: 3,
      receivedSeq: 4,
    });
    expect(delta.snapshot.turns[0]?.response).toBe("Hi there");
  });

  test("preserves ordering and completeness across 200 and 201 turns", () => {
    const turns200 = Array.from({ length: 200 }, (_, index) =>
      makeTurn(
        `turn-${index}`,
        `prompt-${index}`,
        `reply-${index}`,
        "completed",
      ),
    );
    const snap = makeSnapshot("t-long", 200, turns200, "prompt-0");
    const added201 = applyStreamMessage(snap, {
      type: "event",
      seq: 201,
      change: {
        type: "turnAdded",
        turn: makeTurn("turn-200", "prompt-200", "", "running"),
      },
    });
    expect(added201.kind).toBe("applied");
    if (added201.kind === "applied") {
      expect(added201.snapshot.turns).toHaveLength(201);
      expect(added201.snapshot.turns[0]?.id).toBe("turn-0");
      expect(added201.snapshot.turns[200]?.id).toBe("turn-200");
    }
  });
});

describe("ThreadProjectionStore", () => {
  test("recovers from seq gaps by fetching an authoritative snapshot and resumes contiguous deltas", async () => {
    const fake = createFakeTransport();
    fake.snapshots.set("t1", makeSnapshot("t1", 1, [makeTurn("u1", "hi")]));

    const store = createThreadProjectionStore(fake.transport);
    await store.getState().activateThread("t1");
    expect(store.getState().projections.t1?.status).toBe("live");

    // Prepare authoritative snapshot at seq 5 before pushing a gapped event seq 4.
    fake.snapshots.set(
      "t1",
      makeSnapshot("t1", 5, [makeTurn("u1", "hi", "recovered", "running")]),
    );
    fake.push("t1", {
      type: "event",
      seq: 4,
      change: { type: "textDelta", turnId: "u1", text: "lost" },
    });

    // Wait for async snapshot recovery to settle.
    await Promise.resolve();
    await Promise.resolve();

    expect(fake.snapshotCalls).toEqual(["t1"]);
    const recovered = store.getState().projections.t1;
    expect(recovered?.status).toBe("live");
    expect(recovered?.gapRecoveries).toBe(1);
    expect(recovered?.snapshot?.seq).toBe(5);
    expect(recovered?.snapshot?.turns[0]?.response).toBe("recovered");

    // Subsequent contiguous delta seq 6 applies cleanly on top of recovered snapshot.
    fake.push("t1", {
      type: "event",
      seq: 6,
      change: { type: "textDelta", turnId: "u1", text: "!" },
    });
    expect(store.getState().projections.t1?.snapshot?.turns[0]?.response).toBe(
      "recovered!",
    );
  });

  test("handles backend lag recovery snapshot replacement seamlessly", async () => {
    const fake = createFakeTransport();
    fake.snapshots.set("t1", makeSnapshot("t1", 1, [makeTurn("u1", "hi")]));
    const store = createThreadProjectionStore(fake.transport);
    await store.getState().activateThread("t1");

    // Simulate Rust IPC pushing a fresh snapshot after broadcast::RecvError::Lagged.
    fake.push("t1", {
      type: "snapshot",
      snapshot: makeSnapshot("t1", 513, [
        makeTurn("u1", "hi", "all 513 events folded", "completed"),
      ]),
    });

    const entry = store.getState().projections.t1;
    expect(entry?.snapshot?.seq).toBe(513);
    expect(entry?.snapshot?.turns[0]?.status).toBe("completed");
    expect(entry?.snapshot?.turns[0]?.response).toBe("all 513 events folded");
  });

  test("unsubscribes previous thread on switch and evicts LRU entries beyond 20-thread cap", async () => {
    const fake = createFakeTransport();
    const totalThreads = MAX_CACHED_THREAD_PROJECTIONS + 1;
    for (let i = 1; i <= totalThreads; i += 1) {
      fake.snapshots.set(`t-${i}`, makeSnapshot(`t-${i}`, 1));
    }

    const store = createThreadProjectionStore(fake.transport);
    for (let i = 1; i <= MAX_CACHED_THREAD_PROJECTIONS; i += 1) {
      await store.getState().activateThread(`t-${i}`);
    }
    expect(Object.keys(store.getState().projections)).toHaveLength(
      MAX_CACHED_THREAD_PROJECTIONS,
    );
    expect(fake.unsubscribeCalls).toHaveLength(
      MAX_CACHED_THREAD_PROJECTIONS - 1,
    );

    // Activating the 21st thread must evict the least-recently-used thread (t-1).
    await store.getState().activateThread(`t-${totalThreads}`);
    const cachedIds = Object.keys(store.getState().projections);
    expect(cachedIds).toHaveLength(MAX_CACHED_THREAD_PROJECTIONS);
    expect(cachedIds.includes("t-1")).toBe(false);
    expect(cachedIds.includes(`t-${totalThreads}`)).toBe(true);
    expect(fake.unsubscribeCalls[fake.unsubscribeCalls.length - 1]).toBe(
      `t-${MAX_CACHED_THREAD_PROJECTIONS}`,
    );
  });

  test("surfaces subscription errors and recovers via retryActiveSubscription", async () => {
    const fake = createFakeTransport();
    fake.snapshots.set("t1", makeSnapshot("t1", 2));
    fake.failNext(new Error("Runtime unavailable"));

    const store = createThreadProjectionStore(fake.transport);
    await store.getState().activateThread("t1");
    expect(store.getState().projections.t1?.status).toBe("error");
    expect(store.getState().projections.t1?.error).toContain(
      "Runtime unavailable",
    );

    await store.getState().retryActiveSubscription();
    expect(store.getState().projections.t1?.status).toBe("live");
    expect(store.getState().projections.t1?.snapshot?.seq).toBe(2);
  });

  test("preserves fresher snapshots and catches trailing events arriving during gap recovery", async () => {
    let resolveFirstFetch: ((snap: ThreadSnapshot) => void) | null = null;
    let fetchCount = 0;
    const listeners = new Map<string, (message: StreamMessage) => void>();

    const transport: ThreadStreamTransport = {
      async subscribeThread(threadId, onMessage) {
        listeners.set(threadId, onMessage);
        onMessage({
          type: "snapshot",
          snapshot: makeSnapshot(threadId, 1, [makeTurn("u1", "hi")]),
        });
        return {
          subscriptionId: "sub-1",
          async unsubscribe() {
            listeners.delete(threadId);
          },
        };
      },
      async fetchThreadSnapshot(threadId) {
        fetchCount += 1;
        if (fetchCount === 1) {
          return new Promise<ThreadSnapshot>((resolve) => {
            resolveFirstFetch = resolve;
          });
        }
        return makeSnapshot(threadId, 8, [
          makeTurn("u1", "hi", "done", "completed"),
        ]);
      },
    };

    const store = createThreadProjectionStore(transport);
    await store.getState().activateThread("t1");

    // Trigger first gap at seq 4, then push a higher trailing event at seq 8 while recovery is in flight.
    listeners.get("t1")?.({
      type: "event",
      seq: 4,
      change: { type: "textDelta", turnId: "u1", text: "mid" },
    });
    listeners.get("t1")?.({
      type: "event",
      seq: 8,
      change: {
        type: "turnState",
        turnId: "u1",
        status: "completed",
        error: null,
      },
    });

    // First fetch resolves with seq 5 (< observed seq 8) — must trigger a follow-up fetch to seq 8.
    resolveFirstFetch?.(
      makeSnapshot("t1", 5, [makeTurn("u1", "hi", "partial", "running")]),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchCount).toBe(2);
    expect(store.getState().projections.t1?.snapshot?.seq).toBe(8);
    expect(store.getState().projections.t1?.snapshot?.turns[0]?.status).toBe(
      "completed",
    );
  });

  test("does not overwrite a fresher backend snapshot with a stale in-flight recovery snapshot", async () => {
    let resolveFetch: ((snap: ThreadSnapshot) => void) | null = null;
    const listeners = new Map<string, (message: StreamMessage) => void>();

    const transport: ThreadStreamTransport = {
      async subscribeThread(threadId, onMessage) {
        listeners.set(threadId, onMessage);
        onMessage({
          type: "snapshot",
          snapshot: makeSnapshot(threadId, 1, [makeTurn("u1", "hi")]),
        });
        return {
          subscriptionId: "sub-1",
          async unsubscribe() {
            listeners.delete(threadId);
          },
        };
      },
      async fetchThreadSnapshot() {
        return new Promise<ThreadSnapshot>((resolve) => {
          resolveFetch = resolve;
        });
      },
    };

    const store = createThreadProjectionStore(transport);
    await store.getState().activateThread("t1");

    // Trigger gap recovery.
    listeners.get("t1")?.({
      type: "event",
      seq: 4,
      change: { type: "textDelta", turnId: "u1", text: "x" },
    });

    // While recovery is in flight, backend pushes an authoritative seq 10 snapshot.
    listeners.get("t1")?.({
      type: "snapshot",
      snapshot: makeSnapshot("t1", 10, [
        makeTurn("u1", "hi", "fresher", "completed"),
      ]),
    });

    // Stale seq 5 fetch resolves afterwards and must not downgrade seq 10.
    resolveFetch?.(
      makeSnapshot("t1", 5, [makeTurn("u1", "hi", "stale", "running")]),
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(store.getState().projections.t1?.snapshot?.seq).toBe(10);
    expect(store.getState().projections.t1?.snapshot?.turns[0]?.response).toBe(
      "fresher",
    );
  });

  test("syncActiveThreadSnapshot clears closed interaction requests monotonically", async () => {
    let fetchedSnapshot = makeSnapshot("t1", 3, [
      makeTurn("u1", "hi", "", "interrupted"),
    ]);
    const transport: ThreadStreamTransport = {
      async subscribeThread(threadId, onMessage) {
        onMessage({
          type: "snapshot",
          snapshot: {
            ...makeSnapshot(threadId, 2, [makeTurn("u1", "hi", "", "running")]),
            requests: [
              {
                id: "req-stale",
                turnId: "u1",
                kind: "approval",
                title: "Bash",
                detail: "{}",
                options: [{ id: "allow", label: "Allow", description: null }],
              },
            ],
          },
        });
        return {
          subscriptionId: "sub-sync",
          async unsubscribe() {},
        };
      },
      async fetchThreadSnapshot() {
        return fetchedSnapshot;
      },
    };

    const store = createThreadProjectionStore(transport);
    await store.getState().activateThread("t1");
    expect(store.getState().projections.t1?.snapshot?.requests).toHaveLength(1);

    await store.getState().syncActiveThreadSnapshot();
    expect(store.getState().projections.t1?.snapshot?.seq).toBe(3);
    expect(store.getState().projections.t1?.snapshot?.requests).toHaveLength(0);

    // An older fetched snapshot must never roll back seq 3.
    fetchedSnapshot = makeSnapshot("t1", 1, [makeTurn("u1", "hi")]);
    await store.getState().syncActiveThreadSnapshot();
    expect(store.getState().projections.t1?.snapshot?.seq).toBe(3);
  });
});
