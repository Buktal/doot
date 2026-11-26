//! Manages versioned desktop shell settings persisted in `settings.json`.
//! Loading splits into read-only inspection and commit so startup can gate both stores before mutating disk.

use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use doot_agent_runtime::{
    diagnostics::{self, UNSUPPORTED_DATA_VERSION_SUMMARY, stage},
    model::PermissionMode,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

/// Current settings schema version supported by this desktop build.
pub const CURRENT_SETTINGS_VERSION: u32 = 3;

/// Filename for desktop shell preferences inside the Doot user data directory.
pub const SETTINGS_FILE_NAME: &str = "settings.json";

const CORRUPT_PREFIX: &str = "settings.json.corrupt-";
const VERSION_FIELD: &str = "version";
const MAX_SETTINGS_BYTES: u64 = 1024 * 1024;
const MAX_PROVIDER_PREFERENCES: usize = 64;
const MAX_PROVIDER_ID_LEN: usize = 64;
const MAX_EXECUTABLE_PATH_LEN: usize = 4096;
const MAX_MODEL_ID_LEN: usize = 256;
const MAX_REASONING_EFFORT_LEN: usize = 64;
const RENAME_ATTEMPTS: usize = 4;
const RENAME_BACKOFF_MS: u64 = 50;
// Windows ERROR_ACCESS_DENIED (5) and ERROR_SHARING_VIOLATION (32) can occur transiently during rename.
const WIN_ERROR_ACCESS_DENIED: i32 = 5;
const WIN_ERROR_SHARING_VIOLATION: i32 = 32;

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

/// Per-provider local CLI path override and last successful turn execution defaults persisted in `settings.json`.
/// Never stores credentials or tokens; authentication stays owned by the user's CLI.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderPreference {
    #[serde(default)]
    pub executable_path: Option<String>,
    #[serde(default)]
    pub last_permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub last_model_id: Option<String>,
    #[serde(default)]
    pub last_reasoning_effort: Option<String>,
}

impl ProviderPreference {
    /// Returns whether all persisted override and default fields on this provider preference are unset.
    pub fn is_empty(&self) -> bool {
        self.executable_path.is_none()
            && self.last_permission_mode.is_none()
            && self.last_model_id.is_none()
            && self.last_reasoning_effort.is_none()
    }
}

/// Versioned desktop shell preferences stored in `settings.json`.
/// Owned exclusively by the Tauri host so `core/` stays decoupled from window state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSettings {
    pub version: u32,
    pub theme: ThemePreference,
    pub language: LanguagePreference,
    pub window: Option<WindowState>,
    pub providers: BTreeMap<String, ProviderPreference>,
    pub default_provider: Option<String>,
    pub onboarding_dismissed: bool,
}

impl Default for DesktopSettings {
    /// Returns the baseline settings used on first launch or after quarantine.
    fn default() -> Self {
        Self {
            version: CURRENT_SETTINGS_VERSION,
            theme: ThemePreference::System,
            language: LanguagePreference::System,
            window: None,
            providers: BTreeMap::new(),
            default_provider: None,
            onboarding_dismissed: false,
        }
    }
}

/// Describes failures returned when inspecting, loading, or saving desktop settings.
/// All variants expose controlled summaries without dynamic filesystem payloads.
#[derive(Debug)]
pub enum SettingsError {
    UnsupportedVersion,
    InvalidSettings,
    Io,
}

