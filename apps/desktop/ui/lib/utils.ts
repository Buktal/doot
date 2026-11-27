/**
 * Shared renderer utilities: single class-name merge exit (`cn`), IPC error extraction, and bounded LRU cache helpers.
 */
import { createCn } from "cn/config";

// Registers Doot's semantic text-ui-* scale under font-size so cn() never strips size utilities beside text-* colors.
export const cn = createCn({
  extend: {
    classGroups: {
      "font-size": [
        {
          "text-ui": ["xs", "sm", "control", "base", "reading", "lg", "xl"],
        },
      ],
    },
  },
});

/** Shared LRU upper bound for per-thread renderer caches (projections, scroll positions, send errors, submit guards). */
export const MAX_CACHED_THREADS = 20;

const STRUCTURED_ERROR_CODE_PREFIX = /^\[DOOT_[A-Z0-9_]+\]\s*/;

// Strips any internal `[DOOT_*]` error code prefix before displaying host errors in the UI.
export function stripStructuredErrorCode(message: string): string {
  return message.replace(STRUCTURED_ERROR_CODE_PREFIX, "").trim();
}

// Extracts a non-empty user-displayable message from an unknown rejection or IPC error.
export function extractErrorMessage(error: unknown): string | null {
  if (typeof error === "string" && error.trim().length > 0) {
    const cleaned = stripStructuredErrorCode(error.trim());
    return cleaned.length > 0 ? cleaned : error.trim();
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    const cleaned = stripStructuredErrorCode(error.message.trim());
    return cleaned.length > 0 ? cleaned : error.message.trim();
  }
  return null;
}

// Writes one key-value pair into a Map with LRU recency refresh and bounded capacity eviction.
export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
): void {
  // Map preserves insertion order; delete-then-set moves key to the most-recent tail.
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

// Updates an immutable key-ordered LRU record while keeping an optional protected key resident.
export function upsertLruRecord<T>(
  record: Record<string, T>,
  order: string[],
  key: string,
  value: T,
  protectedKey: string | null,
  maxEntries: number,
): { record: Record<string, T>; order: string[] } {
  const nextRecord: Record<string, T> = { ...record, [key]: value };
  const nextOrder = order.filter((entry) => entry !== key);
  nextOrder.push(key);

  while (nextOrder.length > maxEntries) {
    const victimIndex = nextOrder.findIndex((entry) => entry !== protectedKey);
    if (victimIndex === -1) break;
    const [victim] = nextOrder.splice(victimIndex, 1);
    if (victim !== undefined) {
      delete nextRecord[victim];
    }
  }

  return { record: nextRecord, order: nextOrder };
}
