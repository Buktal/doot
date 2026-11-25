/**
 * Browser-preview history pagination and anchor-window helpers mirroring core/src/store_history.rs.
 * Keeps `apps/desktop/ui/agent/client.ts` focused on IPC contracts while preserving exact 200-turn / 2 MiB parity outside Tauri.
 */
import type { HistoryPageDirection, ThreadHistoryPage, Turn } from "./types";

/** Mirrored from core/src/store_history.rs::HISTORY_PAGE_MAX_TURNS. */
export const HISTORY_PAGE_MAX_TURNS = 200;

/** Mirrored from core/src/store_history.rs::HISTORY_PAGE_MAX_BYTES. */
export const HISTORY_PAGE_MAX_BYTES = 2 * 1024 * 1024;

const previewTextEncoder = new TextEncoder();

// Encodes one browser-preview turn index and ID into the same v1 cursor format as Rust.
export function encodePreviewCursor(index: number, turnId: string): string {
  return `v1:${index + 1}:${turnId}`;
}

// Decodes a browser-preview v1 cursor back to its turn index or throws on malformed input.
export function decodePreviewCursor(
  turns: readonly Turn[],
  cursor: string,
): number {
  if (!cursor.startsWith("v1:")) {
    throw new Error("历史分页游标无效");
  }
  const rest = cursor.slice(3);
  const sep = rest.indexOf(":");
  if (sep <= 0) {
    throw new Error("历史分页游标无效");
  }
  const rowid = Number.parseInt(rest.slice(0, sep), 10);
  const turnId = rest.slice(sep + 1);
  if (!Number.isInteger(rowid) || rowid <= 0 || turnId.length === 0) {
    throw new Error("历史分页游标无效");
  }
  const byId = turns.findIndex((turn) => turn.id === turnId);
  return byId !== -1 ? byId : Math.min(rowid - 1, turns.length);
}

// Measures the UTF-8 serialized JSON byte footprint of one turn in browser preview mode.
export function previewTurnBytes(turn: Turn): number {
  return previewTextEncoder.encode(JSON.stringify(turn)).byteLength;
}

// Selects a bounded older slice ending strictly before endExclusive, always admitting >= 1 turn when available.
export function selectPreviewTurnsBackward(
  turns: readonly Turn[],
  endExclusive: number,
  maxTurns: number,
  maxBytes: number,
): { selected: Turn[]; startIndex: number } {
  const end = Math.min(Math.max(endExclusive, 0), turns.length);
  if (end === 0) return { selected: [], startIndex: 0 };
  const picked: Turn[] = [];
  let usedBytes = 0;
  for (let index = end - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (!turn) break;
    if (picked.length > 0 && picked.length >= maxTurns) break;
    const bytes = previewTurnBytes(turn);
    if (picked.length > 0 && usedBytes + bytes > maxBytes) break;
    usedBytes += bytes;
    picked.push({ ...turn, items: [...turn.items] });
  }
  picked.reverse();
  return { selected: picked, startIndex: end - picked.length };
}

// Selects a bounded newer slice starting at startIndex, always admitting >= 1 turn when available.
export function selectPreviewTurnsForward(
  turns: readonly Turn[],
  startIndex: number,
  maxTurns: number,
  maxBytes: number,
): { selected: Turn[]; endExclusive: number } {
  const start = Math.min(Math.max(startIndex, 0), turns.length);
  if (start >= turns.length) return { selected: [], endExclusive: start };
  const picked: Turn[] = [];
  let usedBytes = 0;
  for (let index = start; index < turns.length; index += 1) {
    const turn = turns[index];
    if (!turn) break;
    if (picked.length > 0 && picked.length >= maxTurns) break;
    const bytes = previewTurnBytes(turn);
    if (picked.length > 0 && usedBytes + bytes > maxBytes) break;
    usedBytes += bytes;
    picked.push({ ...turn, items: [...turn.items] });
  }
  return { selected: picked, endExclusive: start + picked.length };
}

