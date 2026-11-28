//! On-demand non-recursive directory watcher for expanded workspace folders.
//! Watches strictly the currently expanded relative directories of the active workspace
//! (`RecursiveMode::NonRecursive`, bounded by `MAX_WATCHED_DIRS`), validates every target through
//! the unified workspace path boundary, debounces noisy filesystem bursts, and immediately
//! releases OS watch handles on directory collapse, workspace switch, or runtime shutdown.

use std::{
    collections::{BTreeSet, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, mpsc},
    thread::{self, JoinHandle},
    time::Duration,
};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{RuntimeError, model::WorkspaceDirectoriesChangedEvent};

use super::{
    canonicalize_workspace_root,
    validate::{is_root_relative_spec, parse_safe_relative_path, resolve_workspace_directory_path},
};

/// Upper bound on simultaneously watched expanded directories for the active workspace.
pub const MAX_WATCHED_DIRS: usize = 64;

/// Default debounce window coalescing bursts of filesystem events before notifying the UI.
pub const WORKSPACE_DIR_WATCH_DEBOUNCE: Duration = Duration::from_millis(250);

/// Broadcast buffer capacity for debounced workspace directory change events.
pub const WORKSPACE_DIR_EVENT_CAPACITY: usize = 64;

/// Internal signal delivered from the `notify` callback to the session debounce worker thread.
enum WatcherSignal {
    DirChanged(String),
    Shutdown,
}

/// Shared lookup table mapping normalized canonical directory keys to POSIX relative directory strings.
type SharedWatchedMap = Arc<Mutex<HashMap<String, String>>>;

/// Active OS watch session bound to a single workspace root and its currently expanded directories.
struct ActiveWatchSession {
    workspace_id: Uuid,
    canonical_root: PathBuf,
    /// Maps canonical directory paths currently registered with `notify` to their normalized relative dir strings.
    watched_paths: HashMap<PathBuf, String>,
    /// Normalized lookup map read inside the `notify` event callback without holding the outer watcher lock.
    lookup_by_key: SharedWatchedMap,
    watcher: RecommendedWatcher,
    signal_tx: mpsc::Sender<WatcherSignal>,
    debounce_thread: Option<JoinHandle<()>>,
}

impl ActiveWatchSession {
    /// Creates a fresh non-recursive `notify` watcher and debounce worker thread for one workspace.
    fn start(
        workspace_id: Uuid,
        canonical_root: PathBuf,
        debounce: Duration,
        events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
    ) -> Result<Self, RuntimeError> {
        let lookup_by_key: SharedWatchedMap = Arc::new(Mutex::new(HashMap::new()));
        let (signal_tx, signal_rx) = mpsc::channel::<WatcherSignal>();

        let callback_lookup = lookup_by_key.clone();
        let callback_tx = signal_tx.clone();
        let watcher = notify::recommended_watcher(move |result: notify::Result<Event>| {
            let Ok(event) = result else {
                return;
            };
            if !is_relevant_event_kind(&event.kind) {
                return;
            }
            let matched = resolve_affected_relative_dirs(&callback_lookup, &event.paths);
            for relative_dir in matched {
                let _ = callback_tx.send(WatcherSignal::DirChanged(relative_dir));
            }
        })
        .map_err(|error| RuntimeError::Io(std::io::Error::other(error.to_string())))?;

        let debounce_thread = thread::Builder::new()
            .name("doot-workspace-dir-debounce".into())
            .spawn(move || run_debounce_loop(workspace_id, debounce, signal_rx, events))
            .map_err(RuntimeError::Io)?;

        Ok(Self {
            workspace_id,
            canonical_root,
            watched_paths: HashMap::new(),
            lookup_by_key,
            watcher,
            signal_tx,
            debounce_thread: Some(debounce_thread),
        })
    }

