//! Composition root initializing `AgentRuntime` alongside its sibling deep-module services
//! (`TerminalManager`, `GitService`, `WorkspaceFilesService`, `AttachmentService`) from one open.

use std::{path::Path, sync::Arc};

use pamu_provider_api::{ProviderAdapter, ProviderInstanceResolver};

use crate::{
    RuntimeError,
    attachments::AttachmentService,
    git::{GitBinaryPolicy, GitService},
    terminal::{TerminalManager, TerminalPolicy},
    workspace_files::WorkspaceFilesService,
};

use super::{AgentRuntime, RuntimeOptions, StorageQuotaConfig};

/// Configurable policies injected when opening the full `RuntimeServices` sibling bundle.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RuntimeServicesOptions {
    pub runtime: RuntimeOptions,
    pub git_binary: GitBinaryPolicy,
    pub terminal: TerminalPolicy,
}

/// Sibling handles opened together from a single SQLite store.
/// `AgentRuntime` owns conversation core while terminal, Git, workspace files, and attachment
/// staging operate as independent sibling modules sharing registered workspace roots and shutdown hooks.
#[derive(Clone)]
pub struct RuntimeServices {
    pub runtime: AgentRuntime,
    pub terminals: TerminalManager,
    pub git: GitService,
    pub workspace_files: WorkspaceFilesService,
    pub attachments: AttachmentService,
}

impl RuntimeServices {
    /// Opens the session store and wires all sibling services using default production policies.
    pub fn open(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options(database_path, providers, RuntimeServicesOptions::default())
    }

    /// Opens the sibling bundle with an explicit storage quota configuration.
    pub fn open_with_quota(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        quota: StorageQuotaConfig,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options(
            database_path,
            providers,
            RuntimeServicesOptions {
                runtime: RuntimeOptions {
                    quota,
                    ..RuntimeOptions::default()
                },
                ..RuntimeServicesOptions::default()
            },
        )
    }

    /// Opens the sibling bundle with an explicit host `ProviderInstanceResolver` and default policies.
    pub fn open_with_resolver(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        instance_resolver: Arc<dyn ProviderInstanceResolver>,
    ) -> Result<Self, RuntimeError> {
        Self::open_with_options_and_resolver(
            database_path,
            providers,
            RuntimeServicesOptions::default(),
            instance_resolver,
        )
    }

    /// Opens the sibling bundle with explicit runtime, Git, and terminal policies using the built-in default resolver.
    pub fn open_with_options(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        options: RuntimeServicesOptions,
    ) -> Result<Self, RuntimeError> {
        let runtime = AgentRuntime::open_with_options(database_path, providers, options.runtime)?;
        Ok(Self::from_runtime(runtime, options))
    }

    /// Opens the sibling bundle with explicit policies and a host `ProviderInstanceResolver`.
    pub fn open_with_options_and_resolver(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
        options: RuntimeServicesOptions,
        instance_resolver: Arc<dyn ProviderInstanceResolver>,
    ) -> Result<Self, RuntimeError> {
        let runtime = AgentRuntime::open_with_options_and_resolver(
            database_path,
            providers,
            options.runtime,
            instance_resolver,
        )?;
        Ok(Self::from_runtime(runtime, options))
    }

    /// Wires all sibling services and lifecycle hooks onto an already-opened `AgentRuntime`.
    fn from_runtime(runtime: AgentRuntime, options: RuntimeServicesOptions) -> Self {
        let workspace_roots = runtime.workspace_roots();
        let terminals = TerminalManager::new(options.terminal, workspace_roots.clone());
        let git = GitService::with_write_lease_gate(
            options.git_binary,
            workspace_roots.clone(),
            runtime.git_write_lease_gate(),
        );
        let workspace_files = WorkspaceFilesService::new(workspace_roots);
        let attachments = AttachmentService::from_manager(
            runtime.attachment_manager(),
            runtime.attachment_write_gate(),
        );

        let clear_watches = workspace_files.weak_shutdown_callback();
        runtime.register_shutdown_hook(Arc::new(move || {
            clear_watches();
            Box::pin(async {})
        }));
        runtime.register_shutdown_hook(Arc::new(git.weak_shutdown_callback()));
        runtime.register_shutdown_hook(Arc::new(terminals.weak_shutdown_callback()));
        runtime.register_workspace_removed_hook(Arc::new(git.weak_workspace_removed_callback()));

        Self {
            runtime,
            terminals,
            git,
            workspace_files,
            attachments,
        }
    }
}
