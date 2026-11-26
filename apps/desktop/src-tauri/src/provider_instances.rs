//! Multi-instance provider management service, `DesktopInstanceResolver` implementation of
//! `ProviderInstanceResolver`, and host Tauri IPC commands for instance CRUD and cloning.
//!
//! Guarantees 1:1 `secretRef` ownership per instance, rollback of newly written secret files
//! if settings persistence fails, and zero plaintext secret exposure in settings or IPC responses.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, OnceLock},
};

use doot_agent_runtime::{
    AgentRuntime,
    model::{
        CreateProviderInstanceInput, MAX_PROVIDER_INSTANCES, ProviderDriverConfig,
        ProviderEnvVarEntry, ProviderEnvVarPatch, ProviderInstanceConfig,
        ProviderInstanceResolver, ProviderSettings, ResolvedProviderInstance,
        ResolvedRuntimeContext, SecretFieldPatch, UpdateProviderInstanceInput,
        compute_config_fingerprint, is_valid_env_var_name, is_valid_instance_id,
        validate_provider_instance_config,
    },
};
use tauri::{Manager, WebviewWindow};
use uuid::Uuid;

use crate::{
    secrets::InstanceSecretStore,
    settings::{DesktopSettings, SettingsError, SettingsStore},
    startup::require_main_window,
};

/// Host implementation of `ProviderInstanceResolver` backed by `SettingsStore` + `InstanceSecretStore`.
/// Uses a `OnceLock` slot so `AgentRuntime` can open SQLite and pass version gates before `settings.json` commits.
pub struct DesktopInstanceResolver {
    data_dir: PathBuf,
    settings: Arc<OnceLock<Arc<SettingsStore>>>,
    secrets: Arc<InstanceSecretStore>,
}

impl DesktopInstanceResolver {
    /// Creates a deferred resolver whose `SettingsStore` slot is populated immediately after startup gates pass.
    pub fn new_deferred(
        data_dir: PathBuf,
        settings: Arc<OnceLock<Arc<SettingsStore>>>,
        secrets: Arc<InstanceSecretStore>,
    ) -> Self {
        Self {
            data_dir,
            settings,
            secrets,
        }
    }

    /// Creates an immediately ready resolver for standalone tests.
    #[cfg(test)]
    pub fn new_ready(
        data_dir: PathBuf,
        settings: Arc<SettingsStore>,
        secrets: Arc<InstanceSecretStore>,
    ) -> Self {
        let slot = Arc::new(OnceLock::new());
        let _ = slot.set(settings);
        Self {
            data_dir,
            settings: slot,
            secrets,
        }
    }

    /// Returns the bound `SettingsStore` once startup has committed.
    fn store(&self) -> Result<&Arc<SettingsStore>, String> {
        self.settings
            .get()
            .ok_or_else(|| "桌面设置尚未初始化".to_string())
    }
}

