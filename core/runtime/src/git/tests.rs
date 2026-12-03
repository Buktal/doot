//! Unit tests for local Git service coordination, repository geometry cache, and metadata watcher.

mod service {
    use std::{fs, path::Path, process::Command, sync::Arc, time::Duration};

    use pamu_provider_api::{
        PermissionMode, ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCommand,
        ProviderDescription, ProviderEvent, ProviderFuture, ProviderSession, ProviderSettings,
        ProviderStatus, SessionContext,
    };
    use tokio::sync::mpsc;
    use uuid::Uuid;

    use crate::{
        RuntimeServices, RuntimeServicesOptions,
        model::{CreateThread, TurnStatus},
    };

    /// Minimal test provider signaling immediately when a turn starts and finishing cleanly.
    struct NotifyStartAdapter {
        started_tx: mpsc::UnboundedSender<Uuid>,
    }

    impl NotifyStartAdapter {
        /// Creates a fast test provider that notifies `started_rx` the instant a turn begins.
        fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<Uuid>) {
            let (started_tx, started_rx) = mpsc::unbounded_channel();
            (Arc::new(Self { started_tx }), started_rx)
        }
    }

    impl ProviderAdapter for NotifyStartAdapter {
        /// Returns static metadata for the transient-lease fixture provider.
        fn description(&self) -> ProviderDescription {
            ProviderDescription {
                id: "transient-lease-fixture",
                name: "Transient Lease Fixture",
                supports_server_url: false,
                capabilities: ProviderCapabilities {
                    text_streaming: true,
                    interrupt: true,
                    ..ProviderCapabilities::default()
                },
            }
        }

        /// Reports the fixture provider as authenticated and available.
        fn probe(&self, _settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
            Box::pin(async {
                ProviderStatus::available(
                    "1.0.0",
                    None,
                    ProviderAuthStatus::Authenticated {
                        label: Some("Fixture".into()),
                        account: None,
                    },
                )
            })
        }

        /// Spawns a fast mock session notifying `started_tx` immediately upon turn start.
        fn connect(
            &self,
            _context: SessionContext,
        ) -> ProviderFuture<Result<ProviderSession, String>> {
            let started_tx = self.started_tx.clone();
            Box::pin(async move {
                let (cmd_tx, mut cmd_rx) = mpsc::channel(16);
                let (evt_tx, evt_rx) = mpsc::channel(32);
                tokio::spawn(async move {
                    while let Some(command) = cmd_rx.recv().await {
                        match command {
                            ProviderCommand::Start { turn_id, .. } => {
                                let _ = evt_tx.send(ProviderEvent::TurnStarted { turn_id }).await;
                                let _ = started_tx.send(turn_id);
                                let _ = evt_tx
                                    .send(ProviderEvent::TurnFinished {
                                        turn_id,
                                        status: TurnStatus::Completed,
                                        error: None,
                                        failure: None,
                                    })
                                    .await;
                            }
                            ProviderCommand::Shutdown => break,
                            _ => {}
                        }
                    }
                });
                Ok(ProviderSession {
                    commands: cmd_tx,
                    events: evt_rx,
                })
            })
        }
    }

    /// Initializes a temporary Git repository for transient lease runtime tests.
    fn init_temp_repo(dir: &Path) {
        let status = Command::new("git")
            .current_dir(dir)
            .args(["init", "-b", "main"])
            .status()
            .expect("git must be installed");
        assert!(status.success());
    }

    /// Verifies that while a transient Git write lease is held, concurrent Agent mutating turns
    /// across sibling repo subdirectories queue cleanly and start immediately on release or drop.
    #[tokio::test]
    async fn transient_git_lease_queues_agent_turns_and_promotes_on_release_or_drop() {
        let db_dir = tempfile::tempdir().unwrap();
        let repo_dir = tempfile::tempdir().unwrap();
        let app_dir = repo_dir.path().join("packages").join("app");
        let lib_dir = repo_dir.path().join("packages").join("lib");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&lib_dir).unwrap();
        init_temp_repo(repo_dir.path());

        let (adapter, mut started_rx) = NotifyStartAdapter::new();
        let services = RuntimeServices::open_with_options(
            &db_dir.path().join("agent.sqlite3"),
            vec![adapter as Arc<dyn ProviderAdapter>],
            RuntimeServicesOptions::default(),
        )
        .unwrap();

        let lib_ws = services
            .runtime
            .register_workspace(lib_dir.clone())
            .await
            .unwrap();
        let app_thread = services
            .runtime
            .create_thread(CreateThread {
                workspace: app_dir.clone(),
                worktree_path: None,
                worktree_branch: None,
                worktree_strategy: None,
                provider: ProviderSettings::new("transient-lease-fixture"),
                instance_id: None,
                permission_mode: Some(PermissionMode::AutoEdit),
                model_id: None,
                reasoning_effort: None,
            })
            .await
            .unwrap();

        // 1. Hold transient Git write lease on `packages/lib` -> Agent turn in `packages/app` MUST queue!
        let (_ws_path, _repo_guard, lease_guard) = tokio::time::timeout(
            Duration::from_secs(10),
            services
                .git
                .acquire_write_lease(crate::workspace::ExecutionRoot::main(lib_ws.id)),
        )
        .await
        .unwrap()
        .unwrap();

        let turn1 = Uuid::new_v4();
        services
            .runtime
            .send(app_thread.id, turn1, "queued behind git write".into())
            .await
            .unwrap();

        let snap = services.runtime.snapshot(app_thread.id).await.unwrap();
        assert_eq!(snap.turns.last().unwrap().status, TurnStatus::Queued);
        assert!(
            tokio::time::timeout(Duration::from_millis(120), started_rx.recv())
                .await
                .is_err(),
            "agent turn must stay queued while transient Git write lease is held"
        );

        // Explicit release wakes and starts the queued Agent turn immediately.
        lease_guard.release().await;
        drop(_repo_guard);
        let started_id = tokio::time::timeout(Duration::from_secs(10), started_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(started_id, turn1);

        // Wait briefly for turn1 to finish before testing RAII drop release.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if !services
                .git
                .is_write_lease_busy(crate::workspace::ExecutionRoot::main(lib_ws.id))
                .await
                .unwrap()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }

        // 2. Dropping the RAII guard without calling `.release().await` ALSO releases and promotes waiters.
        let (_ws_path2, _repo_guard2, dropped_guard) = tokio::time::timeout(
            Duration::from_secs(10),
            services
                .git
                .acquire_write_lease(crate::workspace::ExecutionRoot::main(lib_ws.id)),
        )
        .await
        .unwrap()
        .unwrap();

        let turn2 = Uuid::new_v4();
        services
            .runtime
            .send(app_thread.id, turn2, "queued behind dropped guard".into())
            .await
            .unwrap();
        assert_eq!(
            services
                .runtime
                .snapshot(app_thread.id)
                .await
                .unwrap()
                .turns
                .last()
                .unwrap()
                .status,
            TurnStatus::Queued
        );

        drop(dropped_guard);
        drop(_repo_guard2);
        let started_id2 = tokio::time::timeout(Duration::from_secs(10), started_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(started_id2, turn2);
    }

    /// Verifies `GitService::repo_write_locks` prunes dead weak mutex entries once operations finish.
    #[tokio::test]
    async fn repo_write_locks_prunes_released_entries() {
        let dir = tempfile::tempdir().unwrap();
        let repo_a = dir.path().join("repo-a");
        let repo_b = dir.path().join("repo-b");
        fs::create_dir_all(&repo_a).unwrap();
        fs::create_dir_all(&repo_b).unwrap();
        init_temp_repo(&repo_a);
        init_temp_repo(&repo_b);

        let git = super::super::GitService::new(
            super::super::GitBinaryPolicy::Auto,
            crate::workspace::WorkspaceRoots::in_memory([]),
        );

        let (key_a, lock_a) = git.resolve_repo_lock(&repo_a).await;
        let (_key_a2, lock_a_same) = git.resolve_repo_lock(&repo_a).await;
        assert!(Arc::ptr_eq(&lock_a, &lock_a_same));
        drop(lock_a_same);
        drop(lock_a);

        // Resolving a different repo prunes the dropped weak entry for `repo_a`.
        let (_key_b, _lock_b) = git.resolve_repo_lock(&repo_b).await;
        let table = git.inner.repo_write_locks.lock().await;
        assert!(
            !table.contains_key(&key_a),
            "released repo write lock entry must be pruned on subsequent lookups"
        );
        assert_eq!(table.len(), 1);
    }
}

