/**
 * Behavior tests for timeline row projection, bounded row-height & scroll caches, scroll anchoring, in-thread search, and idempotent turn submission.
 */
import { describe, expect, test } from "bun:test";
import type { Turn } from "@/agent/types";
import {
  computeNextAnchorOnScroll,
  isNearBottom,
  ThreadScrollMemory,
} from "./scrollAnchor";
import {
  buildTimelineRows,
  findTimelineMatches,
  splitTextByMatches,
  stepSearchMatchIndex,
} from "./timelineModel";
import {
  DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
  MAX_ROW_HEIGHT_CACHE_ENTRIES,
  TimelineRowHeightCache,
} from "./timelineRowHeightCache";
import {
  dispatchIdempotentTurn,
  TurnSubmitGuard,
  TurnSubmitRegistry,
} from "./turnSubmitGuard";

// Builds a Turn fixture for timeline and search tests.
function turn(id: string, prompt: string, response: string): Turn {
  return {
    id,
    prompt,
    response,
    status: "completed",
    error: null,
    items: response
      ? [
          {
            kind: "assistant_text",
            id: `text-${id}-0`,
            text: response,
            createdAt: 1000,
          },
        ]
      : [],
    failure: null,
    startedAt: 1000,
    completedAt: 1100,
  };
}

describe("timelineModel and in-thread search", () => {
  test("projects 200 and 201 turns into ordered user and assistant rows", () => {
    const turns = Array.from({ length: 201 }, (_, i) =>
      turn(`t-${i}`, `Ask ${i}`, `Answer ${i}`),
    );
    const rows = buildTimelineRows(turns);
    expect(rows).toHaveLength(402);
    expect(rows[0]).toMatchObject({
      key: "t-0:user",
      kind: "user",
      text: "Ask 0",
    });
    expect(rows[1]).toMatchObject({
      key: "t-0:assistant",
      kind: "assistant",
      text: "Answer 0",
    });
    expect(rows[401]).toMatchObject({
      key: "t-200:assistant",
      kind: "assistant",
      text: "Answer 200",
    });
  });

  test("finds case-insensitive matches across user and assistant rows and wraps navigation", () => {
    const rows = buildTimelineRows([
      turn("t-1", "Inspect Claude adapter", "Claude bridge streams deltas"),
      turn("t-2", "Check virtualization", "No hit here"),
      turn("t-3", "Final claude check", "All good"),
    ]);

    const matches = findTimelineMatches(rows, "CLAUDE");
    expect(matches).toHaveLength(3);
    expect(matches.map((m) => m.rowKey)).toEqual([
      "t-1:user",
      "t-1:assistant",
      "t-3:user",
    ]);

    expect(stepSearchMatchIndex(0, 3, 1)).toBe(1);
    expect(stepSearchMatchIndex(2, 3, 1)).toBe(0);
    expect(stepSearchMatchIndex(0, 3, -1)).toBe(2);

    const segments = splitTextByMatches(
      "Inspect Claude adapter",
      matches.filter((m) => m.rowIndex === 0),
      0,
    );
    expect(segments).toEqual([
      { start: 0, text: "Inspect ", highlighted: false, active: false },
      { start: 8, text: "Claude", highlighted: true, active: true },
      { start: 14, text: " adapter", highlighted: false, active: false },
    ]);
  });
});

describe("TimelineRowHeightCache", () => {
  test("retains exact 4000 entries and evicts oldest entry at 4001 while refreshing touched keys", () => {
    const cache = new TimelineRowHeightCache();
    for (let i = 0; i < MAX_ROW_HEIGHT_CACHE_ENTRIES; i += 1) {
      cache.set(`row-${i}`, 60 + (i % 40));
    }
    expect(cache.size).toBe(MAX_ROW_HEIGHT_CACHE_ENTRIES);

    // Refresh row-0 so row-1 becomes the oldest eviction candidate.
    cache.set("row-0", 120);
    cache.set("row-overflow", 95);

    expect(cache.size).toBe(MAX_ROW_HEIGHT_CACHE_ENTRIES);
    expect(cache.get("row-0")).toBe(120);
    expect(cache.get("row-1")).toBeUndefined();
    expect(cache.estimate("row-1")).toBe(DEFAULT_ROW_HEIGHT_ESTIMATE_PX);
    expect(cache.estimate("row-overflow")).toBe(95);
  });
});

