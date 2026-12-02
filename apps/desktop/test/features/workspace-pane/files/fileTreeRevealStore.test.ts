/**
 * Unit tests for `fileTreeRevealStore` queuing cross-tab "Reveal in File Tree" requests.
 * Verifies monotonic nonces across clear/re-request cycles, nonce-guarded clearing, and reset.
 */

import { describe, expect, test } from "bun:test";
import { createFileTreeRevealStore } from "@/features/workspace-pane/file-tree/fileTreeRevealStore";

describe("fileTreeRevealStore", () => {
  test("queues reveals with monotonic nonces and guards clear against stale nonces", () => {
    const store = createFileTreeRevealStore();

    store.getState().requestReveal("", "src/a.ts");
    expect(store.getState().pendingReveal).toBeNull();

    store.getState().requestReveal("ws-1", "src/a.ts");
    expect(store.getState().pendingReveal).toEqual({
      workspaceId: "ws-1",
      path: "src/a.ts",
      nonce: 1,
    });

    // Clearing with a mismatched nonce leaves the current reveal untouched.
    store.getState().clearPendingReveal(99);
    expect(store.getState().pendingReveal?.nonce).toBe(1);

    // Clearing with the matching nonce clears it, and the next reveal increments monotonically.
    store.getState().clearPendingReveal(1);
    expect(store.getState().pendingReveal).toBeNull();

    store.getState().requestReveal("ws-1", "src/b.ts");
    expect(store.getState().pendingReveal).toEqual({
      workspaceId: "ws-1",
      path: "src/b.ts",
      nonce: 2,
    });

    store.getState().reset();
    expect(store.getState().pendingReveal).toBeNull();
  });
});
