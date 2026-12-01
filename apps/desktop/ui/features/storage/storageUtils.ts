/**
 * Pure formatting and classification helpers for local history storage quota UI.
 * Consumes single-source thresholds from `@pamu/contracts` and structured `CommandFailureCode` checks.
 */
import {
  DEFAULT_HISTORY_QUOTA_BYTES,
  DEFAULT_WARNING_THRESHOLD_PERCENT,
  type StorageQuotaStatus,
} from "@pamu/contracts";
import { hasCommandFailureCode } from "@/agent/errors";
import { formatByteSize } from "@/lib/format";

export { DEFAULT_HISTORY_QUOTA_BYTES, DEFAULT_WARNING_THRESHOLD_PERCENT };

// Formats a byte count using binary IEC units (B, KiB, MiB, GiB) for quota banners and storage cards.
export function formatStorageBytes(bytes: number): string {
  return formatByteSize(bytes);
}

// Computes a clamped 0..100 usage percentage (1 decimal precision) from a storage quota snapshot.
export function computeStorageUsagePercent(status: StorageQuotaStatus): number {
  const ratio = Number.isFinite(status.usageRatio) ? status.usageRatio : 0;
  const clamped = Math.min(1, Math.max(0, ratio));
  return Math.round(clamped * 1000) / 10;
}

// Detects whether a surfaced runtime error originated from the read-only storage quota gate.
export function isStorageQuotaExceededError(error: unknown): boolean {
  return hasCommandFailureCode(error, "storage_quota_exceeded");
}