describe("scrollAnchor and ThreadScrollMemory", () => {
  test("unpins when user scrolls upward and re-pins when returning near bottom", () => {
    expect(
      isNearBottom({ scrollTop: 970, clientHeight: 400, scrollHeight: 1400 }),
    ).toBe(true);
    expect(
      isNearBottom({ scrollTop: 700, clientHeight: 400, scrollHeight: 1400 }),
    ).toBe(false);

    // Streaming grows scrollHeight while pinned and scrollTop has not moved upward: stay pinned.
    const stayedPinned = computeNextAnchorOnScroll(
      { pinnedToBottom: true, scrollTop: 1000 },
      { scrollTop: 1000, clientHeight: 400, scrollHeight: 1650 },
      null,
    );
    expect(stayedPinned.pinnedToBottom).toBe(true);

    // Even when a programmatic auto-scroll targeted scrollTop=1250, a user scrollbar drag/PageUp to 720 unpins immediately.
    const draggedUpDuringStream = computeNextAnchorOnScroll(
      { pinnedToBottom: true, scrollTop: 1250 },
      { scrollTop: 720, clientHeight: 400, scrollHeight: 1650 },
      1250,
    );
    expect(draggedUpDuringStream.pinnedToBottom).toBe(false);
    expect(draggedUpDuringStream.scrollTop).toBe(720);

    // Matching programmatic scroll target preserves pin state without spurious unpin.
    const matchedProgrammatic = computeNextAnchorOnScroll(
      { pinnedToBottom: false, scrollTop: 720 },
      { scrollTop: 300, clientHeight: 400, scrollHeight: 1650 },
      300,
    );
    expect(matchedProgrammatic.pinnedToBottom).toBe(false);

    // User scrolls up from bottom: must unpin so incoming deltas do not hijack scroll.
    const unpinned = computeNextAnchorOnScroll(
      { pinnedToBottom: true, scrollTop: 1000 },
      { scrollTop: 720, clientHeight: 400, scrollHeight: 1400 },
      null,
    );
    expect(unpinned.pinnedToBottom).toBe(false);
    expect(unpinned.scrollTop).toBe(720);

    // Streaming grows scrollHeight while unpinned: must stay unpinned.
    const stillUnpinned = computeNextAnchorOnScroll(
      unpinned,
      { scrollTop: 720, clientHeight: 400, scrollHeight: 2200 },
      null,
    );
    expect(stillUnpinned.pinnedToBottom).toBe(false);

    // User scrolls back to bottom: re-pins.
    const repinned = computeNextAnchorOnScroll(
      stillUnpinned,
      { scrollTop: 1790, clientHeight: 400, scrollHeight: 2200 },
      null,
    );
    expect(repinned.pinnedToBottom).toBe(true);
  });

  test("preserves per-thread reading positions up to the 20-thread LRU cap", () => {
    const memory = new ThreadScrollMemory(20);
    for (let i = 1; i <= 20; i += 1) {
      memory.save(`t-${i}`, { pinnedToBottom: false, scrollTop: i * 100 });
    }
    expect(memory.get("t-1")).toEqual({
      pinnedToBottom: false,
      scrollTop: 100,
    });

    // 21st thread evicts least recently saved thread (t-1).
    memory.save("t-21", { pinnedToBottom: true, scrollTop: 0 });
    expect(memory.get("t-1")).toBeUndefined();
    expect(memory.get("t-21")).toEqual({ pinnedToBottom: true, scrollTop: 0 });
  });
});

describe("TurnSubmitGuard", () => {
  test("prevents rapid duplicate sends and preserves turnId across retry of identical draft", () => {
    let counter = 0;
    const guard = new TurnSubmitGuard(() => `turn-${++counter}`);

    const first = guard.begin("Explain core/src/lib.rs");
    expect(first).toEqual({
      turnId: "turn-1",
      prompt: "Explain core/src/lib.rs",
    });

    // Rapid second click while in-flight is rejected.
    expect(guard.begin("Explain core/src/lib.rs")).toBeNull();

    // Transient failure releases lock while preserving the idempotent turnId for unchanged draft.
    guard.fail();
    const retry = guard.begin("Explain core/src/lib.rs");
    expect(retry).toEqual({
      turnId: "turn-1",
      prompt: "Explain core/src/lib.rs",
    });

    // Completion resets so the next send gets a fresh turnId.
    guard.succeed();
    const next = guard.begin("Second question");
    expect(next).toEqual({ turnId: "turn-2", prompt: "Second question" });
  });

  test("preserves failed turnId across Home-to-Thread handoff and clears draft before unlocking", async () => {
    let counter = 0;
    const registry = new TurnSubmitRegistry(20, () => `turn-${++counter}`);

    // Simulate HomeView handing off a failed first-turn submission to the created thread.
    registry.seedPending("thread-1", "Inspect repo", "home-turn-1");
    const threadGuard = registry.get("thread-1");

    let liveDraft = "Inspect repo";
    const sentTurnIds: string[] = [];

    // First dispatch clears liveDraft inside onSuccess before unlocking the guard.
    const sent = await dispatchIdempotentTurn({
      guard: threadGuard,
      threadId: "thread-1",
      readDraft: () => liveDraft,
      send: async ({ turnId }) => {
        sentTurnIds.push(turnId);
      },
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onSuccess: () => {
        liveDraft = "";
      },
      onFailure: () => {},
      fallbackError: "failed",
    });

    expect(sent).toBe(true);
    expect(sentTurnIds).toEqual(["home-turn-1"]);

    // Immediate back-to-back call sees cleared liveDraft and does not fire a second send.
    const duplicate = await dispatchIdempotentTurn({
      guard: threadGuard,
      threadId: "thread-1",
      readDraft: () => liveDraft,
      send: async ({ turnId }) => {
        sentTurnIds.push(turnId);
      },
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onSuccess: () => {},
      onFailure: () => {},
      fallbackError: "failed",
    });
    expect(duplicate).toBe(false);
    expect(sentTurnIds).toEqual(["home-turn-1"]);
  });
});
