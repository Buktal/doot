//! Unit tests for desktop host persistent storage (`settings` and `secrets`).

mod settings_tests {
    use std::fs;

    use pamu_agent_runtime::model::{
        AcpInstanceConfig, AcpSourceKind, ClaudeInstanceConfig, MAX_PROVIDER_INSTANCES,
        ProviderAccentColor, ProviderDriverConfig, ProviderDriverKind, ProviderInstanceConfig,
    };

    use super::super::settings::*;

    /// Verifies missing settings return defaults with 5 built-in instances (no `acp`) without writing disk.
    #[test]
    fn loads_defaults_with_five_builtins_and_no_acp_when_file_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        let current = store.current();
        assert_eq!(current, DesktopSettings::default());
        assert_eq!(current.version, CURRENT_SETTINGS_VERSION);
        assert_eq!(current.provider_instances.len(), 5);
        assert!(!current.provider_instances.contains_key("acp"));
        assert!(!dir.path().join(SETTINGS_FILE_NAME).exists());
    }

    /// Verifies v4 multi-instance settings persist atomically and reload cleanly without `.tmp` leftovers.
    #[test]
    fn persists_and_reloads_v4_multi_instance_settings_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        let updated = store
            .update(|settings| {
                settings.theme = ThemePreference::Dark;
                settings.language = LanguagePreference::EnUs;
                settings.window = Some(WindowState {
                    width: 1280,
                    height: 800,
                    x: 120,
                    y: 80,
                    maximized: true,
                });
                settings.provider_instances.insert(
                    "claude-work".into(),
                    ProviderInstanceConfig {
                        id: "claude-work".into(),
                        driver: ProviderDriverKind::Claude,
                        display_name: "Claude Work".into(),
                        accent_color: Some(ProviderAccentColor::Cyan),
                        enabled: true,
                        builtin_default: false,
                        environment: Vec::new(),
                        config: ProviderDriverConfig::Claude(ClaudeInstanceConfig {
                            binary_path: Some(r"C:\Tools\claude.exe".into()),
                            home_path: Some(r"C:\Users\dev\.claude-work".into()),
                            custom_models: vec!["claude-opus-4-6".into()],
                        }),
                        last_permission_mode: None,
                        last_model_id: None,
                        last_reasoning_effort: None,
                    },
                );
                settings.provider_instances.insert(
                    "acp-custom".into(),
                    ProviderInstanceConfig {
                        id: "acp-custom".into(),
                        driver: ProviderDriverKind::Acp,
                        display_name: "Custom Local ACP".into(),
                        accent_color: Some(ProviderAccentColor::Slate),
                        enabled: true,
                        builtin_default: false,
                        environment: Vec::new(),
                        config: ProviderDriverConfig::Acp(AcpInstanceConfig {
                            source: AcpSourceKind::Local,
                            agent_id: None,
                            command_path: Some("my-acp".into()),
                            command_args: vec!["--acp".into(), "--flag with space".into()],
                            auth_method_id: None,
                            distribution: None,
                            custom_models: Vec::new(),
                        }),
                        last_permission_mode: None,
                        last_model_id: None,
                        last_reasoning_effort: None,
                    },
                );
                settings.default_provider_instance_id = Some("claude-work".into());
                settings.onboarding_dismissed = true;
            })
            .unwrap();

        let reloaded = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(reloaded.current(), updated);
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }

    /// Verifies exact 64-instance cap succeeds and adding a 65th instance is cleanly rejected.
    #[test]
    fn enforces_max_64_provider_instances_bound() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();

        // Starts with 5 built-in defaults; add 59 more to hit exact cap of 64.
        store
            .update(|settings| {
                for index in 0..(MAX_PROVIDER_INSTANCES - 5) {
                    let id = format!("acp-local-{index}");
                    settings.provider_instances.insert(
                        id.clone(),
                        ProviderInstanceConfig {
                            id,
                            driver: ProviderDriverKind::Acp,
                            display_name: format!("ACP {index}"),
                            accent_color: Some(ProviderAccentColor::Blue),
                            enabled: true,
                            builtin_default: false,
                            environment: Vec::new(),
                            config: ProviderDriverConfig::Acp(AcpInstanceConfig {
                                source: AcpSourceKind::Local,
                                command_path: Some("/usr/local/bin/my-acp".into()),
                                ..AcpInstanceConfig::default()
                            }),
                            last_permission_mode: None,
                            last_model_id: None,
                            last_reasoning_effort: None,
                        },
                    );
                }
            })
            .unwrap();
        assert_eq!(store.current().provider_instances.len(), 64);

        // 65th instance must be rejected with `InstanceLimitReached` without mutating state.
        let err = store
            .update(|settings| {
                settings.provider_instances.insert(
                    "acp-overflow-65".into(),
                    ProviderInstanceConfig {
                        id: "acp-overflow-65".into(),
                        driver: ProviderDriverKind::Acp,
                        display_name: "Overflow 65".into(),
                        accent_color: None,
                        enabled: true,
                        builtin_default: false,
                        environment: Vec::new(),
                        config: ProviderDriverConfig::Acp(AcpInstanceConfig::default()),
                        last_permission_mode: None,
                        last_model_id: None,
                        last_reasoning_effort: None,
                    },
                );
            })
            .unwrap_err();
        assert_eq!(err, SettingsError::InstanceLimitReached);
        assert_eq!(store.current().provider_instances.len(), 64);
    }

    /// Verifies newer settings versions (> 4) are rejected before typed decoding and never modified.
    #[test]
    fn rejects_newer_settings_version_even_with_breaking_schema() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        let raw = r#"{"version": 99, "theme": {"mode": "midnight"}, "unknown": true}"#;
        fs::write(&path, raw).unwrap();

        let error = match SettingsStore::load(dir.path()) {
            Ok(_) => panic!("expected newer settings version to be rejected"),
            Err(error) => error,
        };
        assert_eq!(error, SettingsError::UnsupportedVersion);
        assert_eq!(fs::read_to_string(&path).unwrap(), raw);
    }

    /// Verifies pre-release v3 settings cleanly upgrade to v4 preserving shell prefs and seeding 5 defaults.
    #[test]
    fn upgrades_prerelease_v3_settings_cleanly_to_v4() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        fs::write(
            &path,
            r#"{"version":3,"theme":"dark","language":"en-us","window":null,"providers":{"gemini":{"executablePath":"/old/gemini"}},"defaultProvider":"gemini","onboardingDismissed":true}"#,
        )
        .unwrap();

        let store = SettingsStore::load(dir.path()).unwrap();
        let current = store.current();
        assert_eq!(current.version, CURRENT_SETTINGS_VERSION);
        assert_eq!(current.theme, ThemePreference::Dark);
        assert_eq!(current.language, LanguagePreference::EnUs);
        assert!(current.onboarding_dismissed);
        assert_eq!(current.provider_instances.len(), 5);
        assert!(!current.provider_instances.contains_key("gemini"));
        assert!(!current.provider_instances.contains_key("acp"));
    }

    /// Verifies malformed settings files are quarantined aside and replaced in memory by defaults.
    #[test]
    fn quarantines_corrupt_settings_and_falls_back_to_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        fs::write(&path, "{ not valid json").unwrap();

        let store = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(store.current(), DesktopSettings::default());
        assert!(!path.exists());

        let quarantined: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(CORRUPT_PREFIX)
            })
            .collect();
        assert_eq!(quarantined.len(), 1);
    }

    /// Verifies oversized settings (> 1 MiB) are quarantined while valid files within 1 MiB load.
    #[test]
    fn enforces_max_settings_size_bound() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        let base = serde_json::to_string(&DesktopSettings::default()).unwrap();
        let oversized = format!(
            "{base}{}",
            " ".repeat((MAX_SETTINGS_BYTES as usize).saturating_sub(base.len()) + 1)
        );
        fs::write(&path, oversized).unwrap();

        let store = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(store.current(), DesktopSettings::default());
        assert!(!path.exists());
    }

    /// Verifies legacy v4 settings files omitting `terminalShell` load seamlessly without migration or quarantine.
    #[test]
    fn loads_existing_v4_settings_without_terminal_shell_field() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        let mut raw_value = serde_json::to_value(DesktopSettings::default()).unwrap();
        raw_value.as_object_mut().unwrap().remove("terminalShell");
        fs::write(&path, serde_json::to_string_pretty(&raw_value).unwrap()).unwrap();

        let store = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(store.current().version, CURRENT_SETTINGS_VERSION);
        assert_eq!(store.current().terminal_shell, None);
        assert!(store.current().auto_check_updates);
        assert!(path.exists());
    }

    /// Verifies legacy v4 settings files omitting `autoCheckUpdates` load seamlessly with default `true` and persist updates cleanly.
    #[test]
    fn loads_existing_v4_settings_without_auto_check_updates_field() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        let mut raw_value = serde_json::to_value(DesktopSettings::default()).unwrap();
        raw_value
            .as_object_mut()
            .unwrap()
            .remove("autoCheckUpdates");
        fs::write(&path, serde_json::to_string_pretty(&raw_value).unwrap()).unwrap();

        let store = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(store.current().version, CURRENT_SETTINGS_VERSION);
        assert!(store.current().auto_check_updates);
        assert!(path.exists());

        let updated = store
            .update(|settings| {
                settings.auto_check_updates = false;
            })
            .unwrap();
        assert!(!updated.auto_check_updates);

        let reloaded = SettingsStore::load(dir.path()).unwrap();
        assert!(!reloaded.current().auto_check_updates);
    }

    /// Verifies `terminalShell` persistence and validation bounds (exact 1,024 ok; 1,025 / NUL / newline / blank rejected).
    #[test]
    fn validates_and_persists_terminal_shell_setting() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();

        let exact = "a".repeat(pamu_agent_runtime::MAX_TERMINAL_SHELL_CHARS);
        let saved = store
            .update(|settings| {
                settings.terminal_shell = Some(exact.clone());
            })
            .unwrap();
        assert_eq!(saved.terminal_shell.as_deref(), Some(exact.as_str()));

        let reloaded = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(
            reloaded.current().terminal_shell.as_deref(),
            Some(exact.as_str())
        );

        for invalid in [
            "".to_string(),
            "  pwsh  ".to_string(),
            "pwsh\0.exe".to_string(),
            "pwsh\n.exe".to_string(),
            "pwsh\r.exe".to_string(),
            "a".repeat(pamu_agent_runtime::MAX_TERMINAL_SHELL_CHARS + 1),
        ] {
            let err = store
                .update(|settings| {
                    settings.terminal_shell = Some(invalid);
                })
                .unwrap_err();
            assert_eq!(err, SettingsError::InvalidSettings);
        }
    }

    /// Verifies `worktreesDirectory` validation, automatic deduplicated archiving into
    /// `previousWorktreesDirectories` (capped at 16), reset to default, and `managed_worktree_roots_info`.
    #[test]
    fn validates_and_archives_custom_worktrees_directory_with_16_entry_cap() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();

        let initial_info = store.managed_worktree_roots_info();
        assert_eq!(initial_info.configured_directory, None);
        assert_eq!(
            initial_info.effective_directory,
            initial_info.default_directory
        );
        assert!(initial_info.previous_directories.is_empty());

        // Reject invalid worktree directories with stable InvalidWorktreeDirectory code.
        for bad in [
            "relative/path",
            "dir\0bad",
            "dir\nbad",
            #[cfg(windows)]
            r"C:\",
            #[cfg(windows)]
            "C:/",
            #[cfg(not(windows))]
            "/",
        ] {
            let err = store
                .try_update::<(), SettingsError>(|settings| {
                    apply_worktrees_directory_update(settings, Some(bad))
                })
                .unwrap_err();
            assert_eq!(err, SettingsError::InvalidWorktreeDirectory);
            assert_eq!(
                err.code(),
                pamu_agent_runtime::CommandFailureCode::InvalidWorktreeDirectory
            );
        }

        // Rotate through 18 distinct custom directories; previous history stays bounded at 16 most recent.
        let mut dirs = Vec::new();
        for idx in 0..18 {
            let custom = dir.path().join(format!("wt-root-{idx}"));
            let custom_str = custom.to_string_lossy().into_owned();
            store
                .try_update::<(), SettingsError>(|settings| {
                    apply_worktrees_directory_update(settings, Some(&custom_str))
                })
                .unwrap();
            dirs.push(custom_str);
        }

        let current = store.current();
        assert_eq!(
            current.worktrees_directory.as_deref(),
            Some(dirs[17].as_str())
        );
        assert_eq!(
            current.previous_worktrees_directories.len(),
            pamu_agent_runtime::MAX_PREVIOUS_WORKTREE_DIRS
        );
        // Oldest directory (`dirs[0]`) was evicted; `dirs[1..17]` remain in chronological order.
        assert_eq!(current.previous_worktrees_directories[0], dirs[1]);
        assert_eq!(current.previous_worktrees_directories[15], dirs[16]);

        // Clearing back to default (`None`) preserves the previously active custom directory (`dirs[17]`).
        let cleared = store
            .try_update::<(), SettingsError>(|settings| {
                apply_worktrees_directory_update(settings, None)
            })
            .unwrap()
            .0;
        assert_eq!(cleared.worktrees_directory, None);
        assert_eq!(
            cleared.previous_worktrees_directories.len(),
            pamu_agent_runtime::MAX_PREVIOUS_WORKTREE_DIRS
        );
        assert_eq!(cleared.previous_worktrees_directories[15], dirs[17]);

        // Reloading from disk preserves everything and exposes the full managed roots union.
        let reloaded = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(reloaded.current().worktrees_directory, None);
        assert_eq!(
            reloaded.current().previous_worktrees_directories,
            cleared.previous_worktrees_directories
        );
        let union = reloaded.managed_worktree_roots();
        // Default root + 16 historical roots = 17 distinct roots.
        assert_eq!(union.len(), 17);
    }
}

