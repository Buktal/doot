/**
 * Read-only Zustand projection store for live conversation threads.
 * Only the subscription and snapshot-recovery callbacks inside this module write projections; UI components read via selectors.
 */
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { extractErrorMessage, upsertLruRecord } from "@/lib/utils";
import {
  fetchThreadSnapshot,
  subscribeThread,
  type ThreadSubscriptionHandle,
} from "./client";
import {
  applyStreamMessage,
  changeAffectsThreadMetadata,
  MAX_CACHED_THREAD_PROJECTIONS,
  type ThreadProjection,
} from "./projection";
import type { StreamMessage, ThreadSnapshot } from "./types";

export interface ThreadStreamTransport {
  subscribeThread: (
    threadId: string,
    onMessage: (message: StreamMessage) => void,
  ) => Promise<ThreadSubscriptionHandle>;
  fetchThreadSnapshot: (threadId: string) => Promise<ThreadSnapshot>;
}

export interface ThreadProjectionStoreState {
  activeThreadId: string | null;
  projections: Record<string, ThreadProjection>;
  projectionOrder: string[];
  activateThread: (threadId: string | null) => Promise<void>;
  retryActiveSubscription: () => Promise<void>;
  syncActiveThreadSnapshot: () => Promise<void>;
  subscribeMetadataChanges: (
    listener: (threadId: string) => void,
  ) => () => void;
}

