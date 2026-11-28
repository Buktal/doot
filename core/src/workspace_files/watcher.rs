//! On-demand non-recursive directory watcher for expanded workspace folders and open-file parent directories.
//! Watches strictly the requested relative directories of the active workspace
//! (`RecursiveMode::NonRecursive`, bounded by `MAX_WATCHED_DIRS`), validates every target through
//! the unified workspace path boundary, coalesces noisy bursts with trailing debounce plus a
//! `maxWait` anti-starvation ceiling, verifies directory identity on rename/remove events to drop
//! or rebuild stale handles, and immediately releases OS watch handles on collapse, workspace switch,
//! or runtime shutdown.

use std::{
    collections::{BTreeSet, HashMap},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, mpsc},
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use doot_provider_api::util::is_within_canonical_root;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher, event::ModifyKind};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::{RuntimeError, model::WorkspaceDirectoriesChangedEvent};

use super::{
    canonicalize_workspace_root,
    validate::{
        contains_git_metadata_relative, is_root_relative_spec, parse_safe_relative_path,
        resolve_workspace_directory_path,
    },
};

/// Upper bound on simultaneously watched directories for the active workspace.
pub const MAX_WATCHED_DIRS: usize = 64;

/// Default debounce window coalescing bursts of filesystem events before notifying the UI.
pub const WORKSPACE_DIR_WATCH_DEBOUNCE: Duration = Duration::from_millis(250);

/// Maximum wait ceiling before flushing dirty directory signals during continuous writes.
pub const WORKSPACE_DIR_WATCH_MAX_WAIT: Duration = Duration::from_millis(1_000);

/// Broadcast buffer capacity for debounced workspace directory change events.
pub const WORKSPACE_DIR_EVENT_CAPACITY: usize = 64;

/// Platform-specific filesystem identity of a watched directory for rename/replacement detection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct DirIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(windows)]
    creation_time: u64,
    is_dir: bool,
}

/// Captures the live filesystem identity of `path` (following symlinks to match `notify`'s bound target).
fn capture_dir_identity(path: &Path) -> Option<DirIdentity> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_dir() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(DirIdentity {
            dev: meta.dev(),
            ino: meta.ino(),
            is_dir: true,
        })
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        Some(DirIdentity {
            creation_time: meta.creation_time(),
            is_dir: true,
        })
    }
    #[cfg(not(any(unix, windows)))]
    {
        Some(DirIdentity { is_dir: true })
    }
}

/// Metadata retained per watched canonical directory path.
#[derive(Clone, Debug)]
struct WatchedDirRecord {
    relative_dir: String,
    identity: DirIdentity,
}

/// Internal signal delivered from the `notify` callback to the session debounce worker thread.
enum WatcherSignal {
    DirChanged {
        relative_dir: String,
        saw_rename: bool,
    },
    VerifyAllIdentities,
    Shutdown,
}

/// Shared lookup table mapping normalized canonical directory keys to POSIX relative directory strings.
type SharedWatchedMap = Arc<Mutex<HashMap<String, String>>>;

/// Mutable watch handle state shared between `ActiveWatchSession::sync_paths` and rename-invalidation flushes.
struct WatchHandleState {
    canonical_root: PathBuf,
    watched_paths: HashMap<PathBuf, WatchedDirRecord>,
    lookup_by_key: SharedWatchedMap,
    watcher: RecommendedWatcher,
}

impl WatchHandleState {
    /// Reconciles registered non-recursive OS watches against `desired` canonical paths.
    fn sync_paths(&mut self, desired: HashMap<PathBuf, String>) -> usize {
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

        for (new_path, relative_dir) in desired {
            if self.watched_paths.contains_key(&new_path) {
                continue;
            }
            let Some(identity) = capture_dir_identity(&new_path) else {
                continue;
            };
            if self
                .watcher
                .watch(&new_path, RecursiveMode::NonRecursive)
                .is_ok()
            {
                self.watched_paths.insert(
                    new_path,
                    WatchedDirRecord {
                        relative_dir,
                        identity,
                    },
                );
            }
        }

        self.rebuild_lookup_map();
        self.watched_paths.len()
    }

    /// Re-verifies directory identities after rename/remove events, dropping stale handles or re-watching
    /// valid replacement directories, and returns every relative directory whose identity changed.
    fn reconcile_renamed_identities(
        &mut self,
        rename_dirs: &BTreeSet<String>,
        verify_all: bool,
    ) -> Vec<String> {
        let candidates: Vec<(PathBuf, WatchedDirRecord)> = self
            .watched_paths
            .iter()
            .filter(|(_, record)| verify_all || rename_dirs.contains(&record.relative_dir))
            .map(|(path, record)| (path.clone(), record.clone()))
            .collect();

        let mut invalidated = Vec::new();
        let mut mutated = false;

        for (path, record) in candidates {
            let current = capture_dir_identity(&path);
            if current == Some(record.identity) {
                continue;
            }
            // Directory was moved, removed, or replaced at the same path: release the stale OS handle first.
            let _ = self.watcher.unwatch(&path);
            invalidated.push(record.relative_dir.clone());
            mutated = true;

            if let Some(new_identity) = current
                && is_valid_replacement_dir(&self.canonical_root, &path)
                && self
                    .watcher
                    .watch(&path, RecursiveMode::NonRecursive)
                    .is_ok()
            {
                self.watched_paths.insert(
                    path,
                    WatchedDirRecord {
                        relative_dir: record.relative_dir,
                        identity: new_identity,
                    },
                );
            } else {
                self.watched_paths.remove(&path);
            }
        }

        if mutated {
            self.rebuild_lookup_map();
        }
        invalidated
    }

