//! OpenCode 2.x HTTP/SSE transport, UTF-8 Basic authentication, 1.x rejection diagnostics,
//! and shared local server process pool keyed by `(instance_id, executable, env_fingerprint)`.

use std::{
    collections::HashMap,
    net::{Ipv4Addr, TcpListener},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Weak},
    time::Duration,
};

use reqwest::{Client, Method, Response, StatusCode, Url};
use serde_json::Value;
use tokio::{
    io::AsyncReadExt,
    sync::Mutex,
    time::{Instant, sleep},
};
use uuid::Uuid;

use pamu_adapter_support::process::{self, ManagedChild};
use pamu_provider_api::{
    ProviderDiagnosticItem, ProviderDiagnosticSeverity, ProviderDriverConfig, ProviderSettings,
    ProviderUnavailableKind, util::encode_base64,
};

/// Diagnostic code emitted whenever a local CLI or remote server reports OpenCode 1.x.
pub(crate) const LEGACY_V1_DIAGNOSTIC_CODE: &str = "opencode_v1_unsupported";

/// Bounded maximum size in bytes for a single SSE event payload (4 MiB).
const MAX_SSE_EVENT_BYTES: usize = 4 * 1024 * 1024;

/// Maximum stderr bytes retained from a failing local server startup for diagnostics.
const MAX_STDERR_SNIPPET_BYTES: usize = 4096;

/// Startup readiness deadline for a locally spawned `opencode serve` process.
const LOCAL_STARTUP_TIMEOUT: Duration = Duration::from_secs(15);

/// Pool of shared local OpenCode 2.x servers keyed by instance identity, binary, and env fingerprint.
pub(crate) type LocalServers = Mutex<HashMap<ServerKey, Weak<LocalServer>>>;

/// Composite pool key isolating local OpenCode 2.x servers by instance, binary, and custom env.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct ServerKey {
    instance_id: String,
    executable: PathBuf,
    env_fingerprint: String,
}

/// Owned local OpenCode 2.x server process shared across concurrent threads of the same instance.
pub(crate) struct LocalServer {
    pub(crate) endpoint: Endpoint,
    child: Mutex<ManagedChild>,
}

/// Structured probe failure distinguishing OpenCode 1.x rejection from generic transport or auth errors.
#[derive(Clone, Debug)]
pub(crate) struct ProbeError {
    pub(crate) kind: ProviderUnavailableKind,
    pub(crate) message: String,
    pub(crate) diagnostics: Option<Vec<ProviderDiagnosticItem>>,
}

impl ProbeError {
    /// Builds a generic controlled probe error without extra structured diagnostics.
    pub(crate) fn message(text: impl Into<String>) -> Self {
        Self {
            kind: ProviderUnavailableKind::Other,
            message: text.into(),
            diagnostics: None,
        }
    }

    /// Builds a probe error preserving the structured unavailability kind of a typed CLI failure.
    pub(crate) fn from_cli_error(error: process::CliProbeError) -> Self {
        Self {
            kind: error.kind,
            message: error.message,
            diagnostics: None,
        }
    }

    /// Builds a deterministic OpenCode 1.x upgrade error with a structured diagnostic item.
    pub(crate) fn legacy_v1(detected_version: &str, is_remote: bool) -> Self {
        let target = if is_remote {
            "远端 OpenCode 服务"
        } else {
            "本机 OpenCode CLI"
        };
        let message = format!(
            "检测到 {target} 为不受支持的 OpenCode 1.x（{detected_version}），请升级至 OpenCode 2.x（可运行 `opencode upgrade` 或在 Pamu 设置中一键升级）"
        );
        let detail = if is_remote {
            format!(
                "远端服务版本 {detected_version} 属于 1.x 协议代际，Pamu 仅支持 OpenCode 2.x 原生 HTTP/SSE 协议。"
            )
        } else {
            format!(
                "当前可执行文件版本 {detected_version} 属于 1.x 协议代际，Pamu 仅支持 OpenCode 2.x。"
            )
        };
        Self {
            kind: ProviderUnavailableKind::Other,
            message: message.clone(),
            diagnostics: Some(vec![ProviderDiagnosticItem {
                code: LEGACY_V1_DIAGNOSTIC_CODE.into(),
                severity: ProviderDiagnosticSeverity::Error,
                summary: message,
                detail: Some(detail),
            }]),
        }
    }
}

