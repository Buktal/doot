use std::{
    net::{Ipv4Addr, TcpListener},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use reqwest::{Client, Method, Response, StatusCode, Url};
use serde_json::Value;
use tokio::time::{Instant, sleep};
use uuid::Uuid;

use doot_adapter_support::process::{self, ManagedChild};
use doot_provider_api::ProviderSettings;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Generation {
    V1,
    V2,
}

impl Generation {
    pub fn from_version(version: &str) -> Result<Self, String> {
        match version.split_whitespace().find_map(|word| {
            let (major, rest) = word.trim_start_matches('v').split_once('.')?;
            if rest.is_empty() {
                return None;
            }
            major.parse::<u64>().ok()
        }) {
            Some(1) => Ok(Self::V1),
            Some(2) => Ok(Self::V2),
            _ => Err(format!("OpenCode 版本不受支持：{version}")),
        }
    }

    pub fn session_route(self) -> Vec<&'static str> {
        match self {
            Self::V1 => vec!["session"],
            Self::V2 => vec!["api", "session"],
        }
    }
}

#[derive(Clone)]
pub(super) struct Endpoint {
    client: Client,
    url: Url,
    password: Option<String>,
    pub directory: Option<String>,
}

impl Endpoint {
    pub fn external(url: &str) -> Result<Self, String> {
        let url = Url::parse(url).map_err(|_| "OpenCode 服务 URL 无效")?;
        if !matches!(url.scheme(), "http" | "https")
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("请填写独立的 HTTP 或 HTTPS 服务地址".into());
        }
        Self::new(url, None)
    }

    fn new(url: Url, password: Option<String>) -> Result<Self, String> {
        let mut builder = Client::builder()
            .connect_timeout(Duration::from_secs(3))
            .redirect(reqwest::redirect::Policy::none());
        if password.is_some() {
            builder = builder.no_proxy();
        }
        let client = builder.build().map_err(|error| error.to_string())?;
        Ok(Self {
            client,
            url,
            password,
            directory: None,
        })
    }

    fn request(&self, method: Method, parts: &[&str]) -> reqwest::RequestBuilder {
        let mut url = self.url.clone();
        url.path_segments_mut()
            .expect("HTTP URL")
            .pop_if_empty()
            .extend(parts);
        if let Some(directory) = self.directory.as_ref() {
            url.query_pairs_mut().append_pair("directory", directory);
        }
        let mut request = self.client.request(method, url);
        if let Some(password) = self.password.as_ref() {
            request = request.basic_auth("opencode", Some(password));
        }
        request
    }

    pub async fn call(
        &self,
        method: Method,
        parts: &[&str],
        body: Option<Value>,
    ) -> Result<Value, String> {
        let mut request = self.request(method, parts).timeout(Duration::from_secs(15));
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.map_err(|error| error.to_string())?;
        let response = checked(response)?;
        if response.status() == StatusCode::NO_CONTENT {
            return Ok(Value::Null);
        }
        let bytes = response.bytes().await.map_err(|error| error.to_string())?;
        if bytes.is_empty() {
            return Ok(Value::Null);
        }
        let value: Value = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
        Ok(value.get("data").cloned().unwrap_or(value))
    }

    pub async fn version(
        &self,
        expected: Option<Generation>,
    ) -> Result<(Generation, String), String> {
        if expected != Some(Generation::V2) {
            let response = self
                .request(Method::GET, &["global", "health"])
                .timeout(Duration::from_secs(4))
                .send()
                .await
                .map_err(|error| error.to_string())?;
            if expected.is_some() || response.status() == StatusCode::UNAUTHORIZED {
                return parse_version(checked(response)?).await;
            }
            if response.status().is_success()
                && let Ok(version) = parse_version(response).await
            {
                return Ok(version);
            }
        }
        let response = self
            .request(Method::GET, &["api", "info"])
            .timeout(Duration::from_secs(4))
            .send()
            .await
            .map_err(|error| error.to_string())?;
        parse_version(checked(response)?).await
    }

    pub async fn events(&self, generation: Generation) -> Result<Sse, String> {
        let parts = match generation {
            Generation::V1 => &["event"][..],
            Generation::V2 => &["api", "event"][..],
        };
        let response = tokio::time::timeout(
            Duration::from_secs(15),
            self.request(Method::GET, parts)
                .header("accept", "text/event-stream")
                .send(),
        )
        .await
        .map_err(|_| "OpenCode 事件订阅超时")?
        .map_err(|error| error.to_string())?;
        let response = checked(response)?;
        if !response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.starts_with("text/event-stream"))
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