impl ProviderInstanceResolver for DesktopInstanceResolver {
    fn resolve(&self, instance_id: &str) -> Result<ResolvedProviderInstance, String> {
        let store = self.store()?;
        let current = store.current();
        let instance = current
            .provider_instances
            .get(instance_id)
            .ok_or_else(|| format!("找不到 Provider 实例：{instance_id}"))?;

        let mut environment = Vec::with_capacity(instance.environment.len());
        let mut secret_values = Vec::new();
        for entry in &instance.environment {
            if entry.sensitive {
                if let Some(secret_ref) = entry.secret_ref.as_deref()
                    && let Some(val) = self
                        .secrets
                        .get(secret_ref)
                        .map_err(|err| err.summary().to_string())?
                {
                    if !val.is_empty() {
                        secret_values.push(val.clone());
                    }
                    environment.push((entry.name.clone(), val));
                }
            } else if let Some(val) = &entry.value {
                environment.push((entry.name.clone(), val.clone()));
            }
        }

        let mut api_key = None;
        let mut server_password = None;
        match &instance.config {
            ProviderDriverConfig::Antigravity(cfg) => {
                if let Some(secret_ref) = cfg.api_key_secret_ref.as_deref()
                    && let Some(val) = self
                        .secrets
                        .get(secret_ref)
                        .map_err(|err| err.summary().to_string())?
                {
                    if !val.is_empty() {
                        secret_values.push(val.clone());
                    }
                    api_key = Some(val);
                }
            }
            ProviderDriverConfig::OpenCode(cfg) => {
                if let Some(secret_ref) = cfg.server_password_secret_ref.as_deref()
                    && let Some(val) = self
                        .secrets
                        .get(secret_ref)
                        .map_err(|err| err.summary().to_string())?
                {
                    if !val.is_empty() {
                        secret_values.push(val.clone());
                    }
                    server_password = Some(val);
                }
            }
            _ => {}
        }

        let fingerprint =
            compute_config_fingerprint(instance.driver, &instance.config, &instance.environment);
        let executable_path = instance
            .config
            .binary_or_command_path()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let server_url = instance
            .config
            .server_url()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let sanitized_settings = ProviderSettings {
            provider: instance.driver.as_str().to_string(),
            instance_id: Some(instance.id.clone()),
            executable_path: executable_path.clone(),
            server_url: server_url.clone(),
            driver_config: Some(instance.config.without_secret_refs()),
            runtime: ResolvedRuntimeContext::default(),
        };

        let runtime_settings = ProviderSettings {
            provider: instance.driver.as_str().to_string(),
            instance_id: Some(instance.id.clone()),
            executable_path,
            server_url,
            driver_config: Some(instance.config.clone()),
            runtime: ResolvedRuntimeContext {
                environment,
                server_password,
                api_key,
                data_dir: Some(self.data_dir.clone()),
                config_fingerprint: Some(fingerprint),
                secret_values,
            },
        };

        Ok(ResolvedProviderInstance {
            instance_id: instance.id.clone(),
            display_name: instance.display_name.clone(),
            accent_color: instance.accent_color,
            enabled: instance.enabled,
            sanitized_settings,
            runtime_settings,
        })
    }

    fn exists(&self, instance_id: &str) -> bool {
        self.store()
            .is_ok_and(|store| store.current().provider_instances.contains_key(instance_id))
    }
}

/// Lists all persisted secret-free provider instances ordered deterministically by ID.
pub fn list_instances(settings: &SettingsStore) -> Vec<ProviderInstanceConfig> {
    settings
        .current()
        .provider_instances
        .into_values()
        .collect()
}

