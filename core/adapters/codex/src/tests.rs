//! Unit tests for the Codex adapter catalog, home isolation, and probe helpers.

mod catalog {
    use serde_json::json;

    use crate::catalog::*;

    /// Verifies `model/list` response parsing extracts model IDs, display names, vision support, efforts, and pagination cursor.
    #[test]
    fn parses_codex_model_list_page_with_efforts_and_cursor() {
        let page = json!({
            "data": [
                {
                    "model": "gpt-5.4",
                    "displayName": "GPT-5.4",
                    "description": "Flagship coding model",
                    "inputModalities": ["text", "image"],
                    "defaultReasoningEffort": "medium",
                    "supportedReasoningEfforts": [
                        { "reasoningEffort": "low" },
                        { "reasoningEffort": "medium" },
                        { "reasoningEffort": "high" },
                        { "reasoningEffort": "xhigh" }
                    ]
                }
            ],
            "nextCursor": "page-2"
        });
        let (models, cursor) = parse_model_list_page(&page);
        assert_eq!(cursor.as_deref(), Some("page-2"));
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gpt-5.4");
        assert_eq!(models[0].display_name, "GPT-5.4");
        assert!(models[0].supports_vision);
        assert_eq!(
            models[0].effort_levels,
            vec!["low", "medium", "high", "xhigh"]
        );
        assert_eq!(models[0].default_effort.as_deref(), Some("medium"));
    }
}

mod home {
    use std::fs;

    use pamu_provider_api::{CodexInstanceConfig, ProviderDriverConfig, ProviderSettings};

    use crate::home::*;

    /// Verifies `prepare_codex_home` links shared subdirectories into `shadow_home_path`
    /// while leaving `auth.json`, `auth.lock`, and `models_cache.json` isolated.
    #[test]
    fn prepares_shadow_home_links_without_linking_auth_files() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("base");
        let shadow = dir.path().join("shadow");
        fs::create_dir_all(base.join("skills")).unwrap();
        fs::write(base.join("skills").join("a.md"), "shared").unwrap();
        fs::write(base.join("auth.json"), "base-auth").unwrap();
        fs::write(base.join("auth.lock"), "base-lock").unwrap();
        fs::write(base.join("models_cache.json"), "base-models").unwrap();

        let settings = ProviderSettings {
            provider: "codex".into(),
            driver_config: Some(ProviderDriverConfig::Codex(CodexInstanceConfig {
                binary_path: None,
                home_path: Some(base.to_string_lossy().into_owned()),
                shadow_home_path: Some(shadow.to_string_lossy().into_owned()),
                custom_models: vec!["gpt-5.4-custom".into()],
            })),
            ..ProviderSettings::default()
        };

        let resolved = prepare_codex_home(&settings);
        assert_eq!(resolved.codex_home.as_deref(), Some(shadow.as_path()));
        assert!(resolved.warnings.is_empty(), "{:?}", resolved.warnings);
        assert_eq!(
            fs::read_to_string(shadow.join("skills").join("a.md")).unwrap(),
            "shared"
        );
        assert!(!shadow.join("auth.json").exists());
        assert!(!shadow.join("auth.lock").exists());
        assert!(!shadow.join("models_cache.json").exists());
    }

    /// Verifies `resolve_codex_auth_file_path` prefers `shadowHomePath` over `homePath` and `fingerprint_auth_file`
    /// detects creation, modification, and deletion cleanly without reading secret contents.
    #[test]
    fn resolves_auth_path_and_fingerprints_create_modify_delete() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("base");
        let shadow = dir.path().join("shadow");
        fs::create_dir_all(&base).unwrap();
        fs::create_dir_all(&shadow).unwrap();

        let with_shadow = ProviderSettings {
            provider: "codex".into(),
            driver_config: Some(ProviderDriverConfig::Codex(CodexInstanceConfig {
                binary_path: None,
                home_path: Some(base.to_string_lossy().into_owned()),
                shadow_home_path: Some(shadow.to_string_lossy().into_owned()),
                custom_models: vec![],
            })),
            ..ProviderSettings::default()
        };
        let auth_path = resolve_codex_auth_file_path(&with_shadow).unwrap();
        assert_eq!(auth_path, shadow.join("auth.json"));

        let fp_absent = fingerprint_auth_file(&auth_path);
        assert!(!fp_absent.exists);

        fs::write(&auth_path, r#"{"tokens":{"access_token":"a"}}"#).unwrap();
        let fp_created = fingerprint_auth_file(&auth_path);
        assert!(fp_created.exists);
        assert_ne!(fp_absent, fp_created);

        fs::write(
            &auth_path,
            r#"{"tokens":{"access_token":"longer-rotated-token-value"}}"#,
        )
        .unwrap();
        let fp_modified = fingerprint_auth_file(&auth_path);
        assert!(fp_modified.exists);
        assert_ne!(fp_created, fp_modified);

        fs::remove_file(&auth_path).unwrap();
        let fp_deleted = fingerprint_auth_file(&auth_path);
        assert!(!fp_deleted.exists);
        assert_ne!(fp_modified, fp_deleted);
    }
}

mod probe {
    use pamu_provider_api::ProviderAuthStatus;
    use serde_json::json;

    use crate::probe::*;

    /// Verifies `account/read` payloads distinguish authenticated, unauthenticated, and unknown states.
    #[test]
    fn parses_account_read_variants() {
        assert_eq!(
            parse_account_read_response(&json!({
                "account": { "type": "chatgpt", "planType": "plus", "email": "dev@example.com" },
                "requiresOpenaiAuth": true
            })),
            ProviderAuthStatus::Authenticated {
                label: Some("ChatGPT Plus".into()),
                account: Some("dev@example.com".into()),
            }
        );

        assert_eq!(
            parse_account_read_response(&json!({
                "account": { "type": "apiKey" },
                "requiresOpenaiAuth": true
            })),
            ProviderAuthStatus::Authenticated {
                label: Some("OpenAI API Key".into()),
                account: None,
            }
        );

        assert_eq!(
            parse_account_read_response(&json!({
                "account": null,
                "requiresOpenaiAuth": true
            })),
            ProviderAuthStatus::Unauthenticated { detail: None }
        );

        assert_eq!(
            parse_account_read_response(&json!({
                "account": null,
                "requiresOpenaiAuth": false
            })),
            ProviderAuthStatus::Unknown { detail: None }
        );

        assert_eq!(
            parse_account_read_response(&json!({})),
            ProviderAuthStatus::Unknown { detail: None }
        );
    }

    /// Verifies `codex login status` fallback parses safe keywords without leaking raw text.
    #[test]
    fn parses_login_status_fallback_output() {
        assert_eq!(
            parse_login_status_output(true, "Logged in using ChatGPT\n", ""),
            ProviderAuthStatus::Authenticated {
                label: Some("ChatGPT".into()),
                account: None,
            }
        );
        assert_eq!(
            parse_login_status_output(true, "Logged in using an API key\n", ""),
            ProviderAuthStatus::Authenticated {
                label: Some("OpenAI API Key".into()),
                account: None,
            }
        );
        assert_eq!(
            parse_login_status_output(false, "", "Not logged in"),
            ProviderAuthStatus::Unauthenticated { detail: None }
        );
        assert_eq!(
            parse_login_status_output(false, "unexpected output with sk-secret", ""),
            ProviderAuthStatus::Unknown { detail: None }
        );
    }
}
