/**
 * Unit tests for workspace grouping, filtering, relative timestamps, and middle path truncation.
 */
import { describe, expect, test } from "bun:test";
import type { Thread, Workspace } from "@/agent/types";
import {
  formatRelativeTime,
  groupThreadsByWorkspace,
  truncatePathMiddle,
} from "./workspaceUtils";

const WS_DOOT: Workspace = {
  id: "ws-doot",
  path: "D:\\Project\\Doot",
  name: "Doot",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 2000,
};

const WS_NOTES: Workspace = {
  id: "ws-notes",
  path: "D:\\Docs\\PlainNotes",
  name: "PlainNotes",
  available: false,
  isGitRepo: false,
  gitBranch: null,
  lastOpenedAt: 1000,
};

const THREAD_A: Thread = {
  id: "th-1",
  workspaceId: "ws-doot",
  workspace: "D:\\Project\\Doot",
  provider: { provider: "codex", executablePath: null, serverUrl: null },
  title: "Fix sidebar layout",
  nativeSession: "sess-1",
  updatedAt: 2500,
};

const THREAD_B: Thread = {
  id: "th-2",
  workspaceId: null,
  workspace: "d:\\docs\\plainnotes\\",
  provider: { provider: "claude", executablePath: null, serverUrl: null },
  title: null,
  nativeSession: null,
  updatedAt: 1500,
};

describe("groupThreadsByWorkspace", () => {
  test("groups threads by workspaceId with normalized path fallback", () => {
    const result = groupThreadsByWorkspace(
      [WS_DOOT, WS_NOTES],
      [THREAD_A, THREAD_B],
      "",
    );
    expect(result.groups).toHaveLength(2);
    expect(result.groups[0]?.threads.map((t) => t.id)).toEqual(["th-1"]);
    expect(result.groups[1]?.threads.map((t) => t.id)).toEqual(["th-2"]);
    expect(result.unmatchedThreads).toEqual([]);
  });

  test("filters by thread title, provider label, and workspace branch", () => {
    const byTitle = groupThreadsByWorkspace(
      [WS_DOOT, WS_NOTES],
      [THREAD_A, THREAD_B],
      "sidebar",
    );
    expect(byTitle.groups).toHaveLength(1);
    expect(byTitle.groups[0]?.workspace.id).toBe("ws-doot");

    const byProvider = groupThreadsByWorkspace(
      [WS_DOOT, WS_NOTES],
      [THREAD_A, THREAD_B],
      "claude code",
    );
    expect(byProvider.groups).toHaveLength(1);
    expect(byProvider.groups[0]?.workspace.id).toBe("ws-notes");
  });
});

describe("formatRelativeTime", () => {
  test("formats Chinese and English compact durations", () => {
    const now = 1_750_000_000_000;
    expect(formatRelativeTime(now - 20_000, "zh-CN", now)).toBe("刚刚");
    expect(formatRelativeTime(now - 20_000, "en-US", now)).toBe("now");
    expect(formatRelativeTime(now - 5 * 60_000, "zh-CN", now)).toBe("5分");
    expect(formatRelativeTime(now - 3 * 3600_000, "en-US", now)).toBe("3h");
    expect(formatRelativeTime(now - 2 * 86_400_000, "zh-CN", now)).toBe("2天");
  });
});

describe("truncatePathMiddle", () => {
  test("preserves short paths and compresses long paths with an ellipsis", () => {
    expect(truncatePathMiddle("D:\\Project\\Doot", 30)).toBe(
      "D:\\Project\\Doot",
    );
    const shortened = truncatePathMiddle(
      "C:\\Users\\Developer\\Workspaces\\Organization\\SuperLongProjectName",
      28,
    );
    expect(shortened.length).toBe(28);
    expect(shortened.includes("…")).toBe(true);
    expect(shortened.endsWith("ProjectName")).toBe(true);
  });
});
