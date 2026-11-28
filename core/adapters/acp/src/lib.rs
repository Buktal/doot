//! ACP adapter: drives ACP v1 stdio agents through pluggable `AcpFlavor` implementations
//! (curated `AntigravityFlavor` and generic user-configured `GenericLocalFlavor`), with
//! dynamic capability negotiation after `initialize` and session setup.

pub mod antigravity;
mod catalog;
mod events;
pub mod flavor;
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
    ProviderAdapter, ProviderCatalog, ProviderCommand, ProviderDescription, ProviderEvent,
    ProviderFuture, ProviderSession, ProviderSettings, ProviderStatus, SessionContext,
};

pub use antigravity::AntigravityFlavor;
pub use flavor::{
    AcpFlavor, GENERIC_ACP_BASELINE_CAPABILITIES, GenericLocalFlavor, ResolvedAcpCommand,
    negotiate_initialize_capabilities,
};

/// Handshake timeout shared across ACP session setup and catalog probes.
pub(crate) const HANDSHAKE: Duration = Duration::from_secs(15);

/// Protocol adapter driving an ACP v1 agent over stdio JSON-RPC via a configured `AcpFlavor`.
pub struct AcpAdapter {
    flavor: Arc<dyn AcpFlavor>,
}

impl AcpAdapter {
    /// Creates an ACP adapter backed by a specific `AcpFlavor` implementation.
    pub fn new(flavor: Arc<dyn AcpFlavor>) -> Self {
        Self { flavor }
    }

    /// Creates the generic ACP adapter supporting arbitrary user-configured local commands.
    pub fn generic() -> Self {
        Self::new(Arc::new(GenericLocalFlavor))
    }

    /// Creates the curated Google Antigravity ACP adapter.
    pub fn antigravity() -> Self {
        Self::new(Arc::new(AntigravityFlavor))
    }
}

impl ProviderAdapter for AcpAdapter {
    fn description(&self) -> ProviderDescription {
        ProviderDescription {
            id: self.flavor.id(),
            name: self.flavor.name(),
            supports_server_url: false,
            capabilities: self.flavor.baseline_capabilities(),
        }
    }

    fn probe(&self, settings: ProviderSettings) -> ProviderFuture<ProviderStatus> {
        self.flavor.probe(settings)
    }

    fn list_catalog(
        &self,
        workspace: std::path::PathBuf,
        settings: ProviderSettings,
    ) -> ProviderFuture<Result<ProviderCatalog, String>> {
        if let Some(custom) = self
            .flavor
            .list_catalog(workspace.clone(), settings.clone())
        {
            return custom;
        }
        let flavor = self.flavor.clone();
        Box::pin(
            async move { catalog::run_list_catalog(flavor.as_ref(), workspace, settings).await },
        )
    }

    fn connect(&self, context: SessionContext) -> ProviderFuture<Result<ProviderSession, String>> {
        let flavor = self.flavor.clone();
        Box::pin(async move {
            let resolved = flavor.resolve_command(&context.settings)?;
            let temp_guard = resolved.temp_guard.clone();
            let command = flavor::build_spawn_command(&resolved, Some(&context.workspace))?;
            let (child, stdin, stdout) = process::spawn_piped(command)?;
            let (commands, input) = mpsc::channel(64);
            let (output, events) = mpsc::channel(128);
            tokio::spawn(run(
                child, stdin, stdout, flavor, context, input, output, temp_guard,
            ));
            Ok(ProviderSession { commands, events })
        })
    }
}

/// Supervises the ACP subprocess lifetime alongside the protocol loop and emits `Disconnected` on exit.
#[allow(clippy::too_many_arguments)]
async fn run(
    mut child: process::ManagedChild,
    stdin: tokio::process::ChildStdin,
    stdout: tokio::process::ChildStdout,
    flavor: Arc<dyn AcpFlavor>,
    context: SessionContext,
    input: mpsc::Receiver<ProviderCommand>,
    events: mpsc::Sender<ProviderEvent>,
    temp_guard: Option<Arc<dyn std::any::Any + Send + Sync>>,
) {
    // Flag subprocess exit immediately: the session side uses it to reject new turns and
    // defer failure to the disconnect path, avoiding prompts sent to a dead session and
    // disconnects misreported as protocol errors.
    let dead = Arc::new(AtomicBool::new(false));
    let peer = transport::bridge(stdin, stdout);
    let session_dead = dead.clone();
    let mut protocol = Box::pin(Client.v1().name("Doot").connect_with(peer, async |cx| {
        session::conversation(cx, flavor, context, input, events.clone(), session_dead).await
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
    drop(temp_guard);

    let _ = events.send(ProviderEvent::Disconnected { reason }).await;
}
