//! Unit tests for remote URL parsing, credential redaction, compare URL generation,
//! CI check deduplication/rollup/sorting, `gh` CLI JSON/text parsing, and bounded subprocess execution.

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use crate::{CommandFailureCode, PullRequestError, RuntimeError};

use super::{
    GhBinaryPolicy, GhCliRunner, PullRequestCheck, PullRequestCheckGroup, PullRequestCheckStatus,
    PullRequestChecksState, PullRequestForgeKind, PullRequestMergeability,
    PullRequestReviewDecision, PullRequestReviewerState, PullRequestState, RawPullRequestCheck,
    build_compare_url, check_group_for_status, classify_gh_cli_failure, dedupe_and_sort_checks,
    parse_gh_auth_status_json, parse_gh_auth_status_text, parse_gh_pr_list_json,
    parse_gh_pr_view_json, parse_gh_version_output, parse_remote_repository,
    redact_remote_url_credentials, rollup_check_statuses,
};

/// Verifies HTTPS, SSH, SCP, port-bearing, and GitHub SSH-alias remote URLs parse accurately while local paths fail safely.
#[test]
fn parses_remote_urls_across_forges_and_rejects_local_paths() {
    let https = parse_remote_repository("https://github.com/Buktal/pamu.git").unwrap();
    assert_eq!(https.host, "github.com");
    assert_eq!(https.repository_key, "Buktal/pamu");
    assert_eq!(https.forge_kind, PullRequestForgeKind::GitHub);

    let scp = parse_remote_repository("git@github.com:Buktal/pamu.git").unwrap();
    assert_eq!(scp, https);

    let ssh_alias = parse_remote_repository("git@github.com-work:Buktal/pamu.git").unwrap();
    assert_eq!(ssh_alias.host, "github.com");
    assert_eq!(ssh_alias.forge_kind, PullRequestForgeKind::GitHub);

    let ssh_scheme =
        parse_remote_repository("ssh://git@gitlab.example.com:2222/team/sub/service.git").unwrap();
    assert_eq!(ssh_scheme.host, "gitlab.example.com");
    assert_eq!(ssh_scheme.repository_key, "team/sub/service");
    assert_eq!(ssh_scheme.forge_kind, PullRequestForgeKind::GitLab);

    let gitea = parse_remote_repository("https://codeberg.org/alice/demo").unwrap();
    assert_eq!(gitea.forge_kind, PullRequestForgeKind::Gitea);

    let bitbucket = parse_remote_repository("git@bitbucket.org:org/repo.git").unwrap();
    assert_eq!(bitbucket.forge_kind, PullRequestForgeKind::Bitbucket);

    let ghe = parse_remote_repository("https://ghe.corp.internal/org/repo.git").unwrap();
    assert_eq!(ghe.host, "ghe.corp.internal");
    assert_eq!(ghe.forge_kind, PullRequestForgeKind::Unknown);

    assert!(parse_remote_repository(r"C:\Repos\pamu.git").is_none());
    assert!(parse_remote_repository("D:/Repos/bare.git").is_none());
    assert!(parse_remote_repository("/tmp/local-bare.git").is_none());
    assert!(parse_remote_repository("./relative/repo").is_none());
}

/// Verifies compare/new-PR browser URLs are constructed with percent-encoded branch names per forge.
#[test]
fn builds_compare_urls_for_github_gitlab_gitea_and_bitbucket() {
    let gh = parse_remote_repository("git@github.com:Buktal/pamu.git").unwrap();
    assert_eq!(
        build_compare_url(&gh, Some("main"), "feat/step 21").as_deref(),
        Some("https://github.com/Buktal/pamu/compare/main...feat%2Fstep%2021?expand=1")
    );

    let gl = parse_remote_repository("https://gitlab.com/org/sub/app.git").unwrap();
    assert_eq!(
        build_compare_url(&gl, Some("main"), "feat/pr").as_deref(),
        Some(
            "https://gitlab.com/org/sub/app/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fpr&merge_request%5Btarget_branch%5D=main"
        )
    );

    let gitea = parse_remote_repository("https://codeberg.org/alice/demo.git").unwrap();
    assert_eq!(
        build_compare_url(&gitea, Some("main"), "fix/bug").as_deref(),
        Some("https://codeberg.org/alice/demo/compare/main...fix%2Fbug")
    );

    let bb = parse_remote_repository("https://bitbucket.org/org/repo.git").unwrap();
    assert_eq!(
        build_compare_url(&bb, Some("main"), "feat/x").as_deref(),
        Some("https://bitbucket.org/org/repo/pull-requests/new?source=feat%2Fx&dest=main")
    );
}

