/**
 * Verifies bounded per-thread send-error eviction and active-thread protection in shellStore.
 */
import { describe, expect, test } from "bun:test";
import { MAX_CACHED_THREADS } from "@/lib/utils";
import { useShellStore } from "./shellStore";

describe("shellStore threadSendErrors bound", () => {
  test("caps threadSendErrors at 20 and evicts oldest non-active thread on the 21st entry", () => {
    useShellStore.getState().selectThread("t-1");
    for (let i = 1; i <= MAX_CACHED_THREADS; i += 1) {
      useShellStore.getState().setThreadSendError(`t-${i}`, `error-${i}`);
    }
    expect(Object.keys(useShellStore.getState().threadSendErrors)).toHaveLength(
      MAX_CACHED_THREADS,
    );

    // 21st thread evicts t-2 while preserving the active thread t-1.
    useShellStore
      .getState()
      .setThreadSendError(`t-${MAX_CACHED_THREADS + 1}`, "error-21");
    const errors = useShellStore.getState().threadSendErrors;
    expect(Object.keys(errors)).toHaveLength(MAX_CACHED_THREADS);
    expect(errors["t-1"]).toBe("error-1");
    expect(errors["t-2"]).toBeUndefined();
    expect(errors[`t-${MAX_CACHED_THREADS + 1}`]).toBe("error-21");

    // Clean up test entries from singleton store.
    for (const id of Object.keys(errors)) {
      useShellStore.getState().setThreadSendError(id, null);
    }
    useShellStore.getState().selectThread(null);
  });

  test("clears ephemeral drafts and send errors for a deleted thread without touching siblings", () => {
    useShellStore.getState().setThreadDraft("t-del", "unsent draft");
    useShellStore.getState().setThreadDraft("t-keep", "keep me");
    useShellStore.getState().setThreadSendError("t-del", "err-del");
    useShellStore.getState().setThreadSendError("t-keep", "err-keep");

    useShellStore.getState().clearThreadEphemeralState("t-del");

    const state = useShellStore.getState();
    expect(state.threadDrafts["t-del"]).toBeUndefined();
    expect(state.threadSendErrors["t-del"]).toBeUndefined();
    expect(state.threadDrafts["t-keep"]).toBe("keep me");
    expect(state.threadSendErrors["t-keep"]).toBe("err-keep");

    useShellStore.getState().clearThreadEphemeralState("t-keep");
  });
});