/// Creates a new provider instance, storing any sensitive fields in `InstanceSecretStore`
/// and rolling back written secret files if settings validation or persistence fails.
pub fn create_instance(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    input: CreateProviderInstanceInput,
) -> Result<ProviderInstanceConfig, String> {
    let snapshot = settings.current();
    if snapshot.provider_instances.len() >= MAX_PROVIDER_INSTANCES {
        return Err(SettingsError::InstanceLimitReached.summary().to_string());
    }
    if input.config.driver() != input.driver {
        return Err("Provider 实例配置与驱动类型不匹配".into());
    }
    let display_name = input.display_name.trim().to_string();
    let id = match input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(explicit) => {
            if !is_valid_instance_id(explicit) {
                return Err("Provider 实例 ID 格式无效".into());
            }
            if snapshot.provider_instances.contains_key(explicit) {
                return Err(format!("Provider 实例 ID 已存在：{explicit}"));
            }
            explicit.to_string()
        }
        None => generate_instance_id(input.driver.as_str(), &snapshot.provider_instances),
    };

    let mut newly_written_refs = Vec::new();
    let build_result = (|| -> Result<ProviderInstanceConfig, String> {
        let mut config = input.config.without_secret_refs();
        apply_driver_secret_patches(
            &mut config,
            input.api_key,
            input.server_password,
            secrets,
            &mut newly_written_refs,
            &mut Vec::new(),
        )?;
        let environment = apply_env_patches(
            &[],
            input.environment,
            secrets,
            &mut newly_written_refs,
            &mut Vec::new(),
        )?;
        let record = ProviderInstanceConfig {
            id: id.clone(),
            driver: input.driver,
            display_name,
            accent_color: input
                .accent_color
                .or_else(|| Some(input.driver.default_accent_color())),
            enabled: input.enabled,
            builtin_default: false,
            environment,
            config,
            last_permission_mode: None,
            last_model_id: None,
            last_reasoning_effort: None,
        };
        validate_provider_instance_config(&record)?;
        Ok(record)
    })();

    let record = match build_result {
        Ok(record) => record,
        Err(error) => {
            let _ = secrets.delete_many(&newly_written_refs);
            return Err(error);
        }
    };

    let persist = settings.try_update::<ProviderInstanceConfig, String>(|current| {
        if current.provider_instances.len() >= MAX_PROVIDER_INSTANCES {
            return Err(SettingsError::InstanceLimitReached.summary().to_string());
        }
        if current.provider_instances.contains_key(&record.id) {
            return Err(format!("Provider 实例 ID 已存在：{}", record.id));
        }
        current
            .provider_instances
            .insert(record.id.clone(), record.clone());
        Ok(record.clone())
    });

    match persist {
        Ok((_, saved)) => Ok(saved),
        Err(error) => {
            let _ = secrets.delete_many(&newly_written_refs);
            Err(error)
        }
    }
}

/// Updates an existing provider instance with 3-state secret patch semantics (`Keep` / `Set` / `Clear`).
pub fn update_instance(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    input: UpdateProviderInstanceInput,
) -> Result<ProviderInstanceConfig, String> {
    let existing = settings
        .current()
        .provider_instances
        .get(&input.id)
        .cloned()
        .ok_or_else(|| format!("找不到 Provider 实例：{}", input.id))?;

    let mut newly_written_refs = Vec::new();
    let mut obsolete_refs = Vec::new();

    let build_result = (|| -> Result<ProviderInstanceConfig, String> {
        let mut next = existing.clone();
        if let Some(name) = input.display_name {
            next.display_name = name.trim().to_string();
        }
        if let Some(accent) = input.accent_color {
            next.accent_color = accent;
        }
        if let Some(enabled) = input.enabled {
            next.enabled = enabled;
        }
        if let Some(incoming_config) = input.config {
            if incoming_config.driver() != existing.driver {
                return Err("不能更改已有实例的驱动类型".into());
            }
            next.config = preserve_driver_secret_refs(&existing.config, incoming_config);
        }
        apply_driver_secret_patches(
            &mut next.config,
            input.api_key,
            input.server_password,
            secrets,
            &mut newly_written_refs,
            &mut obsolete_refs,
        )?;
        if let Some(env_patches) = input.environment {
            next.environment = apply_env_patches(
                &existing.environment,
                env_patches,
                secrets,
                &mut newly_written_refs,
                &mut obsolete_refs,
            )?;
        }
        validate_provider_instance_config(&next)?;
        Ok(next)
    })();

    let updated = match build_result {
        Ok(record) => record,
        Err(error) => {
            let _ = secrets.delete_many(&newly_written_refs);
            return Err(error);
        }
    };

    let persist = settings.try_update::<ProviderInstanceConfig, String>(|current| {
        if !current.provider_instances.contains_key(&updated.id) {
            return Err(format!("找不到 Provider 实例：{}", updated.id));
        }
        current
            .provider_instances
            .insert(updated.id.clone(), updated.clone());
        Ok(updated.clone())
    });

    match persist {
        Ok((_, saved)) => {
            // Only remove replaced/cleared secret files after settings.json commits cleanly.
            let _ = secrets.delete_many(&obsolete_refs);
            Ok(saved)
        }
        Err(error) => {
            let _ = secrets.delete_many(&newly_written_refs);
            Err(error)
        }
    }
}

