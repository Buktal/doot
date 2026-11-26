/**
 * Browser-preview full-text search engine mirroring `core/src/search_query.rs` (ADR 0005).
 * Enforces active-only scope, workspace filtering, excluded tool/reasoning/plan/failure items,
 * short-query mode tagging (1-2 chars), <= 240-char UTF-8 snippets, and 50-hit return caps.
 */
import type {
  Thread,
  ThreadSearchHit,
  ThreadSearchMode,
  ThreadSearchQuery,
  ThreadSearchResponse,
  Turn,
  Workspace,
} from "./types";

/** Mirrored from core/src/search_query.rs::SEARCH_MAX_QUERY_CHARS. */
export const SEARCH_MAX_QUERY_CHARS = 200;

/** Mirrored from core/src/search_query.rs::SEARCH_FTS_MIN_CHARS. */
export const SEARCH_FTS_MIN_CHARS = 3;

/** Mirrored from core/src/search_query.rs::SEARCH_MAX_RESULTS. */
export const SEARCH_MAX_RESULTS = 50;

/** Mirrored from core/src/search_query.rs::SEARCH_SNIPPET_MAX_CHARS. */
export const SEARCH_SNIPPET_MAX_CHARS = 240;

// Collapses whitespace runs into single spaces for stable matching and snippet display.
function collapseWhitespace(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

// Finds the earliest case-insensitive code-point index of needle in chars.
function findCodePointMatch(chars: readonly string[], needle: string): number {
  const needleLower = Array.from(needle.toLowerCase());
  if (needleLower.length === 0) return -1;
  const lowerChars: string[] = [];
  const origIndices: number[] = [];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (ch === undefined) continue;
    for (const lower of Array.from(ch.toLowerCase())) {
      lowerChars.push(lower);
      origIndices.push(i);
    }
  }
  if (needleLower.length > lowerChars.length) return -1;
  for (let pos = 0; pos <= lowerChars.length - needleLower.length; pos += 1) {
    let matched = true;
    for (let j = 0; j < needleLower.length; j += 1) {
      if (lowerChars[pos + j] !== needleLower[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return origIndices[pos] ?? -1;
  }
  return -1;
}

// Verifies query tokens against text and constructs a <= 240-char snippet centered on the match.
function buildPreviewSnippet(
  text: string,
  normalizedQuery: string,
  tokens: readonly string[],
  maxChars: number = SEARCH_SNIPPET_MAX_CHARS,
): string | null {
  const collapsed = collapseWhitespace(text);
  if (!collapsed) return null;
  const chars = Array.from(collapsed);

  let matchOffset = findCodePointMatch(chars, normalizedQuery);
  if (matchOffset === -1) {
    if (tokens.length <= 1) return null;
    let earliest = -1;
    for (const token of tokens) {
      const offset = findCodePointMatch(chars, token);
      if (offset === -1) return null;
      if (earliest === -1 || offset < earliest) earliest = offset;
    }
    matchOffset = earliest;
  }

  if (chars.length <= maxChars) return collapsed;

  const lead = Math.min(Math.floor(maxChars / 4), 40);
  let start = Math.max(0, matchOffset - lead);
  if (start > 0) {
    const lookaheadEnd = Math.min(start + 12, matchOffset);
    for (let i = start; i < lookaheadEnd; i += 1) {
      if (chars[i] === " " && i + 1 <= matchOffset) {
        start = i + 1;
        break;
      }
    }
  }

  const hasPrefix = start > 0;
  const availableAfterPrefix = Math.max(0, maxChars - (hasPrefix ? 1 : 0));
  const hasSuffix = start + availableAfterPrefix < chars.length;
  const bodyLen = Math.max(0, availableAfterPrefix - (hasSuffix ? 1 : 0));
  const end = Math.min(chars.length, start + bodyLen);

  return `${hasPrefix ? "…" : ""}${chars.slice(start, end).join("")}${hasSuffix ? "…" : ""}`;
}

// Extracts searchable assistant prose for one turn, excluding tool_call, reasoning, plan_update, and failure items.
function extractPreviewAssistantText(turn: Turn): string {
  const parts: string[] = [];
  for (const item of turn.items) {
    if (item.kind === "assistant_text" && item.text.trim().length > 0) {
      parts.push(item.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : turn.response;
}

// Executes a browser-preview full-text search matching Rust Runtime search semantics.
export function searchPreviewThreads(params: {
  query: ThreadSearchQuery;
  workspaces: readonly Workspace[];
  threads: readonly Thread[];
  turnsByThreadId: ReadonlyMap<string, readonly Turn[]>;
}): ThreadSearchResponse {
  const normalized = Array.from(params.query.query.trim())
    .slice(0, SEARCH_MAX_QUERY_CHARS)
    .join("");
  const charLen = Array.from(normalized).length;
  if (charLen === 0) {
    return {
      query: normalized,
      mode: "empty",
      hits: [],
      truncated: false,
      degradedShortQuery: false,
    };
  }

  const tokens = normalized.split(/\s+/).filter(Boolean);
  const hasShortToken = tokens.some(
    (token) => Array.from(token).length < SEARCH_FTS_MIN_CHARS,
  );
  const mode: ThreadSearchMode =
    !hasShortToken && charLen >= SEARCH_FTS_MIN_CHARS
      ? "fts_trigram"
      : "short_scan";
  const degradedShortQuery = mode === "short_scan";
  const effectiveLimit = Math.min(
    Math.max(params.query.limit ?? SEARCH_MAX_RESULTS, 1),
    SEARCH_MAX_RESULTS,
  );
  const workspaceNameById = new Map(
    params.workspaces.map((ws) => [ws.id, ws.name]),
  );

  const titleHits: ThreadSearchHit[] = [];
  const turnHits: ThreadSearchHit[] = [];

  for (const thread of params.threads) {
    if (thread.archivedAt !== null) continue;
    if (
      params.query.workspaceId !== null &&
      thread.workspaceId !== params.query.workspaceId
    ) {
      continue;
    }

    const workspaceName = thread.workspaceId
      ? (workspaceNameById.get(thread.workspaceId) ?? null)
      : null;
    const turns = params.turnsByThreadId.get(thread.id) ?? [];
    const effectiveTitle =
      thread.title ?? turns[0]?.prompt.slice(0, 80) ?? null;

    if (effectiveTitle) {
      const titleSnippet = buildPreviewSnippet(
        effectiveTitle,
        normalized,
        tokens,
      );
      if (titleSnippet !== null) {
        titleHits.push({
          threadId: thread.id,
          workspaceId: thread.workspaceId,
          workspaceName,
          workspacePath: thread.workspace,
          threadTitle: effectiveTitle,
          turnId: null,
          kind: "title",
          snippet: titleSnippet,
          matchedAt: thread.updatedAt,
          threadUpdatedAt: thread.updatedAt,
        });
      }
    }

    for (const turn of turns) {
      const promptSnippet = buildPreviewSnippet(
        turn.prompt,
        normalized,
        tokens,
      );
      if (promptSnippet !== null) {
        turnHits.push({
          threadId: thread.id,
          workspaceId: thread.workspaceId,
          workspaceName,
          workspacePath: thread.workspace,
          threadTitle: effectiveTitle,
          turnId: turn.id,
          kind: "user",
          snippet: promptSnippet,
          matchedAt: turn.startedAt,
          threadUpdatedAt: thread.updatedAt,
        });
        continue;
      }

      const assistantText = extractPreviewAssistantText(turn);
      const assistantSnippet = buildPreviewSnippet(
        assistantText,
        normalized,
        tokens,
      );
      if (assistantSnippet !== null) {
        turnHits.push({
          threadId: thread.id,
          workspaceId: thread.workspaceId,
          workspaceName,
          workspacePath: thread.workspace,
          threadTitle: effectiveTitle,
          turnId: turn.id,
          kind: "assistant",
          snippet: assistantSnippet,
          matchedAt: turn.startedAt,
          threadUpdatedAt: thread.updatedAt,
        });
      }
    }
  }

  titleHits.sort((a, b) => b.threadUpdatedAt - a.threadUpdatedAt);
  turnHits.sort((a, b) => b.matchedAt - a.matchedAt);

  const combined = [...titleHits, ...turnHits];
  const truncated = combined.length > effectiveLimit;
  return {
    query: normalized,
    mode,
    hits: combined.slice(0, effectiveLimit),
    truncated,
    degradedShortQuery,
  };
}
