/**
 * Static-markup unit tests for the three exported Git workflow dialog bodies:
 * `GitCreateBranchDialogBody`, `GitCommitDialogBody`, and `GitBranchSwitchAssistDialogBody`.
 * Verifies write-lease busy warnings, single commit submit guard disablement, conflict/identity
 * alerts, 2-step switch-assist transitions, and localized copy across `zh` and `en`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { GitStatusSnapshot } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Dialog } from "@/components/ui/dialog";
import { GitBranchSwitchAssistDialogBody } from "@/features/git/workflow/GitBranchSwitchAssistDialog";
import { GitCommitDialogBody } from "@/features/git/workflow/GitCommitDialog";
import { GitCreateBranchDialogBody } from "@/features/git/workflow/GitCreateBranchDialog";
import type { GitSwitchAssistContext } from "@/features/git/workflow/gitWorkflowModel";
import i18n from "@/i18n";

const NOOP = () => {};

// Builds a customizable GitStatusSnapshot fixture for dialog body rendering tests.
function makeStatus(overrides?: {
  userName?: string | null;
  userEmail?: string | null;
  conflictedCount?: number;
  stagedCount?: number;
  unstagedCount?: number;
}): GitStatusSnapshot {
  const stagedCount = overrides?.stagedCount ?? 1;
  const unstagedCount = overrides?.unstagedCount ?? 1;
  const conflictedCount = overrides?.conflictedCount ?? 0;
  return {
    workspaceId: "ws-1",
    worktreePath: null,
    executionRootKey: "",
    summary: {
      available: true,
      reason: null,
      repoRoot: "/repo",
      workspacePrefix: null,
      currentBranch: "main",
      detachedHead: false,
      headOid: "abcdef123456",
      upstreamBranch: null,
      aheadCount: 0,
      behindCount: 0,
      defaultBranch: "main",
      remotes: [],
      dirty: stagedCount > 0 || unstagedCount > 0,
      unstagedCount,
      stagedCount,
      conflictedCount,
      totalAdditions: 12,
      totalDeletions: 3,
      userName:
        overrides?.userName !== undefined ? overrides.userName : "Pamu Dev",
      userEmail:
        overrides?.userEmail !== undefined
          ? overrides.userEmail
          : "dev@pamu.local",
      operationInProgress: null,
      writeLeaseBusy: false,
    },
    staged:
      stagedCount > 0
        ? [
            {
              path: "src/staged.ts",
              workspaceRelativePath: "src/staged.ts",
              originalPath: null,
              kind: "modified",
              additions: 8,
              deletions: 2,
              isBinary: false,
              staged: true,
              conflicted: false,
              untracked: false,
            },
          ]
        : [],
    unstaged:
      unstagedCount > 0
        ? [
            {
              path: "src/unstaged.ts",
              workspaceRelativePath: "src/unstaged.ts",
              originalPath: null,
              kind: conflictedCount > 0 ? "conflicted" : "modified",
              additions: 4,
              deletions: 1,
              isBinary: false,
              staged: false,
              conflicted: conflictedCount > 0,
              untracked: false,
            },
          ]
        : [],
  };
}

const ASSIST_CONTEXT: GitSwitchAssistContext = {
  targetBranch: "feat/target",
  currentBranch: "main",
  detachedHead: false,
  headOid: "abcdef123456",
  overwriteKind: "tracked_changes_would_be_overwritten",
  affectedFiles: [
    {
      path: "src/unstaged.ts",
      workspaceRelativePath: "src/unstaged.ts",
      kind: "modified",
      additions: 4,
      deletions: 1,
      isBinary: false,
    },
  ],
  totalCommitFileCount: 2,
  totalCommitAdditions: 12,
  totalCommitDeletions: 3,
  missingIdentity: false,
  hasConflicts: false,
  operationInProgress: null,
};

// Extracts the opening `<button ...>` tag for a given `data-testid` so `disabled=""` assertions cannot false-positive on Tailwind classes.
function extractButtonTag(html: string, testId: string): string {
  const match = html.match(
    new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`),
  );
  if (!match) {
    throw new Error(`Expected button with data-testid="${testId}"`);
  }
  return match[0];
}

afterEach(async () => {
  await i18n.changeLanguage("en");
});

describe("Git workflow dialog bodies", () => {
  test("GitCreateBranchDialogBody toggles submit disabled state on write lease and renders localized errors", async () => {
    await i18n.changeLanguage("en");
    const busyHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCreateBranchDialogBody, {
          branchName: "feat/new",
          writeLeaseBusy: true,
          mutationPending: false,
          errorKey: "git.errorBranchAlreadyExists",
          errorDetail: null,
          onBranchNameChange: NOOP,
          onSubmit: NOOP,
          onCancel: NOOP,
        }),
      ),
    );

    expect(extractButtonTag(busyHtml, "git-create-branch-submit")).toContain(
      'disabled=""',
    );
    expect(busyHtml).toContain(i18n.t("git.errorWriteLeaseBusy"));
    expect(busyHtml).toContain('data-testid="git-create-branch-error"');
    expect(busyHtml).toContain(
      i18n.t("git.errorBranchAlreadyExists", { branch: "feat/new" }),
    );

    const readyHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCreateBranchDialogBody, {
          branchName: "feat/ready",
          writeLeaseBusy: false,
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onBranchNameChange: NOOP,
          onSubmit: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(readyHtml, "git-create-branch-submit"),
    ).not.toContain('disabled=""');
    expect(readyHtml).not.toContain(i18n.t("git.errorWriteLeaseBusy"));
    expect(readyHtml).not.toContain('data-testid="git-create-branch-error"');
  });

  test("GitCommitDialogBody surfaces warnings when blocked and enables submit when valid", async () => {
    await i18n.changeLanguage("zh");
    const blockedHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCommitDialogBody, {
          status: makeStatus({
            userName: "",
            userEmail: "",
            conflictedCount: 1,
          }),
          platform: "macos",
          includeUnstaged: true,
          message: "feat: update",
          writeLeaseBusy: true,
          mutationPending: false,
          errorKey: null,
          errorDetail: "hook failed",
          onMessageChange: NOOP,
          onIncludeUnstagedChange: NOOP,
          onSubmit: NOOP,
          onCancel: NOOP,
        }),
      ),
    );

    expect(blockedHtml).toContain('data-testid="git-commit-scope-stats"');
    expect(blockedHtml).toContain("+12");
    expect(blockedHtml).toContain("-3");
    expect(blockedHtml).toContain("⌘+Enter");
    expect(blockedHtml).toContain(i18n.t("git.errorWriteLeaseBusy"));
    expect(blockedHtml).toContain(i18n.t("git.commitIdentityMissing"));
    expect(blockedHtml).toContain(i18n.t("git.errorConflictsPresent"));
    expect(blockedHtml).toContain("hook failed");
    expect(extractButtonTag(blockedHtml, "git-commit-submit")).toContain(
      'disabled=""',
    );

    const readyHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitCommitDialogBody, {
          status: makeStatus(),
          platform: "windows",
          includeUnstaged: true,
          message: "feat: ready to commit",
          writeLeaseBusy: false,
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onMessageChange: NOOP,
          onIncludeUnstagedChange: NOOP,
          onSubmit: NOOP,
          onCancel: NOOP,
        }),
      ),
    );
    expect(extractButtonTag(readyHtml, "git-commit-submit")).not.toContain(
      'disabled=""',
    );
  });

  test("GitBranchSwitchAssistDialogBody renders blocked, commit (live guard + null status), and retry-switch steps", async () => {
    await i18n.changeLanguage("en");
    const status = makeStatus();

    const blockedHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitBranchSwitchAssistDialogBody, {
          step: "blocked",
          context: ASSIST_CONTEXT,
          status,
          platform: "windows",
          commitDraft: "",
          writeLeaseBusy: false,
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onProceedToCommit: NOOP,
          onBackToBlocked: NOOP,
          onCommitMessageChange: NOOP,
          onSubmitCommit: NOOP,
          onRetrySwitch: NOOP,
          onClose: NOOP,
        }),
      ),
    );
    expect(blockedHtml).toContain("unstaged.ts");
    expect(
      extractButtonTag(blockedHtml, "git-switch-assist-proceed"),
    ).not.toContain('disabled=""');

    // Step 2 commit button is enabled when live status is valid and message is non-empty.
    const commitReadyHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitBranchSwitchAssistDialogBody, {
          step: "commit",
          context: ASSIST_CONTEXT,
          status,
          platform: "windows",
          commitDraft: "wip: save before switch",
          writeLeaseBusy: false,
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onProceedToCommit: NOOP,
          onBackToBlocked: NOOP,
          onCommitMessageChange: NOOP,
          onSubmitCommit: NOOP,
          onRetrySwitch: NOOP,
          onClose: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(commitReadyHtml, "git-switch-assist-commit-submit"),
    ).not.toContain('disabled=""');

    // Step 2 disables submit and renders conflict alert when live status reports conflicts.
    const commitBlockedByGuardHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitBranchSwitchAssistDialogBody, {
          step: "commit",
          context: ASSIST_CONTEXT,
          status: makeStatus({ conflictedCount: 1 }),
          platform: "windows",
          commitDraft: "wip: save before switch",
          writeLeaseBusy: false,
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onProceedToCommit: NOOP,
          onBackToBlocked: NOOP,
          onCommitMessageChange: NOOP,
          onSubmitCommit: NOOP,
          onRetrySwitch: NOOP,
          onClose: NOOP,
        }),
      ),
    );
    expect(commitBlockedByGuardHtml).toContain("Ctrl+Enter");
    expect(commitBlockedByGuardHtml).toContain(
      i18n.t("git.errorConflictsPresent"),
    );
    expect(
      extractButtonTag(
        commitBlockedByGuardHtml,
        "git-switch-assist-commit-submit",
      ),
    ).toContain('disabled=""');

    // Step 2 disables submit gracefully when status is temporarily null.
    const commitNullStatusHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitBranchSwitchAssistDialogBody, {
          step: "commit",
          context: ASSIST_CONTEXT,
          status: null,
          platform: "windows",
          commitDraft: "wip: save before switch",
          writeLeaseBusy: false,
          mutationPending: false,
          errorKey: null,
          errorDetail: null,
          onProceedToCommit: NOOP,
          onBackToBlocked: NOOP,
          onCommitMessageChange: NOOP,
          onSubmitCommit: NOOP,
          onRetrySwitch: NOOP,
          onClose: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(commitNullStatusHtml, "git-switch-assist-commit-submit"),
    ).toContain('disabled=""');

    const retryHtml = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(GitBranchSwitchAssistDialogBody, {
          step: "retry-switch",
          context: ASSIST_CONTEXT,
          status,
          platform: "windows",
          commitDraft: "",
          writeLeaseBusy: true,
          mutationPending: false,
          errorKey: "git.errorWriteLeaseBusy",
          errorDetail: null,
          onProceedToCommit: NOOP,
          onBackToBlocked: NOOP,
          onCommitMessageChange: NOOP,
          onSubmitCommit: NOOP,
          onRetrySwitch: NOOP,
          onClose: NOOP,
        }),
      ),
    );
    expect(
      extractButtonTag(retryHtml, "git-switch-assist-retry-switch"),
    ).toContain('disabled=""');
    expect(retryHtml).toContain(i18n.t("git.errorWriteLeaseBusy"));
  });
});
