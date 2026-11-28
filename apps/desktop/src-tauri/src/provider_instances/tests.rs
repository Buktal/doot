//! Unit tests for multi-instance provider CRUD, secret store isolation, 3-state secret patches,
//! and the exact 64-instance ceiling with zero orphaned secret files.

use std::fs;

use doot_agent_runtime::model::{
    AcpInstanceConfig, AcpSourceKind, AntigravityAuthMethod, AntigravityInstanceConfig,
    OpenCodeInstanceConfig, ProviderAccentColor, ProviderDriverKind, ProviderEnvVarPatch,
    SecretFieldPatch,
};

use super::*;
use crate::settings::SETTINGS_FILE_NAME;

/// Verifies secrets are stored in `secrets/`, never appear in `settings.json` or IPC DTOs,
/// hydrate correctly via `DesktopInstanceResolver`, and are removed when the instance is deleted.
#[test]
fn crud_keeps_secrets_out_of_settings_and_cleans_up_on_delete() {
    let dir = tempfile::tempdir().unwrap();
    let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
    let secrets = Arc::new(InstanceSecretStore::new(dir.path()));
    let resolver = DesktopInstanceResolver::new_ready(
        dir.path().to_path_buf(),
        settings.clone(),
        secrets.clone(),
    );

    let created = create_instance(
        &settings,
        &secrets,
        CreateProviderInstanceInput {
            id: Some("opencode-remote".into()),
            driver: ProviderDriverKind::OpenCode,
            display_name: "Remote OpenCode".into(),
            accent_color: Some(ProviderAccentColor::Violet),
            enabled: true,
            environment: vec![
                ProviderEnvVarPatch {
                    name: "PUBLIC_FLAG".into(),
                    sensitive: false,
                    value: Some("visible-value".into()),
                    secret: None,
                },
                ProviderEnvVarPatch {
                    name: "SECRET_TOKEN".into(),
                    sensitive: true,
                    value: None,
                    secret: Some(SecretFieldPatch::Set {
                        value: "tok-super-secret-env".into(),
                    }),
                },
            ],
            config: ProviderDriverConfig::OpenCode(OpenCodeInstanceConfig {
                binary_path: None,
                server_url: Some("https://opencode.internal:4096".into()),
                server_password_secret_ref: None,
                custom_models: vec!["claude-sonnet-4-6".into()],
            }),
            api_key: None,
            server_password: Some(SecretFieldPatch::Set {
                value: "remote-server-pass-999".into(),
            }),
        },
    )
    .unwrap();

    // Serialized IPC DTO & settings.json must NEVER contain plaintext secrets.
    let dto_json = serde_json::to_string(&created).unwrap();
    let disk_json = fs::read_to_string(dir.path().join(SETTINGS_FILE_NAME)).unwrap();
    for secret in ["tok-super-secret-env", "remote-server-pass-999"] {
        assert!(!dto_json.contains(secret), "secret leaked into IPC DTO");
        assert!(
            !disk_json.contains(secret),
            "secret leaked into settings.json"
        );
    }
    assert!(dto_json.contains("visible-value"));

    // Resolver hydrates plaintext secrets in memory + data_dir + config fingerprint.
    let resolved = resolver.resolve("opencode-remote").unwrap();
    assert_eq!(
        resolved.runtime_settings.runtime.server_password.as_deref(),
        Some("remote-server-pass-999")
    );
    assert_eq!(
        resolved.runtime_settings.runtime.data_dir.as_deref(),
        Some(dir.path())
    );
    assert!(
        resolved
            .runtime_settings
            .runtime
            .environment
            .contains(&("SECRET_TOKEN".into(), "tok-super-secret-env".into()))
    );
    let sanitized_json = serde_json::to_string(&resolved.sanitized_settings).unwrap();
    assert!(!sanitized_json.contains("remote-server-pass-999"));
    assert!(!sanitized_json.contains("tok-super-secret-env"));

    // Built-in default instances cannot be deleted.
    assert!(delete_instance(&settings, &secrets, "claude").is_err());

    // Deleting custom instance removes all owned secret files.
    let owned_refs = created.owned_secret_refs();
    assert_eq!(owned_refs.len(), 2);
    delete_instance(&settings, &secrets, "opencode-remote").unwrap();
    for secret_ref in &owned_refs {
        assert!(!secrets.exists(secret_ref));
    }
    assert!(!resolver.exists("opencode-remote"));
}

