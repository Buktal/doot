/**
 * Seam unit tests for the Git command shard `createGitCommands(bridge)` of the desktop adapter.
 * Verifies exact `agent_git_*` Rust IPC command names and packed vs expanded payload shapes for
 * commit, branch, and diff commands, plus the runtime event guard on the Git changed channel, all
 * against the injectable in-memory `TauriBridge` without mocking global modules.
 */
import { describe, expect, test } from "bun:test";
import { GIT_CHANGED_EVENT, type GitDiffScope } from "@pamu/contracts";
import { createGitCommands } from "@/agent/tauri/runtime/gitCommands";
import { createFakeTauriBridge } from "../../../support/fakeTauriBridge";

describe("createGitCommands", () => {
  test("sends exact command names and packed vs expanded argument shapes for commit and branch creation", async () => {
    const fake = createFakeTauriBridge();
    const commands = createGitCommands(fake.bridge);

    await commands.commitGitChanges({
      workspaceId: "ws-1",
      message: "feat: commit",
      includeUnstaged: false,
      paths: ["README.md"],
    });
    await commands.createGitBranch({
      workspaceId: "ws-1",
      branchName: "feat/demo",
    });

    expect(fake.invokes).toEqual([
      {
        command: "agent_git_commit",
        args: {
          request: {
            workspaceId: "ws-1",
            message: "feat: commit",
            includeUnstaged: false,
            paths: ["README.md"],
          },
        },
      },
      {
        command: "agent_git_create_branch",
        args: {
          workspaceId: "ws-1",
          worktreePath: null,
          branchName: "feat/demo",
          startPoint: null,
        },
      },
    ]);
  });

  test("sends exact command names and expanded payloads for diff and worktree-scoped git commands", async () => {
    const fake = createFakeTauriBridge();
    const commands = createGitCommands(fake.bridge);
    const scope: GitDiffScope = "staged";

    await commands.getGitDiff({
      workspaceId: "ws-1",
      path: "src/app.ts",
      scope,
    });
    await commands.getGitDiff({
      workspaceId: "ws-1",
      worktreePath: "/wt/a1b2c3d4/pamu",
      path: "src/app.ts",
      scope,
    });
    await commands.watchWorkspaceGit("ws-1", "/wt/a1b2c3d4/pamu");

    expect(fake.invokes).toEqual([
      {
        command: "agent_git_diff",
        args: {
          workspaceId: "ws-1",
          worktreePath: null,
          path: "src/app.ts",
          scope: "staged",
        },
      },
      {
        command: "agent_git_diff",
        args: {
          workspaceId: "ws-1",
          worktreePath: "/wt/a1b2c3d4/pamu",
          path: "src/app.ts",
          scope: "staged",
        },
      },
      {
        command: "agent_git_watch_workspace",
        args: {
          workspaceId: "ws-1",
          worktreePath: "/wt/a1b2c3d4/pamu",
        },
      },
    ]);
  });

  test("guards the Git changed channel, dropping malformed payloads and forwarding valid ones", async () => {
    const fake = createFakeTauriBridge();
    const commands = createGitCommands(fake.bridge);

    const gitEvents: unknown[] = [];
    const unlistenGit = await commands.onGitChanged((ev) => gitEvents.push(ev));
    expect(fake.listenerCount(GIT_CHANGED_EVENT)).toBe(1);

    // Malformed payloads are ignored safely without invoking callbacks.
    fake.emit(GIT_CHANGED_EVENT, { workspaceId: "ws-1", revision: "bad" });
    fake.emit(GIT_CHANGED_EVENT, {
      workspaceId: "ws-1",
      worktreePath: 123,
      executionRootKey: "/repo/pamu",
      repoRoot: "/repo/pamu",
      currentBranch: "main",
      detachedHead: false,
      revision: 1,
    });
    expect(gitEvents).toEqual([]);

    // Valid payloads matching Rust contracts are forwarded verbatim (main and worktree execution roots).
    const validGit = {
      workspaceId: "ws-1",
      worktreePath: null,
      executionRootKey: "/repo/pamu",
      repoRoot: "/repo/pamu",
      currentBranch: "main",
      detachedHead: false,
      revision: 3,
    };
    const validWorktreeGit = {
      workspaceId: "ws-1",
      worktreePath: "/wt/a1b2c3d4/pamu",
      executionRootKey: "/wt/a1b2c3d4/pamu",
      repoRoot: "/wt/a1b2c3d4/pamu",
      currentBranch: "pamu/a1b2c3d4",
      detachedHead: false,
      revision: 4,
    };
    fake.emit(GIT_CHANGED_EVENT, validGit);
    fake.emit(GIT_CHANGED_EVENT, validWorktreeGit);
    expect(gitEvents).toEqual([validGit, validWorktreeGit]);

    unlistenGit();
    expect(fake.listenerCount(GIT_CHANGED_EVENT)).toBe(0);
  });
});
