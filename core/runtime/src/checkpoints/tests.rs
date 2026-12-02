//! Unit and seam tests for the workspace checkpoint Git engine:
//! zero-mutation hidden ref capture, `.gitignore` & uncommitted nested repo handling,
//! `HEAD` reflog attribution filtering, bounded 8 MiB diff truncation,
//! scratch capture index LRU/TTL eviction, and atomic batch ref deletion.

use std::{fs, path::Path, process::Command};

use uuid::Uuid;

use crate::git::cli::{GitBinaryPolicy, GitCli};

use super::{
    attribution::compute_turn_changes,
    capture_index::{
        CaptureIndexPolicy, locate_capture_index, remove_capture_indexes_for_scopes,
        save_capture_index, store_root,
    },
    diff_ops::{
        compute_restore_preview_diff, compute_turn_diff, delete_checkpoint_refs,
        list_checkpoint_refs, resolve_checkpoint_ref,
    },
    git_capture::{CaptureOutcome, CaptureSnapshotRequest, capture_checkpoint_snapshot},
    types::{
        CHECKPOINT_AUTHOR_EMAIL, CHECKPOINT_AUTHOR_NAME, CHECKPOINT_DIFF_TRUNCATED_MARKER,
        CheckpointFileChangeKind, MAX_CAPTURE_INDEXES_PER_REPO, after_ref_name, before_ref_name,
        thread_ref_prefix,
    },
};

/// Runs a local `git` command in `dir` and asserts exit status `0`, returning trimmed stdout.
fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "User Dev")
        .env("GIT_AUTHOR_EMAIL", "dev@example.com")
        .env("GIT_COMMITTER_NAME", "User Dev")
        .env("GIT_COMMITTER_EMAIL", "dev@example.com")
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {:?} failed in {:?}:\nstdout={}\nstderr={}",
        args,
        dir,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

/// Initializes a fresh test Git repository with an initial commit on `main`.
fn init_repo(dir: &Path) {
    git(dir, &["init", "-b", "main"]);
    git(dir, &["config", "user.name", "User Dev"]);
    git(dir, &["config", "user.email", "dev@example.com"]);
    fs::write(dir.join("base.txt"), "line1\nline2\n").unwrap();
    fs::write(dir.join("keep.txt"), "unchanged\n").unwrap();
    fs::write(dir.join(".gitignore"), "*.ignored\nignored_dir/\n").unwrap();
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-m", "initial commit"]);
}

/// Verifies hidden ref capture captures modified, untracked, and deleted files while respecting
/// `.gitignore`, stamping fixed checkpoint identity, and leaving user's real index/HEAD/reflog untouched.
#[test]
fn hidden_ref_capture_is_zero_mutation_and_respects_gitignore() {
    let dir = tempfile::tempdir().unwrap();
    init_repo(dir.path());
    let cli = GitCli::new(GitBinaryPolicy::Auto);

    // User stages one edit and leaves another edit unstaged before capture.
    fs::write(dir.path().join("base.txt"), "staged-by-user\n").unwrap();
    git(dir.path(), &["add", "base.txt"]);
    fs::write(
        dir.path().join("base.txt"),
        "staged-by-user\nunstaged-by-user\n",
    )
    .unwrap();
    fs::write(dir.path().join("new_untracked.txt"), "hello world\n").unwrap();
    fs::write(dir.path().join("secret.ignored"), "must not be captured\n").unwrap();
    fs::create_dir_all(dir.path().join("ignored_dir")).unwrap();
    fs::write(dir.path().join("ignored_dir/a.txt"), "ignored\n").unwrap();
    fs::remove_file(dir.path().join("keep.txt")).unwrap();

    let head_before = git(dir.path(), &["rev-parse", "HEAD"]);
    let status_before = git(dir.path(), &["status", "--porcelain=v1", "-uall"]);
    let staged_before = git(dir.path(), &["diff", "--cached"]);
    let reflog_before = git(dir.path(), &["reflog", "--format=%H %gs"]);

    let thread_id = Uuid::new_v4();
    let turn_id = Uuid::new_v4();
    let ref_name = before_ref_name(thread_id, turn_id);
    let outcome = capture_checkpoint_snapshot(
        &cli,
        &CaptureSnapshotRequest::new(
            dir.path().to_path_buf(),
            ref_name.clone(),
            thread_id.to_string(),
        ),
        CaptureIndexPolicy::default(),
    )
    .unwrap();

    let CaptureOutcome::Captured(snap) = outcome else {
        panic!("expected Captured outcome for git repo");
    };
    assert_eq!(snap.ref_name, ref_name);
    assert_eq!(snap.head_oid.as_deref(), Some(head_before.as_str()));

    // Verify user Git state is 100% untouched.
    assert_eq!(git(dir.path(), &["rev-parse", "HEAD"]), head_before);
    assert_eq!(
        git(dir.path(), &["status", "--porcelain=v1", "-uall"]),
        status_before
    );
    assert_eq!(git(dir.path(), &["diff", "--cached"]), staged_before);
    assert_eq!(
        git(dir.path(), &["reflog", "--format=%H %gs"]),
        reflog_before
    );

    // Verify fixed checkpoint author & committer identity.
    let ident = git(
        dir.path(),
        &["log", "-1", "--format=%an<%ae>|%cn<%ce>", &snap.commit_oid],
    );
    assert_eq!(
        ident,
        format!(
            "{CHECKPOINT_AUTHOR_NAME}<{CHECKPOINT_AUTHOR_EMAIL}>|{CHECKPOINT_AUTHOR_NAME}<{CHECKPOINT_AUTHOR_EMAIL}>"
        )
    );

    // Verify tree contents include modified/untracked/deleted states and exclude ignored files.
    let tree_files = git(
        dir.path(),
        &["ls-tree", "-r", "--name-only", &snap.commit_oid],
    );
    let names: Vec<&str> = tree_files.lines().collect();
    assert!(names.contains(&"base.txt"));
    assert!(names.contains(&"new_untracked.txt"));
    assert!(
        !names.contains(&"keep.txt"),
        "deleted file must be absent from snapshot tree"
    );
    assert!(
        !names.contains(&"secret.ignored"),
        "gitignored file must not be captured"
    );
    assert!(
        !names.contains(&"ignored_dir/a.txt"),
        "gitignored dir must not be captured"
    );

    let captured_base = git(
        dir.path(),
        &["show", &format!("{}:base.txt", snap.commit_oid)],
    );
    assert_eq!(captured_base, "staged-by-user\nunstaged-by-user");
}