/// Verifies embedded credentials in HTTP(S)/SSH URLs are redacted across standalone URLs and stderr prose
/// while leaving credential-free HTTPS and standard `ssh://git@` URLs intact.
#[test]
fn redacts_embedded_credentials_in_urls_and_multiline_stderr() {
    assert_eq!(
        redact_remote_url_credentials("https://ghp_secretToken123@github.com/Buktal/pamu.git"),
        "https://[REDACTED]@github.com/Buktal/pamu.git"
    );
    assert_eq!(
        redact_remote_url_credentials("https://alice:s3cr3t!@github.com/Buktal/pamu.git"),
        "https://[REDACTED]@github.com/Buktal/pamu.git"
    );
    assert_eq!(
        redact_remote_url_credentials(
            "remote: Invalid username or token.\nfatal: Authentication failed for 'https://x-access-token:ghs_abc999@github.com/Buktal/pamu.git/'"
        ),
        "remote: Invalid username or token.\nfatal: Authentication failed for 'https://[REDACTED]@github.com/Buktal/pamu.git/'"
    );
    assert_eq!(
        redact_remote_url_credentials("ssh://alice:topsecret@git.example.com:22/org/repo.git"),
        "ssh://[REDACTED]@git.example.com:22/org/repo.git"
    );
    // Clean URLs without embedded secrets remain readable.
    assert_eq!(
        redact_remote_url_credentials("https://github.com/Buktal/pamu.git"),
        "https://github.com/Buktal/pamu.git"
    );
    assert_eq!(
        redact_remote_url_credentials("ssh://git@github.com/Buktal/pamu.git"),
        "ssh://git@github.com/Buktal/pamu.git"
    );
}

/// Verifies CI check deduplication keeps only the latest rerun per `(workflowName, name)`,
/// disambiguates duplicate job names across different workflows, rolls up states, and sorts attention-first.
#[test]
fn dedupes_reruns_rolls_up_status_and_sorts_checks_attention_first() {
    let make_raw = |name: &str,
                    workflow: Option<&str>,
                    status: PullRequestCheckStatus,
                    ts: Option<&str>,
                    seq: usize| RawPullRequestCheck {
        check: PullRequestCheck {
            name: name.to_string(),
            workflow_name: workflow.map(str::to_string),
            status,
            group: check_group_for_status(status),
            description: None,
            details_url: None,
            is_required: false,
            started_at: ts.map(str::to_string),
            completed_at: ts.map(str::to_string),
        },
        workflow_name: workflow.map(str::to_string),
        timestamp: ts.map(str::to_string),
        sequence: seq,
    };

    let deduped = dedupe_and_sort_checks(vec![
        // Earlier failure rerun superseded by later success in the same workflow.
        make_raw(
            "test",
            Some("CI"),
            PullRequestCheckStatus::Failure,
            Some("2026-12-01T10:00:00Z"),
            0,
        ),
        make_raw(
            "test",
            Some("CI"),
            PullRequestCheckStatus::Success,
            Some("2026-12-01T10:05:00Z"),
            1,
        ),
        // Same job name `"test"` in a second workflow must NOT collide and gets disambiguated.
        make_raw(
            "test",
            Some("Release"),
            PullRequestCheckStatus::InProgress,
            Some("2026-12-01T10:06:00Z"),
            2,
        ),
        // Attention check should sort first.
        make_raw(
            "lint",
            Some("CI"),
            PullRequestCheckStatus::Failure,
            Some("2026-12-01T10:04:00Z"),
            3,
        ),
        // Equal-second timestamp tie breaks by sequence order.
        make_raw(
            "build",
            Some("CI"),
            PullRequestCheckStatus::Pending,
            Some("2026-12-01T10:01:00Z"),
            4,
        ),
        make_raw(
            "build",
            Some("CI"),
            PullRequestCheckStatus::Skipped,
            Some("2026-12-01T10:01:00Z"),
            5,
        ),
    ]);

    assert_eq!(deduped.len(), 4);
    assert_eq!(deduped[0].name, "lint");
    assert_eq!(deduped[0].group, PullRequestCheckGroup::Attention);
    assert_eq!(deduped[1].name, "Release / test");
    assert_eq!(deduped[1].group, PullRequestCheckGroup::Running);
    assert_eq!(deduped[2].name, "CI / test");
    assert_eq!(deduped[2].status, PullRequestCheckStatus::Success);
    assert_eq!(deduped[2].group, PullRequestCheckGroup::Completed);
    assert_eq!(deduped[3].name, "build");
    assert_eq!(deduped[3].status, PullRequestCheckStatus::Skipped);

    assert_eq!(rollup_check_statuses(&[]), PullRequestChecksState::None);
    assert_eq!(
        rollup_check_statuses(&[
            PullRequestCheckStatus::Success,
            PullRequestCheckStatus::Skipped
        ]),
        PullRequestChecksState::Passing
    );
    assert_eq!(
        rollup_check_statuses(&[
            PullRequestCheckStatus::Success,
            PullRequestCheckStatus::InProgress
        ]),
        PullRequestChecksState::Pending
    );
    assert_eq!(
        rollup_check_statuses(&[
            PullRequestCheckStatus::InProgress,
            PullRequestCheckStatus::TimedOut
        ]),
        PullRequestChecksState::Failing
    );
}

