//! Windows NTFS junction-safe `.git`-last linked worktree removal and POSIX safe removal.
//! Mirrors T3Code's `worktreeRemoval.ts` strategy: verify bidirectional `.git` <-> `<admin>/gitdir`
//! ownership, remove business entries without ever following symlinks or Windows NTFS junctions,
//! remove `.git` last (restoring `.git` on failure so partial deletes remain cleanly retryable),
//! and finally drop Git metadata from `git_common_dir` without ever deleting the local branch.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

use crate::{
    RuntimeError,
    error::WorktreeError,
    git::cli::{DEFAULT_GIT_METADATA_MAX_BYTES, GitCli},
    workspace::{normalize_identity_key, verify_linked_git_worktree},
};

use super::git_ops::{
    detect_initialized_submodules, probe_dirty_status, prune_worktrees, unlock_worktree_best_effort,
};
use super::types::WorktreeDirtySummary;

/// Pre-removal safety inspection outcome for an on-disk managed linked worktree.
#[derive(Clone, Debug)]
pub(crate) struct WorktreeRemovalSafetyCheck {
    pub worktree_toplevel: PathBuf,
    pub git_common_dir: PathBuf,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub has_submodules: bool,
    pub dirty: WorktreeDirtySummary,
}

/// Inspects lock status, initialized submodules, and dirty state (`-c status.showUntrackedFiles=normal`)
/// for an existing linked worktree after verifying bidirectional ownership with `workspace_main_path`.
pub(crate) fn inspect_linked_worktree_for_removal(
    cli: &GitCli,
    workspace_main_path: &Path,
    worktree_path: &Path,
) -> Result<WorktreeRemovalSafetyCheck, RuntimeError> {
    let verified = verify_linked_git_worktree(workspace_main_path, worktree_path)
        .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;

    // Confirm `<git_dir>` resides directly inside `<git_common_dir>/worktrees/`.
    let expected_worktrees_parent = verified.git_common_dir.join("worktrees");
    let actual_parent = verified
        .git_dir
        .parent()
        .and_then(|p| dunce::canonicalize(p).ok())
        .ok_or(RuntimeError::Worktree(WorktreeError::NotManaged))?;
    let canonical_expected_parent =
        dunce::canonicalize(&expected_worktrees_parent).unwrap_or(expected_worktrees_parent);
    if normalize_identity_key(&actual_parent.to_string_lossy().replace('\\', "/"))
        != normalize_identity_key(
            &canonical_expected_parent
                .to_string_lossy()
                .replace('\\', "/"),
        )
    {
        return Err(RuntimeError::Worktree(WorktreeError::NotManaged));
    }

    let (locked, lock_reason) = inspect_lock_file(&verified.git_dir)?;
    let has_submodules =
        detect_initialized_submodules(cli, &verified.worktree_toplevel, &verified.git_dir);
    let dirty = probe_dirty_status(cli, &verified.worktree_toplevel)?;

    Ok(WorktreeRemovalSafetyCheck {
        worktree_toplevel: verified.worktree_toplevel,
        git_common_dir: verified.git_common_dir,
        locked,
        lock_reason,
        has_submodules,
        dirty,
    })
}