impl SettingsError {
    /// Returns a controlled summary suitable for diagnostics and native startup prompts.
    pub fn summary(&self) -> &'static str {
        match self {
            Self::UnsupportedVersion => UNSUPPORTED_DATA_VERSION_SUMMARY,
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

/// Describes one forward migration step for raw JSON settings values.
/// Steps execute sequentially before typed deserialization into `DesktopSettings`.
struct SettingsMigration {
    target_version: u32,
    apply: fn(&mut Value) -> bool,
}

/// Migrates v1 desktop settings by adding default provider overrides and onboarding state.
fn migrate_v1_to_v2(value: &mut Value) -> bool {
    let Some(object) = value.as_object_mut() else {
        return false;
    };
    object
        .entry("providers")
        .or_insert_with(|| Value::Object(Map::new()));
    object.entry("defaultProvider").or_insert(Value::Null);
    object
        .entry("onboardingDismissed")
        .or_insert_with(|| Value::Bool(false));
    true
}

/// Migrates v2 desktop settings to v3 by ensuring per-provider entries include nullable execution default seeds.
fn migrate_v2_to_v3(value: &mut Value) -> bool {
    let Some(object) = value.as_object_mut() else {
        return false;
    };
    let providers = object
        .entry("providers")
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(provider_map) = providers.as_object_mut() else {
        return false;
    };
    for entry in provider_map.values_mut() {
        let Some(pref) = entry.as_object_mut() else {
            return false;
        };
        pref.entry("lastPermissionMode").or_insert(Value::Null);
        pref.entry("lastModelId").or_insert(Value::Null);
        pref.entry("lastReasoningEffort").or_insert(Value::Null);
    }
    true
}

const MIGRATIONS: &[SettingsMigration] = &[
    SettingsMigration {
        target_version: 2,
        apply: migrate_v1_to_v2,
    },
    SettingsMigration {
        target_version: 3,
        apply: migrate_v2_to_v3,
    },
];

/// Result of reading `settings.json` under the configured byte limit.
/// Distinguishes missing files from oversized files so oversized input is quarantined.
enum ReadOutcome {
    Missing,
    Oversized,
    Bytes(Vec<u8>),
}

/// Outcome of validating and migrating a raw JSON document in memory.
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
        let mut guard = self
            .current
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut next = guard.clone();
        mutate(&mut next);
        next.version = CURRENT_SETTINGS_VERSION;
        if !is_valid(&next) {
            return Err(SettingsError::InvalidSettings);
        }
        write_atomic(&self.path, &next)?;
        *guard = next.clone();
        Ok(next)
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
    match parse_and_migrate(value, CURRENT_SETTINGS_VERSION, MIGRATIONS) {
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
fn parse_and_migrate(
    mut value: Value,
    current_version: u32,
    migrations: &[SettingsMigration],
) -> ParsedSettings {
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
    let migrated = version < current_version;
    if migrated && !run_migrations(&mut value, version, current_version, migrations) {
        return ParsedSettings::Corrupt;
    }
    let Ok(settings) = serde_json::from_value::<DesktopSettings>(value) else {
        return ParsedSettings::Corrupt;
    };
    if !is_valid(&settings) {
        return ParsedSettings::Corrupt;
    }
    if migrated {
        ParsedSettings::Migrated(settings)
    } else {
        ParsedSettings::Ready(settings)
    }
}

/// Applies registered migrations in strict version order and updates the JSON `version` field.
fn run_migrations(
    value: &mut Value,
    initial_version: u32,
    target_version: u32,
    migrations: &[SettingsMigration],
) -> bool {
    let mut version = initial_version;
    for migration in migrations {
        if migration.target_version <= version {
            continue;
        }
        if migration.target_version != version + 1 || !(migration.apply)(value) {
            return false;
        }
        if let Some(object) = value.as_object_mut() {
            object.insert(VERSION_FIELD.into(), Value::from(migration.target_version));
        } else {
            return false;
        }
        version = migration.target_version;
    }
    version == target_version
}

/// Rejects impossible geometry or unbounded provider path overrides inside settings.
fn is_valid(settings: &DesktopSettings) -> bool {
    let window_ok = settings
        .window
        .is_none_or(|window| window.width > 0 && window.height > 0);
    let providers_ok = settings.providers.len() <= MAX_PROVIDER_PREFERENCES
        && settings
            .providers
            .iter()
            .all(|(id, pref)| is_valid_provider_id(id) && is_valid_provider_pref(pref));
    let default_provider_ok = settings
        .default_provider
        .as_deref()
        .is_none_or(is_valid_provider_id);
    window_ok && providers_ok && default_provider_ok
}

/// Checks whether a provider key is a bounded ASCII identifier.
fn is_valid_provider_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_PROVIDER_ID_LEN
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// Checks whether a provider's optional executable path and execution default seeds are non-blank, single-line, and bounded.
fn is_valid_provider_pref(pref: &ProviderPreference) -> bool {
    let path_ok = pref.executable_path.as_deref().is_none_or(|path| {
        let trimmed = path.trim();
        !trimmed.is_empty()
            && path.len() <= MAX_EXECUTABLE_PATH_LEN
            && !path.chars().any(|ch| matches!(ch, '\0' | '\r' | '\n'))
    });
    let model_ok = pref.last_model_id.as_deref().is_none_or(|model| {
        let trimmed = model.trim();
        !trimmed.is_empty()
            && model.len() <= MAX_MODEL_ID_LEN
            && !model.chars().any(char::is_control)
    });
    let effort_ok = pref.last_reasoning_effort.as_deref().is_none_or(|effort| {
        let trimmed = effort.trim();
        !trimmed.is_empty()
            && effort.len() <= MAX_REASONING_EFFORT_LEN
            && !effort.chars().any(char::is_control)
    });
    path_ok && model_ok && effort_ok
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

/// Retries atomic replacement briefly to absorb transient Windows file-indexer or antivirus locks.
fn rename_with_retry(from: &Path, to: &Path) -> io::Result<()> {
    for attempt in 0..RENAME_ATTEMPTS {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(error) if should_retry_rename(&error) && attempt + 1 < RENAME_ATTEMPTS => {
                thread::sleep(Duration::from_millis(
                    RENAME_BACKOFF_MS * (attempt as u64 + 1),
                ));
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!("RENAME_ATTEMPTS is always non-zero")
}

/// Identifies transient OS errors that can occur during atomic replacement on Windows.
fn should_retry_rename(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::PermissionDenied
        || matches!(
            error.raw_os_error(),
            Some(WIN_ERROR_ACCESS_DENIED | WIN_ERROR_SHARING_VIOLATION)
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies missing settings return defaults without creating an unnecessary file on disk.
    #[test]
    fn loads_defaults_when_file_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(store.current(), DesktopSettings::default());
        assert!(!dir.path().join(SETTINGS_FILE_NAME).exists());
    }

    /// Verifies updates persist atomically and reload cleanly with all v2 fields intact.
    #[test]
    fn persists_and_reloads_v2_settings_atomically() {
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
                settings.providers.insert(
                    "codex".into(),
                    ProviderPreference {
                        executable_path: Some(r"C:\Tools\codex.exe".into()),
                        last_permission_mode: Some(PermissionMode::AutoEdit),
                        last_model_id: Some("gpt-5.4".into()),
                        last_reasoning_effort: Some("high".into()),
                    },
                );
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

    /// Verifies invalid window geometry is rejected before writing so bad state cannot self-quarantine later.
    #[test]
    fn rejects_invalid_window_geometry_on_update() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();
        let error = store
            .update(|settings| {
                settings.window = Some(WindowState {
                    width: 0,
                    height: 600,
                    x: 0,
                    y: 0,
                    maximized: false,
                });
            })
            .unwrap_err();
        assert!(matches!(error, SettingsError::InvalidSettings));
        assert_eq!(store.current(), DesktopSettings::default());
        assert!(!dir.path().join(SETTINGS_FILE_NAME).exists());
    }

    /// Verifies provider count, ID length, and path length bounds accept exact limits and reject over-limit writes.
    #[test]
    fn enforces_provider_preference_bounds() {
        let dir = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(dir.path()).unwrap();

        // Exact bounds succeed.
        store
            .update(|settings| {
                settings.providers.insert(
                    "p".repeat(MAX_PROVIDER_ID_LEN),
                    ProviderPreference {
                        executable_path: Some("a".repeat(MAX_EXECUTABLE_PATH_LEN)),
                        last_permission_mode: Some(PermissionMode::Ask),
                        last_model_id: Some("m".repeat(MAX_MODEL_ID_LEN)),
                        last_reasoning_effort: Some("e".repeat(MAX_REASONING_EFFORT_LEN)),
                    },
                );
                for index in 1..MAX_PROVIDER_PREFERENCES {
                    settings.providers.insert(
                        format!("provider-{index}"),
                        ProviderPreference {
                            executable_path: Some("/usr/bin/codex".into()),
                            ..ProviderPreference::default()
                        },
                    );
                }
            })
            .unwrap();

        let over_count = store
            .update(|settings| {
                settings.providers.insert(
                    "provider-overflow".into(),
                    ProviderPreference {
                        executable_path: Some("/usr/bin/codex".into()),
                        ..ProviderPreference::default()
                    },
                );
            })
            .unwrap_err();
        assert!(matches!(over_count, SettingsError::InvalidSettings));

        let long_id = store
            .update(|settings| {
                settings.providers.clear();
                settings.providers.insert(
                    "p".repeat(MAX_PROVIDER_ID_LEN + 1),
                    ProviderPreference {
                        executable_path: Some("/usr/bin/codex".into()),
                        ..ProviderPreference::default()
                    },
                );
            })
            .unwrap_err();
        assert!(matches!(long_id, SettingsError::InvalidSettings));

        let long_path = store
            .update(|settings| {
                settings.providers.clear();
                settings.providers.insert(
                    "codex".into(),
                    ProviderPreference {
                        executable_path: Some("a".repeat(MAX_EXECUTABLE_PATH_LEN + 1)),
                        ..ProviderPreference::default()
                    },
                );
            })
            .unwrap_err();
        assert!(matches!(long_path, SettingsError::InvalidSettings));
    }

    /// Verifies newer settings versions are rejected before typed decoding and never modified.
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
        assert!(matches!(error, SettingsError::UnsupportedVersion));
        assert_eq!(fs::read_to_string(&path).unwrap(), raw);
    }

    /// Verifies legacy v1 settings files migrate in place to v2 on commit while preserving preferences.
    #[test]
    fn migrates_v1_settings_file_to_v2_on_load() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        fs::write(
            &path,
            r#"{"version":1,"theme":"dark","language":"en-us","window":null}"#,
        )
        .unwrap();

        let store = SettingsStore::load(dir.path()).unwrap();
        let current = store.current();
        assert_eq!(current.version, CURRENT_SETTINGS_VERSION);
        assert_eq!(current.theme, ThemePreference::Dark);
        assert_eq!(current.language, LanguagePreference::EnUs);
        assert!(current.providers.is_empty());
        assert!(!current.onboarding_dismissed);

        let persisted: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            persisted["version"].as_u64(),
            Some(u64::from(CURRENT_SETTINGS_VERSION))
        );
    }

    /// Verifies v2 settings files migrate losslessly to v3 while preserving existing provider executable overrides.
    #[test]
    fn migrates_v2_settings_file_to_v3_preserving_provider_overrides() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        fs::write(
            &path,
            r#"{"version":2,"theme":"light","language":"zh-cn","window":null,"providers":{"claude":{"executablePath":"/usr/local/bin/claude"}},"defaultProvider":"claude","onboardingDismissed":true}"#,
        )
        .unwrap();

        let store = SettingsStore::load(dir.path()).unwrap();
        let current = store.current();
        assert_eq!(current.version, 3);
        assert_eq!(current.theme, ThemePreference::Light);
        assert_eq!(current.default_provider.as_deref(), Some("claude"));
        assert!(current.onboarding_dismissed);
        let claude = current.providers.get("claude").expect("claude pref preserved");
        assert_eq!(claude.executable_path.as_deref(), Some("/usr/local/bin/claude"));
        assert_eq!(claude.last_permission_mode, None);
        assert_eq!(claude.last_model_id, None);
        assert_eq!(claude.last_reasoning_effort, None);

        let persisted: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(persisted["version"].as_u64(), Some(3));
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
        assert_eq!(
            fs::read_to_string(quarantined[0].path()).unwrap(),
            "{ not valid json"
        );
    }

    /// Verifies syntactically valid JSON with invalid field values is quarantined and reset to defaults.
    #[test]
    fn quarantines_valid_json_with_invalid_fields() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        let raw = r#"{"version":1,"theme":"neon","language":"zh-cn","window":null}"#;
        fs::write(&path, raw).unwrap();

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
        assert_eq!(fs::read_to_string(quarantined[0].path()).unwrap(), raw);
    }

    /// Verifies settings files at the 1 MiB limit load normally while files over the limit are quarantined.
    #[test]
    fn enforces_max_settings_size_bound() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE_NAME);
        let prefix = r#"{"version":2,"theme":"dark","language":"zh-cn","window":null,"providers":{},"defaultProvider":null,"onboardingDismissed":false}"#;
        let pad_len = (MAX_SETTINGS_BYTES as usize) - prefix.len();
        let exact = format!("{prefix}{}", " ".repeat(pad_len));
        assert_eq!(exact.len() as u64, MAX_SETTINGS_BYTES);
        fs::write(&path, &exact).unwrap();

