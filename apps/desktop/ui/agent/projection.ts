/**
 * Pure thread projection reducer for live runtime snapshots and incremental events.
 * Enforces the read-only projection contract from docs/architecture/ui-layer.md:
 * snapshots replace wholesale, deltas apply only on strict seq continuity, and gaps never guess.
 */
import { MAX_CACHED_THREADS } from "@/lib/utils";
import type {
  StreamMessage,
  ThreadChange,
  ThreadSnapshot,
  Turn,
  TurnItem,
  TurnItemDetail,
  TurnStatus,
} from "./types";

/** Upper bound on cached thread projections kept in renderer memory across thread switches. */
export const MAX_CACHED_THREAD_PROJECTIONS = MAX_CACHED_THREADS;

/** Upper bound on on-demand full item details cached per thread in renderer memory; overflow evicts least-recently-used entries. */
export const MAX_CACHED_ITEM_DETAILS_PER_THREAD = 64;

/** Maximum character prefix mirrored from core/src/store.rs when deriving a thread title from its first turn. */
export const THREAD_TITLE_MAX_CHARS = 80;

export type ThreadConnectionStatus =
  | "idle"
  | "connecting"
  | "live"
  | "recovering"
  | "error";

export interface TurnItemDetailEntry {
  status: "loading" | "loaded" | "error";
  detail: TurnItemDetail | null;
  error: string | null;
}

export interface ThreadProjection {
  threadId: string;
  snapshot: ThreadSnapshot | null;
  status: ThreadConnectionStatus;
  error: string | null;
  gapRecoveries: number;
  itemDetails: Record<string, TurnItemDetailEntry>;
  itemDetailOrder: string[];
}

export type ApplyStreamResult =
  | { kind: "replaced"; snapshot: ThreadSnapshot }
  | { kind: "applied"; snapshot: ThreadSnapshot; change: ThreadChange }
  | { kind: "ignored-stale"; snapshot: ThreadSnapshot }
  | { kind: "gap-detected"; expectedSeq: number; receivedSeq: number };

// Builds the composite cache key for one on-demand turn item detail record.
export function turnItemDetailKey(turnId: string, itemId: string): string {
  return `${turnId}:${itemId}`;
}

// Retains only cached details belonging to terminal turns that still exist in the replacement snapshot.
export function pruneTurnItemDetailsForSnapshot(
  itemDetails: Record<string, TurnItemDetailEntry>,
  itemDetailOrder: string[],
  snapshot: ThreadSnapshot,
): {
  itemDetails: Record<string, TurnItemDetailEntry>;
  itemDetailOrder: string[];
} {
  if (itemDetailOrder.length === 0) {
    return { itemDetails, itemDetailOrder };
  }
  const terminalTurnIds = new Set<string>();
  for (const turn of snapshot.turns) {
    if (isTurnStatusTerminal(turn.status)) {
      terminalTurnIds.add(turn.id);
    }
  }
  const nextRecord: Record<string, TurnItemDetailEntry> = {};
  const nextOrder: string[] = [];
  for (const key of itemDetailOrder) {
    const separator = key.indexOf(":");
    const turnId = separator === -1 ? "" : key.slice(0, separator);
    const entry = itemDetails[key];
    if (entry && terminalTurnIds.has(turnId)) {
      nextRecord[key] = entry;
      nextOrder.push(key);
    }
  }
  return { itemDetails: nextRecord, itemDetailOrder: nextOrder };
}

// Checks whether a turn status is still in progress and has not reached a terminal state.
export function isTurnStatusActive(status: TurnStatus): boolean {
  return status === "starting" || status === "running" || status === "stopping";
}

// Checks whether a turn status is terminal (completed, interrupted, or failed).
export function isTurnStatusTerminal(status: TurnStatus): boolean {
  return !isTurnStatusActive(status);
}

// Returns the currently active (non-terminal) turn in a snapshot, or null when idle.
export function getActiveTurn(snapshot: ThreadSnapshot | null): Turn | null {
  if (!snapshot) return null;
  for (let index = snapshot.turns.length - 1; index >= 0; index -= 1) {
    const turn = snapshot.turns[index];
    if (turn && isTurnStatusActive(turn.status)) {
      return turn;
    }
  }
  return null;
}

// Checks whether a snapshot currently has any non-terminal turn in progress.
export function hasActiveTurn(snapshot: ThreadSnapshot | null): boolean {
  return getActiveTurn(snapshot) !== null;
}

// Applies a single stream message against the current snapshot without mutating inputs or calling side-effectful globals.
export function applyStreamMessage(
  current: ThreadSnapshot | null,
  message: StreamMessage,
  nowMs?: number,
): ApplyStreamResult {
  // Snapshots always replace prior state wholesale and are never merged with stale turns.
  if (message.type === "snapshot") {
    return { kind: "replaced", snapshot: message.snapshot };
  }

  if (current === null) {
    return {
      kind: "gap-detected",
      expectedSeq: 1,
      receivedSeq: message.seq,
    };
  }

  if (message.seq <= current.seq) {
    return { kind: "ignored-stale", snapshot: current };
  }

  if (message.seq !== current.seq + 1) {
    return {
      kind: "gap-detected",
      expectedSeq: current.seq + 1,
      receivedSeq: message.seq,
    };
  }

  const next = applyThreadChange(current, message.seq, message.change, nowMs);
  if (!next) {
    return {
      kind: "gap-detected",
      expectedSeq: current.seq + 1,
      receivedSeq: message.seq,
    };
  }

  return { kind: "applied", snapshot: next, change: message.change };
}

