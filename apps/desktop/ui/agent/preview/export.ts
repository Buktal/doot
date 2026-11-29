/**
 * Browser-preview thread export formatters and filename sanitization.
 * Owned by `agent/preview/` so the preview adapter never imports upward into `features/`.
 */
import type {
  ThreadExportFormat,
  ThreadSnapshot,
  TurnItem,
} from "@doot/contracts";

const MAX_FILENAME_STEM_CHARS = 60;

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