    /// Releases every active OS watch handle held by this session.
    fn unwatch_all(&mut self) {
        for path in self.watched_paths.keys() {
            let _ = self.watcher.unwatch(path);
        }
        self.watched_paths.clear();
        self.rebuild_lookup_map();
    }

    /// Rebuilds the normalized callback lookup table without requiring the callback to lock `WatchHandleState`.
    fn rebuild_lookup_map(&self) {
        let next_lookup: HashMap<String, String> = self
            .watched_paths
            .iter()
            .map(|(path, record)| (normalize_watch_key(path), record.relative_dir.clone()))
            .collect();
        if let Ok(mut guard) = self.lookup_by_key.lock() {
            *guard = next_lookup;
        }
    }
}

/// Verifies a recreated replacement directory still resolves strictly inside `canonical_root` without `.git`.
fn is_valid_replacement_dir(canonical_root: &Path, path: &Path) -> bool {
    let Ok(resolved) = dunce::canonicalize(path) else {
        return false;
    };
    resolved.is_dir()
        && is_within_canonical_root(canonical_root, &resolved)
        && !contains_git_metadata_relative(canonical_root, &resolved)
}

/// Active OS watch session bound to a single workspace root and its currently watched directories.
struct ActiveWatchSession {
    workspace_id: Uuid,
    canonical_root: PathBuf,
    handle_state: Arc<Mutex<WatchHandleState>>,
    signal_tx: mpsc::Sender<WatcherSignal>,
    debounce_thread: Option<JoinHandle<()>>,
}

impl ActiveWatchSession {
    /// Creates a fresh non-recursive `notify` watcher and debounce/`maxWait` worker thread for one workspace.
    fn start(
        workspace_id: Uuid,
        canonical_root: PathBuf,
        debounce: Duration,
        max_wait: Duration,
        events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
    ) -> Result<Self, RuntimeError> {
        let lookup_by_key: SharedWatchedMap = Arc::new(Mutex::new(HashMap::new()));
        let (signal_tx, signal_rx) = mpsc::channel::<WatcherSignal>();

        let callback_lookup = lookup_by_key.clone();
        let callback_tx = signal_tx.clone();
        let watcher = notify::recommended_watcher(move |result: notify::Result<Event>| {
            let Ok(event) = result else {
                let _ = callback_tx.send(WatcherSignal::VerifyAllIdentities);
                return;
            };
            if !is_relevant_event_kind(&event.kind) {
                return;
            }
            let saw_rename = is_rename_or_remove_event(&event.kind);
            let matched = resolve_affected_relative_dirs(&callback_lookup, &event.paths);
            if matched.is_empty() && saw_rename {
                let _ = callback_tx.send(WatcherSignal::VerifyAllIdentities);
                return;
            }
            for relative_dir in matched {
                let _ = callback_tx.send(WatcherSignal::DirChanged {
                    relative_dir,
                    saw_rename,
                });
            }
        })
        .map_err(|error| RuntimeError::Io(std::io::Error::other(error.to_string())))?;

        let handle_state = Arc::new(Mutex::new(WatchHandleState {
            canonical_root: canonical_root.clone(),
            watched_paths: HashMap::new(),
            lookup_by_key,
            watcher,
        }));

        let worker_handles = handle_state.clone();
        let debounce_thread = thread::Builder::new()
            .name("doot-workspace-dir-debounce".into())
            .spawn(move || {
                run_debounce_loop(
                    workspace_id,
                    debounce,
                    max_wait,
                    worker_handles,
                    signal_rx,
                    events,
                );
            })
            .map_err(RuntimeError::Io)?;

        Ok(Self {
            workspace_id,
            canonical_root,
            handle_state,
            signal_tx,
            debounce_thread: Some(debounce_thread),
        })
    }

    /// Reconciles registered non-recursive OS watches against `desired` canonical paths.
    fn sync_paths(&mut self, desired: HashMap<PathBuf, String>) -> usize {
        self.handle_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .sync_paths(desired)
    }

    /// Returns the number of currently active watched directories in this session.
    #[cfg(test)]
    fn active_watch_count(&self) -> usize {
        self.handle_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .watched_paths
            .len()
    }
}

impl Drop for ActiveWatchSession {
    /// Stops the debounce worker thread and releases all OS watch handles on drop.
    fn drop(&mut self) {
        let _ = self.signal_tx.send(WatcherSignal::Shutdown);
        if let Some(handle) = self.debounce_thread.take() {
            let _ = handle.join();
        }
        self.handle_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .unwatch_all();
    }
}

