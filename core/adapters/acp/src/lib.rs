//! ACP adapter: connects each agent's `--acp` entry over agent-client-protocol. Multiple
//! agents share this implementation through catalog declarations (`AcpAgentDef`), and the
//! declaration list lives in the assembly crate's catalog.

mod catalog;
mod events;
mod policy;
mod session;
mod transport;

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use agent_client_protocol::Client;
use tokio::{sync::mpsc, time::timeout};

use doot_adapter_support::process;
use doot_provider_api::{
    ProviderAdapter, ProviderAuthStatus, ProviderCapabilities, ProviderCatalog, ProviderCommand,
    ProviderDescription, ProviderEvent, ProviderFuture, ProviderSession, ProviderSettings,
    ProviderStatus, SessionContext,
};

/// Handshake timeout shared across ACP session setup and catalog probes.
pub(crate) const HANDSHAKE: Duration = Duration::from_secs(15);

/// Onboarding declaration for one ACP agent: `bin` is the user-installed global command,
/// and `args` select ACP mode.
pub struct AcpAgentDef {
    pub id: &'static str,
    pub name: &'static str,
    pub bin: &'static str,
    pub args: &'static [&'static str],
    pub version_timeout_secs: u64,
    pub windows_local_app_data_subpath: Option<&'static str>,
}

impl AcpAgentDef {
    /// Creates a standard ACP agent declaration with the default 6-second probe budget.
    pub const fn standard(
        id: &'static str,
        name: &'static str,
        bin: &'static str,
        args: &'static [&'static str],
    ) -> Self {
        Self {
            id,
            name,
            bin,
            args,
            version_timeout_secs: 6,
            windows_local_app_data_subpath: None,
        }
    }
}

/// Protocol adapter driving an ACP-compatible CLI agent over stdio JSON-RPC.
pub struct AcpAdapter {
    def: &'static AcpAgentDef,
}

impl AcpAdapter {
    /// Creates an ACP adapter bound to a static agent declaration.
    pub fn new(def: &'static AcpAgentDef) -> Self {
        Self { def }
    }
}

// Request permission is ACP v1's only interaction channel; text streaming, interrupts, and resume all sit on the stable surface.
const CAPABILITIES: ProviderCapabilities = ProviderCapabilities {
    text_streaming: true,
    interrupt: true,
    approval: true,
    question: false,
    resume: true,
    image_inline: true,
    pdf_inline: false,
    max_inline_attachment_bytes: Some(20 * 1024 * 1024),
    max_inline_total_bytes: Some(50 * 1024 * 1024),
    model_catalog: true,
    slash_commands: true,
    hot_switch_model: true,
    hot_switch_permission: true,
};

impl ProviderAdapter for AcpAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.def.id,
            name: self.def.name,
            supports_server_url: false,
            capabilities: CAPABILITIES,
        }
    }

    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        let def = self.def;
        Box::pin(async move {
            let result = async {
                let path = locate(def, &settings)?;
                let deadline = Duration::from_secs(def.version_timeout_secs.max(1));
                let version =
                    process::read_version_within(process::cli_command(&path)?, def.name, deadline)
                        .await?;
                Ok::<_, String>((path, version))
            }
            .await;
            match result {
                Ok((executable_path, version)) => ProviderStatus::Available {
                    executable_path: Some(executable_path),
                    version,
                    auth: ProviderAuthStatus::Unknown { detail: None },
                },
                Err(reason) => ProviderStatus::Unavailable { reason },
            }
        })
    }

    fn list_catalog(
        &self,
        workspace: std::path::PathBuf,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ProviderCatalog, String>> {
        let def = self.def;
        Box::pin(async move { catalog::run_list_catalog(def, workspace, settings).await })
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let def = self.def;
        Box::pin(async move {
            let path = locate(def, &context.settings)?;
            let mut command = process::cli_command(&path)?;
            command.args(def.args).current_dir(&context.workspace);
            let (child, stdin, stdout) = process::spawn_piped(command)?;
            let (commands, input) = mpsc::channel(64);
            let (output, events) = mpsc::channel(128);
            tokio::spawn(run(child, stdin, stdout, context, input, output));
            Ok(ProviderSession { commands, events })
        })
    }
}

/// Resolves an ACP agent executable from a custom override, PATH, or declared vendor install dirs.
pub(crate) fn locate(
    def: &AcpAgentDef,
    settings: &ProviderSettings,
) -> Result<std::path::PathBuf, String> {
    let mut fallbacks = Vec::new();
    if let (Some(subpath), Some(dir)) = (
        def.windows_local_app_data_subpath,
        process::local_app_data_dir(),
    ) {
        fallbacks.push(dir.join(subpath));
    }
    if let Some(dir) = process::local_bin_dir() {
        fallbacks.push(dir);
    }
    process::resolve_executable_with_fallbacks(
        def.bin,
        settings.executable_path.as_deref(),
        &fallbacks,
        |path| {
            process::native_entry(path)
                .or_else(|| process::node_script_entry(path))
                .or_else(|| process::cmd_shim_entry(path))
        },
    )
}

/// Supervises the ACP subprocess lifetime alongside the protocol loop and emits `Disconnected` on exit.
async fn run(
    mut child: process::ManagedChild,
    stdin: tokio::process::ChildStdin,
    stdout: tokio::process::ChildStdout,
    context: SessionContext,
    input: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
) {
    // Flag subprocess exit immediately: the session side uses it to reject new turns and
    // defer failure to the disconnect path, avoiding prompts sent to a dead session and
    // disconnects misreported as protocol errors.
    let dead = Arc::new(AtomicBool::new(false));
    let peer = transport::bridge(stdin, stdout);
    let session_dead = dead.clone();
    let mut protocol = Box::pin(Client.v1().name("Doot").connect_with(peer, async |cx| {
        session::conversation(cx, context, input, events.clone(), session_dead).await
    }));
    let mut exited = Box::pin(async {
        let status = child.wait().await;
        dead.store(true, Ordering::Release);
        status
    });
    // The protocol connection does not terminate on subprocess exit (the outbound side stays
    // open), so it races the process exit; after death, keep a short window for the session
    // side to wind down and for messages already in flight through the pipe (such as
    // approval requests) to still arrive.
    let reason = tokio::select! {
        outcome = &mut protocol => match outcome {
            Ok(()) => "ACP 会话已关闭".to_string(),
            Err(error) => format!("ACP 连接中断：{error}"),
        },
        status = &mut exited => {
            let _ = timeout(Duration::from_secs(1), &mut protocol).await;
            match status {
                Ok(status) => format!("ACP 进程已退出：{status}"),
                Err(error) => format!("ACP 进程状态未知：{error}"),
            }
        }
    };
    drop(exited);
    if timeout(Duration::from_secs(4), child.wait()).await.is_err() {
        let _ = child.kill_tree().await;
    }

    let _ = events.send(ProviderEvent::Disconnected { reason }).await;
}
