/**
 * Projects persisted turns into virtualized user/assistant timeline rows and provides case-insensitive in-thread search.
 * Operates on the full projected row array so Mod+F locates matches even in unmounted virtualized rows.
 */
import type { Turn, TurnStatus } from "@/agent/types";
import { isLatestFailedTurn } from "./turnFailureModel";

export type TimelineRow =
  | {
      key: string;
      kind: "user";
      turnId: string;
      text: string;
    }
  | {
      key: string;
      kind: "assistant";
      turnId: string;
      turn: Turn;
      text: string;
      status: TurnStatus;
      error: string | null;
      canRetry: boolean;
    };

export interface TimelineSearchMatch {
  matchIndex: number;
  rowIndex: number;
  rowKey: string;
  start: number;
  end: number;
}

export interface TextHighlightSegment {
  start: number;
  text: string;
  highlighted: boolean;
  active: boolean;
}

// Expands each Turn into two stable-keyed timeline rows (user prompt followed by assistant reply).
export function buildTimelineRows(turns: readonly Turn[]): TimelineRow[] {
  const rows: TimelineRow[] = [];
  for (const turn of turns) {
    rows.push({
      key: `${turn.id}:user`,
      kind: "user",
      turnId: turn.id,
      text: turn.prompt,
    });
    rows.push({
      key: `${turn.id}:assistant`,
      kind: "assistant",
      turnId: turn.id,
      turn,
      text: turn.response,
      status: turn.status,
      error: turn.error,
      canRetry: isLatestFailedTurn(turns, turn.id),
    });
  }
  return rows;
}

// Scans all timeline rows with case-insensitive substring matching, including rows unmounted by virtualization.
export function findTimelineMatches(
  rows: readonly TimelineRow[],
  rawQuery: string,
): TimelineSearchMatch[] {
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0) return [];

  const matches: TimelineSearchMatch[] = [];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (!row || row.text.length === 0) continue;
    const haystack = row.text.toLowerCase();
    let offset = 0;
    while (offset <= haystack.length - needle.length) {
      const found = haystack.indexOf(needle, offset);
      if (found === -1) break;
      matches.push({
        matchIndex: matches.length,
        rowIndex,
        rowKey: row.key,
        start: found,
        end: found + needle.length,
      });
      offset = found + needle.length;
    }
  }
  return matches;
}

// Advances or rewinds the active search match index with wrap-around across all matches.
export function stepSearchMatchIndex(
  currentIndex: number,
  total: number,
  direction: 1 | -1,
): number {
  if (total <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= total) {
    return direction > 0 ? 0 : total - 1;
  }
  return (currentIndex + direction + total) % total;
}

// Splits one row's text into plain and highlighted segments for deterministic semantic-token rendering.
export function splitTextByMatches(
  text: string,
  rowMatches: readonly TimelineSearchMatch[],
  activeMatchIndex: number,
): TextHighlightSegment[] {
  if (rowMatches.length === 0) {
    return [{ start: 0, text, highlighted: false, active: false }];
  }

  const segments: TextHighlightSegment[] = [];
  let cursor = 0;
  for (const match of rowMatches) {
    if (match.start < cursor) continue;
    if (match.start > cursor) {
      segments.push({
        start: cursor,
        text: text.slice(cursor, match.start),
        highlighted: false,
        active: false,
      });
    }
    segments.push({
      start: match.start,
      text: text.slice(match.start, match.end),
      highlighted: true,
      active: match.matchIndex === activeMatchIndex,
    });
    cursor = match.end;
  }
  if (cursor < text.length) {
    segments.push({
      start: cursor,
      text: text.slice(cursor),
      highlighted: false,
      active: false,
    });
  }
  return segments;
}