/// Result of calling an OpenCode 2.x JSON API endpoint, carrying status code on non-2xx responses.
#[derive(Debug)]
pub(crate) struct HttpError {
    pub(crate) status: Option<u16>,
    pub(crate) message: String,
}

impl HttpError {
    /// Converts this transport or status error into a plain user-facing message.
    pub(crate) fn into_message(self) -> String {
        self.message
    }
}

/// Authenticated OpenCode 2.x HTTP and SSE client handle.
#[derive(Clone)]
pub(crate) struct Endpoint {
    client: Client,
    url: Url,
    authorization: Option<String>,
    pub(crate) is_external: bool,
}

impl Endpoint {
    /// Constructs an external OpenCode 2.x endpoint from a validated URL and optional password.
    pub(crate) fn external(url: &str, password: Option<&str>) -> Result<Self, String> {
        let url = parse_server_url(url)?;
        Self::new(url, password, true)
    }

    /// Constructs a local or external OpenCode 2.x endpoint with UTF-8 Basic auth when configured.
    fn new(url: Url, password: Option<&str>, is_external: bool) -> Result<Self, String> {
        let mut builder = Client::builder()
            .connect_timeout(Duration::from_secs(3))
            .redirect(reqwest::redirect::Policy::none());
        if !is_external || is_loopback_url(&url) {
            builder = builder.no_proxy();
        }
        let client = builder.build().map_err(|error| error.to_string())?;
        let authorization = password
            .filter(|value| !value.is_empty())
            .map(utf8_basic_auth);
        Ok(Self {
            client,
            url,
            authorization,
            is_external,
        })
    }

    /// Builds an authenticated HTTP request for the given path segments and optional query pairs.
    fn request(
        &self,
        method: Method,
        parts: &[&str],
        query: &[(&str, &str)],
    ) -> reqwest::RequestBuilder {
        let mut url = self.url.clone();
        url.path_segments_mut()
            .expect("HTTP URL")
            .pop_if_empty()
            .extend(parts);
        if !query.is_empty() {
            let mut pairs = url.query_pairs_mut();
            for (key, value) in query {
                pairs.append_pair(key, value);
            }
        }
        let mut request = self.client.request(method, url);
        if let Some(auth) = self.authorization.as_deref() {
            request = request.header("authorization", auth);
        }
        request
    }

    /// Executes an OpenCode 2.x JSON API call and unwraps an optional top-level `data` envelope.
    pub(crate) async fn call(
        &self,
        method: Method,
        parts: &[&str],
        body: Option<Value>,
    ) -> Result<Value, String> {
        self.call_raw(method, parts, &[], body, Duration::from_secs(15))
            .await
            .map(unwrap_data_envelope)
            .map_err(HttpError::into_message)
    }

