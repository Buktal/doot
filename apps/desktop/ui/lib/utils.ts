/**
 * Shared renderer utilities: single class-name merge exit (`cn`), UTF-8 byte length measurement,
 * structured IPC error formatting, and bounded LRU cache helpers.
 */
import type { CommandFailureCode } from "@pamu/contracts";
import { createCn } from "cn/config";
import {
  getCommandFailureCode,
  getCommandFailureErrorId,
  isCommandFailure,
  isCommandFailureEnvelope,
} from "@/agent/errors";
import i18n, { isTranslationKey } from "./i18n";

// Registers Pamu's semantic text-ui-* scale under font-size so cn() never strips size utilities beside text-* colors.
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

const utf8Encoder = new TextEncoder();

// Returns the exact UTF-8 byte length of a JavaScript string without mutating input.
export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export interface FormattedCommandFailure {
  message: string | null;
  errorId: string | null;
  code: CommandFailureCode | null;
}

// Resolves a structured `CommandFailure` or unknown rejection into localized display text, optional Error ID, and code.
export function formatCommandFailureParts(
  error: unknown,
): FormattedCommandFailure {
  const code = getCommandFailureCode(error);
  const errorId = getCommandFailureErrorId(error);

  if (code !== null) {
    const i18nKey = `errors.codes.${code}`;
    const fallback =
      isCommandFailure(error) || isCommandFailureEnvelope(error)
        ? error.message.trim()
        : "";
    const localized = isTranslationKey(i18nKey)
      ? String(i18n.t(i18nKey)).trim()
      : fallback;
    return {
      message: localized.length > 0 ? localized : fallback || null,
      errorId,
      code,
    };
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return { message: error.trim(), errorId: null, code: null };
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return { message: error.message.trim(), errorId: null, code: null };
  }
  return { message: null, errorId: null, code: null };
}

// Extracts a localized user-displayable message (including correlated Pamu Error ID when present) from any rejection.
export function extractErrorMessage(error: unknown): string | null {
  const { message, errorId } = formatCommandFailureParts(error);
  if (!message) return null;
  if (errorId) {
    return String(i18n.t("errors.withErrorId", { message, errorId }));
  }
  return message;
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