fn checked(response: Response) -> Result<Response, String> {
    if !response.status().is_success() {
        return Err(format!("OpenCode 返回 HTTP {}", response.status().as_u16()));
    }
    Ok(response)
}

async fn parse_version(response: Response) -> Result<(Generation, String), String> {
    let value: Value = response.json().await.map_err(|error| error.to_string())?;
    let version = value["version"]
        .as_str()
        .or_else(|| value["data"]["version"].as_str())
        .ok_or("OpenCode 未返回服务版本")?;
    Ok((Generation::from_version(version)?, version.into()))
}

pub(super) fn locate(settings: &ProviderSettings) -> Result<PathBuf, String> {
    process::resolve_executable("opencode", settings.executable_path.as_deref(), |path| {
        process::npm_entry(
            path,
            &[
                "@opencode/cli/bin/opencode.exe",
                "opencode-ai/bin/opencode.exe",
            ],
        )
    })
}

pub(super) async fn launch(
    executable: &Path,
    workspace: &Path,
) -> Result<(Endpoint, ManagedChild, Generation), String> {
    let version = process::read_version(process::cli_command(executable)?, "OpenCode").await?;
    let generation = Generation::from_version(&version)?;
    let listener =
        TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(|error| error.to_string())?;
    let port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    let password = Uuid::new_v4().to_string();
    let url = Url::parse(&format!("http://127.0.0.1:{port}")).map_err(|error| error.to_string())?;
    let api = Endpoint::new(url, Some(password.clone()))?;
    let mut command = process::cli_command(executable)?;
    command
        .args(["serve", "--hostname=127.0.0.1"])
        .arg(format!("--port={port}"))
        .env("OPENCODE_SERVER_USERNAME", "opencode")
        .env("OPENCODE_SERVER_PASSWORD", password)
        .env("OPENCODE_DISABLE_AUTOUPDATE", "1")
        .current_dir(workspace)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    drop(listener);
    let mut child =
        ManagedChild::spawn(command).map_err(|error| format!("无法启动 OpenCode：{error}"))?;
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
            return Err(format!("OpenCode 服务启动失败（{status}）"));
        }
        if let Ok((running, _)) = api.version(Some(generation)).await {
            if running != generation {
                return Err("OpenCode 服务版本和 CLI 版本不一致".into());
            }
            return Ok((api, child, generation));
        }
        if Instant::now() >= deadline {
            return Err("OpenCode 服务启动超时".into());
        }
        sleep(Duration::from_millis(125)).await;
    }
}

pub(super) struct Sse {
    response: Response,
    buffer: Vec<u8>,
    data: Vec<u8>,
}

impl Sse {
    pub async fn next(&mut self) -> Result<Option<Value>, String> {
        const MAX_EVENT_BYTES: usize = 4 * 1024 * 1024;
        loop {
            while let Some(end) = self.buffer.iter().position(|byte| *byte == b'\n') {
                let line: Vec<_> = self.buffer.drain(..=end).collect();
                let line = line[..end].strip_suffix(b"\r").unwrap_or(&line[..end]);
                if line.is_empty() && !self.data.is_empty() {
                    let data = std::mem::take(&mut self.data);
                    return serde_json::from_slice(&data)
                        .map(Some)
                        .map_err(|error| error.to_string());
                }
                if let Some(value) = line.strip_prefix(b"data:") {
                    self.data.extend(value.strip_prefix(b" ").unwrap_or(value));
                    self.data.push(b'\n');
                    if self.data.len() > MAX_EVENT_BYTES {
                        return Err("OpenCode 事件超过大小限制".into());
                    }
                }
            }
            if self.buffer.len() > MAX_EVENT_BYTES {
                return Err("OpenCode 事件超过大小限制".into());
            }
            let Some(chunk) = self
                .response
                .chunk()
                .await
                .map_err(|error| error.to_string())?
            else {
                return Ok(None);
            };
            self.buffer.extend(chunk);
        }
    }
}
