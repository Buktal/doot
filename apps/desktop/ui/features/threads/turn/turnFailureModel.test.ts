/**
 * Behavior tests for turn-level failure resolution, latest-failed-turn retry eligibility,
 * and structured diagnostic clipboard payload formatting.
 */
import { describe, expect, test } from "bun:test";
import type { FailureDetail, Turn } from "@pamu/contracts";
import {
  formatFailureDiagnosticsText,
  isLatestFailedTurn,
  resolveTurnFailure,
} from "./turnFailureModel";

// Builds a Turn fixture with optional status and structured failure detail.
function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn-1",
    prompt: "Run tests",
    response: "",
    status: "completed",
    permissionMode: "read_only",
    attachments: [],
    references: [],
    queue: null,
    error: null,
    items: [],
    failure: null,
    startedAt: 1000,
    completedAt: 2000,
    ...overrides,
  };
}

describe("turnFailureModel", () => {
  test("resolves structured failure details and synthesizes a safe fallback for legacy failed turns", () => {
    const detail: FailureDetail = {
      category: "rate_limit",
      code: "429",
      summary: "Rate limit exceeded",
      errorId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      retryable: true,
      rawDetail: "HTTP 429 Too Many Requests",
      rawDetailTruncated: false,
    };

    expect(
      resolveTurnFailure(makeTurn({ status: "failed", failure: detail })),
    ).toEqual(detail);

    const legacy = resolveTurnFailure(
      makeTurn({
        id: "legacy-1",
        status: "failed",
        error:
          "Provider exited unexpectedly\n错误编号：12345678-1234-1234-1234-1234567890ab",
        failure: null,
      }),
    );
    expect(legacy).not.toBeNull();
    expect(legacy?.summary).toBe("Provider exited unexpectedly");
    expect(legacy?.errorId).toBe("12345678-1234-1234-1234-1234567890ab");
    expect(legacy?.category).toBe("unknown");

    expect(resolveTurnFailure(makeTurn({ status: "completed" }))).toBeNull();
  });

  test("grants retry eligibility strictly to the latest turn when that turn failed", () => {
    const t1 = makeTurn({ id: "t-1", status: "failed" });
    const t2 = makeTurn({ id: "t-2", status: "failed" });
    expect(isLatestFailedTurn([t1, t2], "t-1")).toBe(false);
    expect(isLatestFailedTurn([t1, t2], "t-2")).toBe(true);

    // Once a retry turn is appended and running/completed, the earlier failed turn is no longer retryable.
    const t3 = makeTurn({ id: "t-3", status: "running", completedAt: null });
    expect(isLatestFailedTurn([t1, t2, t3], "t-2")).toBe(false);
    expect(isLatestFailedTurn([t1, t2, t3], "t-3")).toBe(false);
  });

  test("formats complete structured diagnostic text including error ID, category, summary, and raw detail", () => {
    const formatted = formatFailureDiagnosticsText(
      {
        category: "auth",
        code: "401",
        summary: "Authentication failed",
        errorId: "12345678-1234-1234-1234-1234567890ab",
        retryable: false,
        rawDetail: "Authorization: Bearer [REDACTED]",
        rawDetailTruncated: true,
      },
      {
        heading: "Pamu Turn Failure Diagnostics",
        categoryLabel: "Category",
        categoryName: "Authentication",
        codeLabel: "Code",
        errorIdLabel: "Pamu Error ID",
        summaryLabel: "Summary",
        detailLabel: "Raw Details",
        truncatedNotice: "(truncated to 32 KiB)",
      },
    );

    expect(formatted).toContain("Pamu Turn Failure Diagnostics");
    expect(formatted).toContain("Category: Authentication");
    expect(formatted).toContain("Code: 401");
    expect(formatted).toContain(
      "Pamu Error ID: 12345678-1234-1234-1234-1234567890ab",
    );
    expect(formatted).toContain("Summary: Authentication failed");
    expect(formatted).toContain("Authorization: Bearer [REDACTED]");
    expect(formatted).toContain("(truncated to 32 KiB)");
  });
});