/// Reads `<admin_dir>/locked` using Git's exact lock semantics (existence means locked; any unreadable
/// metadata error fails closed).
pub(crate) fn inspect_lock_file(admin_dir: &Path) -> Result<(bool, Option<String>), RuntimeError> {
    let lock_file = admin_dir.join("locked");
    match fs::metadata(&lock_file) {
        Ok(_) => {
            let reason = fs::read_to_string(&lock_file)
                .ok()
                .map(|text| text.trim().to_string())
                .filter(|text| !text.is_empty());
            Ok((true, reason))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok((false, None)),
        Err(err) => Err(RuntimeError::Worktree(WorktreeError::RemovalFailed(
            err.to_string(),
        ))),
    }
}

/// Executes the junction-safe `.git`-last filesystem deletion, cleans up Git admin metadata from
/// `git_common_dir`, and removes the empty `<8-hex>` bucket directory.
/// Never deletes any local Git branch.
pub(crate) fn execute_safe_worktree_removal(
    cli: &GitCli,
    worktree_toplevel: &Path,
    git_common_dir: &Path,
    locked: bool,
    force: bool,
) -> Result<(), RuntimeError> {
    let canonical_wt =
        dunce::canonicalize(worktree_toplevel).unwrap_or_else(|_| worktree_toplevel.to_path_buf());
    remove_worktree_directory_git_last(&canonical_wt, None)?;

    if locked && force {
        unlock_worktree_best_effort(cli, git_common_dir, &canonical_wt);
    }

    let git_dir_arg = format!("--git-dir={}", git_common_dir.to_string_lossy());
    let path_str = canonical_wt.to_string_lossy().into_owned();
    let mut args = vec![git_dir_arg.as_str(), "worktree", "remove"];
    if force {
        args.push("--force");
        if locked {
            args.push("--force");
        }
    }
    args.push("--");
    args.push(&path_str);

    let out = cli.run(
        git_common_dir,
        &args,
        &[],
        DEFAULT_GIT_METADATA_MAX_BYTES,
        None,
    )?;
    if !out.succeeded() {
        // The directory is already gone; `git worktree prune` drops any lingering admin record.
        prune_worktrees(cli, git_common_dir)?;
    }

    // Best-effort cleanup of the empty `<8-hex>` bucket parent directory; never removes non-empty dirs.
    if let Some(bucket_dir) = canonical_wt.parent() {
        let _ = fs::remove_dir(bucket_dir);
    }
    Ok(())
}

/// Removes a linked worktree directory without ever following symlinks or Windows NTFS junctions,
/// deleting all non-`.git` entries first and removing `.git` last. If removing the outer directory
/// fails after `.git` is unlinked, `.git` is immediately restored so the worktree stays retryable.
pub(crate) fn remove_worktree_directory_git_last(
    worktree_root: &Path,
    inject_root_rmdir_failure: Option<&dyn Fn() -> io::Result<()>>,
) -> Result<(), RuntimeError> {
    let dot_git = worktree_root.join(".git");
    let git_file_contents = fs::read(&dot_git).map_err(|err| {
        RuntimeError::Worktree(WorktreeError::RemovalFailed(format!(
            "cannot read .git file: {err}"
        )))
    })?;

    let entries = fs::read_dir(worktree_root).map_err(|err| {
        RuntimeError::Worktree(WorktreeError::RemovalFailed(format!(
            "cannot read worktree directory: {err}"
        )))
    })?;

    for entry_result in entries {
        let entry = entry_result.map_err(|err| {
            RuntimeError::Worktree(WorktreeError::RemovalFailed(format!(
                "read_dir entry: {err}"
            )))
        })?;
        if entry.file_name() == ".git" {
            continue;
        }
        remove_entry_no_follow(&entry.path()).map_err(|err| {
            RuntimeError::Worktree(WorktreeError::RemovalFailed(format!(
                "remove entry {:?}: {err}",
                entry.file_name()
            )))
        })?;
    }

    remove_single_file_clearing_readonly(&dot_git).map_err(|err| {
        RuntimeError::Worktree(WorktreeError::RemovalFailed(format!("remove .git: {err}")))
    })?;

    let rmdir_outcome = match inject_root_rmdir_failure {
        Some(hook) => hook(),
        None => remove_dir_with_transient_retry(worktree_root),
    };
    if let Err(err) = rmdir_outcome {
        // Restore `.git` so the partially removed worktree remains visible to Git and cleanly retryable.
        let _ = fs::write(&dot_git, &git_file_contents);
        return Err(RuntimeError::Worktree(WorktreeError::RemovalFailed(
            format!("remove root dir: {err}"),
        )));
    }
    Ok(())
}

/// Recursively deletes any file, symlink, Windows NTFS junction, or directory tree without ever
/// traversing across symlinks or NTFS reparse points.
pub(crate) fn remove_entry_no_follow(path: &Path) -> io::Result<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err),
    };

    if is_symlink_or_reparse_point(&meta) {
        return unlink_link_or_junction(path, &meta);
    }

    if meta.is_dir() {
        for child_result in fs::read_dir(path)? {
            let child = child_result?;
            remove_entry_no_follow(&child.path())?;
        }
        clear_readonly_if_needed(path, &meta);
        fs::remove_dir(path)
    } else {
        remove_single_file_clearing_readonly(path)
    }
}

/// Returns whether `meta` (obtained via `symlink_metadata`) represents a symlink or Windows reparse point (NTFS junction).
fn is_symlink_or_reparse_point(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Unlinks a symlink or Windows NTFS directory junction without touching the link target.
fn unlink_link_or_junction(path: &Path, meta: &fs::Metadata) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0010;
        if (meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY) != 0 {
            // `RemoveDirectoryW` removes only the NTFS junction / directory symlink reparse point.
            return fs::remove_dir(path);
        }
        clear_readonly_if_needed(path, meta);
        fs::remove_file(path)
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        fs::remove_file(path)
    }
}

/// Removes an empty directory with bounded transient backoff on Windows for recently exited
/// subprocesses (such as ConPTY shells or idle provider sessions) releasing CWD handles.
fn remove_dir_with_transient_retry(dir: &Path) -> io::Result<()> {
    const MAX_ATTEMPTS: usize = 10;
    const BACKOFF: std::time::Duration = std::time::Duration::from_millis(50);

    let mut last_err = None;
    for attempt in 0..MAX_ATTEMPTS {
        match fs::remove_dir(dir) {
            Ok(()) => return Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => {
                let transient = matches!(err.raw_os_error(), Some(5) | Some(32) | Some(145))
                    || err.kind() == io::ErrorKind::PermissionDenied;
                last_err = Some(err);
                if !transient || attempt + 1 >= MAX_ATTEMPTS {
                    break;
                }
                std::thread::sleep(BACKOFF);
            }
        }
    }
    Err(last_err.unwrap_or_else(|| io::Error::other("failed to remove worktree directory")))
}

/// Removes one regular file, clearing the read-only attribute first when required on Windows.
fn remove_single_file_clearing_readonly(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
            if let Ok(meta) = fs::symlink_metadata(path) {
                clear_readonly_if_needed(path, &meta);
            }
            fs::remove_file(path)
        }
        Err(err) => Err(err),
    }
}

/// Clears the read-only flag on `path` if set so Git objects/files on Windows can be removed cleanly.
#[allow(clippy::permissions_set_readonly_false)]
fn clear_readonly_if_needed(path: &Path, meta: &fs::Metadata) {
    let mut perms = meta.permissions();
    if perms.readonly() {
        perms.set_readonly(false);
        let _ = fs::set_permissions(path, perms);
    }
}