    /// Executes an OpenCode 2.x JSON API call with query parameters and preserves HTTP status codes.
    pub(crate) async fn call_raw(
        &self,
        method: Method,
        parts: &[&str],
        query: &[(&str, &str)],
        body: Option<Value>,
        budget: Duration,
    ) -> Result<Value, HttpError> {
        let mut request = self.request(method, parts, query).timeout(budget);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.map_err(|error| HttpError {
            status: None,
            message: describe_transport_error(&error),
        })?;
        let status = response.status();
        if status == StatusCode::UNAUTHORIZED {
            return Err(HttpError {
                status: Some(401),
                message: "OpenCode 服务拒绝了认证密码，请检查服务密码配置".into(),
            });
        }
        if !status.is_success() {
            let body_text = response.text().await.unwrap_or_default();
            let detail = extract_error_body_message(&body_text);
            let message = match detail {
                Some(text) => format!("OpenCode 返回 HTTP {}：{text}", status.as_u16()),
                None => format!("OpenCode 返回 HTTP {}", status.as_u16()),
            };
            return Err(HttpError {
                status: Some(status.as_u16()),
                message,
            });
        }
        if status == StatusCode::NO_CONTENT {
            return Ok(Value::Null);
        }
        let bytes = response.bytes().await.map_err(|error| HttpError {
            status: None,
            message: describe_transport_error(&error),
        })?;
        if bytes.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&bytes).map_err(|_| HttpError {
            status: Some(status.as_u16()),
            message: "OpenCode 返回了无法解析的 JSON 响应".into(),
        })
    }

    /// Verifies that the target server is OpenCode 2.x via `GET /api/info`, and checks `/global/health`
    /// solely to produce a clear upgrade-to-2.x diagnostic when a legacy 1.x server answers.
    pub(crate) async fn probe_v2_version(&self) -> Result<String, ProbeError> {
        let response = self
            .request(Method::GET, &["api", "info"], &[])
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|error| ProbeError::message(describe_transport_error(&error)))?;

        let status = response.status();
        if status == StatusCode::UNAUTHORIZED {
            return Err(ProbeError::message(
                "OpenCode 服务拒绝了认证密码，请检查服务密码配置",
            ));
        }

        if status.is_success() && is_json_content_type(&response) {
            if let Ok(value) = response.json::<Value>().await
                && let Some(version) = extract_version_field(&value)
            {
                return validate_v2_semver(version, self.is_external);
            }
        } else if status.is_server_error() {
            return Err(ProbeError::message(format!(
                "OpenCode 服务返回 HTTP {}",
                status.as_u16()
            )));
        }

        // Only when `/api/info` did not answer with OpenCode 2.x JSON, check the 1.x signature
        // so users running an outdated 1.x server receive an explicit upgrade-to-2.x diagnostic.
        if let Some(legacy_version) = self.detect_legacy_v1_server().await {
            return Err(ProbeError::legacy_v1(&legacy_version, self.is_external));
        }

        if !status.is_success() {
            return Err(ProbeError::message(format!(
                "OpenCode 服务返回 HTTP {}",
                status.as_u16()
            )));
        }
        Err(ProbeError::message(
            "目标服务不是受支持的 OpenCode 2.x 服务",
        ))
    }

    /// Probes the legacy `/global/health` signature strictly to detect and reject OpenCode 1.x servers.
    async fn detect_legacy_v1_server(&self) -> Option<String> {
        let response = self
            .request(Method::GET, &["global", "health"], &[])
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .ok()?;
        if !response.status().is_success() || !is_json_content_type(&response) {
            return None;
        }
        let value = response.json::<Value>().await.ok()?;
        let version = extract_version_field(&value)?;
        let major = parse_semver_major(version)?;
        (major < 2).then(|| version.to_string())
    }

    /// Opens the OpenCode 2.x SSE event stream at `GET /api/event`.
    pub(crate) async fn events(&self) -> Result<Sse, String> {
        let response = tokio::time::timeout(
            Duration::from_secs(15),
            self.request(Method::GET, &["api", "event"], &[])
                .header("accept", "text/event-stream")
                .send(),
        )
        .await
        .map_err(|_| "OpenCode 事件订阅超时".to_string())?
        .map_err(|error| describe_transport_error(&error))?;

        let status = response.status();
        if status == StatusCode::UNAUTHORIZED {
            return Err("OpenCode 服务拒绝了认证密码，请检查服务密码配置".into());
        }
        if !status.is_success() {
            return Err(format!("OpenCode 返回 HTTP {}", status.as_u16()));
        }
        if !response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.to_ascii_lowercase().starts_with("text/event-stream"))
        {
            return Err("OpenCode 未返回事件流".into());
        }
        Ok(Sse {
            response,
            buffer: Vec::new(),
            data: Vec::new(),
        })
    }
}

/// Validates and normalizes an external OpenCode server URL (credential-, query-, and fragment-free HTTP/HTTPS).
pub(crate) fn parse_server_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw.trim()).map_err(|_| "服务地址格式无效".to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.host_str().is_none()
    {
        return Err("服务地址仅支持不含凭据与参数的 HTTP/HTTPS 地址".into());
    }
    Ok(url)
}

/// Extracts the effective OpenCode external server URL from typed `driver_config` or top-level settings.
pub(crate) fn effective_server_url(settings: &ProviderSettings) -> Option<&str> {
    let from_driver = match settings.driver_config.as_ref() {
        Some(ProviderDriverConfig::OpenCode(cfg)) => cfg.server_url.as_deref(),
        _ => None,
    };
    from_driver
        .or(settings.server_url.as_deref())
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// Extracts the effective OpenCode binary path override from typed `driver_config` or top-level settings.
pub(crate) fn effective_binary_path(settings: &ProviderSettings) -> Option<PathBuf> {
    let from_driver = match settings.driver_config.as_ref() {
        Some(ProviderDriverConfig::OpenCode(cfg)) => cfg
            .binary_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from),
        _ => None,
    };
    from_driver.or_else(|| settings.executable_path.clone())
}