/// Verifies non-Git directories honestly return `CaptureOutcome::NonGit` without creating `.git`.
#[test]
fn non_git_directory_returns_non_git_without_initializing_repo() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("notes.txt"), "plain folder\n").unwrap();
    let cli = GitCli::new(GitBinaryPolicy::Auto);

    let outcome = capture_checkpoint_snapshot(
        &cli,
        &CaptureSnapshotRequest::new(
            dir.path().to_path_buf(),
            before_ref_name(Uuid::new_v4(), Uuid::new_v4()),
            "scope-non-git".into(),
        ),
        CaptureIndexPolicy::default(),
    )
    .unwrap();

    assert_eq!(outcome, CaptureOutcome::NonGit);
    assert!(!dir.path().join(".git").exists());
}

/// Verifies capture recovers cleanly when an uncommitted nested Git repository (no HEAD) exists.
#[test]
fn capture_recovers_from_uncommitted_nested_repository() {
    let dir = tempfile::tempdir().unwrap();
    init_repo(dir.path());
    let cli = GitCli::new(GitBinaryPolicy::Auto);

    // Create an uncommitted nested git repository (unborn HEAD) plus a normal untracked file.
    let nested = dir.path().join("embedded_empty_repo");
    fs::create_dir_all(&nested).unwrap();
    git(&nested, &["init", "-b", "main"]);
    fs::write(nested.join("inside.txt"), "nested\n").unwrap();
    fs::write(dir.path().join("outer_agent.txt"), "outer change\n").unwrap();

    let ref_name = before_ref_name(Uuid::new_v4(), Uuid::new_v4());
    let outcome = capture_checkpoint_snapshot(
        &cli,
        &CaptureSnapshotRequest::new(dir.path().to_path_buf(), ref_name, "scope-nested".into()),
        CaptureIndexPolicy::default(),
    )
    .unwrap();

    let CaptureOutcome::Captured(snap) = outcome else {
        panic!("expected Captured outcome despite uncommitted nested repo");
    };
    let tree_files = git(
        dir.path(),
        &["ls-tree", "-r", "--name-only", &snap.commit_oid],
    );
    assert!(tree_files.lines().any(|line| line == "outer_agent.txt"));
    assert!(
        !tree_files
            .lines()
            .any(|line| line.starts_with("embedded_empty_repo"))
    );
}