// Builds one older or newer history page from an in-memory browser-preview turn array.
export function buildPreviewHistoryPage(params: {
  threadId: string;
  seq: number;
  turns: readonly Turn[];
  cursor: string;
  direction: HistoryPageDirection;
  maxTurns: number;
  maxBytes: number;
}): ThreadHistoryPage {
  const boundaryIndex = decodePreviewCursor(params.turns, params.cursor);
  if (params.direction === "older") {
    const { selected, startIndex } = selectPreviewTurnsBackward(
      params.turns,
      boundaryIndex,
      params.maxTurns,
      params.maxBytes,
    );
    const endExclusive = startIndex + selected.length;
    const hasMoreHistory = startIndex > 0;
    const hasNewerHistory = endExclusive < params.turns.length;
    const first = selected[0];
    const last = selected[selected.length - 1];
    return {
      threadId: params.threadId,
      seq: params.seq,
      turns: selected,
      olderCursor:
        hasMoreHistory && first
          ? encodePreviewCursor(startIndex, first.id)
          : null,
      hasMoreHistory,
      newerCursor:
        hasNewerHistory && last
          ? encodePreviewCursor(endExclusive - 1, last.id)
          : null,
      hasNewerHistory,
      totalTurnCount: params.turns.length,
      anchorTurnId: null,
    };
  }

  const { selected, endExclusive } = selectPreviewTurnsForward(
    params.turns,
    boundaryIndex + 1,
    params.maxTurns,
    params.maxBytes,
  );
  const startIndex = endExclusive - selected.length;
  const hasMoreHistory = startIndex > 0;
  const hasNewerHistory = endExclusive < params.turns.length;
  const first = selected[0];
  const last = selected[selected.length - 1];
  return {
    threadId: params.threadId,
    seq: params.seq,
    turns: selected,
    olderCursor:
      hasMoreHistory && first
        ? encodePreviewCursor(startIndex, first.id)
        : null,
    hasMoreHistory,
    newerCursor:
      hasNewerHistory && last
        ? encodePreviewCursor(endExclusive - 1, last.id)
        : null,
    hasNewerHistory,
    totalTurnCount: params.turns.length,
    anchorTurnId: null,
  };
}

// Builds a bounded contiguous history window centered on targetTurnId in browser preview mode.
export function buildPreviewAnchorWindow(params: {
  threadId: string;
  seq: number;
  turns: readonly Turn[];
  turnId: string;
  maxTurns: number;
  maxBytes: number;
}): ThreadHistoryPage {
  const targetIndex = params.turns.findIndex(
    (turn) => turn.id === params.turnId,
  );
  if (targetIndex === -1) {
    throw new Error("轮次不存在");
  }
  const target = params.turns[targetIndex];
  if (!target) {
    throw new Error("轮次不存在");
  }
  let usedBytes = previewTurnBytes(target);
  let left = targetIndex;
  let right = targetIndex;
  let canLeft = left > 0;
  let canRight = right < params.turns.length - 1;
  while (right - left + 1 < params.maxTurns && (canLeft || canRight)) {
    if (canLeft) {
      const candidate = params.turns[left - 1];
      if (candidate) {
        const bytes = previewTurnBytes(candidate);
        if (usedBytes + bytes <= params.maxBytes) {
          usedBytes += bytes;
          left -= 1;
          canLeft = left > 0;
        } else {
          canLeft = false;
        }
      } else {
        canLeft = false;
      }
    }
    if (right - left + 1 >= params.maxTurns) break;
    if (canRight) {
      const candidate = params.turns[right + 1];
      if (candidate) {
        const bytes = previewTurnBytes(candidate);
        if (usedBytes + bytes <= params.maxBytes) {
          usedBytes += bytes;
          right += 1;
          canRight = right < params.turns.length - 1;
        } else {
          canRight = false;
        }
      } else {
        canRight = false;
      }
    }
  }
  const selected = params.turns
    .slice(left, right + 1)
    .map((turn) => ({ ...turn, items: [...turn.items] }));
  const hasMoreHistory = left > 0;
  const hasNewerHistory = right < params.turns.length - 1;
  const first = selected[0];
  const last = selected[selected.length - 1];
  return {
    threadId: params.threadId,
    seq: params.seq,
    turns: selected,
    olderCursor:
      hasMoreHistory && first ? encodePreviewCursor(left, first.id) : null,
    hasMoreHistory,
    newerCursor:
      hasNewerHistory && last ? encodePreviewCursor(right, last.id) : null,
    hasNewerHistory,
    totalTurnCount: params.turns.length,
    anchorTurnId: params.turnId,
  };
}
