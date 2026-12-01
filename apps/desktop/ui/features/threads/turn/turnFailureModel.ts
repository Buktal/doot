/**
 * Pure models for turn-level failure normalization, latest-failed-turn retry eligibility,
 * and structured clipboard diagnostics formatting.
 */
import type { FailureDetail, Turn } from "@pamu/contracts";

// Delimiter mirrored from core/src/diagnostics.rs::ERROR_ID_PREFIX for legacy plain-error parsing.
const LEGACY_ERROR_ID_PREFIX = "\n错误编号：";

export interface FailureDiagnosticsLabels {
  heading: string;
  categoryLabel: string;
  categoryName: string;
  codeLabel: string;
  errorIdLabel: string;
  summaryLabel: string;
  detailLabel: string;
  truncatedNotice: string;
}

// Resolves a Turn's structured FailureDetail, synthesizing a safe fallback for legacy failed turns.
export function resolveTurnFailure(turn: Turn): FailureDetail | null {
  if (turn.status !== "failed") return null;
  if (turn.failure) return turn.failure;

  const rawError = turn.error?.trim() ?? "";
  let summary = rawError;
  let errorId = turn.id;
  const markerIndex = rawError.indexOf(LEGACY_ERROR_ID_PREFIX);
  if (markerIndex !== -1) {
    summary = rawError.slice(0, markerIndex).trim();
    const extracted = rawError
      .slice(markerIndex + LEGACY_ERROR_ID_PREFIX.length)
      .trim();
    if (extracted.length > 0) {
      errorId = extracted;
    }
  }

  return {
    category: "unknown",
    code: null,
    summary,
    errorId,
    retryable: true,
    rawDetail: rawError.length > 0 ? rawError : null,
    rawDetailTruncated: false,
  };
}

// Returns true strictly when turnId is the final turn of the thread and ended in the failed state.
export function isLatestFailedTurn(
  turns: readonly Turn[],
  turnId: string,
): boolean {
  const lastTurn = turns[turns.length - 1];
  return (
    lastTurn !== undefined &&
    lastTurn.id === turnId &&
    lastTurn.status === "failed"
  );
}

// Formats a complete structured diagnostic text block suitable for copying to the clipboard.
export function formatFailureDiagnosticsText(
  detail: FailureDetail,
  labels: FailureDiagnosticsLabels,
): string {
  const lines: string[] = [
    labels.heading,
    `${labels.categoryLabel}: ${labels.categoryName}`,
  ];
  if (detail.code) {
    lines.push(`${labels.codeLabel}: ${detail.code}`);
  }
  lines.push(`${labels.errorIdLabel}: ${detail.errorId}`);
  lines.push(`${labels.summaryLabel}: ${detail.summary}`);
  if (detail.rawDetail) {
    lines.push("");
    lines.push(`${labels.detailLabel}:`);
    lines.push(detail.rawDetail);
    if (detail.rawDetailTruncated) {
      lines.push(labels.truncatedNotice);
    }
  }
  return lines.join("\n");
}
