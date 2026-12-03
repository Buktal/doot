//! Top-level desktop host assembly tests (IPC command fragment registry and diagnostic bundle service).

mod command_registry_tests {
    use std::collections::HashSet;

    use crate::{COMMAND_FRAGMENTS, commands};

    /// Verifies all domain command fragments are non-empty, conflict-free, and register all 126 IPC commands.
    #[test]
    fn modular_command_fragments_cover_all_desktop_commands_without_duplicates() {
        let mut seen_commands = HashSet::new();

        assert_eq!(COMMAND_FRAGMENTS.len(), 19);
        for (index, fragment) in COMMAND_FRAGMENTS.iter().enumerate() {
            assert!(
                !fragment.names.is_empty(),
                "command fragment #{index} must not be empty"
            );
            for &name in fragment.names {
                assert!(
                    seen_commands.insert(name),
                    "duplicate command registered across fragments: {name}"
                );
                let owner = commands::resolve_fragment(COMMAND_FRAGMENTS, name);
                assert!(
                    owner.is_some_and(|owner| std::ptr::eq(owner, *fragment)),
                    "command {name} must resolve to its registering fragment"
                );
            }
        }

        assert_eq!(seen_commands.len(), 126);
        let git_push_owner = commands::resolve_fragment(COMMAND_FRAGMENTS, "git_preview_push")
            .expect("git_preview_push must be registered");
        assert!(std::ptr::eq(
            git_push_owner,
            &commands::git::COMMAND_FRAGMENT
        ));
        let pr_owner = commands::resolve_fragment(COMMAND_FRAGMENTS, "pr_get_branch_status")
            .expect("pr_get_branch_status must be registered");
        assert!(std::ptr::eq(
            pr_owner,
            &commands::pull_requests::COMMAND_FRAGMENT
        ));
        let checkpoints_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "agent_get_checkpoint_diff")
                .expect("agent_get_checkpoint_diff must be registered");
        assert!(std::ptr::eq(
            checkpoints_owner,
            &commands::checkpoints::COMMAND_FRAGMENT
        ));
        let shell_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "shell_get_worktrees_directory_info")
                .expect("shell_get_worktrees_directory_info must be registered");
        assert!(std::ptr::eq(
            shell_owner,
            &commands::shell::COMMAND_FRAGMENT
        ));
        let dialogs_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "shell_pick_worktrees_directory")
                .expect("shell_pick_worktrees_directory must be registered");
        assert!(std::ptr::eq(
            dialogs_owner,
            &commands::dialogs::COMMAND_FRAGMENT
        ));
        let worktrees_owner =
            commands::resolve_fragment(COMMAND_FRAGMENTS, "agent_list_managed_worktrees")
                .expect("agent_list_managed_worktrees must be registered");
        assert!(std::ptr::eq(
            worktrees_owner,
            &commands::worktrees::COMMAND_FRAGMENT
        ));
        let terminal_owner = commands::resolve_fragment(COMMAND_FRAGMENTS, "agent_terminal_ack")
            .expect("agent_terminal_ack must be registered");
        assert!(std::ptr::eq(
            terminal_owner,
            &commands::terminal::COMMAND_FRAGMENT
        ));
    }
}

mod diagnostics_bundle_tests {
    use std::{fs, path::PathBuf};

    use pamu_agent_runtime::{
        DIAGNOSTIC_BUNDLE_MAX_BYTES, DiagnosticBundleBuilder, DiagnosticBundleInput,
        DiagnosticSettingsSnapshot,
        model::{ProviderDriverConfig, ProviderInstanceConfig},
    };
    use pamu_provider_api::{ProviderAuthStatus, ProviderStatus};

    use crate::diagnostics_bundle::*;
    use pamu_agent_runtime::model::{
        OpenCodeInstanceConfig, ProviderDriverKind, ProviderEnvVarEntry,
    };
    use pamu_provider_api::{ProviderDiagnosticItem, ProviderDiagnosticSeverity};

    /// Verifies atomic `.zip` write replaces existing files cleanly and leaves zero `.tmp` residue on success or failure.
    #[test]
    fn writes_zip_atomically_and_cleans_temp_file_on_error() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("pamu-diagnostics.zip");

