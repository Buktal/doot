import { afterEach, describe, expect, test } from "bun:test";
import {
  commitGitChanges,
  createGitBranch,
  getGitDiff,
  getGitStatus,
  listGitBranches,
  onGitChanged,
  registerWorkspace,
  stageGitFiles,
  switchGitBranch,
  unstageGitFiles,
  watchWorkspaceGit,
} from "../client";
import {
  emitPreviewGitChangedEvent,
  getPreviewWatchedGitWorkspaceId,
  resetPreviewGitState,
  resetPreviewRuntimeData,
  seedPreviewGitState,
} from "./index";

describe("preview Git transport adapter", () => {
  afterEach(() => {
    resetPreviewGitState();
    resetPreviewRuntimeData();
  });

  test("supports status, diff, stage, unstage, commit, branch mutations, and change events", async () => {
    const ws = await registerWorkspace("/demo/repo");
    seedPreviewGitState(ws.id, {
      unstaged: [
        {
          path: "src/app.ts",
          workspaceRelativePath: "src/app.ts",
          originalPath: null,
          kind: "modified",
          additions: 4,
          deletions: 1,
          isBinary: false,
          staged: false,
          conflicted: false,
          untracked: false,
        },
      ],
      diffs: {
        "unstaged:src/app.ts": {
          path: "src/app.ts",
          scope: "unstaged",
          patch:
            "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n",
          oldContent: "old\n",
          newContent: "new\n",
          isBinary: false,
          truncated: false,
          byteLength: 55,
          limitBytes: 8 * 1024 * 1024,
        },
      },
    });

    const initial = await getGitStatus(ws.id);
    expect(initial.summary.dirty).toBe(true);
    expect(initial.unstaged).toHaveLength(1);

    const diff = await getGitDiff({
      workspaceId: ws.id,
      path: "src/app.ts",
      scope: "unstaged",
    });
    expect(diff.patch).toContain("+new");

    const staged = await stageGitFiles({
      workspaceId: ws.id,
      paths: ["src/app.ts"],
    });
    expect(staged.staged).toHaveLength(1);
    expect(staged.unstaged).toHaveLength(0);

    const unstaged = await unstageGitFiles({
      workspaceId: ws.id,
      paths: ["src/app.ts"],
    });
    expect(unstaged.staged).toHaveLength(0);
    expect(unstaged.unstaged).toHaveLength(1);

    const commit = await commitGitChanges({
      workspaceId: ws.id,
      message: "feat: preview commit",
      includeUnstaged: true,
      paths: ["src/app.ts"],
    });
    expect(commit.summary.dirty).toBe(false);

    const events: string[] = [];
    const unlisten = await onGitChanged((event) => {
      events.push(event.currentBranch ?? "");
    });
    await watchWorkspaceGit(ws.id);
    expect(getPreviewWatchedGitWorkspaceId()).toBe(ws.id);

    const created = await createGitBranch({
      workspaceId: ws.id,
      branchName: "feat/demo",
    });
    expect(created.ok).toBe(true);
    expect(created.created).toBe(true);

    const branches = await listGitBranches(ws.id);
    expect(branches.branches[0]?.name).toBe("feat/demo");

    const switched = await switchGitBranch({
      workspaceId: ws.id,
      branchName: "main",
    });
    expect(switched.ok).toBe(true);

    emitPreviewGitChangedEvent({
      workspaceId: ws.id,
      repoRoot: "/demo/repo",
      currentBranch: "external",
      detachedHead: false,
      revision: 99,
    });
    expect(events).toEqual(["feat/demo", "main", "external"]);

    unlisten();
    await watchWorkspaceGit(null);
    expect(getPreviewWatchedGitWorkspaceId()).toBeNull();
  });
});