mod repo_cache {
    use std::{
        fs,
        path::{Path, PathBuf},
        process::Command,
    };

    use super::super::cli::ResolvedRepository;
    use super::super::repo_cache::*;
    use crate::git::{
        cli::{GitBinaryPolicy, GitCli},
        types::GitUnavailableReason,
    };

    /// Initializes a temporary Git repository on branch `main`.
    fn init_repo(dir: &Path) {
        let status = Command::new("git")
            .current_dir(dir)
            .args(["init", "-b", "main"])
            .status()
            .expect("git must be installed");
        assert!(status.success());
    }

    /// Verifies `GitCli::resolve_repository` serves repeated lookups from cache without re-running
    /// `git rev-parse`, invalidates immediately when a nested `.git` appears or `.git` is removed,
    /// and never caches negative non-repository lookups.
    #[test]
    fn repo_resolution_cache_hits_and_invalidates_on_structural_changes() {
        let dir = tempfile::tempdir().unwrap();
        let repo_dir = dir.path().join("repo");
        let sub_dir = repo_dir.join("packages").join("app");
        fs::create_dir_all(&sub_dir).unwrap();

        let cli = GitCli::new(GitBinaryPolicy::Auto);

        // Non-repo directory must not be negatively cached.
        assert_eq!(
            cli.resolve_repository(&sub_dir).unwrap_err(),
            GitUnavailableReason::NotRepository
        );
        assert_eq!(cli.rev_parse_count(), 1);

        // Initializing the enclosing repository immediately resolves on next lookup.
        init_repo(&repo_dir);
        let first = cli.resolve_repository(&sub_dir).unwrap();
        assert_eq!(first.workspace_prefix.as_deref(), Some("packages/app"));
        assert_eq!(cli.rev_parse_count(), 2);

        // Repeated lookups hit cache with zero additional `git rev-parse` spawns.
        let second = cli.resolve_repository(&sub_dir).unwrap();
        assert_eq!(second.repo_root, first.repo_root);
        assert_eq!(second.git_dir, first.git_dir);
        assert_eq!(cli.rev_parse_count(), 2);

        // Initializing a nested repo inside `sub_dir` changes live `find_git_dir` -> invalidates cache.
        init_repo(&sub_dir);
        let nested = cli.resolve_repository(&sub_dir).unwrap();
        assert_eq!(nested.workspace_prefix, None);
        assert_eq!(nested.repo_root, dunce::canonicalize(&sub_dir).unwrap());
        assert_eq!(cli.rev_parse_count(), 3);

        // Deleting both `.git` directories invalidates cache and returns NotRepository.
        fs::remove_dir_all(sub_dir.join(".git")).unwrap();
        fs::remove_dir_all(repo_dir.join(".git")).unwrap();
        assert_eq!(
            cli.resolve_repository(&sub_dir).unwrap_err(),
            GitUnavailableReason::NotRepository
        );
    }

