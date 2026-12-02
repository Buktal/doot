//! Unit tests for workspace canonicalization, identity normalization, and Git probing.

use std::fs;
#[cfg(windows)]
use std::path::PathBuf;

use super::{WorkspaceProbe, canonicalize_local_workspace, inspect_workspace};

/// Verifies ordinary non-Git directories report available without a Git branch.
#[test]
fn inspects_plain_and_missing_directories() {
    let dir = tempfile::tempdir().unwrap();
    let probe = inspect_workspace(dir.path());
    assert_eq!(
        probe,
        WorkspaceProbe {
            available: true,
            is_git_repo: false,
            git_branch: None,
        }
    );

    let missing = dir.path().join("moved-away");
    assert_eq!(inspect_workspace(&missing), WorkspaceProbe::default());
}

/// Verifies Git repositories, nested subdirectories, detached HEADs, and linked worktree `.git` files.
#[test]
fn inspects_git_repo_subdir_detached_head_and_worktree_gitfile() {
    let dir = tempfile::tempdir().unwrap();
    let repo = dir.path().join("repo");
    let nested = repo.join("src").join("nested");
    fs::create_dir_all(repo.join(".git")).unwrap();
    fs::create_dir_all(&nested).unwrap();
    fs::write(
        repo.join(".git").join("HEAD"),
        "ref: refs/heads/feature/step-06\n",
    )
    .unwrap();

    let repo_probe = inspect_workspace(&repo);
    assert!(repo_probe.available);
    assert!(repo_probe.is_git_repo);
    assert_eq!(repo_probe.git_branch.as_deref(), Some("feature/step-06"));

    let nested_probe = inspect_workspace(&nested);
    assert!(nested_probe.is_git_repo);
    assert_eq!(nested_probe.git_branch.as_deref(), Some("feature/step-06"));

    fs::write(
        repo.join(".git").join("HEAD"),
        "f1fee7a1234567890abcdef1234567890abcdef0\n",
    )
    .unwrap();
    assert_eq!(
        inspect_workspace(&repo).git_branch.as_deref(),
        Some("f1fee7a")
    );

    let worktree = dir.path().join("wt");
    let worktree_gitdir = repo.join(".git").join("worktrees").join("wt");
    fs::create_dir_all(&worktree).unwrap();
    fs::create_dir_all(&worktree_gitdir).unwrap();
    fs::write(worktree_gitdir.join("HEAD"), "ref: refs/heads/wt-branch\n").unwrap();
    fs::write(worktree.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();
    let wt_probe = inspect_workspace(&worktree);
    assert!(wt_probe.available);
    assert!(wt_probe.is_git_repo);
    assert_eq!(wt_probe.git_branch.as_deref(), Some("wt-branch"));
}

/// Verifies equivalent paths to the same physical directory canonicalize to the same identity key.
#[test]
fn canonicalizes_equivalent_paths_to_same_identity() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("MyRepo");
    let child = target.join("sub");
    fs::create_dir_all(&child).unwrap();

    let direct = canonicalize_local_workspace(&target).unwrap();
    let via_parent = canonicalize_local_workspace(&child.join("..")).unwrap();
    assert_eq!(direct.path, via_parent.path);
    assert_eq!(direct.identity_key, via_parent.identity_key);
    assert_eq!(direct.name, "MyRepo");

    #[cfg(windows)]
    {
        let lower = PathBuf::from(target.to_string_lossy().to_lowercase());
        let via_lower = canonicalize_local_workspace(&lower).unwrap();
        assert_eq!(direct.identity_key, via_lower.identity_key);
    }
}
