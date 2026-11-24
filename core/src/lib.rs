mod connection;
pub mod diagnostics;
mod error;
#[cfg(test)]
mod interaction_tests;
pub mod model;
mod store;
#[cfg(test)]
mod tests;
mod workspace;

use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use connection::{ConnectionTask, run_connection, stop_watchdog};
use doot_provider_api::{
    ProviderAdapter, ProviderCommand, ProviderEvent, SessionContext, WorkspaceBinding,
};
pub use error::RuntimeError;
use model::*;
use store::{Store, StoredWorkspace};
use tokio::sync::{Mutex, broadcast, mpsc, watch};
use uuid::Uuid;
use workspace::{canonicalize_local_workspace, inspect_workspace, now_epoch_millis};

/// Per-thread broadcast buffer upper bound for live subscribers.
/// Slow subscribers that lag beyond this limit must re-fetch a sequenced snapshot.
pub const SUBSCRIPTION_BUFFER_CAPACITY: usize = 512;

#[derive(Clone)]
pub struct AgentRuntime {
    inner: Arc<RuntimeInner>,
}

struct RuntimeInner {
    providers: BTreeMap<&'static str, Arc<dyn ProviderAdapter>>,
    state: Mutex<State>,
}

struct State {
    store: Store,
    connections: HashMap<Uuid, Connection>,
    subscriptions: HashMap<Uuid, broadcast::Sender<ThreadEvent>>,
    shutting_down: bool,
}

struct Connection {
    generation: Uuid,
    commands: mpsc::Sender<ProviderCommand>,
    closed: watch::Receiver<()>,
    turn: Option<ActiveTurn>,
    // Preserves FIFO arrival order so snapshots and live deltas present the same queue head.
    requests: Vec<InteractionRequest>,
}

#[derive(Clone, Copy)]
struct ActiveTurn {
    id: Uuid,
    status: TurnStatus,
}

pub struct ThreadSubscription {
    pub snapshot: ThreadSnapshot,
    pub events: broadcast::Receiver<ThreadEvent>,
}

impl AgentRuntime {
    pub fn open(
        database_path: &Path,
        providers: impl IntoIterator<Item = Arc<dyn ProviderAdapter>>,
    ) -> Result<Self, RuntimeError> {
        Ok(Self {
            inner: Arc::new(RuntimeInner {
                providers: providers
                    .into_iter()
                    .map(|provider| (provider.description().id, provider))
                    .collect(),
                state: Mutex::new(State {
                    store: Store::open(database_path)?,
                    connections: HashMap::new(),
                    subscriptions: HashMap::new(),
                    shutting_down: false,
                }),
            }),
        })
    }

    pub fn providers(&self) -> Vec<ProviderDescription> {
        self.inner
            .providers
            .values()
            .map(|provider| provider.description())
            .collect()
    }

    // Preserves the probe result and attaches a diagnostic identifier to an unavailable provider.
    pub async fn probe(&self, settings: ProviderSettings) -> Result<ProviderStatus, RuntimeError> {
        let mut status = self.provider(&settings.provider)?.probe(settings).await;
        if let ProviderStatus::Unavailable { reason } = &mut status {
            let id = diagnostics::failure(diagnostics::stage::PROVIDER, "Provider 探测不可用");
            *reason = diagnostics::numbered_message(&*reason, id);
        }
        Ok(status)
    }

    /// Lists all registered local workspaces enriched with live availability and Git branch metadata.
    pub async fn workspaces(&self) -> Result<Vec<Workspace>, RuntimeError> {
        let stored = self.inner.state.lock().await.store.list_workspaces()?;
        Ok(stored.into_iter().map(hydrate_workspace).collect())
    }

    /// Canonicalizes and registers a local workspace directory, deduplicating physical aliases.
    pub async fn register_workspace(&self, path: PathBuf) -> Result<Workspace, RuntimeError> {
        let canonical = canonicalize_local_workspace(&path)?;
        let now_ms = now_epoch_millis();
        let stored = self
            .inner
            .state
            .lock()
            .await
            .store
            .upsert_workspace(&canonical, now_ms)?;
        Ok(hydrate_workspace(stored))
    }

