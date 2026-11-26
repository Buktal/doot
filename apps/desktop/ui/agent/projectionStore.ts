/**
 * Read-only Zustand projection store for live conversation threads and bounded on-demand item details.
 * Only subscription, snapshot-recovery, and detail-fetch callbacks inside this module write projections;
 * UI components read via selectors.
 */
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { extractErrorMessage, upsertLruRecord } from "@/lib/utils";
import {
  fetchThreadSnapshot,
  getThreadHistoryAroundTurn,
  getThreadHistoryPage,
  getTurnItemDetail,
  subscribeThread,
  type ThreadSubscriptionHandle,
} from "./client";
import {
  appendHistoryPage,
  applyAnchoredHistoryPage,
  applyStreamMessage,
  changeAffectsThreadMetadata,
  MAX_CACHED_ITEM_DETAILS_PER_THREAD,
  MAX_CACHED_THREAD_PROJECTIONS,
  prependHistoryPage,
  pruneTurnItemDetailsForSnapshot,
  reconcileIncomingSnapshot,
  type ThreadProjection,
  type TurnItemDetailEntry,
  turnItemDetailKey,
} from "./projection";
import type {
  HistoryPageDirection,
  StreamMessage,
  ThreadHistoryPage,
  ThreadSnapshot,
  TurnItemDetail,
} from "./types";

export interface ThreadStreamTransport {
  subscribeThread: (
    threadId: string,
    onMessage: (message: StreamMessage) => void,
  ) => Promise<ThreadSubscriptionHandle>;
  fetchThreadSnapshot: (threadId: string) => Promise<ThreadSnapshot>;
  getThreadHistoryPage: (params: {
    threadId: string;
    cursor: string;
    direction?: HistoryPageDirection;
  }) => Promise<ThreadHistoryPage>;
  getThreadHistoryAroundTurn: (params: {
    threadId: string;
    turnId: string;
  }) => Promise<ThreadHistoryPage>;
  getTurnItemDetail: (params: {
    threadId: string;
    turnId: string;
    itemId: string;
  }) => Promise<TurnItemDetail>;
}

export interface ActivateThreadOptions {
  anchorTurnId?: string | null;
}

export interface ThreadProjectionStoreState {
  activeThreadId: string | null;
  projections: Record<string, ThreadProjection>;
  projectionOrder: string[];
  activateThread: (
    threadId: string | null,
    options?: ActivateThreadOptions,
  ) => Promise<void>;
  evictThread: (threadId: string) => Promise<void>;
  retryActiveSubscription: () => Promise<void>;
  syncActiveThreadSnapshot: () => Promise<void>;
  loadOlderHistory: (threadId: string) => Promise<boolean>;
  loadNewerHistory: (threadId: string) => Promise<boolean>;
  loadHistoryAroundTurn: (threadId: string, turnId: string) => Promise<boolean>;
  jumpToLatestHistory: (threadId: string) => Promise<void>;
  clearAnchoredTurn: (threadId: string) => void;
  loadTurnItemDetail: (
    threadId: string,
    turnId: string,
    itemId: string,
  ) => Promise<TurnItemDetail | null>;
  subscribeMetadataChanges: (
    listener: (threadId: string) => void,
  ) => () => void;
}

