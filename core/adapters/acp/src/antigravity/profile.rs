//! Antigravity per-instance profile isolation, short per-run temp directories (Windows MAX_PATH
//! guard), user skills directory linking, persisted runtime modes, and model catalog disk cache.

use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

use doot_provider_api::{
    AntigravityAuthMethod, ModelInfo, ProviderCatalog, ProviderDriverConfig, ProviderSettings,
};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::discovery::current_home_dir;

/// Registry of currently active per-run temp directories so concurrent instances never sweep each other.
static ACTIVE_RUN_TEMPS: LazyLock<Mutex<HashSet<PathBuf>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

/// Known OAuth credential filenames written by `agy` under an isolated `--gemini-dir` profile.
pub(crate) const ANTIGRAVITY_OAUTH_CREDENTIAL_FILES: &[&str] = &[
    "oauth_creds.json",
    "google_accounts.json",
    "credentials.json",
    "antigravity_auth.json",
    "auth.json",
    "token.json",
];

/// RAII guard owning one short per-run temporary directory (`<data_dir>/antigravity-tmp/<hash>/run-<id>`).
/// Removes its directory on drop to prevent PyInstaller temporary unpack accumulation.
#[derive(Debug)]
pub struct RunTempGuard {
    path: PathBuf,
}

impl RunTempGuard {
    /// Creates a fresh short per-run temp directory under `<data_dir>/antigravity-tmp/<hash12>/run-<id8>`.
    pub fn create(data_dir: Option<&Path>, scope_key: &str) -> Result<Self, String> {
        let base = antigravity_tmp_root(data_dir);
        let short_hash = &sha256_hex(scope_key)[..12];
        let short_run = &Uuid::new_v4().simple().to_string()[..8];
        let path = base.join(short_hash).join(format!("run-{short_run}"));
        fs::create_dir_all(&path)
            .map_err(|err| format!("无法创建 Antigravity 临时运行目录：{err}"))?;
        if let Ok(mut active) = ACTIVE_RUN_TEMPS.lock() {
            active.insert(path.clone());
        }
        Ok(Self { path })
    }