/// Resolves the OpenCode CLI executable from instance overrides, `PATH`, or standard install locations.
pub(crate) fn locate(settings: &ProviderSettings) -> Result<PathBuf, process::CliProbeError> {
    let configured = effective_binary_path(settings);
    let mut fallbacks = Vec::new();
    if let Some(dir) = opencode_native_bin_dir() {
        fallbacks.push(dir);
    }
    if let Some(dir) = process::local_bin_dir() {
        fallbacks.push(dir);
    }
    process::resolve_executable_with_fallbacks(
        "opencode",
        configured.as_deref(),
        &fallbacks,
        |path| {
            process::npm_entry(
                path,
                &[
                    "@opencode/cli/bin/opencode.exe",
                    "@opencode/cli/bin/opencode",
                    "opencode-ai/bin/opencode.exe",
                ],
            )
        },
    )
}

/// Probes the local OpenCode CLI binary version with custom instance environment variables applied.
pub(crate) async fn probe_local_cli(
    settings: &ProviderSettings,
) -> Result<(PathBuf, String), ProbeError> {
    let path = locate(settings).map_err(ProbeError::from_cli_error)?;
    let mut command = process::cli_command(&path).map_err(ProbeError::message)?;
    apply_instance_env(&mut command, &settings.runtime.environment);
    let version = process::read_version(command, "OpenCode")
        .await
        .map_err(ProbeError::from_cli_error)?;
    let validated = validate_v2_semver(&version, false)?;
    Ok((path, validated))
}

/// Acquires a shared local OpenCode 2.x server for `settings`, spawning on demand when absent or exited.
pub(crate) async fn acquire_local_server(
    servers: &LocalServers,
    settings: &ProviderSettings,
    workspace: &Path,
) -> Result<Arc<LocalServer>, ProbeError> {
    let path = locate(settings).map_err(ProbeError::message)?;
    let key = ServerKey {
        instance_id: settings.effective_instance_id().to_string(),
        executable: path.clone(),
        env_fingerprint: compute_env_fingerprint(&settings.runtime.environment),
    };

    // Hold the pool lock across lookup and cold startup so concurrent threads share one process.
    let mut guard = servers.lock().await;
    if let Some(existing) = guard.get(&key).and_then(Weak::upgrade)
        && existing.child.lock().await.try_wait().ok() == Some(None)
    {
        return Ok(existing);
    }

    let (endpoint, child) = launch_local_v2_server(&path, workspace, settings).await?;
    let server = Arc::new(LocalServer {
        endpoint,
        child: Mutex::new(child),
    });
    guard.insert(key, Arc::downgrade(&server));
    Ok(server)
}

/// Spawns a local OpenCode 2.x server with generated `OPENCODE_PASSWORD` and verifies `GET /api/info`.
async fn launch_local_v2_server(
    executable: &Path,
    workspace: &Path,
    settings: &ProviderSettings,
) -> Result<(Endpoint, ManagedChild), ProbeError> {
    let mut version_cmd = process::cli_command(executable).map_err(ProbeError::message)?;
    apply_instance_env(&mut version_cmd, &settings.runtime.environment);
    let cli_version = process::read_version(version_cmd, "OpenCode")
        .await
        .map_err(ProbeError::message)?;
    validate_v2_semver(&cli_version, false)?;

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .map_err(|e| ProbeError::message(e.to_string()))?;
    let port = listener
        .local_addr()
        .map_err(|e| ProbeError::message(e.to_string()))?
        .port();
    let password = generate_local_password();
    let url = Url::parse(&format!("http://127.0.0.1:{port}"))
        .map_err(|e| ProbeError::message(e.to_string()))?;
    let api = Endpoint::new(url, Some(&password), false).map_err(ProbeError::message)?;

    let mut command = process::cli_command(executable).map_err(ProbeError::message)?;
    // Strip inherited 1.x password variables so only the managed 2.x `OPENCODE_PASSWORD` takes effect.
    command
        .env_remove("OPENCODE_SERVER_PASSWORD")
        .env_remove("OPENCODE_SERVER_USERNAME");
    apply_instance_env(&mut command, &settings.runtime.environment);
    command
        .args(["serve", "--hostname=127.0.0.1"])
        .arg(format!("--port={port}"))
        .env("OPENCODE_PASSWORD", &password)
        .env("OPENCODE_DISABLE_AUTOUPDATE", "1")
        .current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    drop(listener);
    let mut child = ManagedChild::spawn(command)
        .map_err(|error| ProbeError::message(format!("无法启动 OpenCode：{error}")))?;

    let stderr_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    if let Some(mut stderr) = child.take_stderr() {
        let capture = Arc::clone(&stderr_buf);
        tokio::spawn(async move {
            let mut chunk = [0u8; 1024];
            loop {
                match stderr.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let mut buf = capture.lock().await;
                        let remaining = MAX_STDERR_SNIPPET_BYTES.saturating_sub(buf.len());
                        if remaining > 0 {
                            buf.extend_from_slice(&chunk[..n.min(remaining)]);
                        }
                    }
                }
            }
        });
    }

    let deadline = Instant::now() + LOCAL_STARTUP_TIMEOUT;
    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|error| ProbeError::message(error.to_string()))?
        {
            let snippet =
                format_stderr_snippet(&stderr_buf, &password, &settings.runtime.secret_values)
                    .await;
            let detail = match snippet {
                Some(text) => format!("OpenCode 服务启动失败（{status}）：{text}"),
                None => format!("OpenCode 服务启动失败（{status}）"),
            };
            return Err(ProbeError::message(detail));
        }
        match api.probe_v2_version().await {
            Ok(_) => return Ok((api, child)),
            Err(error)
                if error.diagnostics.as_ref().is_some_and(|items| {
                    items
                        .iter()
                        .any(|item| item.code == LEGACY_V1_DIAGNOSTIC_CODE)
                }) =>
            {
                return Err(error);
            }
            Err(_) => {}
        }
        if Instant::now() >= deadline {
            let snippet =
                format_stderr_snippet(&stderr_buf, &password, &settings.runtime.secret_values)
                    .await;
            let detail = match snippet {
                Some(text) => format!("OpenCode 服务启动超时：{text}"),
                None => "OpenCode 服务启动超时".into(),
            };
            return Err(ProbeError::message(detail));
        }
        sleep(Duration::from_millis(100)).await;
    }
}

