//! File-level Git staging, unstaging (including unborn repositories), and local commits
//! supporting both `includeUnstaged` and exact temporary `GIT_INDEX_FILE` `stagedOnly` subset commits.

use std::{
    collections::HashSet,
    env, fs,
    path::{Path, PathBuf},
};

use uuid::Uuid;

use crate::RuntimeError;

use super::{
    cli::{
        DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, ResolvedRepository, map_git_command_error,
        normalize_git_posix_path, validate_and_dedup_repo_paths,
    },
    diff::unavailable_reason_to_error,
    status::{
        collect_status_for_resolved, parse_status_porcelain_v2, read_optional_git_config,
    },
    types::{GitCommitResult, GitStatusSnapshot},
};

/// RAII temporary directory guard that deletes its isolated `GIT_INDEX_FILE` directory on drop.
struct TempIndexDir {
    path: PathBuf,
}

impl TempIndexDir {
    /// Creates a unique temporary directory under the OS temp root for an isolated Git index.
    fn create() -> Result<Self, RuntimeError> {
        let path = env::temp_dir().join(format!("doot-git-index-{}", Uuid::new_v4()));
        fs::create_dir(&path)?;
        Ok(Self { path })
    }

    /// Returns the `index` file path inside this temporary directory.
    fn index_path(&self) -> PathBuf {
        self.path.join("index")
    }
}