// Builds a ThreadProjection entry while preserving existing detail caches and pagination flags unless overridden.
function buildProjectionEntry(
  threadId: string,
  previous: ThreadProjection | undefined,
  fields: {
    snapshot?: ThreadSnapshot | null;
    status: ThreadProjection["status"];
    error: string | null;
    gapRecoveries?: number;
    pruneForSnapshot?: ThreadSnapshot;
    hasNewerHistory?: boolean;
    newerCursor?: string | null;
    loadingOlder?: boolean;
    loadingNewer?: boolean;
    historyError?: string | null;
    anchoredTurnId?: string | null;
  },
): ThreadProjection {
  const details = fields.pruneForSnapshot
    ? pruneTurnItemDetailsForSnapshot(
        previous?.itemDetails ?? {},
        previous?.itemDetailOrder ?? [],
        fields.pruneForSnapshot,
      )
    : {
        itemDetails: previous?.itemDetails ?? {},
        itemDetailOrder: previous?.itemDetailOrder ?? [],
      };
  return {
    threadId,
    snapshot:
      fields.snapshot !== undefined
        ? fields.snapshot
        : (previous?.snapshot ?? null),
    status: fields.status,
    error: fields.error,
    gapRecoveries: fields.gapRecoveries ?? previous?.gapRecoveries ?? 0,
    itemDetails: details.itemDetails,
    itemDetailOrder: details.itemDetailOrder,
    hasNewerHistory:
      fields.hasNewerHistory ?? previous?.hasNewerHistory ?? false,
    newerCursor:
      fields.newerCursor !== undefined
        ? fields.newerCursor
        : (previous?.newerCursor ?? null),
    loadingOlder: fields.loadingOlder ?? previous?.loadingOlder ?? false,
    loadingNewer: fields.loadingNewer ?? previous?.loadingNewer ?? false,
    historyError:
      fields.historyError !== undefined
        ? fields.historyError
        : (previous?.historyError ?? null),
    anchoredTurnId:
      fields.anchoredTurnId !== undefined
        ? fields.anchoredTurnId
        : (previous?.anchoredTurnId ?? null),
  };
}