    /// Returns the path of this run's temporary directory.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for RunTempGuard {
    fn drop(&mut self) {
        if let Ok(mut active) = ACTIVE_RUN_TEMPS.lock() {
            active.remove(&self.path);
        }
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// Returns the base directory holding short per-run Antigravity temporary directories.
pub fn antigravity_tmp_root(data_dir: Option<&Path>) -> PathBuf {
    match data_dir {
        Some(dir) => dir.join("antigravity-tmp"),
        None => std::env::temp_dir().join("doot-agy-tmp"),
    }
}

/// Sweeps orphaned `run-*` temporary directories left behind by crashed runs while skipping active runs.
pub fn sweep_stale_run_temp_dirs(data_dir: &Path) -> usize {
    let root = antigravity_tmp_root(Some(data_dir));
    let Ok(buckets) = fs::read_dir(&root) else {
        return 0;
    };
    let active_snapshot: HashSet<PathBuf> = ACTIVE_RUN_TEMPS
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default();
    let mut removed = 0usize;
    for bucket in buckets.flatten() {
        let bucket_path = bucket.path();
        if !bucket_path.is_dir() {
            continue;
        }
        let Ok(runs) = fs::read_dir(&bucket_path) else {
            continue;
        };
        for entry in runs.flatten() {
            let run_path = entry.path();
            let is_run_dir = run_path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("run-"));
            if !is_run_dir || active_snapshot.contains(&run_path) {
                continue;
            }
            if fs::remove_dir_all(&run_path).is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

/// Returns the stable kebab-case identifier of an `AntigravityAuthMethod` for persistence keys.
pub fn auth_method_key(method: AntigravityAuthMethod) -> &'static str {
    match method {
        AntigravityAuthMethod::OauthPersonal => "oauth-personal",
        AntigravityAuthMethod::OauthBusiness => "oauth-business",
        AntigravityAuthMethod::GeminiApiKey => "gemini-api-key",
        AntigravityAuthMethod::AgentPlatform => "agent-platform",
    }
}

/// Extracts the configured `AntigravityAuthMethod`, defaulting to `OauthPersonal`.
pub fn configured_auth_method(settings: &ProviderSettings) -> AntigravityAuthMethod {
    match &settings.driver_config {
        Some(ProviderDriverConfig::Antigravity(cfg)) => cfg.auth_method,
        _ => AntigravityAuthMethod::OauthPersonal,
    }
}

/// Computes the deterministic per-instance isolated profile directory (`<data_dir>/providers/antigravity/<sha256>`).
pub fn resolve_profile_dir(settings: &ProviderSettings) -> PathBuf {
    let digest = sha256_hex(settings.effective_instance_id());
    match settings.runtime.data_dir.as_deref() {
        Some(data_dir) => data_dir
            .join("providers")
            .join("antigravity")
            .join(digest),
        None => std::env::temp_dir()
            .join("doot-antigravity-profiles")
            .join(digest),
    }
}

/// Ensures the per-instance profile directory exists, links shared user `~/.gemini/skills`,
/// and writes enterprise GCP settings into `settings.json` when using `oauth-business`.
pub fn prepare_profile_dir(settings: &ProviderSettings) -> Result<PathBuf, String> {
    let profile_dir = resolve_profile_dir(settings);
    fs::create_dir_all(&profile_dir)
        .map_err(|err| format!("无法创建 Antigravity 实例配置目录：{err}"))?;

    if let Some(home) = current_home_dir() {
        let user_skills = home.join(".gemini").join("skills");
        let _ = link_user_skills_into_profile(&user_skills, &profile_dir);
    }

    if let Some(ProviderDriverConfig::Antigravity(cfg)) = &settings.driver_config
        && cfg.auth_method == AntigravityAuthMethod::OauthBusiness
    {
        write_business_profile_settings(
            &profile_dir,
            cfg.gcp_project.as_deref(),
            cfg.gcp_location.as_deref(),
        )?;
    }

    Ok(profile_dir)
}

/// Links `user_skills_dir` into `<profile_dir>/skills` via Windows junction or Unix symlink (best-effort).
pub fn link_user_skills_into_profile(
    user_skills_dir: &Path,
    profile_dir: &Path,
) -> Result<(), String> {
    if !user_skills_dir.is_dir() {
        return Ok(());
    }
    let link = profile_dir.join("skills");
    if let Ok(existing) = fs::read_link(&link) {
        if paths_equal(&existing, user_skills_dir) {
            return Ok(());
        }
        #[cfg(windows)]
        let _ = fs::remove_dir(&link).or_else(|_| fs::remove_file(&link));
        #[cfg(unix)]
        let _ = fs::remove_file(&link);
    } else if fs::symlink_metadata(&link).is_ok() {
        // Real directory already exists inside profile; keep user data intact.
        return Ok(());
    }

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(user_skills_dir, &link)
            .map_err(|err| format!("无法链接技能目录：{err}"))
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let abs_target =
            std::path::absolute(user_skills_dir).unwrap_or_else(|_| user_skills_dir.to_path_buf());
        let status = std::process::Command::new("cmd")
            .creation_flags(0x08000000)
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &abs_target.to_string_lossy(),
            ])
            .status()
            .map_err(|err| format!("无法调用 mklink /J：{err}"))?;
        if !status.success() {
            return Err(format!("mklink /J 失败（{status}）"));
        }
        Ok(())
    }
}