        write_zip_atomically(&target, b"PK\x03\x04first").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"PK\x03\x04first");

        write_zip_atomically(&target, b"PK\x03\x04second").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"PK\x03\x04second");

        let blocking_dir = dir.path().join("cannot-overwrite-dir");
        fs::create_dir_all(&blocking_dir).unwrap();
        assert!(write_zip_atomically(&blocking_dir, b"PK\x03\x04fail").is_err());

        let missing_parent_target = dir.path().join("missing-dir").join("aborted.zip");
        assert!(write_zip_atomically(&missing_parent_target, b"PK\x03\x04aborted").is_err());
        assert!(!missing_parent_target.exists());
        assert_eq!(fs::read(&target).unwrap(), b"PK\x03\x04second");

        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "found leftover temp files: {leftovers:?}"
        );
    }

    /// Verifies `DiagnosticBundlePreviewCache` serves the exact previewed `.zip` bytes until cleared.
    #[test]
    fn preview_cache_preserves_exact_previewed_zip_bytes_across_log_mutations() {
        let dir = tempfile::tempdir().unwrap();
        let log_dir = dir.path().join("logs");
        fs::create_dir_all(&log_dir).unwrap();
        fs::write(
            log_dir.join("pamu.log"),
            r#"{"timestamp_ms":1764315000000,"level":"INFO","summary":"before preview"}"#,
        )
        .unwrap();

        let input = DiagnosticBundleInput {
            app_version: "0.1.0".to_string(),
            run_id: "run-1".to_string(),
            os: "windows".to_string(),
            arch: "x86_64".to_string(),
            packaging: "nsis".to_string(),
            generated_at_ms: 1_764_315_900_000,
            home_dir: None,
            log_dir: Some(log_dir.clone()),
            log_failure_id: None,
            workspace_roots: vec![],
            known_secrets: vec![],
            settings: DiagnosticSettingsSnapshot::default(),
            providers: vec![],
            max_bytes: DIAGNOSTIC_BUNDLE_MAX_BYTES,
        };
        let built = DiagnosticBundleBuilder::build(input).unwrap();
        let expected_bytes = built.zip_bytes.clone();

        let cache = DiagnosticBundlePreviewCache::default();
        cache.store(built);

        // Mutate disk logs after preview; export snapshot must still return the exact previewed bytes.
        fs::write(
            log_dir.join("pamu.log"),
            r#"{"timestamp_ms":1764315999000,"level":"ERROR","summary":"after preview mutation"}"#,
        )
        .unwrap();

        let (preview, exported_bytes) = cache.snapshot().expect("cached preview present");
        assert_eq!(preview.included_events, 1);
        assert_eq!(exported_bytes, expected_bytes);

        cache.clear();
        assert!(cache.snapshot().is_none());
    }

    /// Verifies `build_provider_snapshot` and `ProviderProbeSummaryCache` strip secrets and personal account identifiers.
    #[test]
    fn provider_snapshot_never_exposes_secret_refs_or_sensitive_env_values() {
        let instance = ProviderInstanceConfig {
            id: "opencode-custom".to_string(),
            driver: ProviderDriverKind::OpenCode,
            display_name: "Remote".to_string(),
            accent_color: None,
            enabled: true,
            builtin_default: false,
            environment: vec![
                ProviderEnvVarEntry {
                    name: "SECRET_TOKEN".to_string(),
                    sensitive: true,
                    value: Some("should-never-appear".to_string()),
                    secret_ref: Some("sec_0123456789abcdef".to_string()),
                },
                ProviderEnvVarEntry {
                    name: "HTTP_PROXY".to_string(),
                    sensitive: false,
                    value: Some("http://localhost:8080".to_string()),
                    secret_ref: None,
                },
            ],
            config: ProviderDriverConfig::OpenCode(OpenCodeInstanceConfig {
                binary_path: None,
                server_url: Some("https://opencode.local:4096".to_string()),
                server_password_secret_ref: Some("sec_fedcba9876543210".to_string()),
                custom_models: vec![],
            }),
            last_permission_mode: None,
            last_model_id: None,
            last_reasoning_effort: None,
        };

        let probe_cache = ProviderProbeSummaryCache::default();
        assert_eq!(probe_cache.get(&instance.id).status, "not_probed");
        probe_cache.record(
            &instance.id,
            &ProviderStatus::Available {
                version: "1.2.0".to_string(),
                executable_path: Some(PathBuf::from("/Users/secretuser/bin/opencode")),
                auth: ProviderAuthStatus::Authenticated {
                    label: Some("OAuth".to_string()),
                    account: Some("alice@private-corp.com".to_string()),
                },
                diagnostics: Some(vec![ProviderDiagnosticItem {
                    code: "cli_ready".to_string(),
                    severity: ProviderDiagnosticSeverity::Info,
                    summary: "ready".to_string(),
                    detail: None,
                }]),
                capabilities: None,
            },
        );

        let snap = build_provider_snapshot(&instance, probe_cache.get(&instance.id));
        assert!(snap.has_server_password);
        assert_eq!(snap.probe_summary.status, "available");
        assert_eq!(snap.probe_summary.version.as_deref(), Some("1.2.0"));
        assert_eq!(
            snap.probe_summary.auth_state.as_deref(),
            Some("authenticated")
        );
        assert_eq!(snap.probe_summary.diagnostic_codes, vec!["cli_ready"]);

        let serialized = serde_json::to_string(&snap).unwrap();
        assert!(!serialized.contains("should-never-appear"));
        assert!(!serialized.contains("sec_0123456789abcdef"));
        assert!(!serialized.contains("sec_fedcba9876543210"));
        assert!(!serialized.contains("alice@private-corp.com"));
        assert!(!serialized.contains("/Users/secretuser"));
        assert!(serialized.contains("HTTP_PROXY"));
    }
}