/// Validates that a version string parses as semver with major >= 2; rejects 1.x with upgrade guidance.
pub(crate) fn validate_v2_semver(version: &str, is_remote: bool) -> Result<String, ProbeError> {
    let trimmed = version.trim();
    match parse_semver_major(trimmed) {
        Some(major) if major >= 2 => Ok(trimmed.to_string()),
        Some(_) => Err(ProbeError::legacy_v1(trimmed, is_remote)),
        None => Err(ProbeError::message(format!(
            "无法识别 OpenCode 版本：{trimmed}"
        ))),
    }
}

/// Parses the major semver number from a CLI or API version string (e.g. `2.2.5`, `v1.18.32`).
fn parse_semver_major(version: &str) -> Option<u64> {
    version.split_whitespace().find_map(|word| {
        let cleaned = word.trim_start_matches('v').trim_start_matches('V');
        let (major, rest) = cleaned.split_once('.')?;
        if rest.is_empty() || !rest.as_bytes()[0].is_ascii_digit() {
            return None;
        }
        major.parse::<u64>().ok()
    })
}

/// Encodes `opencode:<password>` as UTF-8 HTTP Basic Authorization header value.
fn utf8_basic_auth(password: &str) -> String {
    format!(
        "Basic {}",
        encode_base64(format!("opencode:{password}").as_bytes())
    )
}

/// Generates a random 32-byte lowercase hex password for a locally managed OpenCode 2.x server.
fn generate_local_password() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

/// Applies custom instance environment entries while refusing to reintroduce legacy password vars.
fn apply_instance_env(command: &mut tokio::process::Command, entries: &[(String, String)]) {
    for (name, value) in entries {
        if name.eq_ignore_ascii_case("OPENCODE_SERVER_PASSWORD")
            || name.eq_ignore_ascii_case("OPENCODE_SERVER_USERNAME")
            || name.eq_ignore_ascii_case("OPENCODE_PASSWORD")
        {
            continue;
        }
        command.env(name, value);
    }
}

