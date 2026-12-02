/**
 * Git command shard of the Tauri desktop adapter Runtime side.
 * Maps local Git status, diff, staging, commit, branch, and repository watch onto their `agent_git_*`
 * Rust IPC commands and host event through the injectable `TauriBridge`.
 */
import {
  GIT_CHANGED_EVENT,
  type GitBranchListResult,
  type GitBranchMutationResult,
  type GitCommitResult,
  type GitDiffResult,
  type GitStatusSnapshot,
} from "@pamu/contracts";
import { isGitChangedEvent } from "../../eventGuards";
import type { AgentTransport } from "../../transport";
import {
  createBridgeInvoker,
  listenGuarded,
  type TauriBridge,
} from "../bridge";

/** Local Git status, diff, staging, commit, branch, and watch commands of the Runtime seam. */
export type GitCommands = Pick<
  AgentTransport,
  | "getGitStatus"
  | "getGitDiff"
  | "stageGitFiles"
  | "unstageGitFiles"
  | "commitGitChanges"
  | "listGitBranches"
  | "switchGitBranch"
  | "createGitBranch"
  | "watchWorkspaceGit"
  | "onGitChanged"
>;

// Creates the Git command shard bound to `bridge`.
export function createGitCommands(bridge: TauriBridge): GitCommands {
  const invoke = createBridgeInvoker(bridge);

  return {
    // Fetches an aggregated local Git status snapshot (summary, unstaged, staged) for one workspace.
    getGitStatus: (workspaceId) =>
      invoke<GitStatusSnapshot>("agent_git_status", { workspaceId }),
    // Fetches a bounded 8 MiB single-file unified diff for one workspace path and scope.
    getGitDiff: (params) =>
      invoke<GitDiffResult>("agent_git_diff", {
        workspaceId: params.workspaceId,
        path: params.path,
        scope: params.scope,
      }),
    // Stages one or more workspace files and returns the refreshed Git status snapshot.
    stageGitFiles: (params) =>
      invoke<GitStatusSnapshot>("agent_git_stage_files", {
        workspaceId: params.workspaceId,
        paths: params.paths,
      }),
    // Unstages one or more workspace files and returns the refreshed Git status snapshot.
    unstageGitFiles: (params) =>
      invoke<GitStatusSnapshot>("agent_git_unstage_files", {
        workspaceId: params.workspaceId,
        paths: params.paths,
      }),
    // Creates a local Git commit honoring staged-only vs include-unstaged scope and optional file subset.
    commitGitChanges: (request) =>
      invoke<GitCommitResult>("agent_git_commit", { request }),
    // Lists local Git branches for a workspace sorted current-first then by committer timestamp.
    listGitBranches: (workspaceId) =>
      invoke<GitBranchListResult>("agent_git_list_branches", {
        workspaceId,
      }),
    // Switches HEAD to an existing local branch and returns structured overwrite/conflict diagnostics on failure.
    switchGitBranch: (params) =>
      invoke<GitBranchMutationResult>("agent_git_switch_branch", {
        workspaceId: params.workspaceId,
        branchName: params.branchName,
      }),
    // Creates a new local branch (optionally from startPoint) and switches HEAD to it.
    createGitBranch: (params) =>
      invoke<GitBranchMutationResult>("agent_git_create_branch", {
        workspaceId: params.workspaceId,
        branchName: params.branchName,
        startPoint: params.startPoint ?? null,
      }),
    // Switches the active backend `.git` metadata watcher to the specified workspace (or stops watching when null).
    watchWorkspaceGit: async (workspaceId) => {
      await invoke("agent_git_watch_workspace", { workspaceId });
    },
    // Subscribes to debounced local/external Git metadata change notifications emitted by the runtime host.
    onGitChanged: (onEvent) =>
      listenGuarded(bridge, GIT_CHANGED_EVENT, isGitChangedEvent, onEvent),
  };
}