    /// Verifies `RepoResolutionCache` enforces `MAX_CACHED_REPOSITORIES` via LRU eviction.
    #[test]
    fn repo_resolution_cache_evicts_oldest_entries_beyond_bound() {
        let mut cache = RepoResolutionCache::default();
        let make_repo = |idx: usize| ResolvedRepository {
            workspace_path: PathBuf::from(format!("/ws/{idx}")),
            repo_root: PathBuf::from(format!("/ws/{idx}")),
            repo_root_str: format!("/ws/{idx}"),
            repo_lock_key: format!("/ws/{idx}"),
            workspace_prefix: None,
            git_dir: PathBuf::from(format!("/ws/{idx}/.git")),
            git_common_dir: PathBuf::from(format!("/ws/{idx}/.git")),
        };

        for idx in 0..MAX_CACHED_REPOSITORIES {
            let repo = make_repo(idx);
            cache.insert(repo.workspace_path.clone(), repo);
        }
        assert_eq!(cache.entries.len(), MAX_CACHED_REPOSITORIES);

        // Touch entry 0 so entry 1 becomes the least-recently-used eviction victim.
        assert!(cache.get(Path::new("/ws/0")).is_some());
        let overflow = make_repo(MAX_CACHED_REPOSITORIES);
        cache.insert(overflow.workspace_path.clone(), overflow);

        assert_eq!(cache.entries.len(), MAX_CACHED_REPOSITORIES);
        assert!(cache.get(Path::new("/ws/0")).is_some());
        assert!(cache.get(Path::new("/ws/1")).is_none());
        assert!(
            cache
                .get(Path::new(&format!("/ws/{MAX_CACHED_REPOSITORIES}")))
                .is_some()
        );
    }
}

