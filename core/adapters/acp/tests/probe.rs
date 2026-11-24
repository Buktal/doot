//! Probe integration tests for the Google Antigravity (`agy`) ACP adapter.
//! Verifies invalid custom paths fail cleanly and launchable binaries report honest Unknown auth.

use std::path::Path;

use doot_adapter_acp::{AcpAdapter, AcpAgentDef};
use doot_provider_api::{ProviderAdapter, ProviderAuthStatus, ProviderSettings, ProviderStatus};

const ANTIGRAVITY_DEF: AcpAgentDef = AcpAgentDef {
    id: "antigravity",
    name: "Google Antigravity",
    bin: "agy",
    args: &["acp"],
    version_timeout_secs: 12,
    windows_local_app_data_subpath: Some("agy\\bin"),
};

/// Verifies an invalid custom path for Antigravity returns Unavailable with a clear path message.
#[tokio::test]
async fn reports_invalid_antigravity_path_as_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let status = AcpAdapter::new(&ANTIGRAVITY_DEF)
        .probe(ProviderSettings {
            provider: "antigravity".into(),
            executable_path: Some(dir.path().join("missing-agy.exe")),
            server_url: None,
        })
        .await;

    match status {
        ProviderStatus::Unavailable { reason } => {
            assert!(reason.contains("找不到可执行的 agy"));
        }
        other => panic!("expected Unavailable for invalid agy path, got {other:?}"),
    }
}

/// Verifies a launchable Antigravity CLI reports its version and Unknown pre-session auth status.
#[tokio::test]
async fn reports_launchable_antigravity_with_unknown_auth_status() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let status = AcpAdapter::new(&ANTIGRAVITY_DEF)
        .probe(ProviderSettings {
            provider: "antigravity".into(),
            executable_path: Some(fixture),
            server_url: None,
        })
        .await;

    match status {
        ProviderStatus::Available { version, auth, .. } => {
            assert_eq!(version, "1.0.0 (ACP fixture)");
            assert_eq!(auth, ProviderAuthStatus::Unknown { detail: None });
        }
        other => panic!("expected Available + Unknown auth for Antigravity, got {other:?}"),
    }
}
