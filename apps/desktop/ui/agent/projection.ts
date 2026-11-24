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
  TurnStatus,
} from "./types";

/** Upper bound on cached thread projections kept in renderer memory across thread switches. */
export const MAX_CACHED_THREAD_PROJECTIONS = MAX_CACHED_THREADS;

/** Maximum character prefix mirrored from core/src/store.rs when deriving a thread title from its first turn. */
export const THREAD_TITLE_MAX_CHARS = 80;

export type ThreadConnectionStatus =
  | "idle"
  | "connecting"
  | "live"
  | "recovering"
  | "error";

export interface ThreadProjection {
  threadId: string;
  snapshot: ThreadSnapshot | null;
  status: ThreadConnectionStatus;
  error: string | null;
  gapRecoveries: number;
}

export type ApplyStreamResult =
  | { kind: "replaced"; snapshot: ThreadSnapshot }
  | { kind: "applied"; snapshot: ThreadSnapshot; change: ThreadChange }
  | { kind: "ignored-stale"; snapshot: ThreadSnapshot }
  | { kind: "gap-detected"; expectedSeq: number; receivedSeq: number };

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

// Applies one contiguous ThreadChange onto an existing snapshot, returning null if a target turn is missing.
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
      // Mirror core/src/store.rs title derivation (first THREAD_TITLE_MAX_CHARS characters of the first turn prompt).
      const derivedTitle =
        current.thread.title ??
        change.turn.prompt.slice(0, THREAD_TITLE_MAX_CHARS);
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
      const index = current.turns.findIndex(
        (turn) => turn.id === change.turnId,
      );
      if (index === -1) return null;
      const turns = current.turns.slice();
      const target = turns[index];
      if (!target) return null;
      turns[index] = {
        ...target,
        response: target.response + change.text,
      };
      return {
        ...current,
        seq: nextSeq,
        turns,
      };
    }
    case "turnState": {
      const index = current.turns.findIndex(
        (turn) => turn.id === change.turnId,
      );
      if (index === -1) return null;
      const turns = current.turns.slice();
      const target = turns[index];
      if (!target) return null;
      turns[index] = {
        ...target,
        status: change.status,
        error: change.error,
      };
      return {
        ...current,
        seq: nextSeq,
        thread: {
          ...current.thread,
          updatedAt: nowMs ?? current.thread.updatedAt,
        },
        turns,
      };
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
  }
}

// Checks whether a thread change affects sidebar metadata (title, recency, or terminal state).
export function changeAffectsThreadMetadata(change: ThreadChange): boolean {
  if (change.type === "turnAdded") return true;
  if (change.type === "turnState" && isTurnStatusTerminal(change.status)) {
    return true;
  }
  return false;
}