mod watcher {
    use std::path::PathBuf;

    use notify::{
        Event, EventKind,
        event::{AccessKind, CreateKind, ModifyKind},
    };

    use super::super::watcher::*;

    /// Verifies the metadata event filter drops `objects/`, `logs/`, `*.lock`, and read-only access events
    /// while admitting `HEAD`, `index`, and `refs/` updates.
    #[test]
    fn filters_noisy_git_metadata_paths_and_allows_ref_updates() {
        let root = PathBuf::from("/repo/.git");
        let roots = vec![root.clone()];

        let make_modify = |path: PathBuf| Event {
            kind: EventKind::Modify(ModifyKind::Any),
            paths: vec![path],
            attrs: Default::default(),
        };

        assert!(!should_trigger_git_refresh(
            &roots,
            &make_modify(root.join("index.lock"))
        ));
        assert!(!should_trigger_git_refresh(
            &roots,
            &make_modify(root.join("HEAD.lock"))
        ));
        assert!(!should_trigger_git_refresh(
            &roots,
            &make_modify(root.join("objects").join("ab").join("123456"))
        ));
        assert!(!should_trigger_git_refresh(
            &roots,
            &make_modify(root.join("logs").join("HEAD"))
        ));
        assert!(!should_trigger_git_refresh(
            &roots,
            &Event {
                kind: EventKind::Access(AccessKind::Any),
                paths: vec![root.join("HEAD")],
                attrs: Default::default(),
            }
        ));

        assert!(should_trigger_git_refresh(
            &roots,
            &make_modify(root.join("HEAD"))
        ));
        assert!(should_trigger_git_refresh(
            &roots,
            &make_modify(root.join("index"))
        ));
        assert!(should_trigger_git_refresh(
            &roots,
            &Event {
                kind: EventKind::Create(CreateKind::File),
                paths: vec![root.join("refs").join("heads").join("feature")],
                attrs: Default::default(),
            }
        ));
    }
}

mod remote_status_tests {
    use std::{fs, path::Path, process::Command};

    use uuid::Uuid;

    use super::super::{
        cli::{GitBinaryPolicy, GitCli},
        status::{collect_status_for_resolved, parse_status_porcelain_v2},
    };

    /// Runs a git subcommand inside `dir` and asserts exit code 0.
    fn run_git(dir: &Path, args: &[&str]) {
        let output = Command::new("git")
            .current_dir(dir)
            .args(args)
            .output()
            .expect("git must be installed");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    }