mod secrets_tests {
    use std::fs;

    use pamu_agent_runtime::model::is_valid_secret_ref;

    use super::super::secrets::*;

    /// Verifies atomic write, read, overwrite, whitespace/Unicode preservation, delete cleanup, and zero `.tmp` residue.
    #[test]
    fn round_trips_and_cleans_up_secrets_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let store = InstanceSecretStore::new(dir.path());

        let secret_val = "  p@ssw0rd-\u{4e2d}\u{6587}\nline2  ";
        let secret_ref = store.put_new(secret_val).unwrap();
        assert!(is_valid_secret_ref(&secret_ref));
        assert!(store.exists(&secret_ref));
        assert_eq!(store.get(&secret_ref).unwrap().as_deref(), Some(secret_val));

        // Overwriting the same ref updates atomically.
        store.put_ref(&secret_ref, "rotated-value").unwrap();
        assert_eq!(
            store.get(&secret_ref).unwrap().as_deref(),
            Some("rotated-value")
        );

        // No temporary files remain inside `<data_dir>/secrets/`.
        let leftovers: Vec<_> = fs::read_dir(store.secrets_dir())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());

        // Debug representation never exposes secret values or paths.
        let debug = format!("{store:?}");
        assert!(!debug.contains("rotated-value"));

        // Deletion removes the file and subsequent reads return None.
        store.delete(&secret_ref).unwrap();
        assert!(!store.exists(&secret_ref));
        assert_eq!(store.get(&secret_ref).unwrap(), None);
        // Deleting an already-absent ref is idempotent.
        store.delete(&secret_ref).unwrap();
    }

    /// Verifies invalid or traversal-attempting secret references and oversized payloads are rejected.
    #[test]
    fn rejects_invalid_refs_and_oversized_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let store = InstanceSecretStore::new(dir.path());

        for bad_ref in [
            "",
            "sec_short",
            "../escape",
            "sec_../escape",
            "sec_UPPER1234",
        ] {
            assert_eq!(
                store.put_ref(bad_ref, "val"),
                Err(SecretStoreError::InvalidRef)
            );
            assert_eq!(store.get(bad_ref), Err(SecretStoreError::InvalidRef));
            assert_eq!(store.delete(bad_ref), Err(SecretStoreError::InvalidRef));
        }

        let oversized = "x".repeat(MAX_SECRET_VALUE_BYTES + 1);
        assert_eq!(
            store.put_new(&oversized),
            Err(SecretStoreError::ValueTooLarge)
        );
    }

    /// Verifies transient secret collection reads stored secrets, deduplicates, and ignores unrelated files.
    #[test]
    fn collects_transient_secret_values_without_touching_unrelated_files() {
        let dir = tempfile::tempdir().unwrap();
        let store = InstanceSecretStore::new(dir.path());
        let ref_a = store.put_new("secret-alpha-1234").unwrap();
        let _ref_b = store.put_new("secret-beta-5678").unwrap();
        let _ref_dup = store.put_new("secret-alpha-1234").unwrap();
        fs::write(store.secrets_dir().join("notes.txt"), "ignore-me").unwrap();

        let collected = store.collect_all_secret_values(&[ref_a, "invalid".to_string()]);
        assert_eq!(collected.len(), 2);
        assert!(collected.iter().any(|v| v == "secret-alpha-1234"));
        assert!(collected.iter().any(|v| v == "secret-beta-5678"));
    }

    /// Verifies platform-specific owner-only filesystem permissions on the secrets directory and secret files.
    #[test]
    fn enforces_owner_only_permissions_on_directory_and_files() {
        let dir = tempfile::tempdir().unwrap();
        let store = InstanceSecretStore::new(dir.path());
        let secret_ref = store.put_new("strict-acl-secret").unwrap();
        let file_path = store.secrets_dir().join(format!("{secret_ref}.secret"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(store.secrets_dir())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            let file_mode = fs::metadata(&file_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }

        #[cfg(windows)]
        {
            let output = std::process::Command::new("icacls")
                .arg(&file_path)
                .output()
                .unwrap();
            assert!(output.status.success());
            let stdout = String::from_utf8_lossy(&output.stdout);
            // Inherited ACEs `(I)` and broad built-in groups must be stripped from the secret file ACL.
            assert!(
                !stdout.contains("(I)"),
                "expected inherited ACEs stripped from secret file ACL, got:\n{stdout}"
            );
            assert!(
                !stdout.contains("Everyone"),
                "expected Everyone absent from secret file ACL, got:\n{stdout}"
            );
        }
    }
}
