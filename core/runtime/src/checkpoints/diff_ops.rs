//! Bounded 8 MiB checkpoint unified diff queries (`turn` and `restore_preview` modes),
//! literal pathspec batching, and atomic hidden Git reference cleanup via `git update-ref --stdin`.

use std::{collections::HashSet, fs, path::Path, time::Duration};

use uuid::Uuid;

use crate::{
    RuntimeError,
    error::GitError,
    git::cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli, decode_utf8_prefix_tolerant},
};

use super::{
    git_exec::{CheckpointGitCall, CheckpointGitRunner, durable_write_args},
    types::{CHECKPOINT_DIFF_TRUNCATED_MARKER, CHECKPOINT_GIT_OP_TIMEOUT_MS},
};

/// Maximum pathspec character budget per `git diff` invocation (safe below Windows 32,767 char limit).
const MAX_PATHSPEC_CHARS: usize = 24_000;

/// Bounded unified diff output produced by `compute_turn_diff` or `compute_restore_preview_diff`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BoundedDiffOutput {
    pub diff: String,
    pub truncated: bool,
    pub total_bytes: u64,
}

/// Computes a bounded unified diff between `before_commit` and `after_commit` (optionally scoped to `paths`),
/// truncating cleanly on UTF-8 boundaries and appending `\n\n[truncated]` when output exceeds `max_bytes`.
pub(crate) fn compute_turn_diff(
    cli: &GitCli,
    cwd: &Path,
    before_commit: &str,
    after_commit: &str,
    paths: Option<&[String]>,
    max_bytes: usize,
) -> Result<BoundedDiffOutput, RuntimeError> {
    if let Some(selected) = paths
        && selected.is_empty()
    {
        return Ok(BoundedDiffOutput {
            diff: String::new(),
            truncated: false,
            total_bytes: 0,
        });
    }

    let runner = CheckpointGitRunner::new(cli);
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let batches: Vec<Option<Vec<String>>> = match paths {
        Some(list) => batch_literal_paths(list).into_iter().map(Some).collect(),
        None => vec![None],
    };

    let mut combined = Vec::new();
    let mut total_bytes: u64 = 0;
    let mut truncated = false;

    for batch in batches {
        let remaining = max_bytes.saturating_sub(combined.len());
        let mut args = vec![
            "-c".to_string(),
            "diff.relative=false".to_string(),
            "-c".to_string(),
            "diff.suppressBlankEmpty=false".to_string(),
            "diff".to_string(),
            "--patch".to_string(),
            "--find-renames".to_string(),
            "--no-color".to_string(),
            "--no-ext-diff".to_string(),
            "--no-textconv".to_string(),
            "--submodule=short".to_string(),
            format!("{before_commit}^{{commit}}"),
            format!("{after_commit}^{{commit}}"),
        ];
        if let Some(batch_paths) = batch {
            args.push("--".to_string());
            for path in batch_paths {
                args.push(format!(":(top,literal){path}"));
            }
        }

        // Request `remaining + 1` bytes so an exact `max_bytes` diff never trips truncation.
        let out = runner.run_owned(cwd, &args, None, &[], timeout, remaining.saturating_add(1))?;
        if out.exit_code != Some(0) && !out.truncated {
            return Err(RuntimeError::Git(GitError::CommandFailed(
                out.stderr.trim().to_string(),
            )));
        }

        total_bytes = total_bytes.saturating_add(out.total_stdout_bytes);
        combined.extend_from_slice(&out.stdout);
        if out.truncated || combined.len() > max_bytes {
            truncated = true;
            break;
        }
    }

    Ok(finalize_bounded_diff(
        combined,
        truncated,
        total_bytes,
        max_bytes,
    ))
}

/// Computes a bounded unified diff depicting restore impact (`current disk -> before_commit`)
/// for `paths`, including untracked files created after `before_commit`.
pub(crate) fn compute_restore_preview_diff(
    cli: &GitCli,
    cwd: &Path,
    before_commit: &str,
    paths: &[String],
    max_bytes: usize,
) -> Result<BoundedDiffOutput, RuntimeError> {
    if paths.is_empty() {
        return Ok(BoundedDiffOutput {
            diff: String::new(),
            truncated: false,
            total_bytes: 0,
        });
    }

    let runner = CheckpointGitRunner::new(cli);
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let before_present = list_tree_paths(&runner, cwd, before_commit, timeout)?;

    let mut tracked_in_before = Vec::new();
    let mut created_after_before = Vec::new();
    for path in paths {
        if before_present.contains(path) {
            tracked_in_before.push(path.clone());
        } else {
            created_after_before.push(path.clone());
        }
    }

    let mut combined = Vec::new();
    let mut total_bytes: u64 = 0;
    let mut truncated = false;

    for batch in batch_literal_paths(&tracked_in_before) {
        let remaining = max_bytes.saturating_sub(combined.len());
        let mut args = vec![
            "-c".to_string(),
            "diff.relative=false".to_string(),
            "diff".to_string(),
            "-R".to_string(),
            "--patch".to_string(),
            "--no-color".to_string(),
            "--no-ext-diff".to_string(),
            "--no-textconv".to_string(),
            format!("{before_commit}^{{commit}}"),
            "--".to_string(),
        ];
        for path in batch {
            args.push(format!(":(top,literal){path}"));
        }
        let out = runner.run_owned(cwd, &args, None, &[], timeout, remaining.saturating_add(1))?;
        if out.exit_code != Some(0) && !out.truncated {
            return Err(RuntimeError::Git(GitError::CommandFailed(
                out.stderr.trim().to_string(),
            )));
        }
        total_bytes = total_bytes.saturating_add(out.total_stdout_bytes);
        combined.extend_from_slice(&out.stdout);
        if out.truncated || combined.len() > max_bytes {
            truncated = true;
            break;
        }
    }

    if !truncated && !created_after_before.is_empty() {
        append_deleted_untracked_diffs(
            cli,
            &runner,
            cwd,
            &created_after_before,
            max_bytes,
            timeout,
            &mut combined,
            &mut total_bytes,
            &mut truncated,
        )?;
    }

    Ok(finalize_bounded_diff(
        combined,
        truncated,
        total_bytes,
        max_bytes,
    ))
}