/// Verifies 3-state secret patch semantics (`Keep`, `Set`, `Clear`) for Antigravity API keys.
#[test]
fn update_instance_supports_keep_set_and_clear_secret_patches() {
    let dir = tempfile::tempdir().unwrap();
    let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
    let secrets = Arc::new(InstanceSecretStore::new(dir.path()));

    let set_res = update_instance(
        &settings,
        &secrets,
        UpdateProviderInstanceInput {
            id: "antigravity".into(),
            display_name: None,
            accent_color: None,
            enabled: None,
            environment: None,
            config: Some(ProviderDriverConfig::Antigravity(
                AntigravityInstanceConfig {
                    auth_method: AntigravityAuthMethod::GeminiApiKey,
                    ..AntigravityInstanceConfig::default()
                },
            )),
            api_key: Some(SecretFieldPatch::Set {
                value: "AIza-first-key-1234567890".into(),
            }),
            server_password: None,
        },
    )
    .unwrap();
    let first_ref = set_res.owned_secret_refs()[0].clone();
    assert_eq!(
        secrets.get(&first_ref).unwrap().as_deref(),
        Some("AIza-first-key-1234567890")
    );

    let kept = update_instance(
        &settings,
        &secrets,
        UpdateProviderInstanceInput {
            id: "antigravity".into(),
            display_name: Some("Antigravity Pro".into()),
            accent_color: None,
            enabled: None,
            environment: None,
            config: None,
            api_key: Some(SecretFieldPatch::Keep),
            server_password: None,
        },
    )
    .unwrap();
    assert_eq!(kept.owned_secret_refs(), vec![first_ref.clone()]);

    let cleared = update_instance(
        &settings,
        &secrets,
        UpdateProviderInstanceInput {
            id: "antigravity".into(),
            display_name: None,
            accent_color: None,
            enabled: None,
            environment: None,
            config: None,
            api_key: Some(SecretFieldPatch::Clear),
            server_password: None,
        },
    )
    .unwrap();
    assert!(cleared.owned_secret_refs().is_empty());
    assert!(!secrets.exists(&first_ref));
}