// Creates an isolated read-only thread projection store bound to the given stream transport.
export function createThreadProjectionStore(
  transport: ThreadStreamTransport,
  maxCachedThreads: number = MAX_CACHED_THREAD_PROJECTIONS,
) {
  // Generation counter discards stale async completions when threads switch rapidly.
  let generation = 0;
  let activeHandle: ThreadSubscriptionHandle | null = null;
  let recoveringGeneration: number | null = null;
  // Tracks the highest seq observed during an in-flight gap recovery so trailing events trigger a follow-up sync.
  let highestGapSeq = 0;
  const metadataListeners = new Set<(threadId: string) => void>();

  // Notifies external observers (such as React Query thread lists) when title or terminal state changed.
  function notifyMetadataChanged(threadId: string): void {
    for (const listener of metadataListeners) {
      listener(threadId);
    }
  }

  // Safely closes the currently open runtime subscription if any.
  async function releaseActiveHandle(): Promise<void> {
    const handle = activeHandle;
    activeHandle = null;
    if (handle) {
      await handle.unsubscribe();
    }
  }

  const store = createStore<ThreadProjectionStoreState>((set, get) => {
    // Updates one thread projection while enforcing the bounded LRU cache cap.
    function writeProjection(
      threadId: string,
      updater: (previous: ThreadProjection | undefined) => ThreadProjection,
    ): void {
      set((state) => {
        const nextEntry = updater(state.projections[threadId]);
        const { record, order } = upsertLruRecord(
          state.projections,
          state.projectionOrder,
          threadId,
          nextEntry,
          state.activeThreadId,
          maxCachedThreads,
        );
        return {
          projections: record,
          projectionOrder: order,
        };
      });
    }

    // Fetches an authoritative snapshot and commits it monotonically without downgrading a fresher seq.
    async function fetchAndCommitMonotonicSnapshot(
      threadId: string,
      expectedGen: number,
      nextStatus: (
        prev: ThreadProjection | undefined,
      ) => ThreadProjection["status"],
    ): Promise<ThreadSnapshot | null> {
      const fetched = await transport.fetchThreadSnapshot(threadId);
      if (generation !== expectedGen) return null;

      // Never overwrite a fresher backend snapshot that arrived while fetchThreadSnapshot was in flight.
      const current = get().projections[threadId]?.snapshot ?? null;
      const authoritative =
        current !== null && current.seq > fetched.seq ? current : fetched;

      writeProjection(threadId, (prev) => ({
        threadId,
        snapshot: authoritative,
        status: nextStatus(prev),
        error: null,
        gapRecoveries: prev?.gapRecoveries ?? 0,
      }));
      notifyMetadataChanged(threadId);
      return authoritative;
    }

    // Re-fetches an authoritative snapshot on seq gap without guessing, preserving monotonicity and catching trailing gaps.
    async function recoverGap(
      threadId: string,
      expectedGen: number,
      observedSeq: number,
    ): Promise<void> {
      highestGapSeq = Math.max(highestGapSeq, observedSeq);
      if (recoveringGeneration === expectedGen) return;
      recoveringGeneration = expectedGen;

      writeProjection(threadId, (prev) => ({
        threadId,
        snapshot: prev?.snapshot ?? null,
        status: "recovering",
        error: null,
        gapRecoveries: (prev?.gapRecoveries ?? 0) + 1,
      }));

      let followUpSeq = 0;
      try {
        const authoritative = await fetchAndCommitMonotonicSnapshot(
          threadId,
          expectedGen,
          () => "live",
        );
        if (!authoritative) return;

        if (highestGapSeq > authoritative.seq) {
          followUpSeq = highestGapSeq;
        }
      } catch (error) {
        if (generation !== expectedGen) return;
        writeProjection(threadId, (prev) => ({
          threadId,
          snapshot: prev?.snapshot ?? null,
          status: "error",
          error: extractErrorMessage(error),
          gapRecoveries: prev?.gapRecoveries ?? 1,
        }));
      } finally {
        if (recoveringGeneration === expectedGen) {
          recoveringGeneration = null;
        }
      }

      // If newer events arrived while fetching an older snapshot, run one follow-up fetch so no tail is missed.
      if (followUpSeq > 0 && generation === expectedGen) {
        await recoverGap(threadId, expectedGen, followUpSeq);
      }
    }

    // Handles each incoming stream frame strictly for the current subscription generation.
    function handleStreamMessage(
      threadId: string,
      expectedGen: number,
      message: StreamMessage,
    ): void {
      if (generation !== expectedGen) return;
      const current = get().projections[threadId]?.snapshot ?? null;
      const result = applyStreamMessage(current, message, Date.now());

      if (result.kind === "replaced") {
        highestGapSeq = Math.max(highestGapSeq, result.snapshot.seq);
        writeProjection(threadId, (prev) => ({
          threadId,
          snapshot: result.snapshot,
          status: "live",
          error: null,
          gapRecoveries: prev?.gapRecoveries ?? 0,
        }));
        return;
      }

      if (result.kind === "applied") {
        writeProjection(threadId, (prev) => ({
          threadId,
          snapshot: result.snapshot,
          status: "live",
          error: null,
          gapRecoveries: prev?.gapRecoveries ?? 0,
        }));
        if (changeAffectsThreadMetadata(result.change)) {
          notifyMetadataChanged(threadId);
        }
        return;
      }

      if (result.kind === "gap-detected") {
        void recoverGap(threadId, expectedGen, result.receivedSeq);
      }
    }

    // Opens a subscription for one thread under the current generation token.
    async function openSubscription(
      threadId: string,
      expectedGen: number,
    ): Promise<void> {
      writeProjection(threadId, (prev) => ({
        threadId,
        snapshot: prev?.snapshot ?? null,
        status: "connecting",
        error: null,
        gapRecoveries: prev?.gapRecoveries ?? 0,
      }));

      try {
        const handle = await transport.subscribeThread(threadId, (message) =>
          handleStreamMessage(threadId, expectedGen, message),
        );
        if (generation !== expectedGen) {
          await handle.unsubscribe();
          return;
        }
        activeHandle = handle;
      } catch (error) {
        if (generation !== expectedGen) return;
        writeProjection(threadId, (prev) => ({
          threadId,
          snapshot: prev?.snapshot ?? null,
          status: "error",
          error: extractErrorMessage(error),
          gapRecoveries: prev?.gapRecoveries ?? 0,
        }));
      }
    }

    // Resets the generation token, closes any prior handle, and opens a fresh subscription when threadId is non-null.
    async function resetAndSubscribe(threadId: string | null): Promise<void> {
      generation += 1;
      const currentGen = generation;
      recoveringGeneration = null;
      highestGapSeq = 0;
      set({ activeThreadId: threadId });
      await releaseActiveHandle();
      if (threadId === null || generation !== currentGen) return;
      await openSubscription(threadId, currentGen);
    }

    return {
      activeThreadId: null,
      projections: {},
      projectionOrder: [],

      // Switches the sole active subscription to threadId (or releases it when null).
      activateThread: async (threadId) => {
        if (
          threadId !== null &&
          get().activeThreadId === threadId &&
          activeHandle !== null &&
          get().projections[threadId]?.status !== "error"
        ) {
          return;
        }
        await resetAndSubscribe(threadId);
      },

      // Retries subscribing to the currently active thread after a connection or recovery failure.
      retryActiveSubscription: async () => {
        const threadId = get().activeThreadId;
        if (!threadId) return;
        await resetAndSubscribe(threadId);
      },

      // Pulls an authoritative monotonic snapshot for the active thread (e.g. after a stale interaction rejection).
      syncActiveThreadSnapshot: async () => {
        const threadId = get().activeThreadId;
        if (!threadId) return;
        try {
          await fetchAndCommitMonotonicSnapshot(threadId, generation, (prev) =>
            prev?.status === "error" ? "live" : (prev?.status ?? "live"),
          );
        } catch {
          // Keep the existing projection intact if an opportunistic re-sync fails.
        }
      },

      // Registers a listener invoked whenever a subscribed thread's title or terminal status updates.
      subscribeMetadataChanges: (listener) => {
        metadataListeners.add(listener);
        return () => {
          metadataListeners.delete(listener);
        };
      },
    };
  });

  return store;
}

const defaultTransport: ThreadStreamTransport = {
  subscribeThread,
  fetchThreadSnapshot,
};

/** Singleton read-only thread projection store shared across the desktop renderer. */
export const threadProjectionStore = createThreadProjectionStore(
  defaultTransport,
  MAX_CACHED_THREAD_PROJECTIONS,
);

// React selector hook exposing read-only projection state for one thread.
export function useThreadProjection(
  threadId: string | null,
): ThreadProjection | null {
  return useStore(threadProjectionStore, (state) =>
    threadId ? (state.projections[threadId] ?? null) : null,
  );
}
