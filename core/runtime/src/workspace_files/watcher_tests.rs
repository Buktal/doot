//! Integration tests for `WorkspaceDirectoryWatcher` covering non-recursive directory watching,
//! workspace path-boundary & cap enforcement, `maxWait` anti-starvation, and rename invalidation.

use std::{fs, time::Duration};

use tokio::sync::broadcast;
use uuid::Uuid;

use super::*;

/// Waits up to `timeout` for an event containing `expected_dir` for `expected_workspace`.
async fn wait_for_dir_event(
    rx: &mut broadcast::Receiver<WorkspaceDirectoriesChangedEvent>,
    expected_workspace: Uuid,
    expected_dir: &str,
    timeout: Duration,
) -> Option<WorkspaceDirectoriesChangedEvent> {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(remaining, rx.recv()).await {
            Ok(Ok(event))
                if event.workspace_id == expected_workspace
                    && event.relative_dirs.iter().any(|dir| dir == expected_dir) =>
            {
                return Some(event);
            }
            Ok(Ok(_)) => continue,
            Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(broadcast::error::RecvError::Closed)) | Err(_) => return None,
        }
    }
    None
}

/// Verifies creating, renaming, and deleting files in a watched expanded directory emit debounced
/// events while unwatched sibling and nested directories remain completely silent (`NonRecursive`).
#[tokio::test]
async fn watches_only_expanded_dirs_non_recursively_for_create_rename_delete() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("watched/nested")).unwrap();
    fs::create_dir_all(root.join("unwatched")).unwrap();

    let workspace_id = Uuid::new_v4();
    let (tx, mut rx) = broadcast::channel(WORKSPACE_DIR_EVENT_CAPACITY);
    let mut watcher = WorkspaceDirectoryWatcher::with_debounce(tx, Duration::from_millis(80));

    let count = watcher
        .sync_watches(
            Some((workspace_id, root.to_path_buf())),
            &["watched".to_string()],
        )
        .unwrap();
    assert_eq!(count, 1);

    // Give the OS filesystem backend a brief moment to settle watch registration.
    tokio::time::sleep(Duration::from_millis(120)).await;

    // 1. Writing inside an unwatched sibling directory must NOT trigger an event.
    fs::write(root.join("unwatched/ignore.txt"), "hello").unwrap();
    // 2. Writing inside an unexpanded nested child of `watched` must NOT trigger (proves NonRecursive).
    fs::write(root.join("watched/nested/deep.txt"), "deep").unwrap();
    let spurious = tokio::time::timeout(Duration::from_millis(350), rx.recv()).await;
    assert!(
        spurious.is_err(),
        "expected no event from unwatched sibling or nested child, got: {spurious:?}"
    );

    // 3. Create inside watched directory triggers debounced event for `"watched"`.
    let created_path = root.join("watched/alpha.txt");
    fs::write(&created_path, "v1").unwrap();
    let create_evt = wait_for_dir_event(&mut rx, workspace_id, "watched", Duration::from_secs(3))
        .await
        .expect("expected debounced event on file create");
    assert_eq!(create_evt.workspace_id, workspace_id);
    assert!(create_evt.relative_dirs.contains(&"watched".to_string()));

    // Drain any trailing duplicate OS notifications before next step.
    tokio::time::sleep(Duration::from_millis(200)).await;
    while rx.try_recv().is_ok() {}

    // 4. Rename inside watched directory triggers debounced event for `"watched"`.
    let renamed_path = root.join("watched/beta.txt");
    fs::rename(&created_path, &renamed_path).unwrap();
    let rename_evt = wait_for_dir_event(&mut rx, workspace_id, "watched", Duration::from_secs(3))
        .await
        .expect("expected debounced event on file rename");
    assert!(rename_evt.relative_dirs.contains(&"watched".to_string()));

    tokio::time::sleep(Duration::from_millis(200)).await;
    while rx.try_recv().is_ok() {}

    // 5. Delete inside watched directory triggers debounced event for `"watched"`.
    fs::remove_file(&renamed_path).unwrap();
    let delete_evt = wait_for_dir_event(&mut rx, workspace_id, "watched", Duration::from_secs(3))
        .await
        .expect("expected debounced event on file delete");
    assert!(delete_evt.relative_dirs.contains(&"watched".to_string()));

    // 6. Collapsing the directory (empty list) releases the watch immediately.
    let remaining = watcher
        .sync_watches(Some((workspace_id, root.to_path_buf())), &[])
        .unwrap();
    assert_eq!(remaining, 0);
    tokio::time::sleep(Duration::from_millis(120)).await;
    while rx.try_recv().is_ok() {}

    fs::write(root.join("watched/after_collapse.txt"), "quiet").unwrap();
    let after_collapse = tokio::time::timeout(Duration::from_millis(350), rx.recv()).await;
    assert!(
        after_collapse.is_err(),
        "expected no event after collapsing watched directory, got: {after_collapse:?}"
    );
}