/// Clones a provider instance copying non-secret settings and leaving sensitive credentials unset
/// so 1:1 `secretRef` ownership is strictly preserved.
pub fn clone_instance(
    settings: &SettingsStore,
    source_id: &str,
    requested_id: Option<String>,
    display_name: Option<String>,
) -> Result<ProviderInstanceConfig, String> {
    settings
        .try_update::<ProviderInstanceConfig, String>(|current| {
            if current.provider_instances.len() >= MAX_PROVIDER_INSTANCES {
                return Err(SettingsError::InstanceLimitReached.summary().to_string());
            }
            let source = current
                .provider_instances
                .get(source_id)
                .cloned()
                .ok_or_else(|| format!("找不到 Provider 实例：{source_id}"))?;
            let id = match requested_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
            {
                Some(explicit) => {
                    if !is_valid_instance_id(explicit) {
                        return Err("Provider 实例 ID 格式无效".into());
                    }
                    if current.provider_instances.contains_key(explicit) {
                        return Err(format!("Provider 实例 ID 已存在：{explicit}"));
                    }
                    explicit.to_string()
                }
                None => generate_instance_id(source.driver.as_str(), &current.provider_instances),
            };
            let next_name = display_name
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("{} (Copy)", source.display_name));

            let cloned_env: Vec<ProviderEnvVarEntry> = source
                .environment
                .into_iter()
                .map(|mut entry| {
                    if entry.sensitive {
                        entry.value = None;
                        entry.secret_ref = None;
                    }
                    entry
                })
                .collect();

            let cloned = ProviderInstanceConfig {
                id: id.clone(),
                driver: source.driver,
                display_name: next_name,
                accent_color: source.accent_color,
                enabled: source.enabled,
                builtin_default: false,
                environment: cloned_env,
                config: source.config.without_secret_refs(),
                last_permission_mode: source.last_permission_mode,
                last_model_id: source.last_model_id,
                last_reasoning_effort: source.last_reasoning_effort,
            };
            validate_provider_instance_config(&cloned)?;
            current.provider_instances.insert(id, cloned.clone());
            Ok(cloned)
        })
        .map(|(_, cloned)| cloned)
}

/// Deletes a non-default provider instance and cleans up all secret files owned by that instance.
pub fn delete_instance(
    settings: &SettingsStore,
    secrets: &InstanceSecretStore,
    instance_id: &str,
) -> Result<(), String> {
    let (_, owned_refs) = settings.try_update::<Vec<String>, String>(|current| {
        let Some(existing) = current.provider_instances.get(instance_id) else {
            return Err(format!("找不到 Provider 实例：{instance_id}"));
        };
        if existing.builtin_default {
            return Err("内置默认实例不可删除，可在设置中将其禁用".into());
        }
        let owned = existing.owned_secret_refs();
        current.provider_instances.remove(instance_id);
        if current.default_provider_instance_id.as_deref() == Some(instance_id) {
            current.default_provider_instance_id = None;
        }
        Ok(owned)
    })?;
    let _ = secrets.delete_many(&owned_refs);
    Ok(())
}

/// Preserves existing opaque `secretRef` fields when merging an updated driver config struct.
fn preserve_driver_secret_refs(
    existing: &ProviderDriverConfig,
    incoming: ProviderDriverConfig,
) -> ProviderDriverConfig {
    let mut sanitized = incoming.without_secret_refs();
    match (existing, &mut sanitized) {
        (ProviderDriverConfig::Antigravity(old), ProviderDriverConfig::Antigravity(next)) => {
            next.api_key_secret_ref = old.api_key_secret_ref.clone();
        }
        (ProviderDriverConfig::OpenCode(old), ProviderDriverConfig::OpenCode(next)) => {
            next.server_password_secret_ref = old.server_password_secret_ref.clone();
        }
        _ => {}
    }
    sanitized
}