    /// Reconciles registered non-recursive OS watches against `desired` canonical paths.
    fn sync_paths(&mut self, desired: HashMap<PathBuf, String>) -> usize {
        // Unwatch collapsed or removed directories first so OS handle usage stays bounded.
        let to_remove: Vec<PathBuf> = self
            .watched_paths
            .keys()
            .filter(|path| !desired.contains_key(*path))
            .cloned()
            .collect();
        for old_path in to_remove {
            let _ = self.watcher.unwatch(&old_path);
            self.watched_paths.remove(&old_path);
        }

        // Register newly expanded directories strictly with `RecursiveMode::NonRecursive`.
        for (new_path, relative_dir) in desired {
            if self.watched_paths.contains_key(&new_path) {
                continue;
            }
            if self
                .watcher
                .watch(&new_path, RecursiveMode::NonRecursive)
                .is_ok()
            {
                self.watched_paths.insert(new_path, relative_dir);
            }
        }

        // Rebuild normalized lookup keys for the notify callback thread.
        let next_lookup: HashMap<String, String> = self
            .watched_paths
            .iter()
            .map(|(path, rel)| (normalize_watch_key(path), rel.clone()))
            .collect();
        if let Ok(mut guard) = self.lookup_by_key.lock() {
            *guard = next_lookup;
        }
        self.watched_paths.len()
    }
}

impl Drop for ActiveWatchSession {
    /// Stops the debounce worker thread and releases all OS watch handles on drop.
    fn drop(&mut self) {
        for path in self.watched_paths.keys() {
            let _ = self.watcher.unwatch(path);
        }
        let _ = self.signal_tx.send(WatcherSignal::Shutdown);
        if let Some(handle) = self.debounce_thread.take() {
            let _ = handle.join();
        }
    }
}

/// Manages on-demand non-recursive directory watches for the currently active workspace.
pub(crate) struct WorkspaceDirectoryWatcher {
    events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
    debounce: Duration,
    active: Option<ActiveWatchSession>,
}

impl WorkspaceDirectoryWatcher {
    /// Constructs a watcher emitting debounced events with `WORKSPACE_DIR_WATCH_DEBOUNCE`.
    pub(crate) fn new(events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>) -> Self {
        Self::with_debounce(events, WORKSPACE_DIR_WATCH_DEBOUNCE)
    }

    /// Constructs a watcher with an explicit debounce duration (used by deterministic tests).
    pub(crate) fn with_debounce(
        events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
        debounce: Duration,
    ) -> Self {
        Self {
            events,
            debounce,
            active: None,
        }
    }

    /// Releases all active OS directory watches immediately.
    pub(crate) fn clear(&mut self) {
        self.active = None;
    }

    /// Synchronizes non-recursive watches for `target` workspace and its expanded `relative_dirs`.
    /// Passing `None` or an empty `relative_dirs` list releases all active watches.
    pub(crate) fn sync_watches(
        &mut self,
        target: Option<(Uuid, PathBuf)>,
        relative_dirs: &[String],
    ) -> Result<usize, RuntimeError> {
        let Some((workspace_id, workspace_root)) = target else {
            self.clear();
            return Ok(0);
        };
        if relative_dirs.is_empty() {
            self.clear();
            return Ok(0);
        }

        let canonical_root = canonicalize_workspace_root(&workspace_root)?;
        let desired = resolve_desired_watch_dirs(&canonical_root, relative_dirs)?;
        if desired.is_empty() {
            self.clear();
            return Ok(0);
        }

        let reuse_session = self.active.as_ref().is_some_and(|session| {
            session.workspace_id == workspace_id && session.canonical_root == canonical_root
        });
        if !reuse_session {
            self.active = None;
            let session = ActiveWatchSession::start(
                workspace_id,
                canonical_root,
                self.debounce,
                self.events.clone(),
            )?;
            self.active = Some(session);
        }

        let Some(session) = self.active.as_mut() else {
            return Ok(0);
        };
        Ok(session.sync_paths(desired))
    }
}

/// Validates and bounds requested expanded directories through the unified workspace path boundary.
fn resolve_desired_watch_dirs(
    canonical_root: &Path,
    relative_dirs: &[String],
) -> Result<HashMap<PathBuf, String>, RuntimeError> {
    let mut desired = HashMap::new();
    for raw in relative_dirs {
        let trimmed = raw.trim();
        let is_root = is_root_relative_spec(trimmed);
        if !is_root && parse_safe_relative_path(trimmed).is_none() {
            return Err(RuntimeError::InvalidWorkspacePath);
        }

        match resolve_workspace_directory_path(canonical_root, Some(trimmed)) {
            Ok(resolved) => {
                if desired.contains_key(&resolved.canonical_path) {
                    continue;
                }
                if desired.len() >= MAX_WATCHED_DIRS {
                    break;
                }
                desired.insert(resolved.canonical_path, resolved.relative_path);
            }
            // Reject workspace escape / `.git` targets strictly; skip transiently deleted or non-dir entries gracefully.
            Err(RuntimeError::InvalidWorkspacePath) => {
                return Err(RuntimeError::InvalidWorkspacePath);
            }
            Err(_) => continue,
        }
    }
    Ok(desired)
}