/// Verifies `HEAD` reflog attribution filtering excludes upstream files imported via `git pull`
/// and branch switches via `git checkout` while retaining local working-tree edits and local commits.
#[test]
fn head_move_attribution_excludes_pull_and_checkout_imports_while_keeping_local_work() {
    let root = tempfile::tempdir().unwrap();
    let remote_dir = root.path().join("remote.git");
    let local_dir = root.path().join("local");
    let peer_dir = root.path().join("peer");
    fs::create_dir_all(&remote_dir).unwrap();
    fs::create_dir_all(&local_dir).unwrap();

    git(&remote_dir, &["init", "--bare", "-b", "main"]);
    init_repo(&local_dir);
    git(
        &local_dir,
        &["remote", "add", "origin", remote_dir.to_str().unwrap()],
    );
    git(&local_dir, &["push", "-u", "origin", "main"]);

    // Peer pushes an upstream commit touching `upstream.txt` to origin/main.
    git(
        root.path(),
        &[
            "clone",
            remote_dir.to_str().unwrap(),
            peer_dir.to_str().unwrap(),
        ],
    );
    git(&peer_dir, &["config", "user.name", "Upstream Dev"]);
    git(&peer_dir, &["config", "user.email", "upstream@example.com"]);
    fs::write(peer_dir.join("upstream.txt"), "from upstream\n").unwrap();
    git(&peer_dir, &["add", "upstream.txt"]);
    git(&peer_dir, &["commit", "-m", "upstream commit"]);
    git(&peer_dir, &["push", "origin", "main"]);

    let cli = GitCli::new(GitBinaryPolicy::Auto);
    let thread_id = Uuid::new_v4();
    let turn_id = Uuid::new_v4();

    // Capture `before` snapshot on local repo.
    let CaptureOutcome::Captured(before) = capture_checkpoint_snapshot(
        &cli,
        &CaptureSnapshotRequest::new(
            local_dir.clone(),
            before_ref_name(thread_id, turn_id),
            thread_id.to_string(),
        ),
        CaptureIndexPolicy::default(),
    )
    .unwrap() else {
        panic!("expected before capture");
    };

    // During turn: pull upstream (fast-forward), author a local commit, and make a working-tree edit.
    git(&local_dir, &["pull", "--ff-only", "origin", "main"]);
    fs::write(local_dir.join("local_committed.txt"), "agent committed\n").unwrap();
    git(&local_dir, &["add", "local_committed.txt"]);
    git(&local_dir, &["commit", "-m", "agent local commit"]);
    fs::write(local_dir.join("agent_worktree.txt"), "agent unstaged\n").unwrap();

    let CaptureOutcome::Captured(after) = capture_checkpoint_snapshot(
        &cli,
        &CaptureSnapshotRequest::new(
            local_dir.clone(),
            after_ref_name(thread_id, turn_id),
            thread_id.to_string(),
        ),
        CaptureIndexPolicy::default(),
    )
    .unwrap() else {
        panic!("expected after capture");
    };

    let changes = compute_turn_changes(
        &cli,
        &local_dir,
        &before.commit_oid,
        &after.commit_oid,
        before.head_oid.as_deref(),
        after.head_oid.as_deref(),
        Some(before.captured_at_secs),
    )
    .unwrap();

    let paths: Vec<&str> = changes.files.iter().map(|f| f.path.as_str()).collect();
    assert!(
        paths.contains(&"local_committed.txt"),
        "local commit must be attributed: {paths:?}"
    );
    assert!(
        paths.contains(&"agent_worktree.txt"),
        "local worktree edit must be attributed: {paths:?}"
    );
    assert!(
        !paths.contains(&"upstream.txt"),
        "upstream file imported by git pull must be filtered out: {paths:?}"
    );

    // Also verify branch switch (`git checkout`) excludes files introduced solely by switching branches.
    git(&local_dir, &["add", "agent_worktree.txt"]);
    git(&local_dir, &["commit", "-m", "save worktree"]);
    git(&local_dir, &["checkout", "-b", "other-branch"]);
    fs::write(local_dir.join("branch_only.txt"), "from other branch\n").unwrap();
    git(&local_dir, &["add", "branch_only.txt"]);
    git(&local_dir, &["commit", "-m", "other branch commit"]);
    git(&local_dir, &["checkout", "main"]);

    let turn2 = Uuid::new_v4();
    let CaptureOutcome::Captured(before2) = capture_checkpoint_snapshot(
        &cli,
        &CaptureSnapshotRequest::new(
            local_dir.clone(),
            before_ref_name(thread_id, turn2),
            thread_id.to_string(),
        ),
        CaptureIndexPolicy::default(),
    )
    .unwrap() else {
        panic!("expected before2");
    };

    git(&local_dir, &["checkout", "other-branch"]);
    fs::write(local_dir.join("base.txt"), "edited on other branch\n").unwrap();

    let CaptureOutcome::Captured(after2) = capture_checkpoint_snapshot(
        &cli,
        &CaptureSnapshotRequest::new(
            local_dir.clone(),
            after_ref_name(thread_id, turn2),
            thread_id.to_string(),
        ),
        CaptureIndexPolicy::default(),
    )
    .unwrap() else {
        panic!("expected after2");
    };

    let changes2 = compute_turn_changes(
        &cli,
        &local_dir,
        &before2.commit_oid,
        &after2.commit_oid,
        before2.head_oid.as_deref(),
        after2.head_oid.as_deref(),
        Some(before2.captured_at_secs),
    )
    .unwrap();
    let paths2: Vec<&str> = changes2.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths2, vec!["base.txt"]);
    assert_eq!(changes2.files[0].kind, CheckpointFileChangeKind::Modified);
}