/// Deletes every existing hidden ref in `refs` atomically via `git update-ref --no-deref -z --stdin`.
/// Returns the number of refs actually deleted.
pub(crate) fn delete_checkpoint_refs(
    cli: &GitCli,
    cwd: &Path,
    refs: &[String],
) -> Result<usize, RuntimeError> {
    if refs.is_empty() {
        return Ok(0);
    }
    let runner = CheckpointGitRunner::new(cli);
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);

    let mut existing = Vec::new();
    let mut seen = HashSet::new();
    for chunk in refs.chunks(256) {
        let mut args = vec![
            "for-each-ref".to_string(),
            "--format=%(refname)".to_string(),
            "--".to_string(),
        ];
        args.extend(chunk.iter().cloned());
        let out = runner.run_owned(
            cwd,
            &args,
            None,
            &[],
            timeout,
            DEFAULT_GIT_METADATA_MAX_BYTES,
        )?;
        if !out.succeeded() {
            continue;
        }
        for line in out.stdout_lossy().lines() {
            let trimmed = line.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                existing.push(trimmed.to_string());
            }
        }
    }

    if existing.is_empty() {
        return Ok(0);
    }

    // Format for `git update-ref --no-deref -z --stdin`: `delete <ref>\0\0` deletes unconditionally.
    let mut stdin_buf = Vec::new();
    for ref_name in &existing {
        stdin_buf.extend_from_slice(b"delete ");
        stdin_buf.extend_from_slice(ref_name.as_bytes());
        stdin_buf.push(0);
        stdin_buf.push(0);
    }

    let mut args: Vec<&str> = durable_write_args().to_vec();
    args.extend(["update-ref", "--no-deref", "-z", "--stdin"]);
    let out = runner.run(CheckpointGitCall {
        cwd,
        args: &args,
        stdin: Some(&stdin_buf),
        extra_env: &[],
        timeout,
        max_stdout_bytes: 4_096,
    })?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    Ok(existing.len())
}

/// Lists all hidden Git references under `prefix` (for example `refs/pamu/checkpoints/<threadId>/`).
pub(crate) fn list_checkpoint_refs(
    cli: &GitCli,
    cwd: &Path,
    prefix: &str,
) -> Result<Vec<String>, RuntimeError> {
    let runner = CheckpointGitRunner::new(cli);
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let out = runner.run(CheckpointGitCall {
        cwd,
        args: &["for-each-ref", "--format=%(refname)", prefix],
        stdin: None,
        extra_env: &[],
        timeout,
        max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
    })?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    Ok(out
        .stdout_lossy()
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(ToOwned::to_owned)
        .collect())
}

/// Resolves a hidden checkpoint ref name to its commit OID, or `None` when the ref is absent.
pub(crate) fn resolve_checkpoint_ref(
    cli: &GitCli,
    cwd: &Path,
    ref_name: &str,
) -> Result<Option<String>, RuntimeError> {
    let runner = CheckpointGitRunner::new(cli);
    let timeout = Duration::from_millis(CHECKPOINT_GIT_OP_TIMEOUT_MS);
    let target = format!("{ref_name}^{{commit}}");
    let out = runner.run(CheckpointGitCall {
        cwd,
        args: &["rev-parse", "--verify", "--quiet", &target],
        stdin: None,
        extra_env: &[],
        timeout,
        max_stdout_bytes: 4_096,
    })?;
    if out.exit_code != Some(0) {
        return Ok(None);
    }
    let oid = out.stdout_lossy().trim().to_string();
    Ok((!oid.is_empty()).then_some(oid))
}