    /// Relocates a registered workspace and all of its threads to a new canonical local directory.
    pub async fn relocate_workspace(
        &self,
        workspace_id: Uuid,
        path: PathBuf,
    ) -> Result<Workspace, RuntimeError> {
        let canonical = canonicalize_local_workspace(&path)?;
        let now_ms = now_epoch_millis();
        let stored = self.inner.state.lock().await.store.relocate_workspace(
            workspace_id,
            &canonical,
            now_ms,
        )?;
        Ok(hydrate_workspace(stored))
    }

    /// Removes a registered workspace from the recent list when it has no bound threads.
    pub async fn remove_workspace(&self, workspace_id: Uuid) -> Result<(), RuntimeError> {
        self.inner
            .state
            .lock()
            .await
            .store
            .remove_workspace(workspace_id)
    }

    pub async fn create_thread(&self, input: CreateThread) -> Result<Thread, RuntimeError> {
        // Connection rules belong to each adapter: settings normalization failures surface as an invalid server URL, and the workspace follows local or remote semantics.
        let adapter = self.provider(&input.provider.provider)?;
        let mut provider = adapter
            .normalize_settings(input.provider)
            .map_err(|_| RuntimeError::InvalidServerUrl)?;
        let (canonical_workspace, workspace) = match adapter.workspace_binding(&provider) {
            WorkspaceBinding::Remote => {
                if input.workspace.as_os_str().is_empty() {
                    return Err(RuntimeError::WorkspaceNotFound);
                }
                (None, input.workspace)
            }
            WorkspaceBinding::Local => {
                let canonical = canonicalize_local_workspace(&input.workspace)?;
                let path = canonical.path.clone();
                (Some(canonical), path)
            }
        };
        if let Some(path) = provider.executable_path.as_mut() {
            if path.as_os_str().is_empty() {
                provider.executable_path = None;
            } else if !path.is_absolute() {
                *path = std::path::absolute(&*path)?;
            }
        }
        let now_ms = now_epoch_millis();
        let mut thread = Thread {
            id: Uuid::new_v4(),
            workspace_id: None,
            workspace,
            provider,
            title: None,
            native_session: None,
            updated_at: now_ms,
        };
        self.inner
            .state
            .lock()
            .await
            .store
            .insert_thread_with_workspace(canonical_workspace.as_ref(), &mut thread, now_ms)?;
        Ok(thread)
    }

    pub async fn threads(&self) -> Result<Vec<Thread>, RuntimeError> {
        self.inner.state.lock().await.store.list_threads()
    }

    pub async fn snapshot(&self, thread_id: Uuid) -> Result<ThreadSnapshot, RuntimeError> {
        self.inner.state.lock().await.snapshot(thread_id)
    }

    pub async fn subscribe(&self, thread_id: Uuid) -> Result<ThreadSubscription, RuntimeError> {
        let mut state = self.inner.state.lock().await;
        let snapshot = state.snapshot(thread_id)?;
        let events = state
            .subscriptions
            .entry(thread_id)
            .or_insert_with(|| broadcast::channel(SUBSCRIPTION_BUFFER_CAPACITY).0)
            .subscribe();
        Ok(ThreadSubscription { snapshot, events })
    }