/// Persists `oauth-business` GCP project and location fields into `<profile_dir>/settings.json`
/// while preserving any unrelated settings written by `agy`.
fn write_business_profile_settings(
    profile_dir: &Path,
    gcp_project: Option<&str>,
    gcp_location: Option<&str>,
) -> Result<(), String> {
    let settings_path = profile_dir.join("settings.json");
    let mut root = fs::read_to_string(&settings_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|val| val.as_object().cloned())
        .unwrap_or_default();

    if let Some(project) = gcp_project.map(str::trim).filter(|s| !s.is_empty()) {
        root.insert("gcpProject".into(), Value::String(project.to_string()));
    }
    if let Some(location) = gcp_location.map(str::trim).filter(|s| !s.is_empty()) {
        root.insert("gcpLocation".into(), Value::String(location.to_string()));
    }

    write_json_atomic(&settings_path, &Value::Object(root))
}

/// Persists observed ACP session mode IDs keyed by `auth_method` in `<profile_dir>/runtime-modes.json`.
pub fn save_runtime_modes(
    profile_dir: &Path,
    auth_method: AntigravityAuthMethod,
    mode_ids: &[String],
) -> Result<(), String> {
    if mode_ids.is_empty() {
        return Ok(());
    }
    let path = profile_dir.join("runtime-modes.json");
    let mut root = fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|val| val.as_object().cloned())
        .unwrap_or_default();

    let mut deduped = Vec::new();
    for mode in mode_ids {
        let trimmed = mode.trim();
        if !trimmed.is_empty() && !deduped.iter().any(|existing: &String| existing == trimmed) {
            deduped.push(trimmed.to_string());
        }
    }
    root.insert(
        auth_method_key(auth_method).to_string(),
        Value::Array(deduped.into_iter().map(Value::String).collect()),
    );
    write_json_atomic(&path, &Value::Object(root))
}

/// Loads remembered ACP session mode IDs for `auth_method` from `<profile_dir>/runtime-modes.json`.
pub fn load_runtime_modes(profile_dir: &Path, auth_method: AntigravityAuthMethod) -> Vec<String> {
    let path = profile_dir.join("runtime-modes.json");
    let Ok(raw) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let Ok(Value::Object(root)) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    root.get(auth_method_key(auth_method))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// Persists a probed Antigravity catalog (including per-model effort levels) to `<profile_dir>/model-catalog-cache.json`.
pub fn save_model_catalog_cache(
    profile_dir: &Path,
    auth_method: AntigravityAuthMethod,
    catalog: &ProviderCatalog,
) -> Result<(), String> {
    let path = profile_dir.join("model-catalog-cache.json");
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let payload = json!({
        "authMethod": auth_method_key(auth_method),
        "fetchedAtMs": now_ms,
        "catalog": catalog,
    });
    write_json_atomic(&path, &payload)
}

/// Loads a cached Antigravity model catalog when it matches `auth_method`.
pub fn load_model_catalog_cache(
    profile_dir: &Path,
    auth_method: AntigravityAuthMethod,
) -> Option<ProviderCatalog> {
    let path = profile_dir.join("model-catalog-cache.json");
    let raw = fs::read_to_string(&path).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    if value.get("authMethod").and_then(Value::as_str) != Some(auth_method_key(auth_method)) {
        return None;
    }
    serde_json::from_value::<ProviderCatalog>(value.get("catalog")?.clone()).ok()
}

/// Removes the persisted Antigravity model catalog cache inside `profile_dir`.
pub fn invalidate_model_catalog_cache(profile_dir: &Path) {
    let _ = fs::remove_file(profile_dir.join("model-catalog-cache.json"));
}

/// Deletes known OAuth credential files inside `profile_dir` during logout and returns count removed.
pub fn clear_oauth_credentials(profile_dir: &Path) -> usize {
    let mut removed = 0usize;
    for filename in ANTIGRAVITY_OAUTH_CREDENTIAL_FILES {
        let candidate = profile_dir.join(filename);
        if candidate.is_file() && fs::remove_file(&candidate).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Appends user-configured `custom_models` onto discovered catalog models without duplicates.
pub fn merge_custom_models(models: &mut Vec<ModelInfo>, custom: &[String]) {
    for raw in custom {
        let id = raw.trim();
        if id.is_empty()
            || models
                .iter()
                .any(|existing| existing.id.eq_ignore_ascii_case(id))
        {
            continue;
        }
        models.push(ModelInfo {
            id: id.to_string(),
            display_name: id.to_string(),
            description: None,
            supports_vision: true,
            effort_levels: Vec::new(),
            default_effort: None,
        });
    }
}

/// Atomically writes a JSON value to `path` via a sibling temporary file and replace.
pub(crate) fn write_json_atomic(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("无法创建缓存目录：{err}"))?;
    }
    let tmp = path.with_extension(format!("tmp-{}", Uuid::new_v4().simple()));
    let bytes = serde_json::to_vec_pretty(value).map_err(|err| err.to_string())?;
    fs::write(&tmp, bytes).map_err(|err| format!("无法写入缓存文件：{err}"))?;
    #[cfg(windows)]
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path).map_err(|err| {
        let _ = fs::remove_file(&tmp);
        format!("无法替换缓存文件：{err}")
    })
}