impl Drop for TempIndexDir {
    /// Best-effort removes the temporary index directory on normal exit, error, or unwind.
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// One parsed entry from `git ls-files --stage -z`.
#[derive(Clone, Debug)]
struct StagedIndexEntry {
    mode: String,
    object_hash: String,
    stage: String,
    path: String,
}

/// Stages one or more validated workspace/repository paths via `git add -- <paths>` and returns fresh status.
pub(crate) fn stage_workspace_files(
    cli: &GitCli,
    workspace_id: Uuid,
    workspace_path: &Path,
    paths: &[String],
) -> Result<GitStatusSnapshot, RuntimeError> {
    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;
    let repo_paths = validate_and_dedup_repo_paths(&repo, paths)?;
    if !repo_paths.is_empty() {
        let mut args = Vec::with_capacity(repo_paths.len() + 2);
        args.push("add".to_string());
        args.push("--".to_string());
        args.extend(repo_paths);
        let output = cli.run_owned(&repo.repo_root, &args, &[])?;
        if !output.succeeded() {
            return Err(map_git_command_error("git add", &output));
        }
    }
    collect_status_for_resolved(cli, workspace_id, &repo, false)
}

/// Unstages one or more validated paths via `git restore --staged`, falling back to `git rm --cached` on unborn repos.
pub(crate) fn unstage_workspace_files(
    cli: &GitCli,
    workspace_id: Uuid,
    workspace_path: &Path,
    paths: &[String],
) -> Result<GitStatusSnapshot, RuntimeError> {
    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;
    let repo_paths = validate_and_dedup_repo_paths(&repo, paths)?;
    if !repo_paths.is_empty() {
        let has_head = resolve_head_oid(cli, &repo.repo_root).is_some();
        let mut args = Vec::with_capacity(repo_paths.len() + 4);
        if has_head {
            args.push("restore".to_string());
            args.push("--staged".to_string());
            args.push("--".to_string());
        } else {
            args.push("rm".to_string());
            args.push("--cached".to_string());
            args.push("--ignore-unmatch".to_string());
            args.push("--".to_string());
        }
        args.extend(repo_paths);
        let output = cli.run_owned(&repo.repo_root, &args, &[])?;
        if !output.succeeded() {
            return Err(map_git_command_error("git unstage", &output));
        }
    }
    collect_status_for_resolved(cli, workspace_id, &repo, false)
}

/// Creates a local Git commit with explicit `include_unstaged` vs `stagedOnly` semantics and optional path scoping.
pub(crate) fn commit_workspace_changes(
    cli: &GitCli,
    workspace_id: Uuid,
    workspace_path: &Path,
    message: &str,
    include_unstaged: bool,
    paths: Option<&[String]>,
) -> Result<GitCommitResult, RuntimeError> {
    let trimmed_message = message.trim();
    if trimmed_message.is_empty() {
        return Err(RuntimeError::GitEmptyCommitMessage);
    }

    let repo = cli
        .resolve_repository(workspace_path)
        .map_err(unavailable_reason_to_error)?;

    let pre_status = collect_status_for_resolved(cli, workspace_id, &repo, false)?;
    if pre_status.summary.conflicted_count > 0 {
        return Err(RuntimeError::GitCommandFailed(
            "仓库存在未解决的合并冲突，请先解决冲突后再提交".into(),
        ));
    }

    let user_name = read_optional_git_config(cli, &repo.repo_root, "user.name");
    let user_email = read_optional_git_config(cli, &repo.repo_root, "user.email");
    if user_name.is_none() || user_email.is_none() {
        return Err(RuntimeError::GitCommandFailed(
            "缺少 Git 提交身份配置（请先设置 user.name 与 user.email）".into(),
        ));
    }

    let repo_paths = match paths {
        Some(raw) if !raw.is_empty() => validate_and_dedup_repo_paths(&repo, raw)?,
        _ => Vec::new(),
    };

    let commit_oid = if include_unstaged {
        commit_including_unstaged(cli, &repo, trimmed_message, &repo_paths)?
    } else if repo_paths.is_empty() {
        commit_all_staged(cli, &repo, trimmed_message)?
    } else {
        commit_staged_subset_via_temp_index(cli, &repo, trimmed_message, &repo_paths)?
    };

    let post_status = collect_status_for_resolved(cli, workspace_id, &repo, false)?;
    Ok(GitCommitResult {
        commit_oid,
        branch: post_status.summary.current_branch.clone(),
        summary: post_status.summary,
    })
}

/// Stages either the selected paths or all repository changes and commits them cleanly.
fn commit_including_unstaged(
    cli: &GitCli,
    repo: &ResolvedRepository,
    message: &str,
    repo_paths: &[String],
) -> Result<String, RuntimeError> {
    if repo_paths.is_empty() {
        let add_out = cli.run(
            &repo.repo_root,
            &["add", "-A"],
            &[],
            DEFAULT_GIT_METADATA_MAX_BYTES,
            None,
        )?;
        if !add_out.succeeded() {
            return Err(map_git_command_error("git add -A", &add_out));
        }
        return commit_all_staged(cli, repo, message);
    }

    // Stage the selected paths first, then commit only those paths via the temporary index
    // so unrelated staged files stay staged and unborn repositories work identically.
    let mut add_args = Vec::with_capacity(repo_paths.len() + 3);
    add_args.push("add".to_string());
    add_args.push("-A".to_string());
    add_args.push("--".to_string());
    add_args.extend(repo_paths.iter().cloned());
    let add_out = cli.run_owned(&repo.repo_root, &add_args, &[])?;
    if !add_out.succeeded() {
        return Err(map_git_command_error("git add -A selected paths", &add_out));
    }

    commit_staged_subset_via_temp_index(cli, repo, message, repo_paths)
}

/// Commits all currently staged index changes directly via `git commit -m`.
fn commit_all_staged(
    cli: &GitCli,
    repo: &ResolvedRepository,
    message: &str,
) -> Result<String, RuntimeError> {
    if !has_staged_changes(cli, &repo.repo_root, &[])? {
        return Err(RuntimeError::GitCommandFailed(
            "没有已暂存的变更可供提交".into(),
        ));
    }

    let commit_out = cli.run(
        &repo.repo_root,
        &["commit", "-m", message],
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !commit_out.succeeded() {
        return Err(map_git_command_error("git commit", &commit_out));
    }
    resolve_head_oid(cli, &repo.repo_root)
        .ok_or_else(|| RuntimeError::GitCommandFailed("提交后未能读取 HEAD 哈希".into()))
}

/// Commits only the staged state of `repo_paths` using an isolated temporary `GIT_INDEX_FILE`
/// so working-tree edits and other unrelated staged files remain completely untouched.
fn commit_staged_subset_via_temp_index(
    cli: &GitCli,
    repo: &ResolvedRepository,
    message: &str,
    repo_paths: &[String],
) -> Result<String, RuntimeError> {
    let mut status_args = Vec::with_capacity(repo_paths.len() + 4);
    status_args.push("status".to_string());
    status_args.push("--porcelain=v2".to_string());
    status_args.push("-z".to_string());
    status_args.push("--".to_string());
    status_args.extend(repo_paths.iter().cloned());
    let scoped_status = cli.run_owned(&repo.repo_root, &status_args, &[])?;
    if !scoped_status.succeeded() {
        return Err(map_git_command_error("git status selected paths", &scoped_status));
    }

    let selected_set: HashSet<&str> = repo_paths.iter().map(String::as_str).collect();
    let mut cleanup_paths = repo_paths.to_vec();
    let mut cleanup_seen: HashSet<String> = cleanup_paths.iter().cloned().collect();
    for entry in parse_status_porcelain_v2(&scoped_status.stdout_lossy()).entries {
        if selected_set.contains(entry.path.as_str())
            && let Some(orig) = entry.original_path
            && cleanup_seen.insert(orig.clone())
        {
            cleanup_paths.push(orig);
        }
    }

    if !has_staged_changes(cli, &repo.repo_root, &cleanup_paths)? {
        return Err(RuntimeError::GitCommandFailed(
            "所选路径没有已暂存的变更可供提交".into(),
        ));
    }

    let mut ls_args = Vec::with_capacity(repo_paths.len() + 4);
    ls_args.push("ls-files".to_string());
    ls_args.push("--stage".to_string());
    ls_args.push("-z".to_string());
    ls_args.push("--".to_string());
    ls_args.extend(repo_paths.iter().cloned());
    let ls_out = cli.run_owned(&repo.repo_root, &ls_args, &[])?;
    if !ls_out.succeeded() {
        return Err(map_git_command_error("git ls-files --stage", &ls_out));
    }
    let staged_entries = parse_staged_index_entries(&ls_out.stdout_lossy())?;
    if staged_entries.iter().any(|entry| entry.stage != "0") {
        return Err(RuntimeError::GitCommandFailed(
            "所选路径包含未解决的索引冲突，无法提交".into(),
        ));
    }

    let parent_oid = resolve_head_oid(cli, &repo.repo_root);
    // RAII temporary directory guarantees the temporary index file is always cleaned up on exit or error.
    let temp_dir = TempIndexDir::create()?;
    let temp_index_path = temp_dir.index_path();
    let temp_index_str = temp_index_path
        .to_str()
        .ok_or(RuntimeError::InvalidPath)?
        .to_string();
    let temp_env = [("GIT_INDEX_FILE", temp_index_str.as_str())];

    let read_tree_args: Vec<String> = match &parent_oid {
        Some(oid) => vec!["read-tree".to_string(), oid.clone()],
        None => vec!["read-tree".to_string(), "--empty".to_string()],
    };
    let read_tree_out = cli.run_owned(&repo.repo_root, &read_tree_args, &temp_env)?;
    if !read_tree_out.succeeded() {
        return Err(map_git_command_error("git read-tree", &read_tree_out));
    }

    if !cleanup_paths.is_empty() {
        let mut remove_args = Vec::with_capacity(cleanup_paths.len() + 3);
        remove_args.push("update-index".to_string());
        remove_args.push("--force-remove".to_string());
        remove_args.push("--".to_string());
        remove_args.extend(cleanup_paths.iter().cloned());
        let remove_out = cli.run_owned(&repo.repo_root, &remove_args, &temp_env)?;
        if !remove_out.succeeded() {
            return Err(map_git_command_error(
                "git update-index --force-remove",
                &remove_out,
            ));
        }
    }

    for entry in &staged_entries {
        let add_args = vec![
            "update-index".to_string(),
            "--add".to_string(),
            "--cacheinfo".to_string(),
            entry.mode.clone(),
            entry.object_hash.clone(),
            entry.path.clone(),
        ];
        let add_out = cli.run_owned(&repo.repo_root, &add_args, &temp_env)?;
        if !add_out.succeeded() {
            return Err(map_git_command_error(
                "git update-index --cacheinfo",
                &add_out,
            ));
        }
    }

    let commit_args = vec!["commit".to_string(), "-m".to_string(), message.to_string()];
    let commit_out = cli.run_owned(&repo.repo_root, &commit_args, &temp_env)?;
    if !commit_out.succeeded() {
        return Err(map_git_command_error(
            "git commit selected staged paths",
            &commit_out,
        ));
    }

    let commit_oid = resolve_head_oid(cli, &repo.repo_root)
        .ok_or_else(|| RuntimeError::GitCommandFailed("提交后未能读取 HEAD 哈希".into()))?;

    // Sync only the committed paths in the real index to the new HEAD, preserving all other staged entries.
    let mut reset_args = Vec::with_capacity(cleanup_paths.len() + 4);
    reset_args.push("reset".to_string());
    reset_args.push("--quiet".to_string());
    reset_args.push("HEAD".to_string());
    reset_args.push("--".to_string());
    reset_args.extend(cleanup_paths);
    let reset_out = cli.run_owned(&repo.repo_root, &reset_args, &[])?;
    if !reset_out.succeeded() {
        return Err(map_git_command_error(
            "git reset committed paths",
            &reset_out,
        ));
    }

    Ok(commit_oid)
}

/// Checks whether the index has at least one staged change (globally or within `paths`).
fn has_staged_changes(
    cli: &GitCli,
    repo_root: &Path,
    paths: &[String],
) -> Result<bool, RuntimeError> {
    let mut args = vec![
        "diff".to_string(),
        "--cached".to_string(),
        "--name-only".to_string(),
        "-z".to_string(),
    ];
    if !paths.is_empty() {
        args.push("--".to_string());
        args.extend(paths.iter().cloned());
    }
    let output = cli.run_owned(repo_root, &args, &[])?;
    if !output.succeeded() {
        return Err(map_git_command_error("git diff --cached --name-only", &output));
    }
    Ok(!output.stdout.is_empty())
}

/// Resolves the full object ID of `HEAD`, returning `None` on an unborn repository.
pub(crate) fn resolve_head_oid(cli: &GitCli, repo_root: &Path) -> Option<String> {
    let output = cli
        .run(repo_root, &["rev-parse", "--verify", "HEAD"], &[], 4096, None)
        .ok()?;
    if output.exit_code != Some(0) {
        return None;
    }
    let trimmed = output.stdout_lossy().trim().to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}

/// Parses `git ls-files --stage -z` output into structured index entries.
fn parse_staged_index_entries(stdout: &str) -> Result<Vec<StagedIndexEntry>, RuntimeError> {
    let mut entries = Vec::new();
    for record in stdout.split('\0').filter(|r| !r.is_empty()) {
        let Some((meta, raw_path)) = record.split_once('\t') else {
            return Err(RuntimeError::GitCommandFailed(
                "无法解析 Git 索引条目".into(),
            ));
        };
        let parts: Vec<&str> = meta.split_whitespace().collect();
        if parts.len() < 3 {
            return Err(RuntimeError::GitCommandFailed(
                "无法解析 Git 索引元数据".into(),
            ));
        }
        entries.push(StagedIndexEntry {
            mode: parts[0].to_string(),
            object_hash: parts[1].to_string(),
            stage: parts[2].to_string(),
            path: normalize_git_posix_path(raw_path),
        });
    }
    Ok(entries)
}