/// Step 13 four-class desktop host boundary sample:
/// verifies exact 64-instance cap via `create_instance`, 65th rejection with zero orphaned
/// `.secret` files leaked on disk, and zero plaintext secret leakage across `settings.json`,
/// `list_instances` IPC DTOs, and `DesktopInstanceResolver`.
#[test]
fn step13_desktop_host_boundary_samples_64_cap_secret_rollback_and_zero_leakage() {
    let dir = tempfile::tempdir().unwrap();
    let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
    let secrets = Arc::new(InstanceSecretStore::new(dir.path()));
    let resolver = DesktopInstanceResolver::new_ready(
        dir.path().to_path_buf(),
        settings.clone(),
        secrets.clone(),
    );

    let api_secret = "AIzaDesktopBoundarySecret112233";
    let pw_secret = "DesktopBoundaryPass445566";
    let env_secret = "DesktopBoundaryEnvTok778899";

    let agy_inst = create_instance(
        &settings,
        &secrets,
        CreateProviderInstanceInput {
            id: Some("agy-boundary".into()),
            driver: ProviderDriverKind::Antigravity,
            display_name: "Antigravity Boundary".into(),
            accent_color: Some(ProviderAccentColor::Emerald),
            enabled: true,
            environment: vec![ProviderEnvVarPatch {
                name: "EXTRA_TOKEN".into(),
                sensitive: true,
                value: None,
                secret: Some(SecretFieldPatch::Set {
                    value: env_secret.into(),
                }),
            }],
            config: ProviderDriverConfig::Antigravity(AntigravityInstanceConfig {
                auth_method: AntigravityAuthMethod::GeminiApiKey,
                ..AntigravityInstanceConfig::default()
            }),
            api_key: Some(SecretFieldPatch::Set {
                value: api_secret.into(),
            }),
            server_password: None,
        },
    )
    .unwrap();

    let oc_inst = create_instance(
        &settings,
        &secrets,
        CreateProviderInstanceInput {
            id: Some("oc-boundary".into()),
            driver: ProviderDriverKind::OpenCode,
            display_name: "OpenCode Boundary".into(),
            accent_color: Some(ProviderAccentColor::Violet),
            enabled: true,
            environment: Vec::new(),
            config: ProviderDriverConfig::OpenCode(OpenCodeInstanceConfig {
                binary_path: None,
                server_url: Some("https://remote.boundary.local:4096".into()),
                server_password_secret_ref: None,
                custom_models: Vec::new(),
            }),
            api_key: None,
            server_password: Some(SecretFieldPatch::Set {
                value: pw_secret.into(),
            }),
        },
    )
    .unwrap();

    for idx in 0..(MAX_PROVIDER_INSTANCES - 7) {
        create_instance(
            &settings,
            &secrets,
            CreateProviderInstanceInput {
                id: Some(format!("acp-cap-{idx:02}")),
                driver: ProviderDriverKind::Acp,
                display_name: format!("ACP Cap {idx:02}"),
                accent_color: Some(ProviderAccentColor::Slate),
                enabled: true,
                environment: Vec::new(),
                config: ProviderDriverConfig::Acp(AcpInstanceConfig {
                    source: AcpSourceKind::Local,
                    command_path: Some("/usr/local/bin/my-acp".into()),
                    command_args: vec!["--acp".into()],
                    ..Default::default()
                }),
                api_key: None,
                server_password: None,
            },
        )
        .unwrap();
    }
    assert_eq!(list_instances(&settings).len(), MAX_PROVIDER_INSTANCES);

    let secret_files_at_64: usize = fs::read_dir(secrets.secrets_dir())
        .unwrap()
        .filter_map(Result::ok)
        .count();
    assert_eq!(secret_files_at_64, 3);
    let settings_before_overflow = fs::read_to_string(dir.path().join(SETTINGS_FILE_NAME)).unwrap();

    let overflow_err = create_instance(
        &settings,
        &secrets,
        CreateProviderInstanceInput {
            id: Some("agy-overflow-65".into()),
            driver: ProviderDriverKind::Antigravity,
            display_name: "Overflow 65".into(),
            accent_color: Some(ProviderAccentColor::Rose),
            enabled: true,
            environment: Vec::new(),
            config: ProviderDriverConfig::Antigravity(AntigravityInstanceConfig::default()),
            api_key: Some(SecretFieldPatch::Set {
                value: "AIzaOverflowShouldNeverPersist".into(),
            }),
            server_password: None,
        },
    )
    .unwrap_err();
    assert!(
        overflow_err.contains("64"),
        "expected 64-cap error, got: {overflow_err}"
    );

    assert_eq!(list_instances(&settings).len(), MAX_PROVIDER_INSTANCES);
    assert_eq!(
        fs::read_to_string(dir.path().join(SETTINGS_FILE_NAME)).unwrap(),
        settings_before_overflow
    );
    let secret_files_after_overflow: usize = fs::read_dir(secrets.secrets_dir())
        .unwrap()
        .filter_map(Result::ok)
        .count();
    assert_eq!(
        secret_files_after_overflow, secret_files_at_64,
        "rejected 65th instance must not leave orphaned secret files"
    );

    let all_ipc_json = serde_json::to_string(&list_instances(&settings)).unwrap();
    let agy_resolved = resolver.resolve(&agy_inst.id).unwrap();
    let oc_resolved = resolver.resolve(&oc_inst.id).unwrap();
    let sanitized_combined = format!(
        "{}\n{}",
        serde_json::to_string(&agy_resolved.sanitized_settings).unwrap(),
        serde_json::to_string(&oc_resolved.sanitized_settings).unwrap()
    );
    for secret in [
        api_secret,
        pw_secret,
        env_secret,
        "AIzaOverflowShouldNeverPersist",
    ] {
        assert!(!settings_before_overflow.contains(secret));
        assert!(!all_ipc_json.contains(secret));
        assert!(!sanitized_combined.contains(secret));
    }
    assert_eq!(
        agy_resolved.runtime_settings.runtime.api_key.as_deref(),
        Some(api_secret)
    );
    assert_eq!(
        oc_resolved
            .runtime_settings
            .runtime
            .server_password
            .as_deref(),
        Some(pw_secret)
    );
}