/// Verifies `gh --version` and both JSON and plain-text `gh auth status` parsers extract accounts and hosts.
#[test]
fn parses_gh_version_and_auth_status_json_and_text() {
    assert_eq!(
        parse_gh_version_output("gh version 2.67.0 (2025-02-11)\nhttps://github.com/cli/cli")
            .as_deref(),
        Some("2.67.0")
    );

    let json = r#"{
        "hosts": {
            "github.com": [
                {"state": "success", "active": false, "host": "github.com", "login": "old-user"},
                {"state": "success", "active": true, "host": "github.com", "login": "Buktal"}
            ],
            "ghe.corp.example": [
                {"state": "success", "active": true, "host": "ghe.corp.example", "login": "corp-dev"}
            ]
        }
    }"#;
    let status = parse_gh_auth_status_json(json).unwrap();
    assert_eq!(
        status
            .active_account_for_host("github.com")
            .map(|acc| acc.login.as_str()),
        Some("Buktal")
    );
    let hosts = status.authenticated_hosts();
    assert!(hosts.contains(&"github.com".to_string()));
    assert!(hosts.contains(&"ghe.corp.example".to_string()));

    let text = "github.com\n  ✓ Logged in to github.com account Buktal (keyring)\n  - Active account: true\n";
    let text_status = parse_gh_auth_status_text(text);
    assert_eq!(
        text_status
            .active_account_for_host("github.com")
            .map(|acc| acc.login.as_str()),
        Some("Buktal")
    );
}

/// Verifies `gh pr view` and `gh pr list` JSON parsers hydrate reviews, deduplicated checks, and metadata.
#[test]
fn parses_gh_pr_view_and_list_json_with_checks_and_reviews() {
    let view_json = r#"{
        "number": 42,
        "url": "https://github.com/Buktal/pamu/pull/42",
        "title": "feat: add remote delivery",
        "state": "OPEN",
        "isDraft": false,
        "baseRefName": "main",
        "headRefName": "feat/remote-delivery",
        "author": {"login": "Buktal"},
        "reviewDecision": "APPROVED",
        "reviews": [
            {"author": {"login": "alice", "name": "Alice"}, "state": "COMMENTED", "submittedAt": "2026-12-01T08:00:00Z"},
            {"author": {"login": "alice", "name": "Alice"}, "state": "APPROVED", "submittedAt": "2026-12-01T09:00:00Z"}
        ],
        "statusCheckRollup": [
            {"name": "ci-test", "workflowName": "CI", "status": "COMPLETED", "conclusion": "FAILURE", "completedAt": "2026-12-01T08:10:00Z"},
            {"name": "ci-test", "workflowName": "CI", "status": "COMPLETED", "conclusion": "SUCCESS", "completedAt": "2026-12-01T08:20:00Z", "detailsUrl": "https://github.com/Buktal/pamu/actions/runs/2"},
            {"context": "codecov/patch", "state": "PENDING", "description": "Waiting for coverage", "targetUrl": "https://codecov.io/gh/Buktal/pamu"}
        ],
        "mergeable": "MERGEABLE",
        "mergeStateStatus": "CLEAN",
        "additions": 120,
        "deletions": 15,
        "changedFiles": 6,
        "updatedAt": "2026-12-01T09:05:00Z"
    }"#;

    let pr =
        parse_gh_pr_view_json("github.com", "Buktal/pamu", view_json, 1_764_580_000_000).unwrap();
    assert_eq!(pr.number, 42);
    assert_eq!(pr.state, PullRequestState::Open);
    assert!(!pr.is_draft);
    assert_eq!(pr.review_decision, PullRequestReviewDecision::Approved);
    assert_eq!(pr.mergeability, PullRequestMergeability::Mergeable);
    assert_eq!(pr.reviewers.len(), 1);
    assert_eq!(pr.reviewers[0].login, "alice");
    assert_eq!(pr.reviewers[0].state, PullRequestReviewerState::Approved);
    // Reruns deduped (`ci-test` is now Success), `codecov/patch` is Pending -> rollup Pending, sorted Running before Completed.
    assert_eq!(pr.checks_state, PullRequestChecksState::Pending);
    assert_eq!(pr.checks.len(), 2);
    assert_eq!(pr.checks[0].name, "codecov/patch");
    assert_eq!(pr.checks[0].group, PullRequestCheckGroup::Running);
    assert_eq!(pr.checks[1].name, "ci-test");
    assert_eq!(pr.checks[1].status, PullRequestCheckStatus::Success);

    let list_json = format!("[{view_json}]");
    let listed =
        parse_gh_pr_list_json("github.com", "Buktal/pamu", &list_json, 1_764_580_000_000).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].number, 42);
}