/// Computes a deterministic non-secret FNV-1a hex fingerprint for custom environment variables.
fn compute_env_fingerprint(entries: &[(String, String)]) -> String {
    let mut sorted: Vec<(&str, &str)> = entries
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    sorted.sort_unstable();
    let mut hash: u64 = 0xcbf29ce484222325;
    for (k, v) in sorted {
        for byte in k
            .as_bytes()
            .iter()
            .chain([&0u8])
            .chain(v.as_bytes())
            .chain([&0xffu8])
        {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
    }
    format!("{hash:016x}")
}

/// Reads and redacts the bounded startup stderr snippet for failed local server launches.
async fn format_stderr_snippet(
    buffer: &Arc<Mutex<Vec<u8>>>,
    generated_password: &str,
    known_secrets: &[String],
) -> Option<String> {
    let raw = buffer.lock().await;
    if raw.is_empty() {
        return None;
    }
    let mut text = String::from_utf8_lossy(&raw).trim().to_string();
    if text.is_empty() {
        return None;
    }
    if !generated_password.is_empty() {
        text = text.replace(generated_password, "[REDACTED]");
    }
    for secret in known_secrets {
        if !secret.is_empty() {
            text = text.replace(secret, "[REDACTED]");
        }
    }
    let single_line: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if single_line.chars().count() > 240 {
        let head: String = single_line.chars().take(240).collect();
        Some(format!("{head}..."))
    } else {
        Some(single_line)
    }
}

/// Returns `$HOME/.opencode/bin` or `%USERPROFILE%\.opencode\bin` where OpenCode's native installer places binaries.
fn opencode_native_bin_dir() -> Option<PathBuf> {
    let home = if cfg!(windows) {
        std::env::var_os("USERPROFILE")
    } else {
        std::env::var_os("HOME")
    }?;
    let path = PathBuf::from(home).join(".opencode").join("bin");
    path.is_absolute().then_some(path)
}

/// Checks whether a `Url` targets a loopback host so local requests bypass external proxies.
fn is_loopback_url(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        || url.host_str().is_some_and(|host| host.starts_with("127."))
}

/// Checks whether an HTTP response declares a JSON `Content-Type` header.
fn is_json_content_type(response: &Response) -> bool {
    response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .split(';')
                .next()
                .map(str::trim)
                .is_some_and(|media| media.eq_ignore_ascii_case("application/json"))
        })
}

/// Extracts `version` from top-level or `data.version` JSON fields.
fn extract_version_field(value: &Value) -> Option<&str> {
    value["version"]
        .as_str()
        .or_else(|| value["data"]["version"].as_str())
        .map(str::trim)
        .filter(|text| !text.is_empty())
}

/// Unwraps `{ "data": ... }` when the response contains solely an envelope without peer fields like `id`.
fn unwrap_data_envelope(value: Value) -> Value {
    if value.get("id").is_none()
        && let Some(data) = value.get("data").cloned()
    {
        return data;
    }
    value
}

/// Extracts a concise error message from a non-2xx JSON body without reflecting raw HTML or secrets.
fn extract_error_body_message(body: &str) -> Option<String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        let msg = value["message"]
            .as_str()
            .or_else(|| value["error"]["message"].as_str())
            .or_else(|| value["error"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("<none>"));
        if let Some(msg) = msg {
            return Some(msg.to_string());
        }
    }
    None
}

/// Produces a URL- and credential-free transport failure message from a `reqwest::Error`.
fn describe_transport_error(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        return "连接 OpenCode 服务超时".into();
    }
    if error.is_connect() {
        return "无法连接到 OpenCode 服务".into();
    }
    "OpenCode 网络请求失败".into()
}

/// Incremental SSE frame decoder with a strict 4 MiB per-event memory bound.
pub(crate) struct Sse {
    response: Response,
    buffer: Vec<u8>,
    data: Vec<u8>,
}

impl Sse {
    /// Reads the next JSON-encoded SSE `data:` frame, or returns `Ok(None)` on clean EOF.
    pub(crate) async fn next(&mut self) -> Result<Option<Value>, String> {
        loop {
            while let Some(end) = self.buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<_> = self.buffer.drain(..=end).collect();
                let line = line[..end].strip_suffix(b"\r").unwrap_or(&line[..end]);
                if line.is_empty() && !self.data.is_empty() {
                    let data = std::mem::take(&mut self.data);
                    match serde_json::from_slice::<Value>(&data) {
                        Ok(value) => return Ok(Some(value)),
                        Err(_) => continue,
                    }
                }
                if let Some(value) = line.strip_prefix(b"data:") {
                    self.data.extend(value.strip_prefix(b" ").unwrap_or(value));
                    self.data.push(b'\n');
                    if self.data.len() > MAX_SSE_EVENT_BYTES {
                        return Err("OpenCode 事件超过大小限制".into());
                    }
                }
            }
            if self.buffer.len() > MAX_SSE_EVENT_BYTES {
                return Err("OpenCode 事件超过大小限制".into());
            }
            let Some(chunk) = self
                .response
                .chunk()
                .await
                .map_err(|error| describe_transport_error(&error))?
            else {
                return Ok(None);
            };
            self.buffer.extend(chunk);
        }
    }
}
