/**
 * Unit tests for Ticket #31 storage quota formatting, error detection, and preview export helpers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { StorageQuotaStatus, ThreadSnapshot } from "@doot/contracts";
import {
  createThread,
  deleteThread,
  exportThread,
  getStorageQuota,
  sendTurn,
  subscribeStorageQuota,
} from "@/agent/client";
import { CommandFailure, hasCommandFailureCode } from "@/agent/errors";
import {
  formatPreviewExportContent,
  sanitizePreviewExportFileName,
  seedPreviewRuntimeData,
  seedPreviewStorageQuota,
} from "@/agent/preview";
import {
  computeStorageUsagePercent,
  DEFAULT_HISTORY_QUOTA_BYTES,
  formatStorageBytes,
  isStorageQuotaExceededError,
} from "./storageUtils";

// Builds a deterministic archived thread snapshot fixture for storage and export unit tests.
function makeSnapshot(): ThreadSnapshot {
  return {
    thread: {
      id: "11111111-2222-3333-4444-555555555555",
      workspaceId: "ws-1",
      workspace: "D:/repo/demo",
      provider: { provider: "codex", executablePath: null, serverUrl: null },
      instanceId: "codex",
      instanceDisplayName: "Codex",
      instanceAccentColor: null,
      instanceDeleted: false,
      title: "季度复盘: /导出*测试?",
      titleLocked: true,
      nativeSession: "native-1",
      permissionMode: "read_only",
      modelId: null,
      reasoningEffort: null,
      pinnedAt: null,
      archivedAt: 1_700_000_005_000,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_004_000,
    },
    seq: 2,
    turns: [
      {
        id: "turn-1",
        prompt: "Summarize quota rules",
        response: "Quota warns at 85% and becomes read-only at 1 GiB.",
        status: "completed",
        permissionMode: "read_only",
        attachments: [],
        references: [],
        queue: null,
        error: null,
        items: [
          {
            kind: "assistant_text",
            id: "item-1",
            text: "Quota warns at 85% and becomes read-only at 1 GiB.",
            createdAt: 1_700_000_001_000,
          },
        ],
        failure: null,
        startedAt: 1_700_000_000_500,
        completedAt: 1_700_000_002_000,
      },
    ],
    requests: [],
    plan: null,
    capabilities: null,
    olderCursor: null,
    hasMoreHistory: false,
    totalTurnCount: 1,
  };
}

describe("storageUtils", () => {
  test("formats byte sizes using clean binary units", () => {
    expect(formatStorageBytes(0)).toBe("0 B");
    expect(formatStorageBytes(512)).toBe("512 B");
    expect(formatStorageBytes(1024)).toBe("1.0 KiB");
    expect(formatStorageBytes(870.4 * 1024 * 1024)).toBe("870.4 MiB");
    expect(formatStorageBytes(DEFAULT_HISTORY_QUOTA_BYTES)).toBe("1.00 GiB");
  });

  test("computes clamped usage percentage across normal, warning, and exceeded states", () => {
    const base: StorageQuotaStatus = {
      level: "warning",
      usedBytes: 912_680_550,
      limitBytes: DEFAULT_HISTORY_QUOTA_BYTES,
      warningBytes: 912_680_550,
      totalFileBytes: DEFAULT_HISTORY_QUOTA_BYTES,
      reclaimableBytes: 0,
      usageRatio: 0.85,
      readOnly: false,
    };
    expect(computeStorageUsagePercent(base)).toBe(85);
    expect(
      computeStorageUsagePercent({ ...base, usageRatio: 1.25, readOnly: true }),
    ).toBe(100);
    expect(computeStorageUsagePercent({ ...base, usageRatio: -0.2 })).toBe(0);
  });

  test("detects storage quota exceeded structured CommandFailure errors", () => {
    expect(
      isStorageQuotaExceededError(
        new CommandFailure({
          code: "storage_quota_exceeded",
          message: "本地历史存储已达上限",
        }),
      ),
    ).toBe(true);
    expect(isStorageQuotaExceededError(new Error("本地历史存储已达上限"))).toBe(
      false,
    );
    expect(isStorageQuotaExceededError("网络异常")).toBe(false);
    expect(isStorageQuotaExceededError(null)).toBe(false);
  });

  test("sanitizes preview export filenames and falls back when untitled", () => {
    const mdName = sanitizePreviewExportFileName(
      "季度复盘: /导出*测试?",
      "11111111-2222-3333-4444-555555555555",
      "markdown",
    );
    expect(mdName).toBe("季度复盘-导出-测试.md");
    expect(
      sanitizePreviewExportFileName(
        "   ",
        "11111111-2222-3333-4444-555555555555",
        "json",
      ),
    ).toBe("doot-thread-11111111.json");
  });

  test("formats preview snapshots into complete Markdown and structured JSON", () => {
    const snap = makeSnapshot();
    const md = formatPreviewExportContent(snap, "markdown");
    expect(md).toContain("# 季度复盘: /导出*测试?");
    expect(md).toContain("Summarize quota rules");
    expect(md).toContain("Quota warns at 85% and becomes read-only at 1 GiB.");

    const jsonText = formatPreviewExportContent(snap, "json");
    const parsed = JSON.parse(jsonText) as {
      schemaVersion: number;
      turnCount: number;
      turns: Array<{ prompt: string }>;
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.turnCount).toBe(1);
    expect(parsed.turns[0]?.prompt).toBe("Summarize quota rules");
  });
});

describe("preview storage quota & export client parity", () => {
  afterEach(() => {
    seedPreviewStorageQuota(null);
  });

  test("enforces read-only gate on create/send, permits export, and recovers after delete", async () => {
    const snap = makeSnapshot();
    const activeThread = { ...snap.thread, archivedAt: null };
    seedPreviewRuntimeData({
      workspaces: [
        {
          id: "ws-1",
          path: "D:/repo/demo",
          name: "demo",
          available: true,
          isGitRepo: true,
          gitBranch: "main",
          lastOpenedAt: 1_700_000_000_000,
        },
      ],
      threads: [activeThread],
      snapshots: {
        [activeThread.id]: {
          snapshot: { ...snap, thread: activeThread },
        },
      },
    });

    const observed: StorageQuotaStatus[] = [];
    const unlisten = await subscribeStorageQuota((status) => {
      observed.push(status);
    });

    seedPreviewStorageQuota({
      usedBytes: DEFAULT_HISTORY_QUOTA_BYTES,
      limitBytes: DEFAULT_HISTORY_QUOTA_BYTES,
    });

    const exceeded = await getStorageQuota();
    expect(exceeded.level).toBe("exceeded");
    expect(exceeded.readOnly).toBe(true);

    let createErr: unknown;
    try {
      await createThread({
        workspace: "D:/repo/demo",
        provider: activeThread.provider,
      });
    } catch (error) {
      createErr = error;
    }
    expect(hasCommandFailureCode(createErr, "storage_quota_exceeded")).toBe(
      true,
    );

    let sendErr: unknown;
    try {
      await sendTurn({
        threadId: activeThread.id,
        turnId: "turn-blocked",
        prompt: "hello",
      });
    } catch (error) {
      sendErr = error;
    }
    expect(hasCommandFailureCode(sendErr, "storage_quota_exceeded")).toBe(true);

    const exported = await exportThread({
      threadId: activeThread.id,
      format: "json",
    });
    expect(exported.saved).toBe(true);
    expect(exported.turnCount).toBe(1);
    expect(exported.bytesWritten).toBeGreaterThan(0);

    await deleteThread(activeThread.id);
    const recovered = await getStorageQuota();
    expect(recovered.readOnly).toBe(false);
    expect(recovered.level).toBe("normal");
    expect(observed.length).toBeGreaterThanOrEqual(2);

    const created = await createThread({
      workspace: "D:/repo/demo",
      provider: activeThread.provider,
    });
    expect(created.workspace).toBe("D:/repo/demo");

    unlisten();
  });
});