/// Verifies `classify_gh_cli_failure` maps auth/permission failures and strips URL secrets.
#[test]
fn classifies_gh_cli_failures_and_redacts_stderr() {
    assert!(matches!(
        classify_gh_cli_failure("To get started with GitHub CLI, please run: gh auth login"),
        PullRequestError::GhUnauthenticated
    ));
    assert!(matches!(
        classify_gh_cli_failure("HTTP 403: Resource not accessible by integration"),
        PullRequestError::PermissionDenied
    ));
    let other = classify_gh_cli_failure(
        "failed calling https://ghp_leak999@github.com/Buktal/pamu: unexpected 502",
    );
    match other {
        PullRequestError::CommandFailed(msg) => {
            assert!(!msg.contains("ghp_leak999"));
            assert!(msg.contains("[REDACTED]@github.com"));
        }
        other => panic!("expected CommandFailed, got {other:?}"),
    }
}

/// Verifies `GhCliRunner` enforces `Disabled` binary policy, concurrency cap, and timeout reclamation.
#[tokio::test]
async fn gh_cli_runner_enforces_disabled_policy_timeout_and_concurrency_cap() {
    let disabled = GhCliRunner::new(GhBinaryPolicy::Disabled);
    let err = disabled
        .run(None, &["--version"])
        .await
        .expect_err("disabled gh must return GhNotInstalled");
    assert_eq!(err.code(), CommandFailureCode::PullRequestGhNotInstalled);

    // Use the host shell binary to verify timeout reclamation and semaphore concurrency without external `gh`.
    let (shell, sleep_args): (std::path::PathBuf, Vec<&str>) = if cfg!(windows) {
        (
            std::path::PathBuf::from(r"C:\Windows\System32\cmd.exe"),
            vec!["/C", "ping -n 6 127.0.0.1 >NUL"],
        )
    } else {
        (std::path::PathBuf::from("/bin/sh"), vec!["-c", "sleep 5"])
    };

    let fast_timeout = GhCliRunner::with_bounds(
        GhBinaryPolicy::Custom(shell.clone()),
        2,
        Duration::from_millis(150),
    );
    let timeout_err = fast_timeout
        .run(None, &sleep_args)
        .await
        .expect_err("slow child must time out and be reclaimed");
    assert!(matches!(
        timeout_err,
        RuntimeError::PullRequest(PullRequestError::Timeout(_))
    ));
    assert_eq!(timeout_err.code(), CommandFailureCode::PullRequestTimeout);

    // Verify semaphore bounds concurrent runs cleanly (4 tasks with cap 2 all succeed).
    let echo_args: Vec<&str> = if cfg!(windows) {
        vec!["/C", "echo ok"]
    } else {
        vec!["-c", "echo ok"]
    };
    let bounded = Arc::new(GhCliRunner::with_bounds(
        GhBinaryPolicy::Custom(shell),
        2,
        Duration::from_secs(5),
    ));
    let completed = Arc::new(AtomicUsize::new(0));
    let mut handles = Vec::new();
    for _ in 0..4 {
        let runner = Arc::clone(&bounded);
        let done = Arc::clone(&completed);
        let args: Vec<String> = echo_args.iter().map(|s| (*s).to_string()).collect();
        handles.push(tokio::spawn(async move {
            let refs: Vec<&str> = args.iter().map(String::as_str).collect();
            let out = runner.run(None, &refs).await.unwrap();
            assert!(out.succeeded());
            assert!(out.stdout.contains("ok"));
            done.fetch_add(1, Ordering::Relaxed);
        }));
    }
    for handle in handles {
        handle.await.unwrap();
    }
    assert_eq!(completed.load(Ordering::Relaxed), 4);
}