        let store = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(store.current().theme, ThemePreference::Dark);

        let oversized = format!("{exact} ");
        assert_eq!(oversized.len() as u64, MAX_SETTINGS_BYTES + 1);
        fs::write(&path, &oversized).unwrap();

        let recovered = SettingsStore::load(dir.path()).unwrap();
        assert_eq!(recovered.current(), DesktopSettings::default());
        assert!(!path.exists());
    }

    /// Verifies ordered migrations transform older raw JSON values step by step to the target version.
    #[test]
    fn runs_ordered_settings_migrations_across_versions() {
        /// Maps legacy `"auto"` theme values to `"system"` during a fixture v2-to-v3 step.
        fn v2_to_v3(value: &mut Value) -> bool {
            let Some(object) = value.as_object_mut() else {
                return false;
            };
            if object.get("theme").and_then(Value::as_str) == Some("auto") {
                object.insert("theme".into(), Value::from("system"));
            }
            true
        }

        let migrations = [
            SettingsMigration {
                target_version: 2,
                apply: migrate_v1_to_v2,
            },
            SettingsMigration {
                target_version: 3,
                apply: v2_to_v3,
            },
        ];
        let input = serde_json::json!({
            "version": 1,
            "theme": "auto",
            "language": "zh-cn",
            "window": null
        });
        match parse_and_migrate(input, 3, &migrations) {
            ParsedSettings::Migrated(settings) => {
                assert_eq!(settings.version, 3);
                assert_eq!(settings.theme, ThemePreference::System);
                assert_eq!(settings.language, LanguagePreference::ZhCn);
                assert!(settings.providers.is_empty());
                assert!(!settings.onboarding_dismissed);
            }
            _ => panic!("expected legacy settings value to migrate cleanly"),
        }
    }
}
