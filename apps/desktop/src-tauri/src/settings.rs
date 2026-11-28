//! Manages versioned desktop shell settings persisted in `settings.json` (schema v4).
//! Loading splits into read-only inspection and commit so startup can gate both stores before mutating disk.
//! Never stores plaintext secrets; sensitive instance fields carry only opaque `sec_*` references.

use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use crate::fs_atomic::rename_with_retry;

use doot_agent_runtime::{
    diagnostics::{self, UNSUPPORTED_DATA_VERSION_SUMMARY, stage},
    is_valid_terminal_shell,
    model::{
        MAX_PROVIDER_INSTANCES, ProviderInstanceConfig, default_builtin_instances,
        is_valid_instance_id, validate_provider_instance_config,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

/// Current settings schema version supported by this desktop build.
pub const CURRENT_SETTINGS_VERSION: u32 = 4;

/// Filename for desktop shell preferences inside the Doot user data directory.
pub const SETTINGS_FILE_NAME: &str = "settings.json";

const CORRUPT_PREFIX: &str = "settings.json.corrupt-";
const VERSION_FIELD: &str = "version";
const MAX_SETTINGS_BYTES: u64 = 1024 * 1024;

/// User-selected theme mode restored before the main window's first paint.
/// Serialized in kebab-case inside `settings.json`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ThemePreference {
    #[default]
    System,
    Light,
    Dark,
}

/// User-selected interface locale restored when the desktop shell boots.
/// Serialized in kebab-case inside `settings.json`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LanguagePreference {
    #[default]
    System,
    ZhCn,
    EnUs,
}

/// Persisted geometry and maximized flag for the primary desktop window.
/// Both width and height must remain positive to be accepted as valid settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub maximized: bool,
}

/// Default value for backward-compatible `autoCheckUpdates` field in settings schema v4.
fn default_auto_check_updates() -> bool {
    true
}

/// Versioned desktop shell preferences stored in `settings.json` (schema v4).
/// Owned exclusively by the Tauri host so `core/` stays decoupled from window state and file layout.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
    pub version: u32,
    pub theme: ThemePreference,
    pub language: LanguagePreference,
    pub window: Option<WindowState>,
    pub provider_instances: BTreeMap<String, ProviderInstanceConfig>,
    pub default_provider_instance_id: Option<String>,
    pub onboarding_dismissed: bool,
    #[serde(default)]
    pub terminal_shell: Option<String>,
    #[serde(default = "default_auto_check_updates")]
    pub auto_check_updates: bool,
}

impl Default for DesktopSettings {
    /// Returns the baseline settings used on first launch or after quarantine,
    /// auto-seeding the 5 built-in default provider instances (and never seeding `acp`).
    fn default() -> Self {
        Self {
            version: CURRENT_SETTINGS_VERSION,
            theme: ThemePreference::System,
            language: LanguagePreference::System,
            window: None,
            provider_instances: default_builtin_instances(),
            default_provider_instance_id: None,
            onboarding_dismissed: false,
            terminal_shell: None,
            auto_check_updates: default_auto_check_updates(),
        }
    }
}

/// Describes failures returned when inspecting, loading, or saving desktop settings.
/// All variants expose controlled summaries without dynamic filesystem payloads.
#[derive(Debug, PartialEq, Eq)]
pub enum SettingsError {
    UnsupportedVersion,
    InstanceLimitReached,
    InvalidSettings,
    Io,
}

impl SettingsError {
    /// Returns a controlled summary suitable for diagnostics and native startup prompts.
    pub fn summary(&self) -> &'static str {
        match self {
            Self::UnsupportedVersion => UNSUPPORTED_DATA_VERSION_SUMMARY,
            Self::InstanceLimitReached => "Provider 实例数量已达上限（最多 64 个）",
            Self::InvalidSettings => "Doot 设置内容无效",
            Self::Io => "无法读写 Doot 设置文件",
        }
    }
}