    pub async fn send(
        &self,
        thread_id: Uuid,
        turn_id: Uuid,
        prompt: String,
    ) -> Result<(), RuntimeError> {
        if prompt.trim().is_empty() {
            return Err(RuntimeError::EmptyMessage);
        }
        let mut state = self.inner.state.lock().await;
        if state.shutting_down {
            return Err(RuntimeError::ShuttingDown);
        }
        if let Some(previous) = state.store.turn(thread_id, turn_id)? {
            return (previous.prompt == prompt)
                .then_some(())
                .ok_or(RuntimeError::CommandConflict);
        }
        let record = state.store.thread(thread_id)?;
        let provider = self.provider(&record.provider.provider)?;
        if state
            .connections
            .get(&thread_id)
            .is_some_and(|connection| connection.turn.is_some())
        {
            return Err(RuntimeError::TurnInProgress);
        }

        let turn = Turn {
            id: turn_id,
            prompt: prompt.clone(),
            response: String::new(),
            status: TurnStatus::Starting,
            error: None,
        };
        state.publish(thread_id, ThreadChange::TurnAdded { turn })?;

        let connection = state.connections.entry(thread_id).or_insert_with(|| {
            let generation = Uuid::new_v4();
            let (commands, input) = mpsc::channel(64);
            let (close_signal, closed) = watch::channel(());
            let context = SessionContext {
                settings: record.provider,
                workspace: record.workspace,
                native_session: record.native_session,
            };
            tokio::spawn(run_connection(ConnectionTask {
                runtime: Arc::downgrade(&self.inner),
                thread_id,
                generation,
                provider,
                context,
                input,
                _close_signal: close_signal,
            }));
            Connection {
                generation,
                commands,
                closed,
                turn: None,
                requests: Vec::new(),
            }
        });
        connection.turn = Some(ActiveTurn {
            id: turn_id,
            status: TurnStatus::Starting,
        });
        if connection
            .commands
            .try_send(ProviderCommand::Start { turn_id, prompt })
            .is_err()
        {
            state.finish(
                thread_id,
                turn_id,
                TurnStatus::Failed,
                Some("Provider 连接已断开".into()),
            )?;
        }
        Ok(())
    }

    pub async fn interrupt(&self, thread_id: Uuid, turn_id: Uuid) -> Result<(), RuntimeError> {
        let mut state = self.inner.state.lock().await;
        let connection = state
            .connections
            .get(&thread_id)
            .ok_or(RuntimeError::TurnNotActive)?;
        let turn = connection
            .turn
            .filter(|turn| turn.id == turn_id)
            .ok_or(RuntimeError::TurnNotActive)?;
        if turn.status == TurnStatus::Stopping {
            return Ok(());
        }
        let generation = connection.generation;
        let commands = connection.commands.clone();
        state.set_status(thread_id, turn_id, TurnStatus::Stopping, None)?;
        state.close_requests(thread_id)?;
        if commands
            .try_send(ProviderCommand::Interrupt { turn_id })
            .is_err()
        {
            state.finish(thread_id, turn_id, TurnStatus::Interrupted, None)?;
        } else {
            tokio::spawn(stop_watchdog(
                Arc::downgrade(&self.inner),
                thread_id,
                generation,
                turn_id,
            ));
        }
        Ok(())
    }

    pub async fn respond(
        &self,
        thread_id: Uuid,
        request_id: Uuid,
        reply: InteractionReply,
    ) -> Result<(), RuntimeError> {
        let mut state = self.inner.state.lock().await;
        let connection = state
            .connections
            .get(&thread_id)
            .ok_or(RuntimeError::RequestClosed)?;
        let request = connection
            .requests
            .iter()
            .find(|request| request.id == request_id)
            .ok_or(RuntimeError::RequestClosed)?;
        if !request.interaction.accepts(&reply) {
            return Err(RuntimeError::InvalidReply);
        }
        connection
            .commands
            .try_send(ProviderCommand::Respond { request_id, reply })
            .map_err(|_| RuntimeError::ConnectionUnavailable)?;
        state.close_request(thread_id, request_id)
    }

    pub async fn shutdown(&self) {
        let connections = {
            let mut state = self.inner.state.lock().await;
            state.shutting_down = true;
            state
                .connections
                .values()
                .map(|connection| (connection.commands.clone(), connection.closed.clone()))
                .collect::<Vec<_>>()
        };
        let _ = tokio::time::timeout(Duration::from_secs(9), async {
            for (commands, _) in &connections {
                let _ = commands.send(ProviderCommand::Shutdown).await;
            }
            for (_, mut closed) in connections {
                let _ = closed.changed().await;
            }
        })
        .await;
    }

    fn provider(&self, id: &str) -> Result<Arc<dyn ProviderAdapter>, RuntimeError> {
        self.inner
            .providers
            .get(id)
            .cloned()
            .ok_or_else(|| RuntimeError::UnknownProvider(id.into()))
    }
}

