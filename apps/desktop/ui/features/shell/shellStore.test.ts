/**
 * Verifies bounded per-thread send-error eviction, 64-thread LRU pure in-memory drafts,
 * 256 KiB UTF-8 truncation boundaries, thread-switch retention, and deterministic cleanup on send/archive/delete.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { DesktopSettings } from "@pamu/contracts";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
  getDesktopSettings,
} from "@/agent/shell";
import { installTestTransports, resetTestTransports } from "@/agent/testing";
import { clearThreadUiState } from "@/features/threads";
import { useQuestionDraftStore } from "@/features/threads/interactions/questionDraftStore";
import { MAX_CACHED_THREADS } from "@/lib/utils";
import {
  MAX_THREAD_DRAFT_BYTES,
  MAX_THREAD_DRAFTS,
  truncateDraftToUtf8ByteLimit,
  utf8ByteLength,
} from "./draftMemory";
import {
  clampSidePaneSize,
  DEFAULT_SIDE_PANE_SIZE,
  MAX_SIDE_PANE_SIZE,
  MIN_SIDE_PANE_SIZE,
  useShellStore,
} from "./shellStore";

// Resets ephemeral thread state on the singleton shellStore and questionDraftStore between tests.
function resetEphemeralStores(): void {
  const state = useShellStore.getState();
  const threadIds = new Set([
    ...Object.keys(state.threadDrafts),
    ...Object.keys(state.threadDraftTruncated),
    ...Object.keys(state.threadSendErrors),
  ]);
  for (const id of threadIds) {
    useShellStore.getState().clearThreadEphemeralState(id);
  }
  useShellStore.getState().selectThread(null);
}

afterEach(() => {
  resetTestTransports();
  resetEphemeralStores();
  useShellStore.setState({ settings: DEFAULT_DESKTOP_SETTINGS });
});

describe("shellStore threadSendErrors bound", () => {
  test("caps threadSendErrors at 20 and evicts oldest non-active thread on the 21st entry", () => {
    useShellStore.getState().selectThread("t-1");
    for (let i = 1; i <= MAX_CACHED_THREADS; i += 1) {
      useShellStore.getState().setThreadSendError(`t-${i}`, `error-${i}`);
    }
    expect(Object.keys(useShellStore.getState().threadSendErrors)).toHaveLength(
      MAX_CACHED_THREADS,
    );

    // 21st thread evicts t-2 while preserving the active thread t-1.
    useShellStore
      .getState()
      .setThreadSendError(`t-${MAX_CACHED_THREADS + 1}`, "error-21");
    const errors = useShellStore.getState().threadSendErrors;
    expect(Object.keys(errors)).toHaveLength(MAX_CACHED_THREADS);
    expect(errors["t-1"]).toBe("error-1");
    expect(errors["t-2"]).toBeUndefined();
    expect(errors[`t-${MAX_CACHED_THREADS + 1}`]).toBe("error-21");
  });
});

describe("shellStore bounded in-memory drafts (64 LRU / 256 KiB)", () => {
  test("preserves separate drafts across thread switches and keeps all 64 drafts at cap", () => {
    for (let i = 1; i <= MAX_THREAD_DRAFTS; i += 1) {
      useShellStore.getState().selectThread(`draft-${i}`);
      useShellStore.getState().setThreadDraft(`draft-${i}`, `unsent-${i}`);
    }
    // Switching back to an earlier thread preserves its unsent draft.
    useShellStore.getState().selectThread("draft-1");
    const state = useShellStore.getState();
    expect(Object.keys(state.threadDrafts)).toHaveLength(MAX_THREAD_DRAFTS);
    expect(state.threadDraftOrder).toHaveLength(MAX_THREAD_DRAFTS);
    expect(state.threadDrafts["draft-1"]).toBe("unsent-1");
    expect(state.threadDrafts[`draft-${MAX_THREAD_DRAFTS}`]).toBe(
      `unsent-${MAX_THREAD_DRAFTS}`,
    );
  });

  test("evicts least-recently-used draft on 65th thread while honoring LRU refresh", () => {
    for (let i = 1; i <= MAX_THREAD_DRAFTS; i += 1) {
      useShellStore.getState().setThreadDraft(`lru-${i}`, `body-${i}`);
    }
    // Touch lru-1 so lru-2 becomes the least-recently-used entry.
    useShellStore.getState().setThreadDraft("lru-1", "body-1-updated");

    useShellStore
      .getState()
      .setThreadDraft(`lru-${MAX_THREAD_DRAFTS + 1}`, "body-65");

    const state = useShellStore.getState();
    expect(Object.keys(state.threadDrafts)).toHaveLength(MAX_THREAD_DRAFTS);
    expect(state.threadDrafts["lru-1"]).toBe("body-1-updated");
    expect(state.threadDrafts["lru-2"]).toBeUndefined();
    expect(state.threadDrafts[`lru-${MAX_THREAD_DRAFTS + 1}`]).toBe("body-65");
  });

  test("allows exact 256 KiB UTF-8 draft without truncation and truncates over-cap drafts safely on Unicode boundaries", () => {
    const exactAscii = "a".repeat(MAX_THREAD_DRAFT_BYTES);
    useShellStore.getState().setThreadDraft("cap-exact", exactAscii);
    expect(
      utf8ByteLength(useShellStore.getState().threadDrafts["cap-exact"] ?? ""),
    ).toBe(MAX_THREAD_DRAFT_BYTES);
    expect(
      useShellStore.getState().threadDraftTruncated["cap-exact"],
    ).toBeUndefined();

    // Multi-byte UTF-8: 4-byte emoji near the 256 KiB boundary must never be split into a lone surrogate.
    const prefix = "a".repeat(MAX_THREAD_DRAFT_BYTES - 2);
    const overWithEmoji = `${prefix}🚀tail`;
    const result = truncateDraftToUtf8ByteLimit(overWithEmoji);
    expect(result.truncated).toBe(true);
    expect(result.byteLength).toBe(MAX_THREAD_DRAFT_BYTES - 2);
    expect(result.text).toBe(prefix);

    // Chinese 3-byte UTF-8 characters over 256 KiB truncate cleanly and flag threadDraftTruncated.
    const cjkOver = "中".repeat(Math.floor(MAX_THREAD_DRAFT_BYTES / 3) + 50);
    useShellStore.getState().setThreadDraft("cap-over", cjkOver);
    const saved = useShellStore.getState().threadDrafts["cap-over"] ?? "";
    expect(utf8ByteLength(saved)).toBeLessThanOrEqual(MAX_THREAD_DRAFT_BYTES);
    expect(utf8ByteLength(saved)).toBeGreaterThan(MAX_THREAD_DRAFT_BYTES - 3);
    expect(useShellStore.getState().threadDraftTruncated["cap-over"]).toBe(
      true,
    );

    // Dismissing the warning keeps the truncated draft intact; editing under limit clears it too.
    useShellStore.getState().dismissThreadDraftTruncated("cap-over");
    expect(
      useShellStore.getState().threadDraftTruncated["cap-over"],
    ).toBeUndefined();
    expect(useShellStore.getState().threadDrafts["cap-over"]).toBe(saved);
  });

  test("clears composer draft, truncation flag, send error, and question drafts on send/archive/delete without touching siblings", () => {
    const overDraft = "x".repeat(MAX_THREAD_DRAFT_BYTES + 128);
    useShellStore.getState().setThreadDraft("t-del", overDraft);
    useShellStore.getState().setThreadDraft("t-keep", "keep me");
    useShellStore.getState().setThreadSendError("t-del", "err-del");
    useShellStore.getState().setThreadSendError("t-keep", "err-keep");
    useQuestionDraftStore.getState().setQuestionDraft("t-del", "req-del", {
      q1: { mode: "choices", optionIds: ["yes"], text: "" },
    });
    useQuestionDraftStore.getState().setQuestionDraft("t-keep", "req-keep", {
      q1: { mode: "choices", optionIds: ["no"], text: "" },
    });

    // Clearing on archive or delete wipes all ephemeral shell and thread UI state for t-del only.
    useShellStore.getState().clearThreadEphemeralState("t-del");
    clearThreadUiState("t-del");

    const state = useShellStore.getState();
    expect(state.threadDrafts["t-del"]).toBeUndefined();
    expect(state.threadDraftTruncated["t-del"]).toBeUndefined();
    expect(state.threadSendErrors["t-del"]).toBeUndefined();
    expect(useQuestionDraftStore.getState().drafts["req-del"]).toBeUndefined();

    expect(state.threadDrafts["t-keep"]).toBe("keep me");
    expect(state.threadSendErrors["t-keep"]).toBe("err-keep");
    expect(useQuestionDraftStore.getState().drafts["req-keep"]).toBeDefined();

    // Clearing via empty string (on send success) removes draft and truncation notice immediately.
    useShellStore.getState().setThreadDraft("t-keep", overDraft);
    expect(useShellStore.getState().threadDraftTruncated["t-keep"]).toBe(true);
    useShellStore.getState().setThreadDraft("t-keep", "");
    expect(useShellStore.getState().threadDrafts["t-keep"]).toBeUndefined();
    expect(
      useShellStore.getState().threadDraftTruncated["t-keep"],
    ).toBeUndefined();
  });

  test("preserves draft across interrupted/failed sends and truncates 256 KiB + 1 byte cleanly", () => {
    // Interrupted send failure records sendError while keeping the user's draft intact across thread switches.
    useShellStore.getState().setThreadDraft("t-fail", "unsent retry prompt");
    useShellStore.getState().setThreadSendError("t-fail", "网络中断，请重试");
    useShellStore.getState().selectThread("t-other");
    useShellStore.getState().selectThread("t-fail");
    expect(useShellStore.getState().threadDrafts["t-fail"]).toBe(
      "unsent retry prompt",
    );
    expect(useShellStore.getState().threadSendErrors["t-fail"]).toBe(
      "网络中断，请重试",
    );

    // Exact 256 KiB + 1 ASCII byte triggers truncation to exact 256 KiB.
    const overByOne = "b".repeat(MAX_THREAD_DRAFT_BYTES + 1);
    useShellStore.getState().setThreadDraft("cap-plus-1", overByOne);
    expect(
      utf8ByteLength(useShellStore.getState().threadDrafts["cap-plus-1"] ?? ""),
    ).toBe(MAX_THREAD_DRAFT_BYTES);
    expect(useShellStore.getState().threadDraftTruncated["cap-plus-1"]).toBe(
      true,
    );
  });
});

describe("shellStore provider execution defaults persistence and reset-to-Default", () => {
  test("saves model/effort seeds and persists null across reload when reset back to Default", async () => {
    let persisted: DesktopSettings = DEFAULT_DESKTOP_SETTINGS;
    installTestTransports({
      shell: {
        getDesktopSettings: async () => persisted,
        updateDesktopSettings: async (patch) => {
          persisted = applySettingsPatch(persisted, patch);
          return persisted;
        },
      },
    });

    const saved = await useShellStore
      .getState()
      .setProviderExecutionDefaults("codex", {
        lastPermissionMode: "auto_edit",
        lastModelId: "gpt-5.4",
        lastReasoningEffort: "high",
      });
    expect(saved).toBe(true);
    expect(
      useShellStore.getState().settings.providerInstances.codex,
    ).toMatchObject({
      lastPermissionMode: "auto_edit",
      lastModelId: "gpt-5.4",
      lastReasoningEffort: "high",
    });

    // Reset model and reasoning effort back to Default (`null`).
    const reset = await useShellStore
      .getState()
      .setProviderExecutionDefaults("codex", {
        lastPermissionMode: "auto_edit",
        lastModelId: null,
        lastReasoningEffort: null,
      });
    expect(reset).toBe(true);

    // Reload from transport (`getDesktopSettings`) to verify the cleared nulls persisted.
    const reloaded = await getDesktopSettings();
    expect(reloaded.providerInstances.codex?.lastPermissionMode).toBe(
      "auto_edit",
    );
    expect(reloaded.providerInstances.codex?.lastModelId).toBeNull();
    expect(reloaded.providerInstances.codex?.lastReasoningEffort).toBeNull();

    // Verify v4 default built-in instances seed the 5 built-ins and never seed `acp`.
    expect(DEFAULT_DESKTOP_SETTINGS.version).toBe(4);
    expect(
      Object.keys(DEFAULT_DESKTOP_SETTINGS.providerInstances).sort(),
    ).toEqual(["antigravity", "claude", "codex", "opencode", "pi"]);
  });
});

describe("shellStore right sibling side-pane state", () => {
  test("toggles open state, switches files/changes tabs, and clamps resize width", () => {
    const store = useShellStore.getState();
    store.setSidePaneOpen(false);
    store.setSidePaneTab("files");
    store.setSidePaneSize(DEFAULT_SIDE_PANE_SIZE);

    expect(useShellStore.getState().sidePaneOpen).toBe(false);
    expect(useShellStore.getState().sidePaneTab).toBe("files");
    expect(useShellStore.getState().sidePaneSize).toBe(DEFAULT_SIDE_PANE_SIZE);

    useShellStore.getState().toggleSidePane();
    expect(useShellStore.getState().sidePaneOpen).toBe(true);

    useShellStore.getState().setSidePaneTab("changes");
    expect(useShellStore.getState().sidePaneTab).toBe("changes");

    useShellStore.getState().setSidePaneOpen(false);
    useShellStore.getState().openSidePaneTab("files");
    expect(useShellStore.getState().sidePaneOpen).toBe(true);
    expect(useShellStore.getState().sidePaneTab).toBe("files");

    useShellStore.getState().setSidePaneSize(5);
    expect(useShellStore.getState().sidePaneSize).toBe(MIN_SIDE_PANE_SIZE);
    useShellStore.getState().setSidePaneSize(95);
    expect(useShellStore.getState().sidePaneSize).toBe(MAX_SIDE_PANE_SIZE);
    expect(clampSidePaneSize(Number.NaN)).toBe(DEFAULT_SIDE_PANE_SIZE);

    // Restore clean default state.
    useShellStore.getState().setSidePaneOpen(false);
    useShellStore.getState().setSidePaneTab("files");
    useShellStore.getState().setSidePaneSize(DEFAULT_SIDE_PANE_SIZE);
  });
});