/// Verifies the watcher enforces the unified workspace path boundary and the `MAX_WATCHED_DIRS` cap.
#[test]
fn enforces_path_boundary_and_max_watched_dirs_cap() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join(".git")).unwrap();

    let (tx, _rx) = broadcast::channel(WORKSPACE_DIR_EVENT_CAPACITY);
    let mut watcher = WorkspaceDirectoryWatcher::with_debounce(tx, Duration::from_millis(50));
    let workspace_id = Uuid::new_v4();

    // Reject traversal and `.git` metadata strictly.
    let escape_err = watcher.sync_watches(
        Some((workspace_id, root.to_path_buf())),
        &["../outside".to_string()],
    );
    assert!(matches!(
        escape_err,
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));

    let git_err = watcher.sync_watches(
        Some((workspace_id, root.to_path_buf())),
        &[".git".to_string()],
    );
    assert!(matches!(
        git_err,
        Err(RuntimeError::WorkspaceFile(
            crate::error::WorkspaceFileError::InvalidPath
        ))
    ));

    // Create MAX_WATCHED_DIRS + 5 directories and verify watched count caps cleanly at MAX_WATCHED_DIRS.
    let mut requested = Vec::new();
    for idx in 0..(MAX_WATCHED_DIRS + 5) {
        let name = format!("dir-{idx:03}");
        fs::create_dir_all(root.join(&name)).unwrap();
        requested.push(name);
    }

    let watched_count = watcher
        .sync_watches(Some((workspace_id, root.to_path_buf())), &requested)
        .unwrap();
    assert_eq!(watched_count, MAX_WATCHED_DIRS);

    // Switching to `None` clears all watches cleanly.
    assert_eq!(watcher.sync_watches(None, &[]).unwrap(), 0);
}

/// Verifies continuous writes faster than the debounce window still emit within `maxWait`
/// instead of starving subscribers until writes stop.
#[tokio::test]
async fn continuous_writes_emit_within_max_wait_without_debounce_starvation() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("stream")).unwrap();

    let workspace_id = Uuid::new_v4();
    let (tx, mut rx) = broadcast::channel(WORKSPACE_DIR_EVENT_CAPACITY);
    // Long debounce (400ms) paired with short max_wait (220ms) proves maxWait triggers before debounce settles.
    let mut watcher = WorkspaceDirectoryWatcher::with_timings(
        tx,
        Duration::from_millis(400),
        Duration::from_millis(220),
    );
    watcher
        .sync_watches(
            Some((workspace_id, root.to_path_buf())),
            &["stream".to_string()],
        )
        .unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await;
    while rx.try_recv().is_ok() {}

    let stream_file = root.join("stream/hot.log");
    let writer = tokio::spawn(async move {
        for idx in 0..20u32 {
            let _ = fs::write(&stream_file, format!("tick-{idx}\n"));
            tokio::time::sleep(Duration::from_millis(60)).await;
        }
    });

    // While continuous writes (every 60ms << 400ms debounce) are still running for ~1.2s,
    // maxWait (220ms) MUST deliver a change event well before the writer finishes!
    let early =
        wait_for_dir_event(&mut rx, workspace_id, "stream", Duration::from_millis(900)).await;
    assert!(
        early.is_some(),
        "expected maxWait to emit directory change notification during continuous writes"
    );
    let _ = writer.await;
}

/// Verifies renaming or moving a watched directory invalidates its identity, emits a final
/// notification, un-watches the stale moved-away directory, and stops emitting spurious events
/// when files are later modified inside the moved-away directory.
#[tokio::test]
async fn detects_watched_directory_rename_invalidation_and_drops_stale_handle() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("target_dir")).unwrap();
    fs::write(root.join("target_dir/file.txt"), "v1").unwrap();

    let workspace_id = Uuid::new_v4();
    let (tx, mut rx) = broadcast::channel(WORKSPACE_DIR_EVENT_CAPACITY);
    let mut watcher = WorkspaceDirectoryWatcher::with_timings(
        tx,
        Duration::from_millis(60),
        Duration::from_millis(180),
    );
    // Watch both root and target_dir (typical expanded workspace tree + open file parent dir).
    let count = watcher
        .sync_watches(
            Some((workspace_id, root.to_path_buf())),
            &["".to_string(), "target_dir".to_string()],
        )
        .unwrap();
    assert_eq!(count, 2);
    tokio::time::sleep(Duration::from_millis(120)).await;
    while rx.try_recv().is_ok() {}

    // Move target_dir away to moved_dir.
    fs::rename(root.join("target_dir"), root.join("moved_dir")).unwrap();

    let evt = wait_for_dir_event(&mut rx, workspace_id, "target_dir", Duration::from_secs(3))
        .await
        .expect("expected invalidation notification for renamed watched directory");
    assert!(evt.relative_dirs.contains(&"target_dir".to_string()));

    // Drain any remaining root rename events, then verify target_dir was dropped from active watches.
    tokio::time::sleep(Duration::from_millis(200)).await;
    while rx.try_recv().is_ok() {}
    assert_eq!(watcher.active_watch_count(), 1);

    // Mutating the moved-away directory must NEVER masquerade as a change to `target_dir`.
    fs::write(root.join("moved_dir/after_move.txt"), "stale-inode").unwrap();
    let spurious = wait_for_dir_event(
        &mut rx,
        workspace_id,
        "target_dir",
        Duration::from_millis(350),
    )
    .await;
    assert!(
        spurious.is_none(),
        "moved-away directory must not emit events under its former path: {spurious:?}"
    );
}
