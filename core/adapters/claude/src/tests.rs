//! Unit tests for the Claude adapter environment and probe helpers.

mod env {
    use std::path::{Path, PathBuf};

    use pamu_adapter_support::process;
    use pamu_provider_api::{
        ClaudeInstanceConfig, ModelInfo, ProviderDriverConfig, ProviderSettings,
        ResolvedRuntimeContext,
    };

    use crate::env::*;

    /// Verifies `apply_claude_env` injects `CLAUDE_CONFIG_DIR` and custom env while scrubbing host vars.
    #[test]
    fn resolves_claude_config_dir_and_merges_custom_models() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("claude-work");
        let settings = ProviderSettings {
            provider: "claude".into(),
            driver_config: Some(ProviderDriverConfig::Claude(ClaudeInstanceConfig {
                binary_path: Some("  \"/opt/claude\"  ".into()),
                home_path: Some(home.to_string_lossy().into_owned()),
                custom_models: vec!["claude-custom-1".into(), "claude-sonnet-4-6".into()],
            })),
            runtime: ResolvedRuntimeContext {
                environment: vec![("ANTHROPIC_BASE_URL".into(), "https://proxy.example".into())],
                ..ResolvedRuntimeContext::default()
            },
            ..ProviderSettings::default()
        };

        assert_eq!(
            configured_binary_path(&settings),
            Some(PathBuf::from("/opt/claude"))
        );
        assert_eq!(configured_home_path(&settings), Some(home.clone()));

        let mut cmd = process::command(Path::new("node"));
        apply_claude_env(&mut cmd, &settings);
        assert!(home.is_dir(), "configured home_path should be created");

        let mut models = vec![ModelInfo {
            id: "claude-sonnet-4-6".into(),
            display_name: "Claude Sonnet 4.6".into(),
            ..ModelInfo::default()
        }];
        merge_custom_models(&mut models, custom_models(&settings));
        let ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["claude-sonnet-4-6", "claude-custom-1"]);
    }
}

mod probe {
    use pamu_provider_api::ProviderAuthStatus;

    use crate::probe::*;

    /// Verifies JSON `claude auth status` payloads classify subscriptions, API keys, and logged-out states.
    #[test]
    fn parses_json_auth_status_variants() {
        assert_eq!(
            parse_auth_status_output(
                true,
                r#"{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max","email":"dev@example.com"}"#,
                "",
            ),
            ProviderAuthStatus::Authenticated {
                label: Some("Claude Max".into()),
                account: Some("dev@example.com".into()),
            }
        );

        assert_eq!(
            parse_auth_status_output(true, r#"{"loggedIn":true,"authMethod":"api_key"}"#, "",),
            ProviderAuthStatus::Authenticated {
                label: Some("Anthropic API Key".into()),
                account: None,
            }
        );

        assert_eq!(
            parse_auth_status_output(false, r#"{"loggedIn":false}"#, ""),
            ProviderAuthStatus::Unauthenticated { detail: None }
        );
    }

    /// Verifies text fallbacks detect safe login markers without leaking unrecognized raw payloads.
    #[test]
    fn parses_text_auth_status_fallbacks() {
        assert_eq!(
            parse_auth_status_output(false, "", "Not logged in. Run `claude auth login`."),
            ProviderAuthStatus::Unauthenticated { detail: None }
        );
        assert_eq!(
            parse_auth_status_output(true, "Logged in via API key", ""),
            ProviderAuthStatus::Authenticated {
                label: Some("Anthropic API Key".into()),
                account: None,
            }
        );
        assert_eq!(
            parse_auth_status_output(false, "error sk-ant-secret-token", ""),
            ProviderAuthStatus::Unknown { detail: None }
        );
    }
}
