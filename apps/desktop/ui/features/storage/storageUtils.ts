/**
 * Pure formatting and classification helpers for local history storage quota UI.
 * Consumes mirrored thresholds and error constants from `@/agent/runtimeConstants`.
 */
import {
  DEFAULT_HISTORY_QUOTA_BYTES,
  DEFAULT_WARNING_THRESHOLD_PERCENT,
  type StorageQuotaStatus,
} from "@doot/contracts";
import { RUNTIME_ERROR_STORAGE_QUOTA_EXCEEDED } from "@/agent/runtimeConstants";

export {
  DEFAULT_HISTORY_QUOTA_BYTES,
  DEFAULT_WARNING_THRESHOLD_PERCENT,
  RUNTIME_ERROR_STORAGE_QUOTA_EXCEEDED,
};

const KIB = 1024;
const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

// Formats a byte count using binary IEC units (B, KiB, MiB, GiB) for quota banners and storage cards.
export function formatStorageBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < KIB) return `${Math.round(safe)} B`;
  if (safe < MIB) return `${(safe / KIB).toFixed(1)} KiB`;
  if (safe < GIB) return `${(safe / MIB).toFixed(1)} MiB`;
  return `${(safe / GIB).toFixed(2)} GiB`;
}

// Computes a clamped 0..100 usage percentage (1 decimal precision) from a storage quota snapshot.
export function computeStorageUsagePercent(status: StorageQuotaStatus): number {
  const ratio = Number.isFinite(status.usageRatio) ? status.usageRatio : 0;
  const clamped = Math.min(1, Math.max(0, ratio));
  return Math.round(clamped * 1000) / 10;
}

// Detects whether a surfaced runtime error message originated from the read-only storage quota gate.
export function isStorageQuotaExceededError(
  message: string | null | undefined,
): boolean {
  if (!message) return false;
  return message.includes(RUNTIME_ERROR_STORAGE_QUOTA_EXCEEDED);
}
