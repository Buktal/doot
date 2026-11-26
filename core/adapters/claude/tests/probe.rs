//! End-to-end probe integration tests for ClaudeAdapter.
//! Covers invalid custom path, authenticated, unauthenticated, and unknown auth states.

use std::{fs, path::Path};

use doot_adapter_claude::ClaudeAdapter;
use doot_provider_api::{ProviderAdapter, ProviderAuthStatus, ProviderSettings, ProviderStatus};

/// Creates a lightweight JS fixture wrapper pinning DOOT_CLAUDE_AUTH_MODE per test case.
fn write_mode_wrapper(dir: &Path, name: &str, mode: &str) -> std::path::PathBuf {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/claude-cli.js");
    let wrapper = dir.join(format!("{name}.mjs"));
    let script = format!(
        "process.env.DOOT_CLAUDE_AUTH_MODE = {};\nawait import({});\n",
        serde_json::to_string(mode).unwrap(),
        serde_json::to_string(&url_from_path(&fixture)).unwrap(),
    );
    fs::write(&wrapper, script).unwrap();
    wrapper
}

/// Converts a filesystem path into a file:// URL string suitable for Node ESM dynamic import.
fn url_from_path(path: &Path) -> String {
    let normalized = path.to_string_lossy().replace('\\', "/");
    if normalized.starts_with('/') {
        format!("file://{normalized}")
    } else {
        format!("file:///{normalized}")
    }
}

/// Verifies invalid custom path returns Unavailable with a clear path-not-found explanation.
#[tokio::test]
async fn reports_invalid_custom_path_as_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let bridge = dir.path().join("bridge.mjs");
    fs::write(&bridge, "").unwrap();
    let adapter = ClaudeAdapter::new(bridge);

    let status = adapter
        .probe(ProviderSettings {
            provider: "claude".into(),
            executable_path: Some(dir.path().join("missing-claude.exe")),
            ..ProviderSettings::default()
        })
        .await;

    match status {
        ProviderStatus::Unavailable { reason, .. } => {
            assert!(reason.contains("找不到可执行的 claude"));
        }
        other => panic!("expected Unavailable for invalid custom path, got {other:?}"),
    }
}

/// Verifies launchable Claude CLI distinguishes authenticated, unauthenticated, and unknown auth.
#[tokio::test]
async fn distinguishes_claude_cli_availability_from_auth_states() {
    let dir = tempfile::tempdir().unwrap();
    let bridge = dir.path().join("bridge.mjs");
    fs::write(&bridge, "").unwrap();
    let adapter = ClaudeAdapter::new(bridge);

    let ready_path = write_mode_wrapper(dir.path(), "claude-ready", "authenticated");
    let ready = adapter
        .probe(ProviderSettings {
            provider: "claude".into(),
            executable_path: Some(ready_path),
            ..ProviderSettings::default()
        })
        .await;
    match ready {
        ProviderStatus::Available { version, auth, .. } => {
            assert_eq!(version, "2.1.317 (Claude fixture)");
            assert_eq!(
                auth,
                ProviderAuthStatus::Authenticated {
                    label: Some("Claude Max".into()),
                    account: Some("dev@example.com".into()),
                }
            );
        }
        other => panic!("expected Available + Authenticated, got {other:?}"),
    }

    let unauth_path = write_mode_wrapper(dir.path(), "claude-unauth", "unauthenticated");
    let unauth = adapter
        .probe(ProviderSettings {
            provider: "claude".into(),
            executable_path: Some(unauth_path),
            ..ProviderSettings::default()
        })
        .await;
    match unauth {
        ProviderStatus::Available { auth, .. } => {
            assert_eq!(auth, ProviderAuthStatus::Unauthenticated { detail: None });
        }
        other => panic!("expected Available + Unauthenticated, got {other:?}"),
    }

    let unknown_path = write_mode_wrapper(dir.path(), "claude-unknown", "unknown");
    let unknown = adapter
        .probe(ProviderSettings {
            provider: "claude".into(),
            executable_path: Some(unknown_path),
            ..ProviderSettings::default()
        })
        .await;
    match unknown {
        ProviderStatus::Available { auth, .. } => {
            assert!(matches!(auth, ProviderAuthStatus::Unknown { .. }));
        }
        other => panic!("expected Available + Unknown, got {other:?}"),
    }
}