impl From<io::Error> for SettingsError {
    /// Maps filesystem failures to the controlled I/O variant without retaining dynamic payloads.
    fn from(_error: io::Error) -> Self {
        Self::Io
    }
}

/// Result of reading `settings.json` under the configured byte limit.
/// Distinguishes missing files from oversized files so oversized input is quarantined.
enum ReadOutcome {
    Missing,
    Oversized,
    Bytes(Vec<u8>),
}

/// Outcome of validating and upgrading a raw JSON document in memory.
/// Produced without side effects so callers can gate startup before mutating disk.
enum ParsedSettings {
    Ready(DesktopSettings),
    Migrated(DesktopSettings),
    UnsupportedVersion,
    Corrupt,
}

/// Deferred action selected during read-only inspection and applied on commit.
/// Keeps migration writes and corruption quarantine out of the version-check phase.
enum PendingAction {
    Ready(DesktopSettings),
    WriteMigrated(DesktopSettings),
    QuarantineCorrupt,
}

/// Holds a read-only inspection result for `settings.json` awaiting startup commit.
/// Dropping without calling `commit` guarantees zero modifications to disk.
pub struct PendingSettings {
    path: PathBuf,
    action: PendingAction,
}

impl PendingSettings {
    /// Inspects `settings.json` without modifying disk, rejecting newer versions immediately.
    pub fn inspect(data_directory: &Path) -> Result<Self, SettingsError> {
        let path = data_directory.join(SETTINGS_FILE_NAME);
        let action = inspect_path(&path)?;
        Ok(Self { path, action })
    }

    /// Commits any pending migration write or corrupt-file quarantine and opens the live store.
    pub fn commit(self) -> Result<SettingsStore, SettingsError> {
        let settings = match self.action {
            PendingAction::Ready(settings) => settings,
            PendingAction::WriteMigrated(settings) => {
                write_atomic(&self.path, &settings)?;
                settings
            }
            PendingAction::QuarantineCorrupt => {
                quarantine_corrupt(&self.path)?;
                DesktopSettings::default()
            }
        };
        Ok(SettingsStore {
            path: self.path,
            current: Mutex::new(settings),
        })
    }
}

/// Serializes in-memory access and atomic disk persistence for `settings.json`.
/// Managed as Tauri host state for reading and updating desktop preferences.
pub struct SettingsStore {
    path: PathBuf,
    current: Mutex<DesktopSettings>,
}

impl SettingsStore {
    /// Inspects and commits `settings.json` in one step for standalone callers and tests.
    #[allow(dead_code)]
    pub fn load(data_directory: &Path) -> Result<Self, SettingsError> {
        PendingSettings::inspect(data_directory)?.commit()
    }