/// Applies optional 3-state `apiKey` / `serverPassword` secret patches onto `config`.
fn apply_driver_secret_patches(
    config: &mut ProviderDriverConfig,
    api_key: Option<SecretFieldPatch>,
    server_password: Option<SecretFieldPatch>,
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
    obsolete: &mut Vec<String>,
) -> Result<(), String> {
    if let (ProviderDriverConfig::Antigravity(cfg), Some(patch)) = (&mut *config, api_key) {
        apply_single_secret_patch(
            &mut cfg.api_key_secret_ref,
            patch,
            secrets,
            newly_written,
            obsolete,
        )?;
    }
    if let (ProviderDriverConfig::OpenCode(cfg), Some(patch)) = (config, server_password) {
        apply_single_secret_patch(
            &mut cfg.server_password_secret_ref,
            patch,
            secrets,
            newly_written,
            obsolete,
        )?;
    }
    Ok(())
}

/// Applies one 3-state `SecretFieldPatch` onto a `Option<String>` `secretRef` slot.
fn apply_single_secret_patch(
    slot: &mut Option<String>,
    patch: SecretFieldPatch,
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
    obsolete: &mut Vec<String>,
) -> Result<(), String> {
    match patch {
        SecretFieldPatch::Keep => {}
        SecretFieldPatch::Set { value } => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                if let Some(old_ref) = slot.take() {
                    obsolete.push(old_ref);
                }
            } else {
                let new_ref = secrets
                    .put_new(trimmed)
                    .map_err(|err| err.summary().to_string())?;
                newly_written.push(new_ref.clone());
                if let Some(old_ref) = slot.replace(new_ref) {
                    obsolete.push(old_ref);
                }
            }
        }
        SecretFieldPatch::Clear => {
            if let Some(old_ref) = slot.take() {
                obsolete.push(old_ref);
            }
        }
    }
    Ok(())
}

/// Reconciles write-time environment variable patches against existing persisted entries,
/// storing sensitive values exclusively inside `InstanceSecretStore`.
fn apply_env_patches(
    existing: &[ProviderEnvVarEntry],
    patches: Vec<ProviderEnvVarPatch>,
    secrets: &InstanceSecretStore,
    newly_written: &mut Vec<String>,
    obsolete: &mut Vec<String>,
) -> Result<Vec<ProviderEnvVarEntry>, String> {
    let mut existing_refs: HashMap<&str, &str> = existing
        .iter()
        .filter_map(|entry| Some((entry.name.as_str(), entry.secret_ref.as_deref()?)))
        .collect();
    let mut result = Vec::with_capacity(patches.len());

    for patch in patches {
        let name = patch.name.trim().to_string();
        if !is_valid_env_var_name(&name) {
            return Err(format!("环境变量名无效：{name}"));
        }
        let prev_ref = existing_refs.remove(name.as_str()).map(str::to_string);
        if patch.sensitive {
            let mut slot = prev_ref;
            let secret_patch = match patch.secret {
                Some(explicit) => explicit,
                None => match patch.value {
                    Some(raw) if !raw.is_empty() => SecretFieldPatch::Set { value: raw },
                    _ => SecretFieldPatch::Keep,
                },
            };
            apply_single_secret_patch(&mut slot, secret_patch, secrets, newly_written, obsolete)?;
            result.push(ProviderEnvVarEntry {
                name,
                sensitive: true,
                value: None,
                secret_ref: slot,
            });
        } else {
            if let Some(old_ref) = prev_ref {
                obsolete.push(old_ref);
            }
            result.push(ProviderEnvVarEntry {
                name,
                sensitive: false,
                value: Some(patch.value.unwrap_or_default()),
                secret_ref: None,
            });
        }
    }

    // Any previously stored sensitive env vars removed from the list must have their secret files deleted.
    for (_, removed_ref) in existing_refs {
        obsolete.push(removed_ref.to_string());
    }
    Ok(result)
}

