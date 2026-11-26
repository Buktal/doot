/**
 * Pure formatting, classification, and browser-preview export helpers for local history storage quota.
 * Mirrors thresholds and error summaries from `core/src/storage_quota.rs` and `core/src/error.rs`.
 */
import type {
  StorageQuotaStatus,
  ThreadExportFormat,
  ThreadSnapshot,
  TurnItem,
} from "@/agent/types";

/** Mirrored from core/src/storage_quota.rs::DEFAULT_HISTORY_QUOTA_BYTES (1 GiB). */
export const DEFAULT_HISTORY_QUOTA_BYTES = 1_073_741_824;

/** Mirrored from core/src/storage_quota.rs::DEFAULT_WARNING_THRESHOLD_PERCENT (85%). */
export const DEFAULT_WARNING_THRESHOLD_PERCENT = 85;

/** Mirrored from core/src/error.rs::RuntimeError::StorageQuotaExceeded summary. */
export const RUNTIME_ERROR_STORAGE_QUOTA_EXCEEDED = "本地历史存储已达上限";

const KIB = 1024;
const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;
const MAX_FILENAME_STEM_CHARS = 60;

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

// Sanitizes a thread title into a cross-platform safe export filename for browser preview mode.
export function sanitizePreviewExportFileName(
  title: string | null,
  threadId: string,
  format: ThreadExportFormat,
): string {
  const ext = format === "markdown" ? "md" : "json";
  let stem = "";
  let prevSep = false;
  if (title) {
    let count = 0;
    for (const ch of title.trim()) {
      if (count >= MAX_FILENAME_STEM_CHARS) break;
      count += 1;
      const code = ch.charCodeAt(0);
      const invalid =
        code < 32 || code === 127 || '<>:"/\\|?*'.includes(ch) || /\s/.test(ch);
      if (invalid) {
        if (stem.length > 0 && !prevSep) {
          stem += "-";
          prevSep = true;
        }
      } else {
        stem += ch;
        prevSep = false;
      }
    }
  }
  const cleaned = stem.replace(/^[-.\s]+|[-.\s]+$/g, "");
  if (cleaned.length === 0) {
    return `doot-thread-${threadId.slice(0, 8)}.${ext}`;
  }
  return `${cleaned}.${ext}`;
}

// Renders one TurnItem entry into Markdown lines for browser-preview export parity.
function formatPreviewItemMarkdown(item: TurnItem): string[] {
  if (item.kind === "assistant_text") {
    return item.text.length > 0 ? [item.text, ""] : [];
  }
  if (item.kind === "reasoning") {
    return item.text.trim().length > 0
      ? ["#### Reasoning", "", item.text, ""]
      : [];
  }
  if (item.kind === "tool_call") {
    const label = item.title.trim() || item.toolName;
    const lines = [`#### Tool: ${label} (\`${item.status}\`)`, ""];
    if (item.command?.trim()) lines.push("```sh", item.command, "```", "");
    if (item.output?.trim())
      lines.push("**Output**:", "", "```text", item.output, "```", "");
    if (item.error?.trim()) lines.push(`> Tool error: ${item.error}`, "");
    return lines;
  }
  if (item.kind === "failure") {
    return [
      `> **Failure (${item.detail.category})**: ${item.detail.summary}`,
      "",
    ];
  }
  return [];
}

// Formats a preview thread snapshot into Markdown or JSON for non-Tauri browser preview downloads.
export function formatPreviewExportContent(
  snapshot: ThreadSnapshot,
  format: ThreadExportFormat,
): string {
  const exportedAt = Date.now();
  if (format === "json") {
    return JSON.stringify(
      {
        schemaVersion: 1,
        exportedAt,
        thread: snapshot.thread,
        plan: snapshot.plan,
        turnCount: snapshot.turns.length,
        turns: snapshot.turns,
      },
      null,
      2,
    );
  }

  const title = snapshot.thread.title?.trim() || "Untitled Thread";
  const status = snapshot.thread.archivedAt !== null ? "Archived" : "Active";
  const lines: string[] = [
    `# ${title}`,
    "",
    `- **Thread ID**: \`${snapshot.thread.id}\``,
    `- **Status**: ${status}`,
    `- **Provider**: \`${snapshot.thread.provider.provider}\``,
    `- **Workspace**: \`${snapshot.thread.workspace}\``,
    `- **Total Turns**: ${snapshot.turns.length}`,
    "",
  ];

  snapshot.turns.forEach((turn, index) => {
    lines.push(
      "---",
      "",
      `## Turn ${index + 1}`,
      "",
      `- **Turn ID**: \`${turn.id}\``,
      `- **Status**: \`${turn.status}\``,
      "",
      "### User",
      "",
      turn.prompt,
      "",
      "### Assistant",
      "",
    );
    let wroteText = false;
    for (const item of turn.items) {
      if (item.kind === "assistant_text" && item.text.length > 0) {
        wroteText = true;
      }
      lines.push(...formatPreviewItemMarkdown(item));
    }
    if (!wroteText && turn.response.trim().length > 0) {
      lines.push(turn.response, "");
    }
    if (turn.error?.trim()) {
      lines.push(`> **Error**: ${turn.error}`, "");
    }
  });

  return lines.join("\n");
}
