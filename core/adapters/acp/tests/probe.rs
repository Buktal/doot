//! Probe integration tests for both Google Antigravity (`antigravity`) and Generic ACP (`acp`) flavors.
//! Verifies invalid paths fail cleanly, Antigravity reports version + Unknown auth, and generic ACP
//! local commands negotiate real capabilities during `initialize` without faking unsupported features.

use std::path::Path;

use doot_adapter_acp::AcpAdapter;
use doot_provider_api::{
    AcpInstanceConfig, AcpSourceKind, ProviderAdapter, ProviderAuthStatus, ProviderDriverConfig,
    ProviderSettings, ProviderStatus,
};

/// Verifies an invalid custom path for Antigravity returns Unavailable with a clear path message.
#[tokio::test]
async fn reports_invalid_antigravity_path_as_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let status = AcpAdapter::antigravity()
        .probe(ProviderSettings {
            provider: "antigravity".into(),
            executable_path: Some(dir.path().join("missing-agy.exe")),
            ..ProviderSettings::default()
        })
        .await;

    match status {
        ProviderStatus::Unavailable { reason, .. } => {
            assert!(reason.contains("找不到可执行的 agy"));
        }
        other => panic!("expected Unavailable for invalid agy path, got {other:?}"),
    }
}

/// Verifies a launchable Antigravity CLI reports its version and Unknown pre-session auth status.
#[tokio::test]
async fn reports_launchable_antigravity_with_unknown_auth_status() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let status = AcpAdapter::antigravity()
        .probe(ProviderSettings {
            provider: "antigravity".into(),
            executable_path: Some(fixture),
            ..ProviderSettings::default()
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

/// Verifies generic ACP `local` probing negotiates exact capabilities from `initialize` per instance args
/// and rejects reserved Step 23 `registry` source cleanly.
#[tokio::test]
async fn probes_generic_acp_local_command_with_honest_negotiated_capabilities() {
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/acp.js");
    let adapter = AcpAdapter::generic();

    // Minimal peer: no resume, no image.
    let minimal_status = adapter
        .probe(ProviderSettings {
            provider: "acp".into(),
            instance_id: Some("acp-minimal".into()),
            driver_config: Some(ProviderDriverConfig::Acp(AcpInstanceConfig {
                source: AcpSourceKind::Local,
                command_path: Some(fixture.to_string_lossy().into_owned()),
                command_args: vec!["--no-resume".into()],
                ..AcpInstanceConfig::default()
            })),
            ..ProviderSettings::default()
        })
        .await;
    match minimal_status {
        ProviderStatus::Available {
            version,
            capabilities: Some(caps),
            ..
        } => {
            assert_eq!(version, "1.0.0");
            assert!(caps.text_streaming);
            assert!(caps.interrupt);
            assert!(caps.approval);
            assert!(!caps.resume, "minimal peer must not claim resume");
            assert!(
                !caps.image_inline,
                "minimal peer must not claim image_inline"
            );
            assert!(!caps.tool_progress, "baseline must not fake tool_progress");
            assert!(!caps.model_catalog);
            assert!(!caps.slash_commands);
        }
        other => panic!("expected Available with minimal capabilities, got {other:?}"),
    }

    // Rich peer: resume + image enabled via literal args.
    let rich_status = adapter
        .probe(ProviderSettings {
            provider: "acp".into(),
            instance_id: Some("acp-rich".into()),
            driver_config: Some(ProviderDriverConfig::Acp(AcpInstanceConfig {
                source: AcpSourceKind::Local,
                command_path: Some(fixture.to_string_lossy().into_owned()),
                command_args: vec!["--image-cap".into()],
                ..AcpInstanceConfig::default()
            })),
            ..ProviderSettings::default()
        })
        .await;
    match rich_status {
        ProviderStatus::Available {
            capabilities: Some(caps),
            ..
        } => {
            assert!(caps.resume);
            assert!(caps.image_inline);
            assert!(caps.max_inline_attachment_bytes.is_some());
        }
        other => panic!("expected Available with rich capabilities, got {other:?}"),
    }

    // Registry source is reserved for Step 23 and rejected cleanly in Step 13.
    let registry_status = adapter
        .probe(ProviderSettings {
            provider: "acp".into(),
            instance_id: Some("acp-reg".into()),
            driver_config: Some(ProviderDriverConfig::Acp(AcpInstanceConfig {
                source: AcpSourceKind::Registry,
                agent_id: Some("some-registry-agent".into()),
                ..AcpInstanceConfig::default()
            })),
            ..ProviderSettings::default()
        })
        .await;
    assert!(matches!(
        registry_status,
        ProviderStatus::Unavailable { .. }
    ));
}
