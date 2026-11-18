pub mod model;
mod store;
#[cfg(test)]
mod tests;

use std::{
    collections::{BTreeMap, HashMap},
    path::Path,
    sync::{Arc, Weak},
    time::Duration,
};

use doot_provider_api::{ProviderAdapter, ProviderCommand, ProviderEvent, SessionContext};
use model::*;
use store::Store;
use tokio::{
    sync::{Mutex, broadcast, mpsc, watch},
    time::{Instant, sleep_until},
};
use uuid::Uuid;

#[derive(Debug, thiserror::Error)]
pub enum RuntimeError {
    #[error("Provider 未接入：{0}")]
    UnknownProvider(String),
    #[error("线程不存在")]
    ThreadNotFound,
    #[error("线程已有正在执行的轮次")]
    TurnInProgress,
    #[error("轮次已经结束或不存在")]
    TurnNotActive,
    #[error("交互请求已经关闭或不存在")]
    RequestClosed,
    #[error("回复与交互请求不匹配")]
    InvalidReply,
    #[error("请输入消息")]
    EmptyMessage,
    #[error("命令 ID 已用于其他消息")]
    CommandConflict,
    #[error("请选择有效的工作目录")]
    WorkspaceNotFound,
    #[error("请填写此 Provider 支持的 HTTP 或 HTTPS 服务地址")]
    InvalidServerUrl,
    #[error("路径无法用 UTF-8 表示")]
    InvalidPath,
    #[error("收到的原生会话与线程绑定不一致")]
    UnexpectedSession,
    #[error("Provider 连接当前无法接收命令")]
    ConnectionUnavailable,
    #[error("已有一个 Doot 进程打开此数据库")]
    DatabaseInUse,
    #[error("Doot 正在退出")]
    ShuttingDown,
    #[error("文件系统错误：{0}")]
    Io(#[from] std::io::Error),
    #[error("会话数据库错误：{0}")]
    Database(#[from] rusqlite::Error),
}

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
    requests: BTreeMap<Uuid, InteractionRequest>,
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

    pub async fn probe(&self, settings: ProviderSettings) -> Result<ProviderStatus, RuntimeError> {
        Ok(self.provider(&settings.provider)?.probe(settings).await)
    }

    pub async fn create_thread(&self, input: CreateThread) -> Result<Thread, RuntimeError> {
        let description = self.provider(&input.provider.provider)?.description();
        let mut provider = input.provider;
        let workspace = if let Some(url) = provider
            .server_url
            .as_deref()
            .filter(|url| !url.trim().is_empty())
        {
            let url =
                reqwest::Url::parse(url.trim()).map_err(|_| RuntimeError::InvalidServerUrl)?;
            if !description.supports_server_url
                || !matches!(url.scheme(), "http" | "https")
                || !url.username().is_empty()
                || url.password().is_some()
                || url.query().is_some()
                || url.fragment().is_some()
                || url.host_str().is_none()
            {
                return Err(RuntimeError::InvalidServerUrl);
            }
            provider.server_url = Some(url.into());
            if input.workspace.as_os_str().is_empty() {
                return Err(RuntimeError::WorkspaceNotFound);
            }
            input.workspace
        } else {
            provider.server_url = None;
            dunce::canonicalize(&input.workspace)
                .ok()
                .filter(|path| path.is_dir())
                .ok_or(RuntimeError::WorkspaceNotFound)?
        };
        if let Some(path) = provider.executable_path.as_mut() {
            if path.as_os_str().is_empty() {
                provider.executable_path = None;
            } else if !path.is_absolute() {
                *path = std::path::absolute(&*path)?;
            }
        }
        let thread = Thread {
            id: Uuid::new_v4(),
            workspace,
            provider,
            title: None,
            native_session: None,
        };
        self.inner.state.lock().await.store.insert_thread(&thread)?;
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
            .or_insert_with(|| broadcast::channel(512).0)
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
                requests: BTreeMap::new(),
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
            .get(&request_id)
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
            .map(|connection| connection.requests.values().cloned().collect())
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
            && connection.requests.remove(&request_id).is_some()
        {
            self.publish(thread_id, ThreadChange::InteractionClosed { request_id })?;
        }
        Ok(())
    }

    fn close_requests(&mut self, thread_id: Uuid) -> Result<(), RuntimeError> {
        let request_ids = self
            .connections
            .get(&thread_id)
            .map(|connection| connection.requests.keys().copied().collect::<Vec<_>>())
            .unwrap_or_default();
        for request_id in request_ids {
            self.close_request(thread_id, request_id)?;
        }
        Ok(())
    }

    fn finish(
        &mut self,
        thread_id: Uuid,
        turn_id: Uuid,
        status: TurnStatus,
        error: Option<String>,
    ) -> Result<(), RuntimeError> {
        self.close_requests(thread_id)?;
        self.set_status(thread_id, turn_id, status, error)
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
                    && !connection.requests.contains_key(&request.id) =>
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
                    .insert(request.id, request);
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

// Provider 确认中断的最长等待，超时由停止监视兜底结束轮次。
const INTERRUPT_DEADLINE: Duration = Duration::from_secs(15);

// Provider 未在截止时间内确认中断时，由 Runtime 兜底结束轮次并回收连接；持有弱引用，不阻止 Runtime 释放。
async fn stop_watchdog(
    inner: Weak<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
    turn_id: Uuid,
) {
    sleep_until(Instant::now() + INTERRUPT_DEADLINE).await;
    let Some(inner) = inner.upgrade() else {
        return;
    };
    let mut state = inner.state.lock().await;
    let Some(connection) = state
        .connections
        .get(&thread_id)
        .filter(|connection| connection.generation == generation)
    else {
        return;
    };
    if !connection
        .turn
        .is_some_and(|turn| turn.id == turn_id && turn.status == TurnStatus::Stopping)
    {
        return;
    }
    let _ = state.finish(thread_id, turn_id, TurnStatus::Interrupted, None);
    state.connections.remove(&thread_id);
}

struct ConnectionTask {
    runtime: Weak<RuntimeInner>,
    thread_id: Uuid,
    generation: Uuid,
    provider: Arc<dyn ProviderAdapter>,
    context: SessionContext,
    input: mpsc::Receiver<ProviderCommand>,
    _close_signal: watch::Sender<()>,
}

async fn run_connection(task: ConnectionTask) {
    let ConnectionTask {
        runtime,
        thread_id,
        generation,
        provider,
        context,
        mut input,
        _close_signal,
    } = task;
    let (reason, closing) = match provider.connect(context).await {
        Ok(mut session) => {
            let mut closing = false;
            let reason = loop {
                tokio::select! {
                    command = input.recv(), if !closing => {
                        let command = command.unwrap_or(ProviderCommand::Shutdown);
                        closing = matches!(command, ProviderCommand::Shutdown);
                        if session.commands.send_timeout(command, Duration::from_secs(5)).await.is_err() {
                            break "Provider 无法接收命令".into();
                        }
                    }
                    event = session.events.recv() => match event {
                        Some(ProviderEvent::Disconnected { reason }) => break reason,
                        Some(event) => {
                            let Some(runtime) = runtime.upgrade() else {
                                break "Doot 会话已关闭".into();
                            };
                            if let Err(error) = runtime.state.lock().await.receive(thread_id, generation, event) {
                                break error.to_string();
                            }
                        }
                        None => break "Provider 连接已关闭".into(),
                    }
                }
            };
            (reason, closing)
        }
        Err(error) => (error, false),
    };
    let Some(runtime) = runtime.upgrade() else {
        return;
    };
    let mut state = runtime.state.lock().await;
    let Some(connection) = state
        .connections
        .get(&thread_id)
        .filter(|c| c.generation == generation)
    else {
        return;
    };
    if let Some(turn) = connection.turn {
        let (status, error) = if closing || turn.status == TurnStatus::Stopping {
            (TurnStatus::Interrupted, None)
        } else {
            (TurnStatus::Failed, Some(reason))
        };
        if let Err(error) = state.finish(thread_id, turn.id, status, error) {
            eprintln!("{error}");
        }
    }
    state.connections.remove(&thread_id);
}