    /// Returns a snapshot of the current desktop settings.
    pub fn current(&self) -> DesktopSettings {
        self.current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Validates an update, persists it atomically, and commits it to memory only on success.
    pub fn update(
        &self,
        mutate: impl FnOnce(&mut DesktopSettings),
    ) -> Result<DesktopSettings, SettingsError> {
        let (next, ()) = self.try_update::<(), SettingsError>(|settings| {
            mutate(settings);
            Ok(())
        })?;
        Ok(next)
    }

    /// Runs a fallible settings mutation, validates bounds/invariants, persists atomically, and commits on success.
    pub fn try_update<R, E>(
        &self,
        mutate: impl FnOnce(&mut DesktopSettings) -> Result<R, E>,
    ) -> Result<(DesktopSettings, R), E>
    where
        E: From<SettingsError>,
    {
        let mut guard = self
            .current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut next = guard.clone();
        let output = mutate(&mut next)?;
        next.version = CURRENT_SETTINGS_VERSION;
        validate_settings(&next)?;
        write_atomic(&self.path, &next)?;
        *guard = next.clone();
        Ok((next, output))
    }
}

/// Reads and classifies `settings.json` without writing or renaming any files.
fn inspect_path(path: &Path) -> Result<PendingAction, SettingsError> {
    let bytes = match read_bounded(path)? {
        ReadOutcome::Missing => return Ok(PendingAction::Ready(DesktopSettings::default())),
        ReadOutcome::Oversized => return Ok(PendingAction::QuarantineCorrupt),
        ReadOutcome::Bytes(bytes) => bytes,
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(PendingAction::QuarantineCorrupt);
    };
    match parse_and_upgrade(value, CURRENT_SETTINGS_VERSION) {
        ParsedSettings::Ready(settings) => Ok(PendingAction::Ready(settings)),
        ParsedSettings::Migrated(settings) => Ok(PendingAction::WriteMigrated(settings)),
        ParsedSettings::UnsupportedVersion => Err(SettingsError::UnsupportedVersion),
        ParsedSettings::Corrupt => Ok(PendingAction::QuarantineCorrupt),
    }
}

/// Reads at most `MAX_SETTINGS_BYTES`, classifying missing and oversized files explicitly.
fn read_bounded(path: &Path) -> Result<ReadOutcome, SettingsError> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(ReadOutcome::Missing),
        Err(error) => return Err(error.into()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_SETTINGS_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_SETTINGS_BYTES {
        return Ok(ReadOutcome::Oversized);
    }
    Ok(ReadOutcome::Bytes(bytes))
}

/// Checks the version field before typed decoding so breaking newer schemas are never marked corrupt.
/// Pre-release versions (`1..4`) perform a clean break to v4 preserving shell preferences and seeding
/// the five built-in default instances without carrying retired 17-vendor ACP compatibility baggage.
fn parse_and_upgrade(value: Value, current_version: u32) -> ParsedSettings {
    let Some(version) = value
        .as_object()
        .and_then(|object| object.get(VERSION_FIELD))
        .and_then(Value::as_u64)
        .and_then(|raw| u32::try_from(raw).ok())
    else {
        return ParsedSettings::Corrupt;
    };
    // Unlike SQLite (where user_version 0 represents legacy v0 databases), settings.json starts at version 1.
    if version == 0 {
        return ParsedSettings::Corrupt;
    }
    if version > current_version {
        return ParsedSettings::UnsupportedVersion;
    }

    if version < current_version {
        let Some(upgraded) = upgrade_prerelease_to_v4(value) else {
            return ParsedSettings::Corrupt;
        };
        if validate_settings(&upgraded).is_err() {
            return ParsedSettings::Corrupt;
        }
        return ParsedSettings::Migrated(upgraded);
    }

    let Ok(mut settings) = serde_json::from_value::<DesktopSettings>(value) else {
        return ParsedSettings::Corrupt;
    };
    ensure_builtin_defaults_present(&mut settings);
    if validate_settings(&settings).is_err() {
        return ParsedSettings::Corrupt;
    }
    ParsedSettings::Ready(settings)
}

/// Performs a clean pre-release upgrade from v1..v3 into v4, preserving theme/language/window/onboarding
/// and seeding the 5 built-in default instances (never migrating retired 17-vendor ACP entries).
fn upgrade_prerelease_to_v4(value: Value) -> Option<DesktopSettings> {
    let object: &Map<String, Value> = value.as_object()?;
    let theme: ThemePreference = serde_json::from_value(object.get("theme")?.clone()).ok()?;
    let language: LanguagePreference =
        serde_json::from_value(object.get("language")?.clone()).ok()?;
    let window: Option<WindowState> = match object.get("window") {
        Some(raw) => serde_json::from_value(raw.clone()).ok()?,
        None => None,
    };
    let onboarding_dismissed = object
        .get("onboardingDismissed")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    Some(DesktopSettings {
        version: CURRENT_SETTINGS_VERSION,
        theme,
        language,
        window,
        provider_instances: default_builtin_instances(),
        default_provider_instance_id: None,
        onboarding_dismissed,
        terminal_shell: None,
        auto_check_updates: default_auto_check_updates(),
    })
}

/// Ensures the five built-in default provider instances exist when loading a v4 settings file.
fn ensure_builtin_defaults_present(settings: &mut DesktopSettings) {
    for (id, default_instance) in default_builtin_instances() {
        settings
            .provider_instances
            .entry(id)
            .or_insert(default_instance);
    }
}

/// Validates window geometry, 64-instance cap, per-instance config invariants, and 1:1 `secretRef` ownership.
pub(crate) fn validate_settings(settings: &DesktopSettings) -> Result<(), SettingsError> {
    if !settings
        .window
        .is_none_or(|window| window.width > 0 && window.height > 0)
    {
        return Err(SettingsError::InvalidSettings);
    }
    if settings.provider_instances.len() > MAX_PROVIDER_INSTANCES {
        return Err(SettingsError::InstanceLimitReached);
    }
    if !settings
        .default_provider_instance_id
        .as_deref()
        .is_none_or(is_valid_instance_id)
    {
        return Err(SettingsError::InvalidSettings);
    }
    if !settings
        .terminal_shell
        .as_deref()
        .is_none_or(is_valid_terminal_shell)
    {
        return Err(SettingsError::InvalidSettings);
    }

    let mut seen_secret_refs = HashSet::new();
    for (key, instance) in &settings.provider_instances {
        if key != &instance.id {
            return Err(SettingsError::InvalidSettings);
        }
        if validate_provider_instance_config(instance).is_err() {
            return Err(SettingsError::InvalidSettings);
        }
        for secret_ref in instance.owned_secret_refs() {
            if !seen_secret_refs.insert(secret_ref) {
                // Enforce strict 1:1 secretRef ownership across all instances.
                return Err(SettingsError::InvalidSettings);
            }
        }
    }
    Ok(())
}

/// Moves an unreadable settings file aside so the original bytes remain recoverable for inspection.
fn quarantine_corrupt(path: &Path) -> Result<(), SettingsError> {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs());
    let suffix = &Uuid::new_v4().simple().to_string()[..8];
    let backup = path.with_file_name(format!("{CORRUPT_PREFIX}{timestamp}-{suffix}"));
    if let Err(error) = rename_with_retry(path, &backup) {
        diagnostics::failure(stage::STORAGE, "设置文件已损坏且无法隔离原件");
        return Err(error.into());
    }
    diagnostics::failure(stage::STORAGE, "设置文件已损坏，已隔离原件并恢复默认设置");
    Ok(())
}