impl State {
    fn snapshot(&self, thread_id: Uuid) -> Result<ThreadSnapshot, RuntimeError> {
        let requests = self
            .connections
            .get(&thread_id)
            .map(|connection| connection.requests.clone())
            .unwrap_or_default();
        self.store.snapshot(thread_id, requests)
    }

    fn publish(&mut self, thread_id: Uuid, change: ThreadChange) -> Result<(), RuntimeError> {
        let seq = self.store.commit(thread_id, &change)?;
        if let Some(subscribers) = self.subscriptions.get(&thread_id) {
            let _ = subscribers.send(ThreadEvent { seq, change });
        }
        Ok(())
    }

    fn set_status(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        status: TurnStatus,
        error: Option<String>,
    ) -> Result<(), RuntimeError> {
        self.publish(
            thread_id,
            ThreadChange::TurnState {
                turn_id,
                status,
                error,
            },
        )?;
        if let Some(connection) = self.connections.get_mut(&thread_id) {
            connection.turn = (!status.is_terminal()).then_some(ActiveTurn {
                id: turn_id,
                status,
            });
        }
        Ok(())
    }

    fn close_request(&mut self, thread_id: Uuid, request_id: Uuid) -> Result<(), RuntimeError> {
        if let Some(connection) = self.connections.get_mut(&thread_id)
            && let Some(index) = connection
                .requests
                .iter()
                .position(|request| request.id == request_id)
        {
            connection.requests.remove(index);
            self.publish(thread_id, ThreadChange::InteractionClosed { request_id })?;
        }
        Ok(())
    }

    fn close_requests(&mut self, thread_id: Uuid) -> Result<(), RuntimeError> {
        let request_ids = self
            .connections
            .get(&thread_id)
            .map(|connection| {
                connection
                    .requests
                    .iter()
                    .map(|request| request.id)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for request_id in request_ids {
            self.close_request(thread_id, request_id)?;
        }
        Ok(())
    }

    fn receive(
        &mut self,
        thread_id: Uuid,
        generation: Uuid,
        event: ProviderEvent,
    ) -> Result<(), RuntimeError> {
        let Some(connection) = self
            .connections
            .get(&thread_id)
            .filter(|c| c.generation == generation)
        else {
            return Ok(());
        };
        let Some(turn) = connection.turn else {
            return Ok(());
        };
        match event {
            ProviderEvent::SessionBound {
                turn_id,
                native_session,
            } if turn_id == turn.id => {
                self.store.bind_session(thread_id, &native_session)?;
            }
            ProviderEvent::TurnStarted { turn_id }
                if turn_id == turn.id && turn.status == TurnStatus::Starting =>
            {
                self.set_status(thread_id, turn_id, TurnStatus::Running, None)?;
            }
            ProviderEvent::TextDelta { turn_id, text }
                if turn_id == turn.id && !text.is_empty() =>
            {
                self.publish(thread_id, ThreadChange::TextDelta { turn_id, text })?;
            }
            ProviderEvent::InteractionOpened { request }
                if request.turn_id == turn.id
                    && turn.status != TurnStatus::Stopping
                    && !connection
                        .requests
                        .iter()
                        .any(|existing| existing.id == request.id) =>
            {
                self.publish(
                    thread_id,
                    ThreadChange::InteractionOpened {
                        request: request.clone(),
                    },
                )?;
                self.connections
                    .get_mut(&thread_id)
                    .unwrap()
                    .requests
                    .push(request);
            }
            ProviderEvent::InteractionClosed { request_id } => {
                self.close_request(thread_id, request_id)?
            }
            ProviderEvent::TurnFinished {
                turn_id,
                status,
                error,
            } if turn_id == turn.id && status.is_terminal() => {
                self.finish(thread_id, turn_id, status, error)?;
            }
            _ => {}
        }
        Ok(())
    }
}

/// Combines a persisted workspace record with live directory availability and Git metadata.
fn hydrate_workspace(stored: StoredWorkspace) -> Workspace {
    let probe = inspect_workspace(&stored.path);
    Workspace {
        id: stored.id,
        path: stored.path,
        name: stored.name,
        available: probe.available,
        is_git_repo: probe.is_git_repo,
        git_branch: probe.git_branch,
        last_opened_at: stored.last_opened_at,
    }
}