/// Filters `notify` event kinds to filesystem mutations that can change directory listings.
fn is_relevant_event_kind(kind: &EventKind) -> bool {
    !matches!(kind, EventKind::Access(_))
}

/// Resolves which watched relative directories were affected by one `notify` event's reported paths.
fn resolve_affected_relative_dirs(
    lookup_by_key: &SharedWatchedMap,
    paths: &[PathBuf],
) -> Vec<String> {
    let Ok(guard) = lookup_by_key.lock() else {
        return Vec::new();
    };
    if guard.is_empty() {
        return Vec::new();
    }

    let mut matched = BTreeSet::new();
    for raw_path in paths {
        let direct_key = normalize_watch_key(raw_path);
        if let Some(rel) = guard.get(&direct_key) {
            matched.insert(rel.clone());
        }
        if let Some(parent) = raw_path.parent() {
            let parent_key = normalize_watch_key(parent);
            if let Some(rel) = guard.get(&parent_key) {
                matched.insert(rel.clone());
            }
        }
    }
    matched.into_iter().collect()
}

/// Produces a stable platform-normalized comparison key for matching `notify` event paths against watched directories.
fn normalize_watch_key(path: &Path) -> String {
    let simplified = dunce::simplified(path);
    let raw = simplified.to_string_lossy();
    let trimmed = raw.trim_end_matches(['/', '\\']);
    #[cfg(windows)]
    {
        trimmed.replace('/', "\\").to_lowercase()
    }
    #[cfg(not(windows))]
    {
        trimmed.to_string()
    }
}

/// Coalesces incoming directory change signals over `debounce` before publishing one sorted event batch.
fn run_debounce_loop(
    workspace_id: Uuid,
    debounce: Duration,
    signal_rx: mpsc::Receiver<WatcherSignal>,
    events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
) {
    let mut dirty = BTreeSet::new();
    loop {
        if dirty.is_empty() {
            match signal_rx.recv() {
                Ok(WatcherSignal::DirChanged(dir)) => {
                    dirty.insert(dir);
                }
                Ok(WatcherSignal::Shutdown) | Err(_) => break,
            }
        } else {
            match signal_rx.recv_timeout(debounce) {
                Ok(WatcherSignal::DirChanged(dir)) => {
                    dirty.insert(dir);
                }
                Ok(WatcherSignal::Shutdown) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let relative_dirs: Vec<String> = dirty.iter().cloned().collect();
                    dirty.clear();
                    let _ = events.send(WorkspaceDirectoriesChangedEvent {
                        workspace_id,
                        relative_dirs,
                    });
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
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
        let create_evt =
            wait_for_dir_event(&mut rx, workspace_id, "watched", Duration::from_secs(3))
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
        let rename_evt =
            wait_for_dir_event(&mut rx, workspace_id, "watched", Duration::from_secs(3))
                .await
                .expect("expected debounced event on file rename");
        assert!(rename_evt.relative_dirs.contains(&"watched".to_string()));

        tokio::time::sleep(Duration::from_millis(200)).await;
        while rx.try_recv().is_ok() {}

        // 5. Delete inside watched directory triggers debounced event for `"watched"`.
        fs::remove_file(&renamed_path).unwrap();
        let delete_evt =
            wait_for_dir_event(&mut rx, workspace_id, "watched", Duration::from_secs(3))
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
            Err(RuntimeError::InvalidWorkspacePath)
        ));

        let git_err = watcher.sync_watches(
            Some((workspace_id, root.to_path_buf())),
            &[".git".to_string()],
        );
        assert!(matches!(git_err, Err(RuntimeError::InvalidWorkspacePath)));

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
}