    /// Verifies porcelain v2 header parser extracts `upstream_branch`, `ahead_count`, and `behind_count`.
    #[test]
    fn parses_porcelain_v2_upstream_and_ahead_behind_headers() {
        let sample = concat!(
            "# branch.oid 0123456789abcdef0123456789abcdef01234567\0",
            "# branch.head feat/delivery\0",
            "# branch.upstream origin/feat/delivery\0",
            "# branch.ab +3 -2\0",
            "? untracked.txt\0",
        );
        let parsed = parse_status_porcelain_v2(sample);
        assert_eq!(parsed.branch_name.as_deref(), Some("feat/delivery"));
        assert!(!parsed.detached_head);
        assert_eq!(
            parsed.upstream_branch.as_deref(),
            Some("origin/feat/delivery")
        );
        assert_eq!(parsed.ahead_count, 3);
        assert_eq!(parsed.behind_count, 2);
        assert_eq!(parsed.entries.len(), 1);
    }

    /// Verifies `GitStatusSummary` reports local remotes, `default_branch` via `refs/remotes/origin/HEAD`
    /// and fallback, tracked upstream ahead/behind counts, and pure-local `ahead_count` without upstream.
    #[test]
    fn collects_remote_status_upstream_default_branch_and_local_ahead_without_network() {
        let root = tempfile::tempdir().unwrap();
        let bare = root.path().join("origin.git");
        let work = root.path().join("work");
        fs::create_dir_all(&bare).unwrap();
        fs::create_dir_all(&work).unwrap();

        run_git(&bare, &["init", "--bare", "-b", "main"]);
        run_git(&work, &["init", "-b", "main"]);
        run_git(&work, &["config", "user.name", "Pamu Tester"]);
        run_git(&work, &["config", "user.email", "tester@pamu.local"]);

        fs::write(work.join("README.md"), "initial\n").unwrap();
        run_git(&work, &["add", "."]);
        run_git(&work, &["commit", "-m", "init"]);

        run_git(&work, &["remote", "add", "origin", bare.to_str().unwrap()]);
        run_git(&work, &["push", "-u", "origin", "main"]);
        run_git(
            &work,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/main",
            ],
        );

        // 1. Tracked branch with 2 local commits ahead of origin/main.
        fs::write(work.join("a.txt"), "one\n").unwrap();
        run_git(&work, &["add", "a.txt"]);
        run_git(&work, &["commit", "-m", "commit 1"]);
        fs::write(work.join("b.txt"), "two\n").unwrap();
        run_git(&work, &["add", "b.txt"]);
        run_git(&work, &["commit", "-m", "commit 2"]);

        let cli = GitCli::new(GitBinaryPolicy::Auto);
        let resolved = cli.resolve_repository(&work).unwrap();
        let snap = collect_status_for_resolved(&cli, Uuid::new_v4(), &resolved, false).unwrap();
        assert_eq!(snap.summary.current_branch.as_deref(), Some("main"));
        assert_eq!(snap.summary.upstream_branch.as_deref(), Some("origin/main"));
        assert_eq!(snap.summary.ahead_count, 2);
        assert_eq!(snap.summary.behind_count, 0);
        assert_eq!(snap.summary.default_branch.as_deref(), Some("main"));
        assert_eq!(snap.summary.remotes, vec!["origin"]);

        // 2. New unpushed feature branch without upstream calculates `ahead_count` against `pamu-merge-base`.
        run_git(&work, &["checkout", "-b", "feat/local-only"]);
        run_git(
            &work,
            &["config", "branch.feat/local-only.pamu-merge-base", "main"],
        );
        fs::write(work.join("c.txt"), "three\n").unwrap();
        run_git(&work, &["add", "c.txt"]);
        run_git(&work, &["commit", "-m", "feature commit"]);

        let feat_snap =
            collect_status_for_resolved(&cli, Uuid::new_v4(), &resolved, false).unwrap();
        assert_eq!(
            feat_snap.summary.current_branch.as_deref(),
            Some("feat/local-only")
        );
        assert_eq!(feat_snap.summary.upstream_branch, None);
        assert_eq!(feat_snap.summary.ahead_count, 1);
        assert_eq!(feat_snap.summary.behind_count, 0);
        assert_eq!(feat_snap.summary.default_branch.as_deref(), Some("main"));
    }
}
