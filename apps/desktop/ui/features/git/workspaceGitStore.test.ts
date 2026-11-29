/**
 * Unit tests for the shared workspace Git Zustand store (`workspaceGitStore`).
 * Covers source switching, lazy diff loading with stale-generation cancellation,
 * bounded LRU diff caching & `onGitChanged` invalidation, file/batch stage & unstage,
 * write-lease busy read-only protection, non-Git / git-unavailable states, and cross-pane jumps.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  GitChangeEntry,
  GitDiffResult,
  GitDiffScope,
  GitStatusSnapshot,
} from "@doot/contracts";
import {
  resetPreviewGitState,
  resetPreviewRuntimeData,
  seedPreviewGitState,
} from "@/agent/preview";
import { useShellStore } from "@/features/shell/shellStore";
import {
  createWorkspaceGitStore,
  type WorkspaceGitTransport,
} from "./workspaceGitStore";

// Creates a minimal GitChangeEntry fixture for store tests.
function makeEntry(
  overrides: Partial<GitChangeEntry> & Pick<GitChangeEntry, "path" | "kind">,
): GitChangeEntry {
  return {
    workspaceRelativePath: overrides.path,
    originalPath: null,
    additions: 3,
    deletions: 1,
    isBinary: false,
    staged: false,
    conflicted: overrides.kind === "conflicted",
    untracked: overrides.kind === "untracked",
    ...overrides,
  };
}

// Creates a minimal GitDiffResult fixture for store tests.
function makeDiff(
  path: string,
  scope: GitDiffScope,
  patchBody = "@@ -1 +1 @@\n-old\n+new\n",
): GitDiffResult {
  return {
    path,
    scope,
    patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${patchBody}`,
    oldContent: "old\n",
    newContent: "new\n",
    isBinary: false,
    truncated: false,
    byteLength: 100,
    limitBytes: 8 * 1024 * 1024,
  };
}

afterEach(() => {
  resetPreviewGitState();
  resetPreviewRuntimeData();
  useShellStore.setState({
    sidePaneOpen: false,
    sidePaneTab: "files",
  });
});

describe("workspaceGitStore", () => {
  test("binds workspace, switches between unstaged and staged sources, and performs per-file & batch stage/unstage", async () => {
    seedPreviewGitState("ws-1", {
      unstaged: [
        makeEntry({ path: "src/a.ts", kind: "modified" }),
        makeEntry({ path: "src/new.ts", kind: "untracked", untracked: true }),
      ],
      staged: [
        makeEntry({ path: "src/staged.ts", kind: "added", staged: true }),
      ],
      diffs: {
        "unstaged:src/a.ts": makeDiff("src/a.ts", "unstaged"),
        "unstaged:src/new.ts": makeDiff("src/new.ts", "unstaged"),
        "staged:src/staged.ts": makeDiff("src/staged.ts", "staged"),
      },
    });

    const store = createWorkspaceGitStore();
    await store.getState().bindWorkspace("ws-1");

    expect(store.getState().status?.unstaged.length).toBe(2);
    expect(store.getState().status?.staged.length).toBe(1);
    expect(store.getState().activeSource).toBe("unstaged");
    expect(store.getState().selectedPath).toBe("src/a.ts");
    expect(store.getState().activeDiff?.path).toBe("src/a.ts");

    // Stage single file src/a.ts -> moves from unstaged to staged and selects remaining unstaged file.
    const stagedSingle = await store.getState().stageFiles(["src/a.ts"]);
    expect(stagedSingle).toBe(true);
    expect(store.getState().status?.unstaged.map((e) => e.path)).toEqual([
      "src/new.ts",
    ]);
    expect(store.getState().status?.staged.map((e) => e.path)).toEqual([
      "src/staged.ts",
      "src/a.ts",
    ]);
    expect(store.getState().selectedPath).toBe("src/new.ts");

    // Batch stage all remaining unstaged files.
    const stagedAll = await store.getState().stageAll();
    expect(stagedAll).toBe(true);
    expect(store.getState().status?.unstaged.length).toBe(0);
    expect(store.getState().status?.staged.length).toBe(3);

    // Switch to staged view -> automatically selects first staged file and loads its diff.
    await store.getState().setActiveSource("staged");
    expect(store.getState().activeSource).toBe("staged");
    expect(store.getState().selectedPath).toBe("src/staged.ts");
    expect(store.getState().activeDiff?.scope).toBe("staged");

    // Unstage one file then unstage all remaining staged files.
    await store.getState().unstageFiles(["src/staged.ts"]);
    expect(store.getState().status?.staged.length).toBe(2);
    await store.getState().unstageAll();
    expect(store.getState().status?.staged.length).toBe(0);
    expect(store.getState().status?.unstaged.length).toBe(3);
  });

  test("cancels stale in-flight diff responses via generation token and invalidates cache on onGitChanged", async () => {
    const slowDiff: { resolve: ((result: GitDiffResult) => void) | null } = {
      resolve: null,
    };
    let diffFetchCount = 0;
    let currentPatchVersion = "v1";

    const snapshot: GitStatusSnapshot = {
      workspaceId: "ws-1",
      summary: {
        available: true,
        reason: null,
        repoRoot: "/repo",
        workspacePrefix: null,
        currentBranch: "main",
        detachedHead: false,
        headOid: "abc",
        dirty: true,
        unstagedCount: 2,
        stagedCount: 0,
        conflictedCount: 0,
        totalAdditions: 2,
        totalDeletions: 2,
        userName: "Tester",
        userEmail: "tester@doot.local",
        operationInProgress: null,
        writeLeaseBusy: false,
      },
      unstaged: [
        makeEntry({ path: "src/slow.ts", kind: "modified" }),
        makeEntry({ path: "src/fast.ts", kind: "modified" }),
      ],
      staged: [],
    };

    const transport: WorkspaceGitTransport = {
      getGitStatus: async () => snapshot,
      getGitDiff: async ({ path, scope }) => {
        diffFetchCount += 1;
        if (path === "src/slow.ts" && !slowDiff.resolve) {
          return new Promise<GitDiffResult>((resolve) => {
            slowDiff.resolve = resolve;
          });
        }
        return makeDiff(
          path,
          scope,
          `@@ -1 +1 @@\n-old\n+${currentPatchVersion}-${path}\n`,
        );
      },
      stageGitFiles: async () => snapshot,
      unstageGitFiles: async () => snapshot,
    };

    const store = createWorkspaceGitStore(transport);
    // Start binding (triggers slow diff load for src/slow.ts) without awaiting slow diff completion.
    const bindPromise = store.getState().bindWorkspace("ws-1");
    await Promise.resolve();
    await Promise.resolve();

    // Rapidly switch selection to src/fast.ts while src/slow.ts is still in flight.
    await store.getState().selectChange("src/fast.ts", "unstaged");
    expect(store.getState().selectedPath).toBe("src/fast.ts");
    expect(store.getState().activeDiff?.path).toBe("src/fast.ts");

    // Resolve the stale slow diff late -> MUST be ignored!
    slowDiff.resolve?.(
      makeDiff("src/slow.ts", "unstaged", "@@ -1 +1 @@\n-old\n+stale\n"),
    );
    await bindPromise;
    expect(store.getState().selectedPath).toBe("src/fast.ts");
    expect(store.getState().activeDiff?.path).toBe("src/fast.ts");

    // Re-selecting src/fast.ts in same revision hits cache (no extra fetch).
    const countBeforeCacheHit = diffFetchCount;
    await store.getState().selectChange("src/fast.ts", "unstaged");
    expect(diffFetchCount).toBe(countBeforeCacheHit);

    // External git change event bumps revision, invalidates diff cache, and reloads active diff.
    currentPatchVersion = "v2";
    const revisionBefore = store.getState().revision;
    await store.getState().handleGitChangedEvent({
      workspaceId: "ws-1",
      repoRoot: "/repo",
      currentBranch: "main",
      detachedHead: false,
      revision: 99,
    });
    expect(store.getState().revision).toBeGreaterThan(revisionBefore);
    expect(store.getState().activeDiff?.patch).toContain("v2-src/fast.ts");
  });

  test("enforces bounded LRU diff cache capacity", async () => {
    const entries = Array.from({ length: 6 }, (_, index) =>
      makeEntry({ path: `src/file-${index}.ts`, kind: "modified" }),
    );
    const snapshot: GitStatusSnapshot = {
      workspaceId: "ws-lru",
      summary: {
        available: true,
        reason: null,
        repoRoot: "/repo",
        workspacePrefix: null,
        currentBranch: "main",
        detachedHead: false,
        headOid: "abc",
        dirty: true,
        unstagedCount: entries.length,
        stagedCount: 0,
        conflictedCount: 0,
        totalAdditions: 6,
        totalDeletions: 0,
        userName: null,
        userEmail: null,
        operationInProgress: null,
        writeLeaseBusy: false,
      },
      unstaged: entries,
      staged: [],
    };

    const transport: WorkspaceGitTransport = {
      getGitStatus: async () => snapshot,
      getGitDiff: async ({ path, scope }) => makeDiff(path, scope),
      stageGitFiles: async () => snapshot,
      unstageGitFiles: async () => snapshot,
    };

    const store = createWorkspaceGitStore(transport, 3);
    await store.getState().bindWorkspace("ws-lru");
    for (const entry of entries) {
      await store.getState().selectChange(entry.path, "unstaged");
    }
    expect(store.getState().diffCacheOrder.length).toBe(3);
    expect(Object.keys(store.getState().diffCache).length).toBe(3);
  });

  test("allows read-only status & diff inspection while blocking stage/unstage under active write lease", async () => {
    seedPreviewGitState("ws-busy", {
      summary: { writeLeaseBusy: true },
      unstaged: [makeEntry({ path: "src/app.ts", kind: "modified" })],
      diffs: {
        "unstaged:src/app.ts": makeDiff("src/app.ts", "unstaged"),
      },
    });

    const store = createWorkspaceGitStore();
    await store.getState().bindWorkspace("ws-busy");

    // Read-only status and diff remain fully functional.
    expect(store.getState().status?.summary.writeLeaseBusy).toBe(true);
    expect(store.getState().activeDiff?.path).toBe("src/app.ts");

    // Stage is blocked cleanly without losing diff or crashing.
    const ok = await store.getState().stageFiles(["src/app.ts"]);
    expect(ok).toBe(false);
    expect(store.getState().mutationWriteLeaseBlocked).toBe(true);
    expect(store.getState().mutationError).toBeTruthy();
    expect(store.getState().status?.unstaged.length).toBe(1);
  });

  test("handles non-Git repository and git_unavailable statuses cleanly without diff fetches", async () => {
    seedPreviewGitState("ws-plain", {
      summary: {
        available: false,
        reason: "not_repository",
        repoRoot: null,
        currentBranch: null,
      },
    });
    const store = createWorkspaceGitStore();
    await store.getState().bindWorkspace("ws-plain");
    expect(store.getState().status?.summary.available).toBe(false);
    expect(store.getState().status?.summary.reason).toBe("not_repository");
    expect(store.getState().selectedPath).toBeNull();
    expect(store.getState().activeDiff).toBeNull();

    seedPreviewGitState("ws-no-git", {
      summary: {
        available: false,
        reason: "git_unavailable",
        repoRoot: null,
        currentBranch: null,
      },
    });
    await store.getState().bindWorkspace("ws-no-git");
    expect(store.getState().status?.summary.reason).toBe("git_unavailable");
  });

  test("supports cross-pane openChangeInPane and revealFileInTree navigation", async () => {
    seedPreviewGitState("ws-nav", {
      unstaged: [makeEntry({ path: "src/feature.ts", kind: "modified" })],
      staged: [
        makeEntry({ path: "src/staged.ts", kind: "added", staged: true }),
      ],
      diffs: {
        "staged:src/staged.ts": makeDiff("src/staged.ts", "staged"),
      },
    });
    const store = createWorkspaceGitStore();
    await store.getState().bindWorkspace("ws-nav");

    await store.getState().openChangeInPane("src/staged.ts", "staged");
    expect(useShellStore.getState().sidePaneOpen).toBe(true);
    expect(useShellStore.getState().sidePaneTab).toBe("changes");
    expect(store.getState().activeSource).toBe("staged");
    expect(store.getState().selectedPath).toBe("src/staged.ts");

    store.getState().revealFileInTree("src/staged.ts");
    expect(useShellStore.getState().sidePaneOpen).toBe(true);
    expect(useShellStore.getState().sidePaneTab).toBe("files");
    expect(store.getState().pendingFileReveal).toMatchObject({
      workspaceId: "ws-nav",
      path: "src/staged.ts",
    });
  });
});
