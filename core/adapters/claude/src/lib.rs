// Claude Code adapter: locates the system Node and the user-installed Claude CLI, spawns the
// SDK bridge under bridge/ on demand, and exchanges commands and events over stdio NDJSON;
// the bridge subproject keeps its own build entry and ships with the desktop package.
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use tokio::{
    sync::mpsc,
    time::{Instant, sleep_until},
};

use doot_adapter_support::process::{self, JsonProcess};
use doot_provider_api::{
    ProviderAdapter, ProviderCapabilities, ProviderCommand, ProviderDescription, ProviderEvent,
    ProviderFuture, ProviderSession, ProviderSettings, ProviderStatus, SessionContext,
};

pub struct ClaudeAdapter {
    bridge: PathBuf,
}

struct Paths {
    claude: PathBuf,
    node: PathBuf,
}

impl ClaudeAdapter {
    pub fn new(bridge: PathBuf) -> Self {
        Self { bridge }
    }
}

impl ProviderAdapter for ClaudeAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: "claude",
            name: "Claude Code",
            supports_server_url: false,
            capabilities: ProviderCapabilities {
                text_streaming: true,
                interrupt: true,
                approval: true,
                question: true,
                resume: true,
            },
        }
    }

    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        let bridge = self.bridge.clone();
        Box::pin(async move {
            match probe(&bridge, settings).await {
                Ok((version, executable_path)) => ProviderStatus::Available {
                    version,
                    executable_path: Some(executable_path),
                },
                Err(reason) => ProviderStatus::Unavailable { reason },
            }
        })
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let bridge = self.bridge.clone();
        Box::pin(async move {
            let paths = locate(&bridge, &context.settings).await?;
            let mut command = process::command(&paths.node);
            command
                .arg(bridge)
                .arg(paths.claude)
                .current_dir(context.workspace)
                .env("DISABLE_AUTOUPDATER", "1");
            if let Some(session) = context.native_session {
                command.arg(session);
            }
            let bridge = JsonProcess::spawn(command)?;
            let (commands, input) = mpsc::channel(64);
            let (output, events) = mpsc::channel(128);
            tokio::spawn(run_bridge(bridge, input, output));
            Ok(ProviderSession { commands, events })
        })
    }
}

async fn probe(bridge: &Path, settings: ProviderSettings) -> Result<(String, PathBuf), String> {
    let paths = locate(bridge, &settings).await?;
    let mut command = if process::is_node_script(&paths.claude) {
        let mut command = process::command(&paths.node);
        command.arg(&paths.claude);
        command
    } else {
        process::command(&paths.claude)
    };
    command.env("DISABLE_AUTOUPDATER", "1");
    let version = process::read_version(command, "Claude Code").await?;
    Ok((version, paths.claude))
}

async fn locate(bridge: &Path, settings: &ProviderSettings) -> Result<Paths, String> {
    let claude =
        process::resolve_executable("claude", settings.executable_path.as_deref(), claude_entry)?;
    let node = process::resolve_executable("node", None, process::native_entry)?;
    let version = process::read_version(process::command(&node), "Node.js").await?;
    let major = version
        .trim_start_matches('v')
        .split('.')
        .next()
        .and_then(|s| s.parse::<u64>().ok());
    if !major.is_some_and(|major| major >= 24) {
        return Err(format!(
            "Claude SDK 需要 Node.js 24 或更新的版本，当前为 {version}"
        ));
    }
    if !bridge.is_file() {
        return Err("缺少 Claude SDK 桥接文件".into());
    }
    Ok(Paths { claude, node })
}

fn claude_entry(path: &Path) -> Option<PathBuf> {
    if let Some(script) = process::node_script_entry(path) {
        return Some(script);
    }
    #[cfg(windows)]
    if path.is_file()
        && path.extension().is_some_and(|extension| {
            extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("ps1")
        })
    {
        let directory = path.parent()?;
        let npm = directory.join("node_modules/@anthropic-ai/claude-code");
        let winget = directory
            .join("../Packages/Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe");
        return [
            npm.join("bin/claude.exe"),
            npm.join("cli.js"),
            winget.join("claude.exe"),
        ]
        .into_iter()
        .find_map(|candidate| {
            process::native_entry(&candidate).or_else(|| process::node_script_entry(&candidate))
        });
    }
    process::native_entry(path)
}

async fn run_bridge(
    mut bridge: JsonProcess,
    mut commands: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
) {
    let mut closing = false;
    let mut deadline = Instant::now();
    let reason = loop {
        tokio::select! {
            command = commands.recv(), if !closing => {
                let command = command.unwrap_or(ProviderCommand::Shutdown);
                if matches!(command, ProviderCommand::Shutdown) {
                    closing = true;
                    deadline = Instant::now() + Duration::from_secs(5);
                }
                if let Err(error) = bridge.send(&command).await {
                    break error;
                }
            }
            event = bridge.receive::<ProviderEvent>() => match event {
                Ok(Some(event)) => {
                    if events.send(event).await.is_err() {
                        break "会话已关闭".into();
                    }
                }
                Ok(None) => break "Claude SDK 桥接进程已退出".into(),
                Err(error) => break error,
            },
            () = sleep_until(deadline), if closing => break "Claude SDK 桥接进程关闭超时".into(),
        }
    };
    bridge.close().await;
    let _ = events.send(ProviderEvent::Disconnected { reason }).await;
}
