//! End-to-end probe integration tests for CodexAdapter.
//! Covers invalid custom path, authenticated, unauthenticated, unknown auth, and login-status fallback.

use std::{fs, path::Path};

use doot_adapter_codex::CodexAdapter;
use doot_provider_api::{ProviderAdapter, ProviderAuthStatus, ProviderSettings, ProviderStatus};

/// Creates a lightweight JS fixture wrapper that pins DOOT_CODEX_AUTH_MODE without mutating test env.
fn write_mode_wrapper(dir: &Path, name: &str, mode: &str) -> std::path::PathBuf {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/codex.js");
    let wrapper = dir.join(format!("{name}.mjs"));
    let script = format!(
        "process.env.DOOT_CODEX_AUTH_MODE = {};\nawait import({});\n",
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

/// Verifies an invalid custom path returns Unavailable with a clear path-not-found explanation.
#[tokio::test]
async fn reports_invalid_custom_path_as_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("does-not-exist-codex.exe");

    let status = CodexAdapter
        .probe(ProviderSettings {
            provider: "codex".into(),
            executable_path: Some(missing),
            ..ProviderSettings::default()
        })
        .await;

    match status {
        ProviderStatus::Unavailable { reason, .. } => {
            assert!(reason.contains("找不到可执行的 codex"));
        }
        other => panic!("expected Unavailable for invalid custom path, got {other:?}"),
    }
}

/// Verifies launchable Codex CLI distinguishes authenticated, unauthenticated, unknown, and fallback states.
#[tokio::test]
async fn distinguishes_cli_availability_from_account_auth_states() {
    let dir = tempfile::tempdir().unwrap();

    let authenticated_path = write_mode_wrapper(dir.path(), "codex-ready", "chatgpt");
    let ready = CodexAdapter
        .probe(ProviderSettings {
            provider: "codex".into(),
            executable_path: Some(authenticated_path),
            ..ProviderSettings::default()
        })
        .await;
    match ready {
        ProviderStatus::Available { version, auth, .. } => {
            assert_eq!(version, "codex-cli 0.170.0");
            assert_eq!(
                auth,
                ProviderAuthStatus::Authenticated {
                    label: Some("ChatGPT Plus".into()),
                    account: Some("dev@example.com".into()),
                }
            );
        }
        other => panic!("expected Available + Authenticated, got {other:?}"),
    }

    let unauth_path = write_mode_wrapper(dir.path(), "codex-unauth", "unauthenticated");
    let unauth = CodexAdapter
        .probe(ProviderSettings {
            provider: "codex".into(),
            executable_path: Some(unauth_path),
            ..ProviderSettings::default()
        })
        .await;
    match unauth {
        ProviderStatus::Available { version, auth, .. } => {
            assert_eq!(version, "codex-cli 0.170.0");
            assert_eq!(auth, ProviderAuthStatus::Unauthenticated { detail: None });
        }
        other => panic!("expected Available + Unauthenticated, got {other:?}"),
    }

    let unknown_path = write_mode_wrapper(dir.path(), "codex-unknown", "unknown");
    let unknown = CodexAdapter
        .probe(ProviderSettings {
            provider: "codex".into(),
            executable_path: Some(unknown_path),
            ..ProviderSettings::default()
        })
        .await;
    match unknown {
        ProviderStatus::Available { version, auth, .. } => {
            assert_eq!(version, "codex-cli 0.170.0");
            assert!(matches!(auth, ProviderAuthStatus::Unknown { .. }));
        }
        other => panic!("expected Available + Unknown, got {other:?}"),
    }

    let fallback_path = write_mode_wrapper(dir.path(), "codex-fallback", "fallback-logged-in");
    let fallback = CodexAdapter
        .probe(ProviderSettings {
            provider: "codex".into(),
            executable_path: Some(fallback_path),
            ..ProviderSettings::default()
        })
        .await;
    match fallback {
        ProviderStatus::Available { version, auth, .. } => {
            assert_eq!(version, "codex-cli 0.170.0");
            assert_eq!(
                auth,
                ProviderAuthStatus::Authenticated {
                    label: Some("ChatGPT".into()),
                    account: None,
                }
            );
        }
        other => panic!("expected Available + fallback Authenticated, got {other:?}"),
    }
}