/// Generates a unique valid instance identifier prefixed by `driver`.
fn generate_instance_id(
    driver: &str,
    existing: &std::collections::BTreeMap<String, ProviderInstanceConfig>,
) -> String {
    for _ in 0..16 {
        let suffix = &Uuid::new_v4().simple().to_string()[..8];
        let candidate = format!("{driver}-{suffix}");
        if !existing.contains_key(&candidate) {
            return candidate;
        }
    }
    format!("{driver}-{}", Uuid::new_v4().simple())
}

impl From<SettingsError> for String {
    fn from(error: SettingsError) -> Self {
        error.summary().to_string()
    }
}

/// Lists all persisted secret-free provider instances for the main WebView.
#[tauri::command]
pub fn shell_list_provider_instances(
    window: WebviewWindow,
) -> Result<Vec<ProviderInstanceConfig>, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let store = window.app_handle().state::<Arc<SettingsStore>>();
    Ok(list_instances(store.inner()))
}

/// Creates a new provider instance, storing sensitive fields in `InstanceSecretStore`.
#[tauri::command]
pub async fn shell_create_provider_instance(
    window: WebviewWindow,
    input: CreateProviderInstanceInput,
) -> Result<ProviderInstanceConfig, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let app = window.app_handle();
    let settings = app.state::<Arc<SettingsStore>>();
    let secrets = app.state::<Arc<InstanceSecretStore>>();
    let created = create_instance(settings.inner(), secrets.inner(), input)?;
    app.state::<AgentRuntime>()
        .invalidate_provider_catalog(Some(&created.id))
        .await;
    Ok(created)
}

/// Updates an existing provider instance with 3-state secret handling and invalidates its catalog cache.
#[tauri::command]
pub async fn shell_update_provider_instance(
    window: WebviewWindow,
    input: UpdateProviderInstanceInput,
) -> Result<ProviderInstanceConfig, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let app = window.app_handle();
    let settings = app.state::<Arc<SettingsStore>>();
    let secrets = app.state::<Arc<InstanceSecretStore>>();
    let updated = update_instance(settings.inner(), secrets.inner(), input)?;
    app.state::<AgentRuntime>()
        .invalidate_provider_catalog(Some(&updated.id))
        .await;
    Ok(updated)
}

/// Clones a provider instance without duplicating or sharing any stored `secretRef`s.
#[tauri::command]
pub fn shell_clone_provider_instance(
    window: WebviewWindow,
    instance_id: String,
    new_id: Option<String>,
    display_name: Option<String>,
) -> Result<ProviderInstanceConfig, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let settings = window.app_handle().state::<Arc<SettingsStore>>();
    clone_instance(settings.inner(), &instance_id, new_id, display_name)
}

/// Deletes a custom provider instance, removes its owned secret files, and invalidates its catalog cache.
#[tauri::command]
pub async fn shell_delete_provider_instance(
    window: WebviewWindow,
    instance_id: String,
) -> Result<(), String> {
    require_main_window(&window).map_err(str::to_string)?;
    let app = window.app_handle();
    let settings = app.state::<Arc<SettingsStore>>();
    let secrets = app.state::<Arc<InstanceSecretStore>>();
    delete_instance(settings.inner(), secrets.inner(), &instance_id)?;
    app.state::<AgentRuntime>()
        .invalidate_provider_catalog(Some(&instance_id))
        .await;
    Ok(())
}