/// Manages on-demand non-recursive directory watches for the currently active workspace.
pub(crate) struct WorkspaceDirectoryWatcher {
    events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
    debounce: Duration,
    max_wait: Duration,
    active: Option<ActiveWatchSession>,
}

impl WorkspaceDirectoryWatcher {
    /// Constructs a watcher emitting debounced events with `WORKSPACE_DIR_WATCH_DEBOUNCE` and `WORKSPACE_DIR_WATCH_MAX_WAIT`.
    pub(crate) fn new(events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>) -> Self {
        Self::with_timings(
            events,
            WORKSPACE_DIR_WATCH_DEBOUNCE,
            WORKSPACE_DIR_WATCH_MAX_WAIT,
        )
    }

    /// Constructs a watcher with an explicit debounce duration and default `maxWait` ceiling.
    #[cfg(test)]
    pub(crate) fn with_debounce(
        events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
        debounce: Duration,
    ) -> Self {
        Self::with_timings(events, debounce, WORKSPACE_DIR_WATCH_MAX_WAIT)
    }

    /// Constructs a watcher with explicit debounce and `maxWait` durations (used by deterministic tests).
    pub(crate) fn with_timings(
        events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
        debounce: Duration,
        max_wait: Duration,
    ) -> Self {
        Self {
            events,
            debounce,
            max_wait,
            active: None,
        }
    }

    /// Releases all active OS directory watches immediately.
    pub(crate) fn clear(&mut self) {
        self.active = None;
    }

    /// Returns the number of currently active watched directories for deterministic test assertions.
    #[cfg(test)]
    pub(crate) fn active_watch_count(&self) -> usize {
        self.active
            .as_ref()
            .map_or(0, ActiveWatchSession::active_watch_count)
    }

    /// Synchronizes non-recursive watches for `target` workspace and its requested `relative_dirs`.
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
                self.max_wait,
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

/// Validates and bounds requested directories through the unified workspace path boundary.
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

/// Filters `notify` event kinds to filesystem mutations that can change directory listings or file contents.
fn is_relevant_event_kind(kind: &EventKind) -> bool {
    !matches!(kind, EventKind::Access(_))
}

/// Identifies rename, removal, or generic event kinds that warrant re-checking watched directory identities.
fn is_rename_or_remove_event(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Modify(ModifyKind::Name(_))
            | EventKind::Remove(_)
            | EventKind::Any
            | EventKind::Other
    )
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

/// Coalesces incoming directory change signals over `debounce` with a `max_wait` anti-starvation ceiling
/// and batched rename identity verification before publishing one sorted event batch.
fn run_debounce_loop(
    workspace_id: Uuid,
    debounce: Duration,
    max_wait: Duration,
    handle_state: Arc<Mutex<WatchHandleState>>,
    signal_rx: mpsc::Receiver<WatcherSignal>,
    events: broadcast::Sender<WorkspaceDirectoriesChangedEvent>,
) {
    let mut dirty = BTreeSet::new();
    let mut rename_dirs = BTreeSet::new();
    let mut verify_all = false;
    let mut batch_started_at: Option<Instant> = None;

    loop {
        if batch_started_at.is_none() {
            match signal_rx.recv() {
                Ok(WatcherSignal::DirChanged {
                    relative_dir,
                    saw_rename,
                }) => {
                    if saw_rename {
                        rename_dirs.insert(relative_dir.clone());
                    }
                    dirty.insert(relative_dir);
                    batch_started_at = Some(Instant::now());
                }
                Ok(WatcherSignal::VerifyAllIdentities) => {
                    verify_all = true;
                    batch_started_at = Some(Instant::now());
                }
                Ok(WatcherSignal::Shutdown) | Err(_) => break,
            }
            continue;
        }

        let started = batch_started_at.unwrap_or_else(Instant::now);
        let remaining_max = max_wait.saturating_sub(started.elapsed());
        let should_flush = if remaining_max.is_zero() {
            true
        } else {
            let wait = debounce.min(remaining_max);
            match signal_rx.recv_timeout(wait) {
                Ok(WatcherSignal::DirChanged {
                    relative_dir,
                    saw_rename,
                }) => {
                    if saw_rename {
                        rename_dirs.insert(relative_dir.clone());
                    }
                    dirty.insert(relative_dir);
                    started.elapsed() >= max_wait
                }
                Ok(WatcherSignal::VerifyAllIdentities) => {
                    verify_all = true;
                    started.elapsed() >= max_wait
                }
                Ok(WatcherSignal::Shutdown) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => true,
            }
        };

        if should_flush {
            if verify_all || !rename_dirs.is_empty() {
                let invalidated = handle_state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .reconcile_renamed_identities(&rename_dirs, verify_all);
                for dir in invalidated {
                    dirty.insert(dir);
                }
            }
            if !dirty.is_empty() {
                let relative_dirs: Vec<String> = dirty.iter().cloned().collect();
                let _ = events.send(WorkspaceDirectoriesChangedEvent {
                    workspace_id,
                    relative_dirs,
                });
            }
            dirty.clear();
            rename_dirs.clear();
            verify_all = false;
            batch_started_at = None;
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
}