// Upserts one TurnItem inside a turn's ordered item array without mutating the input array.
function upsertTurnItem(items: TurnItem[], nextItem: TurnItem): TurnItem[] {
  const existingIndex = items.findIndex((item) => item.id === nextItem.id);
  if (existingIndex === -1) {
    return [...items, nextItem];
  }
  const copy = items.slice();
  copy[existingIndex] = nextItem;
  return copy;
}

// Updates one turn inside a snapshot by ID without mutating inputs, returning null when the turn is missing.
function updateTurnById(
  current: ThreadSnapshot,
  nextSeq: number,
  turnId: string,
  updater: (target: Turn) => Turn | null,
  bumpUpdatedAt?: number,
): ThreadSnapshot | null {
  const index = current.turns.findIndex((turn) => turn.id === turnId);
  if (index === -1) return null;
  const target = current.turns[index];
  if (!target) return null;
  const updated = updater(target);
  if (!updated) return null;
  const turns = current.turns.slice();
  turns[index] = updated;
  return {
    ...current,
    seq: nextSeq,
    thread:
      bumpUpdatedAt !== undefined
        ? { ...current.thread, updatedAt: bumpUpdatedAt }
        : current.thread,
    turns,
  };
}

// Applies one contiguous ThreadChange onto an existing snapshot, returning null if a target turn or item is missing.
function applyThreadChange(
  current: ThreadSnapshot,
  nextSeq: number,
  change: ThreadChange,
  nowMs?: number,
): ThreadSnapshot | null {
  switch (change.type) {
    case "turnAdded": {
      const exists = current.turns.some((turn) => turn.id === change.turn.id);
      const turns = exists ? current.turns : [...current.turns, change.turn];
      // Mirror core/src/store.rs: locked titles never get overwritten by the first prompt.
      const derivedTitle = current.thread.titleLocked
        ? current.thread.title
        : (current.thread.title ??
          change.turn.prompt.slice(0, THREAD_TITLE_MAX_CHARS));
      return {
        ...current,
        seq: nextSeq,
        thread: {
          ...current.thread,
          title: derivedTitle,
          updatedAt: nowMs ?? current.thread.updatedAt,
        },
        turns,
      };
    }
    case "textDelta": {
      return updateTurnById(current, nextSeq, change.turnId, (target) => {
        const existingItemIndex = target.items.findIndex(
          (item) => item.id === change.itemId && item.kind === "assistant_text",
        );
        let nextItems: TurnItem[];
        if (existingItemIndex === -1) {
          nextItems = [
            ...target.items,
            {
              kind: "assistant_text",
              id: change.itemId,
              text: change.text,
              createdAt: nowMs ?? target.startedAt,
            },
          ];
        } else {
          const existingItem = target.items[existingItemIndex];
          if (existingItem?.kind !== "assistant_text") return null;
          nextItems = target.items.slice();
          nextItems[existingItemIndex] = {
            ...existingItem,
            text: existingItem.text + change.text,
          };
        }
        return {
          ...target,
          response: target.response + change.text,
          items: nextItems,
        };
      });
    }
    case "turnItemUpserted": {
      return updateTurnById(current, nextSeq, change.turnId, (target) => ({
        ...target,
        items: upsertTurnItem(target.items, change.item),
      }));
    }
    case "turnItemDelta": {
      return updateTurnById(current, nextSeq, change.turnId, (target) => {
        const itemIndex = target.items.findIndex(
          (item) => item.id === change.itemId,
        );
        if (itemIndex === -1) return null;
        const existingItem = target.items[itemIndex];
        if (!existingItem) return null;

        let updatedItem: TurnItem | null = null;
        if (
          change.field === "reasoning_text" &&
          existingItem.kind === "reasoning"
        ) {
          updatedItem = {
            ...existingItem,
            text: change.replace
              ? change.text
              : existingItem.text + change.text,
            truncated: change.truncated,
          };
        } else if (
          change.field === "tool_output" &&
          existingItem.kind === "tool_call"
        ) {
          updatedItem = {
            ...existingItem,
            output: change.replace
              ? change.text
              : (existingItem.output ?? "") + change.text,
            outputTruncated: change.truncated,
          };
        }
        if (!updatedItem) return null;

        const nextItems = target.items.slice();
        nextItems[itemIndex] = updatedItem;
        return { ...target, items: nextItems };
      });
    }
    case "planUpdated": {
      return {
        ...current,
        seq: nextSeq,
        plan: change.plan,
      };
    }
    case "turnState": {
      return updateTurnById(
        current,
        nextSeq,
        change.turnId,
        (target) => ({
          ...target,
          status: change.status,
          error: change.error,
          failure: change.failure ?? target.failure,
          completedAt: change.completedAt ?? target.completedAt,
        }),
        nowMs ?? current.thread.updatedAt,
      );
    }
    case "interactionOpened": {
      const exists = current.requests.some(
        (req) => req.id === change.request.id,
      );
      const requests = exists
        ? current.requests
        : [...current.requests, change.request];
      return {
        ...current,
        seq: nextSeq,
        requests,
      };
    }
    case "interactionClosed": {
      return {
        ...current,
        seq: nextSeq,
        requests: current.requests.filter((req) => req.id !== change.requestId),
      };
    }
    case "threadMetadataUpdated": {
      return {
        ...current,
        seq: nextSeq,
        thread: {
          ...current.thread,
          title: change.title,
          titleLocked: change.titleLocked,
          pinnedAt: change.pinnedAt,
          archivedAt: change.archivedAt,
        },
      };
    }
  }
}

// Checks whether a thread change affects sidebar metadata (title, pin/archive flags, recency, or terminal state).
export function changeAffectsThreadMetadata(change: ThreadChange): boolean {
  if (change.type === "turnAdded" || change.type === "threadMetadataUpdated") {
    return true;
  }
  if (change.type === "turnState" && isTurnStatusTerminal(change.status)) {
    return true;
  }
  return false;
}