/// Appends deletion diffs (`disk -> /dev/null`) for files newly created after `before_commit`.
#[allow(clippy::too_many_arguments)]
fn append_deleted_untracked_diffs(
    cli: &GitCli,
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    paths: &[String],
    max_bytes: usize,
    timeout: Duration,
    combined: &mut Vec<u8>,
    total_bytes: &mut u64,
    truncated: &mut bool,
) -> Result<(), RuntimeError> {
    let empty_file = std::env::temp_dir().join(format!("pamu-empty-{}.tmp", Uuid::new_v4()));
    let _ = fs::write(&empty_file, b"");
    let empty_str = empty_file.to_string_lossy().into_owned();
    let repo_root = cli
        .resolve_repository(cwd)
        .map(|r| r.repo_root)
        .unwrap_or_else(|_| cwd.to_path_buf());

    for rel_path in paths {
        let disk_path = repo_root.join(rel_path);
        if !disk_path.is_file() {
            continue;
        }
        let remaining = max_bytes.saturating_sub(combined.len());
        let args = vec![
            "diff".to_string(),
            "--no-index".to_string(),
            "--no-color".to_string(),
            "--no-ext-diff".to_string(),
            "--".to_string(),
            disk_path.to_string_lossy().into_owned(),
            empty_str.clone(),
        ];
        let out = runner.run_owned(
            &repo_root,
            &args,
            None,
            &[],
            timeout,
            remaining.saturating_add(1),
        )?;
        let normalized = rewrite_deleted_no_index_header(&out.stdout_lossy(), rel_path);
        *total_bytes = total_bytes.saturating_add(normalized.len() as u64);
        combined.extend_from_slice(normalized.as_bytes());
        if out.truncated || combined.len() > max_bytes {
            *truncated = true;
            break;
        }
    }
    let _ = fs::remove_file(&empty_file);
    Ok(())
}

/// Applies UTF-8-safe truncation reserving space for `\n\n[truncated]` when `truncated` is true.
fn finalize_bounded_diff(
    mut bytes: Vec<u8>,
    truncated: bool,
    total_bytes: u64,
    max_bytes: usize,
) -> BoundedDiffOutput {
    if !truncated && bytes.len() <= max_bytes {
        let diff = String::from_utf8_lossy(&bytes).into_owned();
        let len = total_bytes.max(diff.len() as u64);
        return BoundedDiffOutput {
            diff,
            truncated: false,
            total_bytes: len,
        };
    }
    let marker = CHECKPOINT_DIFF_TRUNCATED_MARKER;
    let body_budget = max_bytes.saturating_sub(marker.len());
    bytes.truncate(body_budget);
    let mut diff = decode_utf8_prefix_tolerant(&bytes);
    diff.push_str(marker);
    BoundedDiffOutput {
        diff,
        truncated: true,
        total_bytes: total_bytes.max(max_bytes as u64),
    }
}

/// Rewrites `git diff --no-index <abs_path> <empty_temp>` headers into clean `a/<rel>` -> `/dev/null` form.
fn rewrite_deleted_no_index_header(raw: &str, rel_path: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(raw.len());
    for line in raw.split_inclusive('\n') {
        if line.starts_with("diff --git ") {
            out.push_str(&format!("diff --git a/{rel_path} b/{rel_path}\n"));
        } else if line.starts_with("--- ") {
            out.push_str(&format!("--- a/{rel_path}\n"));
        } else if line.starts_with("+++ ") {
            out.push_str("+++ /dev/null\n");
        } else {
            out.push_str(line);
        }
    }
    out
}

/// Lists all repo-relative paths present in `commit_oid`'s tree.
fn list_tree_paths(
    runner: &CheckpointGitRunner<'_>,
    cwd: &Path,
    commit_oid: &str,
    timeout: Duration,
) -> Result<HashSet<String>, RuntimeError> {
    let out = runner.run(CheckpointGitCall {
        cwd,
        args: &["ls-tree", "-r", "-z", "--name-only", commit_oid],
        stdin: None,
        extra_env: &[],
        timeout,
        max_stdout_bytes: DEFAULT_GIT_METADATA_MAX_BYTES,
    })?;
    if !out.succeeded() {
        return Err(RuntimeError::Git(GitError::CommandFailed(
            out.stderr.trim().to_string(),
        )));
    }
    Ok(out
        .stdout_lossy()
        .split('\0')
        .filter(|p| !p.is_empty())
        .map(ToOwned::to_owned)
        .collect())
}

/// Batches literal paths so each `git diff` command line stays under `MAX_PATHSPEC_CHARS`.
fn batch_literal_paths(paths: &[String]) -> Vec<Vec<String>> {
    let mut batches = Vec::new();
    let mut current = Vec::new();
    let mut current_chars = 0usize;

    for path in paths {
        let entry_chars = path.len() + 16;
        if !current.is_empty() && current_chars + entry_chars > MAX_PATHSPEC_CHARS {
            batches.push(current);
            current = Vec::new();
            current_chars = 0;
        }
        current.push(path.clone());
        current_chars += entry_chars;
    }
    if !current.is_empty() {
        batches.push(current);
    }
    batches
}