/// Compares two paths canonically when possible.
fn paths_equal(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => a == b,
    }
}

/// Computes the standard FIPS 180-4 SHA-256 hex digest (64 lowercase hex characters) with zero external crates.
pub fn sha256_hex(input: &str) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bytes = input.as_bytes();
    let bit_len = (bytes.len() as u64) * 8;
    let mut padded = bytes.to_vec();
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        let deltas = [a, b, c, d, e, f, g, hh];
        for (slot, delta) in h.iter_mut().zip(deltas) {
            *slot = slot.wrapping_add(delta);
        }
    }

    let mut hex = String::with_capacity(64);
    for word in h {
        hex.push_str(&format!("{word:08x}"));
    }
    hex
}

#[allow(dead_code)]
fn _keep_map_import(_: Map<String, Value>) {}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies SHA-256 matches official NIST test vectors for empty string and `"abc"`.
    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(
            sha256_hex(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    /// Verifies `RunTempGuard` cleans up on drop and `sweep_stale_run_temp_dirs` removes orphaned dirs
    /// without touching active concurrent runs.
    #[test]
    fn run_temp_guard_cleans_up_and_sweeper_preserves_active_runs() {
        let dir = tempfile::tempdir().unwrap();
        let active_guard = RunTempGuard::create(Some(dir.path()), "agy-1").unwrap();
        let active_path = active_guard.path().to_path_buf();
        assert!(active_path.is_dir());

        let stale_path = active_path.parent().unwrap().join("run-stale001");
        fs::create_dir_all(&stale_path).unwrap();
        fs::write(stale_path.join("leftover.tmp"), b"123").unwrap();

        let swept = sweep_stale_run_temp_dirs(dir.path());
        assert_eq!(swept, 1);
        assert!(!stale_path.exists(), "stale run dir must be swept");
        assert!(active_path.is_dir(), "active run dir must be preserved");

        drop(active_guard);
        assert!(!active_path.exists(), "dropped run temp dir must be deleted");
    }

    /// Verifies user skills linking exposes `~/.gemini/skills` files inside an isolated profile dir.
    #[test]
    fn links_user_skills_into_isolated_profile() {
        let dir = tempfile::tempdir().unwrap();
        let user_skills = dir.path().join("user-gemini-skills");
        let profile = dir.path().join("profile");
        fs::create_dir_all(&user_skills).unwrap();
        fs::create_dir_all(&profile).unwrap();
        fs::write(user_skills.join("tdd.md"), "# TDD Skill").unwrap();

        link_user_skills_into_profile(&user_skills, &profile).unwrap();
        assert_eq!(
            fs::read_to_string(profile.join("skills").join("tdd.md")).unwrap(),
            "# TDD Skill"
        );
    }
}