/// Verifies diff ceiling enforces exact-fit without truncation, truncates on `limit + 1` with
/// `\n\n[truncated]`, and supports `restore_preview` diff for both modified and newly created files.
#[test]
fn bounded_diff_enforces_exact_fit_truncation_marker_and_restore_preview() {
    let dir = tempfile::tempdir().unwrap();
    init_repo(dir.path());
    let cli = GitCli::new(GitBinaryPolicy::Auto);
    let thread_id = Uuid::new_v4();
    let turn_id = Uuid::new_v4();

    let CaptureOutcome::Captured(before) = capture_checkpoint_snapshot(
        &cli,
        &CaptureSnapshotRequest::new(
            dir.path().to_path_buf(),
            before_ref_name(thread_id, turn_id),
            thread_id.to_string(),
        ),
        CaptureIndexPolicy::default(),
    )
    .unwrap() else {
        panic!("expected before");
    };

    let payload = "abcdefghij".repeat(60);
    fs::write(dir.path().join("base.txt"), format!("{payload}\n")).unwrap();
    fs::write(dir.path().join("created.txt"), "brand new content\n").unwrap();

    let CaptureOutcome::Captured(after) = capture_checkpoint_snapshot(
        &cli,
        &CaptureSnapshotRequest::new(
            dir.path().to_path_buf(),
            after_ref_name(thread_id, turn_id),
            thread_id.to_string(),
        ),
        CaptureIndexPolicy::default(),
    )
    .unwrap() else {
        panic!("expected after");
    };

    let full = compute_turn_diff(
        &cli,
        dir.path(),
        &before.commit_oid,
        &after.commit_oid,
        None,
        1024 * 1024,
    )
    .unwrap();
    assert!(!full.truncated);
    assert!(full.diff.contains("base.txt"));
    assert!(full.diff.contains("created.txt"));

    // Exact byte fit must NOT truncate.
    let exact_len = full.diff.len();
    let exact = compute_turn_diff(
        &cli,
        dir.path(),
        &before.commit_oid,
        &after.commit_oid,
        None,
        exact_len,
    )
    .unwrap();
    assert!(!exact.truncated);
    assert_eq!(exact.diff, full.diff);

    // One byte below full length MUST truncate and append `\n\n[truncated]`.
    let capped_limit = exact_len - 1;
    let truncated = compute_turn_diff(
        &cli,
        dir.path(),
        &before.commit_oid,
        &after.commit_oid,
        None,
        capped_limit,
    )
    .unwrap();
    assert!(truncated.truncated);
    assert!(truncated.diff.ends_with(CHECKPOINT_DIFF_TRUNCATED_MARKER));
    assert!(truncated.diff.len() <= capped_limit);

    // Restore preview diff shows disk -> before impact including deleting newly created untracked file.
    let preview = compute_restore_preview_diff(
        &cli,
        dir.path(),
        &before.commit_oid,
        &["base.txt".to_string(), "created.txt".to_string()],
        1024 * 1024,
    )
    .unwrap();
    assert!(!preview.truncated);
    assert!(preview.diff.contains("+++ /dev/null"));
    assert!(preview.diff.contains("-brand new content"));
    assert!(preview.diff.contains("+line1"));
}