// Creates an isolated read-only thread projection store bound to the given stream transport.
export function createThreadProjectionStore(
  transport: ThreadStreamTransport,
  maxCachedThreads: number = MAX_CACHED_THREAD_PROJECTIONS,
  maxCachedItemDetailsPerThread: number = MAX_CACHED_ITEM_DETAILS_PER_THREAD,
) {
  // Generation counter discards stale async completions when threads switch rapidly.
  let generation = 0;
  let activeHandle: ThreadSubscriptionHandle | null = null;
  let recoveringGeneration: number | null = null;
  // Tracks the highest seq observed during an in-flight gap recovery so trailing events trigger a follow-up sync.
  let highestGapSeq = 0;
  // Queues a target turn jump to run immediately after the initial subscription snapshot lands for the same generation.
  let pendingAnchor: {
    generation: number;
    threadId: string;
    turnId: string;
  } | null = null;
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

    // Updates one cached item detail entry inside an already-cached thread projection without resurrecting evicted threads.
    function writeItemDetail(
      threadId: string,
      detailKey: string,
      entry: TurnItemDetailEntry,
    ): void {
      set((state) => {
        const existing = state.projections[threadId];
        if (!existing) return state;
        const { record, order } = upsertLruRecord(
          existing.itemDetails,
          existing.itemDetailOrder,
          detailKey,
          entry,
          null,
          maxCachedItemDetailsPerThread,
        );
        return {
          projections: {
            ...state.projections,
            [threadId]: {
              ...existing,
              itemDetails: record,
              itemDetailOrder: order,
            },
          },
        };
      });
    }

    // Fetches an authoritative snapshot and commits it monotonically, preserving contiguous older pages unless resetToLatest is true.
    async function fetchAndCommitMonotonicSnapshot(
      threadId: string,
      expectedGen: number,
      nextStatus: (
        prev: ThreadProjection | undefined,
      ) => ThreadProjection["status"],
      options?: { resetToLatest?: boolean },
    ): Promise<ThreadSnapshot | null> {
      const fetched = await transport.fetchThreadSnapshot(threadId);
      if (generation !== expectedGen) return null;

      // Never overwrite a fresher backend snapshot that arrived while fetchThreadSnapshot was in flight.
      const prevProjection = get().projections[threadId];
      const current = prevProjection?.snapshot ?? null;
      const authoritative =
        current !== null && current.seq > fetched.seq
          ? current
          : options?.resetToLatest
            ? fetched
            : reconcileIncomingSnapshot(
                current,
                fetched,
                prevProjection?.hasNewerHistory ?? false,
              );

      writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          snapshot: authoritative,
          status: nextStatus(prev),
          error: null,
          pruneForSnapshot: authoritative,
          ...(options?.resetToLatest
            ? {
                hasNewerHistory: false,
                newerCursor: null,
                loadingOlder: false,
                loadingNewer: false,
                historyError: null,
                anchoredTurnId: null,
              }
            : {}),
        }),
      );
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

      writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          status: "recovering",
          error: null,
          gapRecoveries: (prev?.gapRecoveries ?? 0) + 1,
        }),
      );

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
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            status: "error",
            error: extractErrorMessage(error),
            gapRecoveries: prev?.gapRecoveries ?? 1,
          }),
        );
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
      const existing = get().projections[threadId];
      const current = existing?.snapshot ?? null;
      const detachedTail = existing?.hasNewerHistory ?? false;
      const result = applyStreamMessage(current, message, Date.now(), {
        detachedTail,
      });

      if (result.kind === "replaced") {
        highestGapSeq = Math.max(highestGapSeq, result.snapshot.seq);
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            snapshot: result.snapshot,
            status: "live",
            error: null,
            pruneForSnapshot: result.snapshot,
            hasNewerHistory: false,
            newerCursor: null,
            anchoredTurnId: null,
          }),
        );
        if (
          pendingAnchor &&
          pendingAnchor.generation === expectedGen &&
          pendingAnchor.threadId === threadId
        ) {
          const targetTurnId = pendingAnchor.turnId;
          pendingAnchor = null;
          void get().loadHistoryAroundTurn(threadId, targetTurnId);
        }
        return;
      }

      if (result.kind === "applied") {
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            snapshot: result.snapshot,
            status: "live",
            error: null,
          }),
        );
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
      writeProjection(threadId, (prev) =>
        buildProjectionEntry(threadId, prev, {
          status: "connecting",
          error: null,
        }),
      );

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
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            status: "error",
            error: extractErrorMessage(error),
          }),
        );
      }
    }

    // Resets the generation token, closes any prior handle, and opens a fresh subscription when threadId is non-null.
    async function resetAndSubscribe(
      threadId: string | null,
      anchorTurnId: string | null = null,
    ): Promise<void> {
      generation += 1;
      const currentGen = generation;
      recoveringGeneration = null;
      highestGapSeq = 0;
      pendingAnchor =
        threadId !== null && anchorTurnId
          ? { generation: currentGen, threadId, turnId: anchorTurnId }
          : null;
      set({ activeThreadId: threadId });
      await releaseActiveHandle();
      if (threadId === null || generation !== currentGen) return;
      await openSubscription(threadId, currentGen);
    }

    return {
      activeThreadId: null,
      projections: {},
      projectionOrder: [],

      // Switches the sole active subscription to threadId (or releases it when null), optionally anchoring on a target turn.
      activateThread: async (threadId, options) => {
        const anchorTurnId = options?.anchorTurnId ?? null;
        if (
          threadId !== null &&
          get().activeThreadId === threadId &&
          activeHandle !== null &&
          get().projections[threadId]?.status !== "error"
        ) {
          if (anchorTurnId) {
            await get().loadHistoryAroundTurn(threadId, anchorTurnId);
          }
          return;
        }
        await resetAndSubscribe(threadId, anchorTurnId);
      },

      // Releases any active subscription for a deleted thread and purges its cached projection and item details.
      evictThread: async (threadId) => {
        if (get().activeThreadId === threadId) {
          generation += 1;
          recoveringGeneration = null;
          highestGapSeq = 0;
          pendingAnchor = null;
          set({ activeThreadId: null });
          await releaseActiveHandle();
        }
        set((state) => {
          if (!(threadId in state.projections)) return state;
          const nextProjections = { ...state.projections };
          delete nextProjections[threadId];
          return {
            projections: nextProjections,
            projectionOrder: state.projectionOrder.filter(
              (id) => id !== threadId,
            ),
          };
        });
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

      // Loads the next older history page via cursor and prepends it ahead of currently loaded turns.
      loadOlderHistory: async (threadId) => {
        const currentProj = get().projections[threadId];
        const snapshot = currentProj?.snapshot;
        if (
          !currentProj ||
          !snapshot?.hasMoreHistory ||
          !snapshot.olderCursor ||
          currentProj.loadingOlder
        ) {
          return false;
        }
        const requestCursor = snapshot.olderCursor;
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            status: prev?.status ?? "live",
            error: prev?.error ?? null,
            loadingOlder: true,
            historyError: null,
          }),
        );
        try {
          const page = await transport.getThreadHistoryPage({
            threadId,
            cursor: requestCursor,
            direction: "older",
          });
          const latestProj = get().projections[threadId];
          if (!latestProj?.snapshot) return false;
          // Discard stale page completion if the thread was replaced with a different anchor window mid-flight.
          if (latestProj.snapshot.olderCursor !== requestCursor) {
            writeProjection(threadId, (prev) =>
              buildProjectionEntry(threadId, prev, {
                status: prev?.status ?? "live",
                error: prev?.error ?? null,
                loadingOlder: false,
              }),
            );
            return false;
          }
          const merged = prependHistoryPage(latestProj.snapshot, page);
          writeProjection(threadId, (prev) =>
            buildProjectionEntry(threadId, prev, {
              snapshot: merged,
              status: prev?.status ?? "live",
              error: prev?.error ?? null,
              loadingOlder: false,
              historyError: null,
            }),
          );
          return true;
        } catch (error) {
          if (!(threadId in get().projections)) return false;
          writeProjection(threadId, (prev) =>
            buildProjectionEntry(threadId, prev, {
              status: prev?.status ?? "live",
              error: prev?.error ?? null,
              loadingOlder: false,
              historyError: extractErrorMessage(error),
            }),
          );
          return false;
        }
      },

      // Loads the next newer history page from an anchored window and re-syncs live tail once reached.
      loadNewerHistory: async (threadId) => {
        const currentProj = get().projections[threadId];
        const snapshot = currentProj?.snapshot;
        if (
          !currentProj ||
          !snapshot ||
          !currentProj.hasNewerHistory ||
          !currentProj.newerCursor ||
          currentProj.loadingNewer
        ) {
          return false;
        }
        const requestCursor = currentProj.newerCursor;
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            status: prev?.status ?? "live",
            error: prev?.error ?? null,
            loadingNewer: true,
            historyError: null,
          }),
        );
        try {
          const page = await transport.getThreadHistoryPage({
            threadId,
            cursor: requestCursor,
            direction: "newer",
          });
          const latestProj = get().projections[threadId];
          if (!latestProj?.snapshot) return false;
          if (latestProj.newerCursor !== requestCursor) {
            writeProjection(threadId, (prev) =>
              buildProjectionEntry(threadId, prev, {
                status: prev?.status ?? "live",
                error: prev?.error ?? null,
                loadingNewer: false,
              }),
            );
            return false;
          }
          const appended = appendHistoryPage(latestProj.snapshot, page);
          writeProjection(threadId, (prev) =>
            buildProjectionEntry(threadId, prev, {
              snapshot: appended.snapshot,
              status: prev?.status ?? "live",
              error: prev?.error ?? null,
              hasNewerHistory: appended.hasNewerHistory,
              newerCursor: appended.newerCursor,
              loadingNewer: false,
              historyError: null,
            }),
          );
          if (!appended.hasNewerHistory && get().activeThreadId === threadId) {
            void get().syncActiveThreadSnapshot();
          }
          return true;
        } catch (error) {
          if (!(threadId in get().projections)) return false;
          writeProjection(threadId, (prev) =>
            buildProjectionEntry(threadId, prev, {
              status: prev?.status ?? "live",
              error: prev?.error ?? null,
              loadingNewer: false,
              historyError: extractErrorMessage(error),
            }),
          );
          return false;
        }
      },

      // Loads a contiguous history window centered on turnId (used by cross-page search jumps) or highlights it if already loaded.
      loadHistoryAroundTurn: async (threadId, turnId) => {
        const expectedGen = generation;
        const existing = get().projections[threadId];
        if (existing?.snapshot?.turns.some((turn) => turn.id === turnId)) {
          writeProjection(threadId, (prev) =>
            buildProjectionEntry(threadId, prev, {
              status: prev?.status ?? "live",
              error: prev?.error ?? null,
              anchoredTurnId: turnId,
              historyError: null,
            }),
          );
          return true;
        }
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            status: prev?.status ?? "connecting",
            error: prev?.error ?? null,
            loadingOlder: true,
            historyError: null,
          }),
        );
        try {
          const baseSnapshot =
            get().projections[threadId]?.snapshot ??
            (await transport.fetchThreadSnapshot(threadId));
          if (generation !== expectedGen) return false;
          const page = await transport.getThreadHistoryAroundTurn({
            threadId,
            turnId,
          });
          if (generation !== expectedGen) return false;
          const latestSnapshot =
            get().projections[threadId]?.snapshot ?? baseSnapshot;
          const anchored = applyAnchoredHistoryPage(latestSnapshot, page);
          writeProjection(threadId, (prev) =>
            buildProjectionEntry(threadId, prev, {
              snapshot: anchored.snapshot,
              status:
                prev?.status === "error" ? "live" : (prev?.status ?? "live"),
              error: null,
              pruneForSnapshot: anchored.snapshot,
              hasNewerHistory: anchored.hasNewerHistory,
              newerCursor: anchored.newerCursor,
              loadingOlder: false,
              loadingNewer: false,
              historyError: null,
              anchoredTurnId: anchored.anchoredTurnId ?? turnId,
            }),
          );
          return true;
        } catch (error) {
          if (generation !== expectedGen || !(threadId in get().projections)) {
            return false;
          }
          writeProjection(threadId, (prev) =>
            buildProjectionEntry(threadId, prev, {
              status: prev?.status ?? "live",
              error: prev?.error ?? null,
              loadingOlder: false,
              historyError: extractErrorMessage(error),
            }),
          );
          return false;
        }
      },

      // Resets an anchored historical window back to the authoritative latest live snapshot.
      jumpToLatestHistory: async (threadId) => {
        const expectedGen = generation;
        try {
          await fetchAndCommitMonotonicSnapshot(
            threadId,
            expectedGen,
            (prev) =>
              prev?.status === "error" ? "live" : (prev?.status ?? "live"),
            { resetToLatest: true },
          );
        } catch (error) {
          if (!(threadId in get().projections)) return;
          writeProjection(threadId, (prev) =>
            buildProjectionEntry(threadId, prev, {
              status: prev?.status ?? "live",
              error: prev?.error ?? null,
              historyError: extractErrorMessage(error),
            }),
          );
        }
      },

      // Clears the visual anchored-turn highlight once the user scrolls or dismisses it.
      clearAnchoredTurn: (threadId) => {
        if (!get().projections[threadId]?.anchoredTurnId) return;
        writeProjection(threadId, (prev) =>
          buildProjectionEntry(threadId, prev, {
            status: prev?.status ?? "live",
            error: prev?.error ?? null,
            anchoredTurnId: null,
          }),
        );
      },

      // Fetches and caches the full retained payload of one historical reasoning or tool item on demand.
      loadTurnItemDetail: async (threadId, turnId, itemId) => {
        const projection = get().projections[threadId];
        if (!projection) return null;
        const detailKey = turnItemDetailKey(turnId, itemId);
        const existing = projection.itemDetails[detailKey];
        if (existing?.status === "loaded" && existing.detail) {
          return existing.detail;
        }
        if (existing?.status === "loading") {
          return null;
        }

        writeItemDetail(threadId, detailKey, {
          status: "loading",
          detail: null,
          error: null,
        });

        try {
          const detail = await transport.getTurnItemDetail({
            threadId,
            turnId,
            itemId,
          });
          writeItemDetail(threadId, detailKey, {
            status: "loaded",
            detail,
            error: null,
          });
          return detail;
        } catch (error) {
          writeItemDetail(threadId, detailKey, {
            status: "error",
            detail: null,
            error: extractErrorMessage(error),
          });
          return null;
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
  getThreadHistoryPage,
  getThreadHistoryAroundTurn,
  getTurnItemDetail,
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

// React selector hook exposing the on-demand detail load state for one turn item.
export function useTurnItemDetail(
  threadId: string | null,
  turnId: string,
  itemId: string,
): TurnItemDetailEntry | null {
  const key = turnItemDetailKey(turnId, itemId);
  return useStore(threadProjectionStore, (state) =>
    threadId ? (state.projections[threadId]?.itemDetails[key] ?? null) : null,
  );
}