/// Sets or clears the default active provider instance identifier in desktop settings.
#[tauri::command]
pub fn shell_set_default_provider_instance(
    window: WebviewWindow,
    instance_id: Option<String>,
) -> Result<DesktopSettings, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let settings = window.app_handle().state::<Arc<SettingsStore>>();
    let normalized = instance_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    settings
        .try_update::<(), String>(|current| {
            if let Some(ref id) = normalized
                && !current.provider_instances.contains_key(id)
            {
                return Err(format!("找不到 Provider 实例：{id}"));
            }
            current.default_provider_instance_id = normalized.clone();
            Ok(())
        })
        .map(|(updated, ())| updated)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use doot_agent_runtime::model::{
        AntigravityAuthMethod, AntigravityInstanceConfig, OpenCodeInstanceConfig,
        ProviderAccentColor, ProviderDriverKind,
    };

    use crate::settings::SETTINGS_FILE_NAME;

    use super::*;

    /// Verifies secrets are stored in `secrets/`, never appear in `settings.json` or IPC DTOs,
    /// hydrate correctly via `DesktopInstanceResolver`, and are removed when the instance is deleted.
    #[test]
    fn crud_keeps_secrets_out_of_settings_and_cleans_up_on_delete() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let secrets = Arc::new(InstanceSecretStore::new(dir.path()));
        let resolver =
            DesktopInstanceResolver::new_ready(dir.path().to_path_buf(), settings.clone(), secrets.clone());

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
            assert!(!disk_json.contains(secret), "secret leaked into settings.json");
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
        // Sanitized settings stored on threads never carry secrets.
        let sanitized_json = serde_json::to_string(&resolved.sanitized_settings).unwrap();
        assert!(!sanitized_json.contains("remote-server-pass-999"));
        assert!(!sanitized_json.contains("tok-super-secret-env"));

        // Cloning copies non-secret fields and leaves secretRefs blank (1:1 ownership preserved).
        let cloned = clone_instance(&settings, "opencode-remote", Some("opencode-copy".into()), None).unwrap();
        assert!(cloned.owned_secret_refs().is_empty());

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

        // Set API key on default antigravity instance.
        let set_res = update_instance(
            &settings,
            &secrets,
            UpdateProviderInstanceInput {
                id: "antigravity".into(),
                display_name: None,
                accent_color: None,
                enabled: None,
                environment: None,
                config: Some(ProviderDriverConfig::Antigravity(AntigravityInstanceConfig {
                    auth_method: AntigravityAuthMethod::GeminiApiKey,
                    ..AntigravityInstanceConfig::default()
                })),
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

        // Update display name with Keep (None) preserves the existing secretRef untouched.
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

        // Clear removes the secret file and clears the ref.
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
    /// verifies exact 64-instance cap via `create_instance`, 65th rejection on both `create_instance`
    /// and `clone_instance` with zero orphaned `.secret` files leaked on disk, and zero plaintext
    /// secret leakage across `settings.json`, `list_instances` IPC DTOs, and `DesktopInstanceResolver`.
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

        // 1. Normal: create secret-bearing instances across Antigravity + OpenCode + sensitive env.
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

        // 2. At-limit: fill remaining slots up to exact 64 instances (5 defaults + 2 above + 57 more = 64).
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
                    config: ProviderDriverConfig::Acp(
                        doot_agent_runtime::model::AcpInstanceConfig {
                            source: doot_agent_runtime::model::AcpSourceKind::Local,
                            command_path: Some("/usr/local/bin/my-acp".into()),
                            command_args: vec!["--acp".into()],
                            ..Default::default()
                        },
                    ),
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
        let settings_before_overflow =
            fs::read_to_string(dir.path().join(SETTINGS_FILE_NAME)).unwrap();

        // 3. Over-limit: 65th `create_instance` with secrets must fail AND leave zero orphaned secret files.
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
        assert!(overflow_err.contains("64"), "expected 64-cap error, got: {overflow_err}");

        // 65th via `clone_instance` must also be rejected cleanly.
        let clone_overflow_err =
            clone_instance(&settings, &agy_inst.id, Some("agy-clone-65".into()), None)
                .unwrap_err();
        assert!(
            clone_overflow_err.contains("64"),
            "expected 64-cap clone error, got: {clone_overflow_err}"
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

        // 4. Zero-secret-leakage audit across settings.json, IPC list DTOs, and sanitized resolver outputs.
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
}