/// Verifies scratch capture index cache evicts least-recently-used entries beyond 16 per repo,
/// sweeps expired TTL entries, and deletes scope-owned indexes on demand.
#[test]
fn capture_index_enforces_lru_cap_of_16_ttl_and_scope_cleanup() {
    let dir = tempfile::tempdir().unwrap();
    let git_common = dir.path().join(".git");
    fs::create_dir_all(&git_common).unwrap();
    let policy = CaptureIndexPolicy::default();
    assert_eq!(policy.max_indexes, MAX_CAPTURE_INDEXES_PER_REPO);

    let cwd = dir.path().join("workspace");
    let mut locations = Vec::new();
    // Save 17 distinct scopes (1 over the 16 cap) with ascending timestamps.
    for i in 0..17u64 {
        let scope = format!("thread-{i:02}");
        let loc = locate_capture_index(&git_common, &scope, &cwd);
        let temp_idx = dir.path().join(format!("tmp-idx-{i}"));
        fs::write(&temp_idx, format!("index-{i}")).unwrap();
        save_capture_index(
            &loc,
            &temp_idx,
            &format!("{i:040x}"),
            "fp-v1",
            1_000_000 + i * 1_000,
            policy,
        );
        locations.push((scope, loc));
    }

    let remaining: Vec<_> = fs::read_dir(store_root(&git_common))
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.path().is_dir())
        .collect();
    assert_eq!(
        remaining.len(),
        16,
        "17th save must evict oldest LRU entry to stay at 16"
    );
    assert!(
        !locations[0].1.directory.exists(),
        "oldest scope thread-00 must be evicted"
    );
    assert!(
        locations[16].1.directory.exists(),
        "newest scope thread-16 must remain"
    );

    // Saving a new entry 15 days later must sweep all 14-day-expired slots.
    let future_ms = 1_000_000 + 15 * 24 * 60 * 60 * 1_000;
    let fresh_scope = "thread-fresh".to_string();
    let fresh_loc = locate_capture_index(&git_common, &fresh_scope, &cwd);
    let fresh_tmp = dir.path().join("tmp-idx-fresh");
    fs::write(&fresh_tmp, "fresh").unwrap();
    save_capture_index(
        &fresh_loc,
        &fresh_tmp,
        &format!("{:040x}", 999),
        "fp-v1",
        future_ms,
        policy,
    );

    let after_ttl: Vec<_> = fs::read_dir(store_root(&git_common))
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.path().is_dir())
        .collect();
    assert_eq!(after_ttl.len(), 1, "expired 14d+ entries must be swept");
    assert!(fresh_loc.directory.exists());

    // Scope cleanup removes the remaining scope cleanly.
    remove_capture_indexes_for_scopes(&git_common, &[fresh_scope]);
    assert!(!fresh_loc.directory.exists());
}

/// Verifies atomic batch deletion via `git update-ref --no-deref -z --stdin` removes all hidden refs
/// with zero leftovers and tolerates already-deleted refs without failing.
#[test]
fn batch_delete_checkpoint_refs_leaves_zero_residuals() {
    let dir = tempfile::tempdir().unwrap();
    init_repo(dir.path());
    let cli = GitCli::new(GitBinaryPolicy::Auto);
    let thread_id = Uuid::new_v4();
    let mut created_refs = Vec::new();

    for i in 0..3 {
        let turn_id = Uuid::new_v4();
        let before = before_ref_name(thread_id, turn_id);
        let after = after_ref_name(thread_id, turn_id);
        fs::write(dir.path().join("base.txt"), format!("iteration {i}\n")).unwrap();
        capture_checkpoint_snapshot(
            &cli,
            &CaptureSnapshotRequest::new(
                dir.path().to_path_buf(),
                before.clone(),
                thread_id.to_string(),
            ),
            CaptureIndexPolicy::default(),
        )
        .unwrap();
        fs::write(dir.path().join("base.txt"), format!("iteration {i} done\n")).unwrap();
        capture_checkpoint_snapshot(
            &cli,
            &CaptureSnapshotRequest::new(
                dir.path().to_path_buf(),
                after.clone(),
                thread_id.to_string(),
            ),
            CaptureIndexPolicy::default(),
        )
        .unwrap();
        created_refs.push(before);
        created_refs.push(after);
    }

    let prefix = thread_ref_prefix(thread_id);
    assert_eq!(
        list_checkpoint_refs(&cli, dir.path(), &prefix)
            .unwrap()
            .len(),
        6
    );
    assert!(
        resolve_checkpoint_ref(&cli, dir.path(), &created_refs[0])
            .unwrap()
            .is_some()
    );

    // Include a non-existent ref in the batch to confirm missing refs do not abort deletion.
    let mut to_delete = created_refs.clone();
    to_delete.push(before_ref_name(thread_id, Uuid::new_v4()));
    let deleted = delete_checkpoint_refs(&cli, dir.path(), &to_delete).unwrap();
    assert_eq!(deleted, 6);
    assert!(
        list_checkpoint_refs(&cli, dir.path(), &prefix)
            .unwrap()
            .is_empty()
    );
    assert!(
        resolve_checkpoint_ref(&cli, dir.path(), &created_refs[0])
            .unwrap()
            .is_none()
    );
}