/// Writes settings to a sibling temporary file, flushes to disk, and atomically replaces the target.
fn write_atomic(path: &Path, settings: &DesktopSettings) -> Result<(), SettingsError> {
    let mut payload = serde_json::to_vec_pretty(settings)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    payload.push(b'\n');

    let temp_path = path.with_file_name(format!(
        "{SETTINGS_FILE_NAME}.{}.tmp",
        Uuid::new_v4().simple()
    ));
    let write_result = (|| -> io::Result<()> {
        let mut file = File::create(&temp_path)?;
        file.write_all(&payload)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(error.into());
    }
    if let Err(error) = rename_with_retry(&temp_path, path) {
        let _ = fs::remove_file(&temp_path);
        return Err(error.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use doot_agent_runtime::model::{
        AcpInstanceConfig, AcpSourceKind, ClaudeInstanceConfig, ProviderAccentColor,
        ProviderDriverConfig, ProviderDriverKind,
    };

    use super::*;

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

        let exact = "a".repeat(doot_agent_runtime::MAX_TERMINAL_SHELL_CHARS);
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
            "a".repeat(doot_agent_runtime::MAX_TERMINAL_SHELL_CHARS + 1),
        ] {
            let err = store
                .update(|settings| {
                    settings.terminal_shell = Some(invalid);
                })
                .unwrap_err();
            assert_eq!(err, SettingsError::InvalidSettings);
        }
    }
}
