//! Global single-writer FIFO serial execution queue for built-in provider installs and upgrades.
//! Coordinates queued/running/output/terminal event emission, per-task cancellation,
//! bounded 64 KiB log snapshots, post-success probe invalidation, and desktop exit barriers.

use std::{
    collections::VecDeque,
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use doot_agent_runtime::model::ProviderStatus;
use tokio::sync::{Notify, oneshot};
use uuid::Uuid;

use super::{
    channels::{CommandSpec, TargetPlatform, build_install_command},
    discovery::resolve_upgrade_plan,
    node_check::{ensure_npm_and_node_available, verify_node_requirement_for_upgrade},
    process::{ProcessOutcome, ProcessRunConfig, StreamCollector, run_managed_command},
    progress::{MAX_LOG_BYTES, scrub_secrets},
    types::{
        BuiltinDriver, InstallAction, InstallStage, InstallTaskHandle, InstallTaskSummary,
        InstallerSnapshot, ManualUpdateGuidance, ProviderInstallProgressEvent,
    },
};

/// Default bounded wait budget used by the desktop exit barrier when cancelling active installs.
pub const EXIT_BARRIER_WAIT_BUDGET: Duration = Duration::from_secs(4);

/// Event sink receiving every progress and terminal transition emitted by `InstallerEngine`.
pub type EventSink = Arc<dyn Fn(ProviderInstallProgressEvent) + Send + Sync>;

/// Post-success hook invoked after an install or upgrade succeeds to invalidate cached probes/catalogs
/// and optionally return a freshly probed `ProviderStatus`.
pub type PostSuccessHook = Arc<
    dyn Fn(BuiltinDriver, Option<String>) -> Pin<Box<dyn Future<Output = Option<ProviderStatus>> + Send>>
        + Send
        + Sync,
>;

/// Planned execution outcome produced before spawning a subprocess.
#[derive(Clone, Debug)]
pub enum ResolvedExecution {
    Run(CommandSpec),
    ManualOnly(ManualUpdateGuidance),
}

/// Strategy trait resolving an install or upgrade request into a `ResolvedExecution` (or pre-flight error).
pub trait TaskPlanResolver: Send + Sync {
    /// Resolves command and performs pre-flight checks (e.g. npm/node availability, `engines.node`).
    fn resolve(
        &self,
        driver: BuiltinDriver,
        action: InstallAction,
        configured_binary: Option<PathBuf>,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedExecution, String>> + Send>>;
}

/// Production plan resolver delegating to `channels`, `discovery`, and `node_check`.
#[derive(Default)]
pub struct DefaultPlanResolver;

impl TaskPlanResolver for DefaultPlanResolver {
    fn resolve(
        &self,
        driver: BuiltinDriver,
        action: InstallAction,
        configured_binary: Option<PathBuf>,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedExecution, String>> + Send>> {
        Box::pin(async move {
            match action {
                InstallAction::Install => {
                    let cmd = build_install_command(driver, TargetPlatform::current());
                    if cmd.requires_node_npm {
                        ensure_npm_and_node_available(cmd.prepend_path_dir.as_deref()).await?;
                    }
                    Ok(ResolvedExecution::Run(cmd))
                }
                InstallAction::Upgrade => {
                    let classified =
                        resolve_upgrade_plan(driver, configured_binary.as_deref())?;
                    if let Some(guidance) = classified.manual_guidance {
                        return Ok(ResolvedExecution::ManualOnly(guidance));
                    }
                    let cmd = classified.upgrade_command.ok_or_else(|| {
                        format!("未能为 {} 解析可用的原地升级命令", driver.display_name())
                    })?;
                    if classified.requires_node_version_check {
                        verify_node_requirement_for_upgrade(
                            driver,
                            classified.anchor_bin_dir.as_deref(),
                        )
                        .await?;
                    }
                    Ok(ResolvedExecution::Run(cmd))
                }
            }
        })
    }
}

/// Internal queued job descriptor waiting for the global serial slot.
struct QueuedJob {
    summary: InstallTaskSummary,
    driver: BuiltinDriver,
    configured_binary: Option<PathBuf>,
}

/// Live active task state owned by the worker loop.
struct ActiveJob {
    summary: InstallTaskSummary,
    cancel_tx: Option<oneshot::Sender<()>>,
    collector: Arc<Mutex<StreamCollector>>,
}

/// Guarded mutable queue state for `InstallerEngine`.
struct QueueState {
    active: Option<ActiveJob>,
    queued: VecDeque<QueuedJob>,
    recent: Option<(InstallTaskSummary, Vec<String>, bool)>,
    shutting_down: bool,
    worker_running: bool,
}

impl Default for QueueState {
    fn default() -> Self {
        Self {
            active: None,
            queued: VecDeque::new(),
            recent: None,
            shutting_down: false,
            worker_running: false,
        }
    }
}

/// Host-independent global serial installer engine enforcing single active execution,
/// FIFO queueing, cancellation, bounded logs, and clean shutdown settlement.
#[derive(Clone)]
pub struct InstallerEngine {
    inner: Arc<EngineInner>,
}

struct EngineInner {
    state: Mutex<QueueState>,
    idle_notify: Notify,
    resolver: Arc<dyn TaskPlanResolver>,
    run_config: ProcessRunConfig,
    sink: Mutex<Option<EventSink>>,
    post_success: Mutex<Option<PostSuccessHook>>,
}

impl Default for InstallerEngine {
    fn default() -> Self {
        Self::new(Arc::new(DefaultPlanResolver), ProcessRunConfig::default())
    }
}

impl InstallerEngine {
    /// Creates an engine with custom plan resolution and process execution bounds.
    pub fn new(resolver: Arc<dyn TaskPlanResolver>, run_config: ProcessRunConfig) -> Self {
        Self {
            inner: Arc::new(EngineInner {
                state: Mutex::new(QueueState::default()),
                idle_notify: Notify::new(),
                resolver,
                run_config,
                sink: Mutex::new(None),
                post_success: Mutex::new(None),
            }),
        }
    }

    /// Installs or replaces the progress event sink (e.g. Tauri `AppHandle::emit_to`).
    pub fn set_event_sink(&self, sink: EventSink) {
        let mut guard = self
            .inner
            .sink
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(sink);
    }

    /// Installs or replaces the post-success cache invalidation / probe refresh hook.
    pub fn set_post_success_hook(&self, hook: PostSuccessHook) {
        let mut guard = self
            .inner
            .post_success
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(hook);
    }

    /// Enqueues a built-in provider install or upgrade task on the global serial queue.
    pub fn enqueue(
        &self,
        driver: BuiltinDriver,
        instance_id: Option<String>,
        action: InstallAction,
        configured_binary: Option<PathBuf>,
    ) -> Result<InstallTaskHandle, String> {
        let task_id = Uuid::new_v4().to_string();
        let now = now_ms();

        let (handle, should_spawn_worker, queued_event) = {
            let mut state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.shutting_down {
                return Err("应用正在退出，无法启动新的安装或升级任务".into());
            }

            let is_busy = state.worker_running || state.active.is_some() || !state.queued.is_empty();
            let initial_stage = if is_busy {
                InstallStage::Queued
            } else {
                InstallStage::Running
            };
            let queue_position = if !is_busy {
                0
            } else if state.active.is_some() {
                state.queued.len() + 1
            } else {
                // Worker has been spawned to pop queued[0] as the active job, so this job sits behind it.
                state.queued.len()
            };
            let summary = InstallTaskSummary {
                task_id: task_id.clone(),
                driver: driver.as_str().into(),
                instance_id: instance_id.clone(),
                action,
                stage: initial_stage,
                last_message: is_busy.then(|| "排队等待前一个安装或升级任务完成…".to_string()),
                error: None,
                manual_fallback: None,
                started_at_ms: now,
                updated_at_ms: now,
            };

            state.queued.push_back(QueuedJob {
                summary: summary.clone(),
                driver,
                configured_binary,
            });

            let spawn = if !state.worker_running {
                state.worker_running = true;
                true
            } else {
                false
            };

            let queued_event = is_busy.then(|| ProviderInstallProgressEvent {
                task_id: task_id.clone(),
                driver: driver.as_str().into(),
                instance_id: instance_id.clone(),
                action,
                stage: InstallStage::Queued,
                message: summary.last_message.clone(),
                error: None,
                manual_fallback: None,
                refreshed_status: None,
                timestamp_ms: now,
            });

            let handle = InstallTaskHandle {
                task_id,
                driver: driver.as_str().into(),
                instance_id,
                action,
                stage: initial_stage,
                queue_position,
            };
            (handle, spawn, queued_event)
        };

        if let Some(event) = queued_event {
            self.emit(event);
        }

        if should_spawn_worker {
            let engine = self.clone();
            tokio::spawn(async move {
                engine.run_worker_loop().await;
            });
        }

        Ok(handle)
    }

    /// Cancels a queued or currently running task by `task_id`, returning `true` if matched.
    pub fn cancel(&self, task_id: &str) -> bool {
        let mut cancelled_queued: Option<InstallTaskSummary> = None;

        {
            let mut state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(active) = state.active.as_mut()
                && active.summary.task_id == task_id
            {
                if let Some(tx) = active.cancel_tx.take() {
                    let _ = tx.send(());
                }
                return true;
            }

            if let Some(pos) = state
                .queued
                .iter()
                .position(|job| job.summary.task_id == task_id)
                && let Some(mut job) = state.queued.remove(pos)
            {
                job.summary.stage = InstallStage::Cancelled;
                job.summary.updated_at_ms = now_ms();
                job.summary.last_message = Some("已取消排队任务".into());
                cancelled_queued = Some(job.summary);
            }
        }

        if let Some(summary) = cancelled_queued {
            self.emit(ProviderInstallProgressEvent {
                task_id: summary.task_id,
                driver: summary.driver,
                instance_id: summary.instance_id,
                action: summary.action,
                stage: InstallStage::Cancelled,
                message: summary.last_message,
                error: None,
                manual_fallback: None,
                refreshed_status: None,
                timestamp_ms: summary.updated_at_ms,
            });
            return true;
        }

        false
    }

    /// Returns a point-in-time snapshot of active, queued, and recent tasks plus bounded 64 KiB logs.
    pub fn snapshot(&self) -> InstallerSnapshot {
        let state = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let active = state.active.as_ref().map(|job| job.summary.clone());
        let queued = state
            .queued
            .iter()
            .map(|job| job.summary.clone())
            .collect();
        let (recent, log_lines, log_truncated) = if let Some(ref active_job) = state.active {
            let collector = active_job
                .collector
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            (
                state.recent.as_ref().map(|(s, _, _)| s.clone()),
                collector.logs.lines(),
                collector.logs.is_truncated(),
            )
        } else if let Some((ref summary, ref lines, truncated)) = state.recent {
            (Some(summary.clone()), lines.clone(), truncated)
        } else {
            (None, Vec::new(), false)
        };

        InstallerSnapshot {
            active,
            queued,
            recent,
            log_lines,
            log_truncated,
        }
    }

    /// Stops accepting new tasks, cancels all queued and active jobs, and waits up to `budget`
    /// for active subprocess trees to terminate cleanly during desktop exit.
    pub async fn cancel_all_and_wait(&self, budget: Duration) {
        let drained_events: Vec<ProviderInstallProgressEvent> = {
            let mut state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.shutting_down = true;
            let now = now_ms();
            let mut events = Vec::new();
            while let Some(mut job) = state.queued.pop_front() {
                job.summary.stage = InstallStage::Cancelled;
                job.summary.updated_at_ms = now;
                events.push(ProviderInstallProgressEvent {
                    task_id: job.summary.task_id,
                    driver: job.summary.driver,
                    instance_id: job.summary.instance_id,
                    action: job.summary.action,
                    stage: InstallStage::Cancelled,
                    message: Some("应用正在退出，已取消排队任务".into()),
                    error: None,
                    manual_fallback: None,
                    refreshed_status: None,
                    timestamp_ms: now,
                });
            }
            if let Some(active) = state.active.as_mut()
                && let Some(tx) = active.cancel_tx.take()
            {
                let _ = tx.send(());
            }
            events
        };

        for event in drained_events {
            self.emit(event);
        }

        let deadline = tokio::time::Instant::now() + budget;
        loop {
            let notified = self.inner.idle_notify.notified();
            let is_idle = {
                let state = self
                    .inner
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                !state.worker_running && state.active.is_none()
            };
            if is_idle {
                break;
            }
            let now = tokio::time::Instant::now();
            if now >= deadline {
                break;
            }
            let _ = tokio::time::timeout(deadline - now, notified).await;
        }
    }

    /// Drains queued jobs strictly one by one until empty, guaranteeing global serial execution.
    async fn run_worker_loop(&self) {
        loop {
            let next = {
                let mut state = self
                    .inner
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if state.shutting_down {
                    state.active = None;
                    state.worker_running = false;
                    self.inner.idle_notify.notify_waiters();
                    return;
                }
                match state.queued.pop_front() {
                    Some(mut job) => {
                        let (cancel_tx, cancel_rx) = oneshot::channel();
                        let collector = Arc::new(Mutex::new(StreamCollector::new(
                            self.inner.run_config.max_log_bytes.min(MAX_LOG_BYTES),
                            self.inner.run_config.throttle_interval,
                        )));
                        job.summary.stage = InstallStage::Running;
                        job.summary.updated_at_ms = now_ms();
                        job.summary.last_message = Some(match job.summary.action {
                            InstallAction::Install => {
                                format!("正在安装 {}…", job.driver.display_name())
                            }
                            InstallAction::Upgrade => {
                                format!("正在更新 {}…", job.driver.display_name())
                            }
                        });
                        state.active = Some(ActiveJob {
                            summary: job.summary.clone(),
                            cancel_tx: Some(cancel_tx),
                            collector: collector.clone(),
                        });
                        Some((job, cancel_rx, collector))
                    }
                    None => {
                        state.active = None;
                        state.worker_running = false;
                        self.inner.idle_notify.notify_waiters();
                        return;
                    }
                }
            };

            let Some((job, cancel_rx, collector)) = next else {
                return;
            };
            self.execute_single_job(job, cancel_rx, collector).await;
        }
    }

    /// Executes one active task end-to-end: emits `running`, resolves plan, supervises subprocess,
    /// invokes post-success hook on success, updates `recent`, and emits the terminal event.
    async fn execute_single_job(
        &self,
        job: QueuedJob,
        cancel_rx: oneshot::Receiver<()>,
        collector: Arc<Mutex<StreamCollector>>,
    ) {
        let task_id = job.summary.task_id.clone();
        let driver = job.driver;
        let instance_id = job.summary.instance_id.clone();
        let action = job.summary.action;

        self.emit(ProviderInstallProgressEvent {
            task_id: task_id.clone(),
            driver: driver.as_str().into(),
            instance_id: instance_id.clone(),
            action,
            stage: InstallStage::Running,
            message: job.summary.last_message.clone(),
            error: None,
            manual_fallback: None,
            refreshed_status: None,
            timestamp_ms: now_ms(),
        });

        let resolved = match self
            .inner
            .resolver
            .resolve(driver, action, job.configured_binary)
            .await
        {
            Ok(plan) => plan,
            Err(error) => {
                let safe_error = scrub_secrets(&error, &self.inner.run_config.extra_secrets);
                self.finish_job(
                    &task_id,
                    driver,
                    instance_id,
                    action,
                    InstallStage::Failed,
                    None,
                    Some(safe_error),
                    None,
                    None,
                    &collector,
                );
                return;
            }
        };

        let command_spec = match resolved {
            ResolvedExecution::ManualOnly(guidance) => {
                self.finish_job(
                    &task_id,
                    driver,
                    instance_id,
                    action,
                    InstallStage::Failed,
                    Some(guidance.reason.clone()),
                    Some(guidance.reason.clone()),
                    Some(guidance),
                    None,
                    &collector,
                );
                return;
            }
            ResolvedExecution::Run(spec) => spec,
        };

        let engine_for_output = self.clone();
        let out_task_id = task_id.clone();
        let out_instance_id = instance_id.clone();
        let on_output: Arc<dyn Fn(String) + Send + Sync> = Arc::new(move |line| {
            let now = now_ms();
            {
                let mut state = engine_for_output
                    .inner
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(active) = state.active.as_mut()
                    && active.summary.task_id == out_task_id
                {
                    active.summary.last_message = Some(line.clone());
                    active.summary.updated_at_ms = now;
                }
            }
            engine_for_output.emit(ProviderInstallProgressEvent {
                task_id: out_task_id.clone(),
                driver: driver.as_str().into(),
                instance_id: out_instance_id.clone(),
                action,
                stage: InstallStage::Output,
                message: Some(line),
                error: None,
                manual_fallback: None,
                refreshed_status: None,
                timestamp_ms: now,
            });
        });

        let outcome = run_managed_command(
            &command_spec,
            self.inner.run_config.clone(),
            cancel_rx,
            collector.clone(),
            on_output,
        )
        .await;

        match outcome {
            ProcessOutcome::Succeeded => {
                let refreshed = self.invoke_post_success(driver, instance_id.clone()).await;
                let msg = match action {
                    InstallAction::Install => format!("{} 安装完成", driver.display_name()),
                    InstallAction::Upgrade => format!("{} 更新完成", driver.display_name()),
                };
                self.finish_job(
                    &task_id,
                    driver,
                    instance_id,
                    action,
                    InstallStage::Succeeded,
                    Some(msg),
                    None,
                    None,
                    refreshed,
                    &collector,
                );
            }
            ProcessOutcome::Cancelled => {
                self.finish_job(
                    &task_id,
                    driver,
                    instance_id,
                    action,
                    InstallStage::Cancelled,
                    Some("操作已取消".into()),
                    None,
                    None,
                    None,
                    &collector,
                );
            }
            ProcessOutcome::TimedOut { limit } => {
                let err = format!(
                    "操作超时（超过 {} 秒），已终止子进程树",
                    limit.as_secs().max(1)
                );
                self.finish_job(
                    &task_id,
                    driver,
                    instance_id,
                    action,
                    InstallStage::Failed,
                    Some(err.clone()),
                    Some(err),
                    None,
                    None,
                    &collector,
                );
            }
            ProcessOutcome::Failed { error, .. } => {
                let safe_error = scrub_secrets(&error, &self.inner.run_config.extra_secrets);
                self.finish_job(
                    &task_id,
                    driver,
                    instance_id,
                    action,
                    InstallStage::Failed,
                    Some(safe_error.clone()),
                    Some(safe_error),
                    None,
                    None,
                    &collector,
                );
            }
        }
    }

    /// Commits terminal task metadata into `recent`, clears `active`, and emits the terminal event.
    #[allow(clippy::too_many_arguments)]
    fn finish_job(
        &self,
        task_id: &str,
        driver: BuiltinDriver,
        instance_id: Option<String>,
        action: InstallAction,
        stage: InstallStage,
        message: Option<String>,
        error: Option<String>,
        manual_fallback: Option<ManualUpdateGuidance>,
        refreshed_status: Option<ProviderStatus>,
        collector: &Arc<Mutex<StreamCollector>>,
    ) {
        let now = now_ms();
        let (lines, truncated) = {
            let guard = collector
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            (guard.logs.lines(), guard.logs.is_truncated())
        };

        {
            let mut state = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let started_at_ms = state
                .active
                .as_ref()
                .map(|a| a.summary.started_at_ms)
                .unwrap_or(now);
            let summary = InstallTaskSummary {
                task_id: task_id.to_string(),
                driver: driver.as_str().into(),
                instance_id: instance_id.clone(),
                action,
                stage,
                last_message: message.clone(),
                error: error.clone(),
                manual_fallback: manual_fallback.clone(),
                started_at_ms,
                updated_at_ms: now,
            };
            state.active = None;
            state.recent = Some((summary, lines, truncated));
        }

        self.emit(ProviderInstallProgressEvent {
            task_id: task_id.to_string(),
            driver: driver.as_str().into(),
            instance_id,
            action,
            stage,
            message,
            error,
            manual_fallback,
            refreshed_status,
            timestamp_ms: now,
        });
    }

    /// Invokes the configured post-success hook if registered.
    async fn invoke_post_success(
        &self,
        driver: BuiltinDriver,
        instance_id: Option<String>,
    ) -> Option<ProviderStatus> {
        let hook = {
            self.inner
                .post_success
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        };
        match hook {
            Some(h) => h(driver, instance_id).await,
            None => None,
        }
    }

    /// Emits a progress event to the registered sink if one is installed.
    fn emit(&self, event: ProviderInstallProgressEvent) {
        let sink = {
            self.inner
                .sink
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        };
        if let Some(sink) = sink {
            sink(event);
        }
    }
}

/// Returns the current Unix epoch timestamp in milliseconds.
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use doot_adapter_support::process as support_process;
    use doot_agent_runtime::model::ProviderAuthStatus;
    use tokio::time::timeout;

    use super::*;

    /// Fake resolver executing custom Node.js scripts per driver for deterministic queue tests.
    struct ScriptPlanResolver {
        scripts: Mutex<std::collections::HashMap<BuiltinDriver, ResolvedExecution>>,
    }

    impl ScriptPlanResolver {
        fn new(entries: Vec<(BuiltinDriver, ResolvedExecution)>) -> Self {
            Self {
                scripts: Mutex::new(entries.into_iter().collect()),
            }
        }
    }

    impl TaskPlanResolver for ScriptPlanResolver {
        fn resolve(
            &self,
            driver: BuiltinDriver,
            _action: InstallAction,
            _configured_binary: Option<PathBuf>,
        ) -> Pin<Box<dyn Future<Output = Result<ResolvedExecution, String>> + Send>> {
            let plan = self
                .scripts
                .lock()
                .unwrap()
                .get(&driver)
                .cloned()
                .ok_or_else(|| format!("missing test script for {}", driver.as_str()));
            Box::pin(async move { plan })
        }
    }

    fn node_script_spec(js: &str) -> CommandSpec {
        let node =
            support_process::resolve_executable("node", None, support_process::native_entry)
                .expect("node must be available in test environment")
                .to_string_lossy()
                .into_owned();
        CommandSpec {
            program: node,
            args: vec!["-e".into(), js.into()],
            env: Vec::new(),
            prepend_path_dir: None,
            display_summary: "test node script".into(),
            requires_node_npm: false,
        }
    }

    /// Verifies concurrent enqueues run strictly serially (task 1 running, task 2 queued then running)
    /// and invokes the post-success hook on each completed task.
    #[tokio::test]
    async fn executes_concurrent_requests_serially_and_fires_post_success_hook() {
        let resolver = Arc::new(ScriptPlanResolver::new(vec![
            (
                BuiltinDriver::Claude,
                ResolvedExecution::Run(node_script_spec(
                    r#"console.log("claude-start"); setTimeout(() => { console.log("claude-done"); }, 220);"#,
                )),
            ),
            (
                BuiltinDriver::Pi,
                ResolvedExecution::Run(node_script_spec(
                    r#"console.log("pi-start"); setTimeout(() => { console.log("pi-done"); }, 60);"#,
                )),
            ),
        ]));

        let engine = InstallerEngine::new(
            resolver,
            ProcessRunConfig {
                timeout: Duration::from_secs(10),
                throttle_interval: Duration::from_millis(10),
                max_log_bytes: MAX_LOG_BYTES,
                extra_secrets: Vec::new(),
            },
        );

        let events = Arc::new(Mutex::new(Vec::<ProviderInstallProgressEvent>::new()));
        let events_sink = events.clone();
        engine.set_event_sink(Arc::new(move |ev| {
            events_sink.lock().unwrap().push(ev);
        }));

        let post_calls = Arc::new(AtomicUsize::new(0));
        let post_calls_hook = post_calls.clone();
        engine.set_post_success_hook(Arc::new(move |driver, _inst| {
            let count = post_calls_hook.clone();
            Box::pin(async move {
                count.fetch_add(1, Ordering::SeqCst);
                Some(ProviderStatus::available(
                    format!("{}-2.0.0", driver.as_str()),
                    None,
                    ProviderAuthStatus::Unknown { detail: None },
                ))
            })
        }));

        let h1 = engine
            .enqueue(BuiltinDriver::Claude, Some("claude".into()), InstallAction::Install, None)
            .unwrap();
        let h2 = engine
            .enqueue(BuiltinDriver::Pi, Some("pi".into()), InstallAction::Upgrade, None)
            .unwrap();

        assert_eq!(h1.stage, InstallStage::Running);
        assert_eq!(h1.queue_position, 0);
        assert_eq!(h2.stage, InstallStage::Queued);
        assert_eq!(h2.queue_position, 1);

        // Wait until both tasks reach terminal state.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let snap = engine.snapshot();
            if snap.active.is_none() && snap.queued.is_empty() && post_calls.load(Ordering::SeqCst) == 2 {
                break;
            }
            assert!(tokio::time::Instant::now() < deadline, "serial queue timed out");
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        let recorded = events.lock().unwrap();
        let first_done_idx = recorded
            .iter()
            .position(|e| e.task_id == h1.task_id && e.stage == InstallStage::Succeeded)
            .expect("task 1 must succeed");
        let second_queued_idx = recorded
            .iter()
            .position(|e| e.task_id == h2.task_id && e.stage == InstallStage::Queued)
            .expect("task 2 must emit queued");
        let second_running_idx = recorded
            .iter()
            .position(|e| e.task_id == h2.task_id && e.stage == InstallStage::Running)
            .expect("task 2 must transition to running");
        let second_done_idx = recorded
            .iter()
            .position(|e| e.task_id == h2.task_id && e.stage == InstallStage::Succeeded)
            .expect("task 2 must succeed");

        assert!(second_queued_idx < second_running_idx);
        assert!(
            first_done_idx < second_running_idx,
            "task 2 must not start running until task 1 completes"
        );
        assert!(second_running_idx < second_done_idx);
        assert!(recorded[first_done_idx].refreshed_status.is_some());
        assert!(recorded[second_done_idx].refreshed_status.is_some());
        assert_eq!(post_calls.load(Ordering::SeqCst), 2);
    }

    /// Verifies manual-only fallback returns `ManualUpdateGuidance` without invoking post-success hook.
    #[tokio::test]
    async fn manual_only_plan_emits_guidance_and_skips_post_success() {
        let guidance = ManualUpdateGuidance {
            manager: "Nix".into(),
            command: "nix profile upgrade 'claude'".into(),
            reason: "Managed by Nix".into(),
        };
        let resolver = Arc::new(ScriptPlanResolver::new(vec![(
            BuiltinDriver::Claude,
            ResolvedExecution::ManualOnly(guidance.clone()),
        )]));
        let engine = InstallerEngine::new(resolver, ProcessRunConfig::default());
        let events = Arc::new(Mutex::new(Vec::<ProviderInstallProgressEvent>::new()));
        let sink = events.clone();
        engine.set_event_sink(Arc::new(move |ev| sink.lock().unwrap().push(ev)));

        let post_calls = Arc::new(AtomicUsize::new(0));
        let post_calls_hook = post_calls.clone();
        engine.set_post_success_hook(Arc::new(move |_, _| {
            post_calls_hook.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { None })
        }));

        let handle = engine
            .enqueue(BuiltinDriver::Claude, None, InstallAction::Upgrade, None)
            .unwrap();

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let snap = engine.snapshot();
            if snap.active.is_none() && snap.recent.is_some() {
                break;
            }
            assert!(tokio::time::Instant::now() < deadline);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        let recorded = events.lock().unwrap();
        let terminal = recorded
            .iter()
            .find(|e| e.task_id == handle.task_id && e.stage == InstallStage::Failed)
            .expect("expected failed terminal event with manual guidance");
        assert_eq!(terminal.manual_fallback, Some(guidance));
        assert_eq!(post_calls.load(Ordering::SeqCst), 0);
    }

    /// Verifies the exit barrier cancels queued tasks, terminates the active process tree cleanly,
    /// waits for settlement, and rejects new enqueues afterward.
    #[tokio::test]
    async fn exit_barrier_cancels_active_and_queued_tasks_without_orphans() {
        let long_script = r#"
const { spawn } = require("node:child_process");
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 30000);"], { stdio: "ignore" });
console.log("READY:" + process.pid + ":" + grand.pid);
setInterval(() => {}, 30000);
"#;
        let resolver = Arc::new(ScriptPlanResolver::new(vec![
            (BuiltinDriver::Codex, ResolvedExecution::Run(node_script_spec(long_script))),
            (BuiltinDriver::OpenCode, ResolvedExecution::Run(node_script_spec(long_script))),
        ]));
        let engine = InstallerEngine::new(
            resolver,
            ProcessRunConfig {
                timeout: Duration::from_secs(30),
                throttle_interval: Duration::from_millis(10),
                max_log_bytes: MAX_LOG_BYTES,
                extra_secrets: Vec::new(),
            },
        );

        let (ready_tx, ready_rx) = oneshot::channel::<(u32, u32)>();
        let ready_tx = Arc::new(Mutex::new(Some(ready_tx)));
        let events = Arc::new(Mutex::new(Vec::<ProviderInstallProgressEvent>::new()));
        let events_sink = events.clone();

        engine.set_event_sink(Arc::new(move |ev| {
            if let Some(ref msg) = ev.message
                && let Some(rest) = msg.strip_prefix("READY:")
            {
                let mut parts = rest.split(':');
                if let (Some(p1), Some(p2)) = (parts.next(), parts.next())
                    && let (Ok(c), Ok(g)) = (p1.parse::<u32>(), p2.parse::<u32>())
                    && let Some(tx) = ready_tx.lock().unwrap().take()
                {
                    let _ = tx.send((c, g));
                }
            }
            events_sink.lock().unwrap().push(ev);
        }));

        let h1 = engine
            .enqueue(BuiltinDriver::Codex, None, InstallAction::Install, None)
            .unwrap();
        let h2 = engine
            .enqueue(BuiltinDriver::OpenCode, None, InstallAction::Install, None)
            .unwrap();

        let (child_pid, grand_pid) = timeout(Duration::from_secs(5), ready_rx)
            .await
            .expect("active task never became ready")
            .unwrap();

        engine.cancel_all_and_wait(Duration::from_secs(4)).await;

        let snap = engine.snapshot();
        assert!(snap.active.is_none());
        assert!(snap.queued.is_empty());

        // Subsequent enqueues must be rejected once shutdown started.
        assert!(
            engine
                .enqueue(BuiltinDriver::Pi, None, InstallAction::Install, None)
                .is_err()
        );

        // Both active and queued tasks must have reached `cancelled` terminal state.
        let recorded = events.lock().unwrap();
        assert!(
            recorded
                .iter()
                .any(|e| e.task_id == h1.task_id && e.stage == InstallStage::Cancelled)
        );
        assert!(
            recorded
                .iter()
                .any(|e| e.task_id == h2.task_id && e.stage == InstallStage::Cancelled)
        );

        // Wait briefly for OS process table cleanup and confirm zero orphans.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while (super::super::process::is_pid_alive(child_pid)
            || super::super::process::is_pid_alive(grand_pid))
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!super::super::process::is_pid_alive(child_pid));
        assert!(!super::super::process::is_pid_alive(grand_pid));
    }

    /// Verifies cancelling a queued task removes it immediately without disrupting the active task,
    /// and cancelling an active task terminates it and advances the next queued task.
    #[tokio::test]
    async fn cancels_queued_and_active_tasks_independently() {
        let resolver = Arc::new(ScriptPlanResolver::new(vec![
            (
                BuiltinDriver::Claude,
                ResolvedExecution::Run(node_script_spec(
                    r#"console.log("t1-running"); setInterval(() => {}, 30000);"#,
                )),
            ),
            (
                BuiltinDriver::Codex,
                ResolvedExecution::Run(node_script_spec(r#"console.log("t2-should-not-run");"#)),
            ),
            (
                BuiltinDriver::Pi,
                ResolvedExecution::Run(node_script_spec(r#"console.log("t3-ran");"#)),
            ),
        ]));
        let engine = InstallerEngine::new(
            resolver,
            ProcessRunConfig {
                timeout: Duration::from_secs(10),
                throttle_interval: Duration::from_millis(10),
                max_log_bytes: MAX_LOG_BYTES,
                extra_secrets: Vec::new(),
            },
        );

        let (t1_ready_tx, t1_ready_rx) = oneshot::channel::<()>();
        let t1_ready_tx = Arc::new(Mutex::new(Some(t1_ready_tx)));
        let events = Arc::new(Mutex::new(Vec::<ProviderInstallProgressEvent>::new()));
        let sink = events.clone();
        engine.set_event_sink(Arc::new(move |ev| {
            if ev.message.as_deref() == Some("t1-running")
                && let Some(tx) = t1_ready_tx.lock().unwrap().take()
            {
                let _ = tx.send(());
            }
            sink.lock().unwrap().push(ev);
        }));

        let h1 = engine
            .enqueue(BuiltinDriver::Claude, None, InstallAction::Install, None)
            .unwrap();
        let h2 = engine
            .enqueue(BuiltinDriver::Codex, None, InstallAction::Install, None)
            .unwrap();
        let h3 = engine
            .enqueue(BuiltinDriver::Pi, None, InstallAction::Install, None)
            .unwrap();

        timeout(Duration::from_secs(5), t1_ready_rx)
            .await
            .expect("task 1 did not start")
            .unwrap();

        // Cancel queued task 2 first.
        assert!(engine.cancel(&h2.task_id));
        assert!(!engine.cancel(&h2.task_id));

        // Now cancel active task 1 so task 3 advances and succeeds.
        assert!(engine.cancel(&h1.task_id));

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let snap = engine.snapshot();
            if snap.active.is_none()
                && snap.queued.is_empty()
                && snap
                    .recent
                    .as_ref()
                    .is_some_and(|r| r.task_id == h3.task_id && r.stage == InstallStage::Succeeded)
            {
                break;
            }
            assert!(tokio::time::Instant::now() < deadline, "task 3 did not complete");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        let recorded = events.lock().unwrap();
        assert!(
            recorded
                .iter()
                .any(|e| e.task_id == h1.task_id && e.stage == InstallStage::Cancelled)
        );
        assert!(
            recorded
                .iter()
                .any(|e| e.task_id == h2.task_id && e.stage == InstallStage::Cancelled)
        );
        assert!(
            !recorded
                .iter()
                .any(|e| e.task_id == h2.task_id && e.stage == InstallStage::Running)
        );
        assert!(
            recorded
                .iter()
                .any(|e| e.task_id == h3.task_id && e.stage == InstallStage::Succeeded)
        );
    }

    /// Step 13 installer boundary sample: locks production constants (20-min timeout, 200-char cap,
    /// 64 KiB log cap, 150 ms throttle), verifies 64 KiB rolling eviction & secret redaction across
    /// `InstallerSnapshot` + progress events, and verifies timeout process-tree cleanup with zero orphans.
    #[tokio::test]
    async fn step13_installer_bounds_constants_64kib_eviction_and_timeout_recovery() {
        use super::super::{
            process::DEFAULT_INSTALL_TIMEOUT,
            progress::{MAX_LINE_CHARS, OUTPUT_THROTTLE},
        };

        // Lock production capacity & timeout constants to Spec #40 / ROADMAP Step 13.
        assert_eq!(DEFAULT_INSTALL_TIMEOUT, Duration::from_secs(20 * 60));
        assert_eq!(MAX_LINE_CHARS, 200);
        assert_eq!(MAX_LOG_BYTES, 64 * 1024);
        assert_eq!(OUTPUT_THROTTLE, Duration::from_millis(150));

        // 1. At-limit & over-limit log stream + secret redaction through `InstallerEngine`.
        let custom_secret = "Step13InstallerVaultSecret9988";
        let burst_script = format!(
            r#"
console.log("exact200:" + "a".repeat(191));
console.log("over200:" + "b".repeat(240));
console.log("OPENAI_API_KEY=sk-proj-installerleak1234567890 vault={custom_secret}");
for (let i = 0; i < 650; i++) {{
  console.log("burst-" + String(i).padStart(4, "0") + "-" + "x".repeat(120));
}}
"#
        );
        let hang_script = r#"
const { spawn } = require("node:child_process");
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 30000);"], { stdio: "ignore" });
console.log("HANG_PIDS:" + process.pid + ":" + grand.pid);
setInterval(() => {}, 30000);
"#;

        let resolver = Arc::new(ScriptPlanResolver::new(vec![
            (
                BuiltinDriver::Claude,
                ResolvedExecution::Run(node_script_spec(&burst_script)),
            ),
            (
                BuiltinDriver::Codex,
                ResolvedExecution::Run(node_script_spec(hang_script)),
            ),
        ]));

        let engine = InstallerEngine::new(
            resolver,
            ProcessRunConfig {
                timeout: Duration::from_secs(10),
                throttle_interval: OUTPUT_THROTTLE,
                max_log_bytes: MAX_LOG_BYTES,
                extra_secrets: vec![custom_secret.into()],
            },
        );
        let events = Arc::new(Mutex::new(Vec::<ProviderInstallProgressEvent>::new()));
        let sink = events.clone();
        engine.set_event_sink(Arc::new(move |ev| sink.lock().unwrap().push(ev)));

        let h_burst = engine
            .enqueue(
                BuiltinDriver::Claude,
                Some("claude".into()),
                InstallAction::Install,
                None,
            )
            .unwrap();

        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        let snap = loop {
            let s = engine.snapshot();
            if s.active.is_none()
                && s.recent
                    .as_ref()
                    .is_some_and(|r| r.task_id == h_burst.task_id && r.stage == InstallStage::Succeeded)
            {
                break s;
            }
            assert!(tokio::time::Instant::now() < deadline, "burst install timed out");
            tokio::time::sleep(Duration::from_millis(20)).await;
        };

        assert!(snap.log_truncated, "650+ 130B lines must exceed 64 KiB cap");
        let total_bytes: usize = snap.log_lines.iter().map(String::len).sum();
        assert!(total_bytes <= MAX_LOG_BYTES);
        for line in &snap.log_lines {
            assert!(line.chars().count() <= MAX_LINE_CHARS);
            assert!(!line.contains("sk-proj-installerleak1234567890"));
            assert!(!line.contains(custom_secret));
        }
        let emitted = events.lock().unwrap();
        for ev in emitted.iter() {
            let serialized = serde_json::to_string(ev).unwrap();
            assert!(!serialized.contains("sk-proj-installerleak1234567890"));
            assert!(!serialized.contains(custom_secret));
        }

        // 2. Timeout boundary through `InstallerEngine`: kills child + grandchild and emits Failed.
        let timeout_resolver = Arc::new(ScriptPlanResolver::new(vec![(
            BuiltinDriver::Codex,
            ResolvedExecution::Run(node_script_spec(hang_script)),
        )]));
        let timeout_engine = InstallerEngine::new(
            timeout_resolver,
            ProcessRunConfig {
                timeout: Duration::from_millis(650),
                throttle_interval: Duration::from_millis(10),
                max_log_bytes: MAX_LOG_BYTES,
                extra_secrets: Vec::new(),
            },
        );
        let pids = Arc::new(Mutex::new(None::<(u32, u32)>));
        let pids_sink = pids.clone();
        let timeout_events = Arc::new(Mutex::new(Vec::<ProviderInstallProgressEvent>::new()));
        let timeout_sink = timeout_events.clone();
        timeout_engine.set_event_sink(Arc::new(move |ev| {
            if let Some(ref msg) = ev.message
                && let Some(rest) = msg.strip_prefix("HANG_PIDS:")
            {
                let mut parts = rest.split(':');
                if let (Some(p1), Some(p2)) = (parts.next(), parts.next())
                    && let (Ok(c), Ok(g)) = (p1.parse::<u32>(), p2.parse::<u32>())
                {
                    *pids_sink.lock().unwrap() = Some((c, g));
                }
            }
            timeout_sink.lock().unwrap().push(ev);
        }));

        let h_timeout = timeout_engine
            .enqueue(BuiltinDriver::Codex, None, InstallAction::Upgrade, None)
            .unwrap();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
        loop {
            let s = timeout_engine.snapshot();
            if s.active.is_none()
                && s.recent
                    .as_ref()
                    .is_some_and(|r| r.task_id == h_timeout.task_id && r.stage == InstallStage::Failed)
            {
                break;
            }
            assert!(tokio::time::Instant::now() < deadline, "timeout test did not settle");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let terminal = timeout_events
            .lock()
            .unwrap()
            .iter()
            .find(|e| e.task_id == h_timeout.task_id && e.stage == InstallStage::Failed)
            .cloned()
            .expect("expected Failed terminal event on timeout");
        assert!(
            terminal.error.as_deref().unwrap_or("").contains("超时"),
            "expected timeout explanation, got: {:?}",
            terminal.error
        );
        if let Some((child_pid, grand_pid)) = *pids.lock().unwrap() {
            let cleanup_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            while (super::super::process::is_pid_alive(child_pid)
                || super::super::process::is_pid_alive(grand_pid))
                && tokio::time::Instant::now() < cleanup_deadline
            {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            assert!(!super::super::process::is_pid_alive(child_pid));
            assert!(!super::super::process::is_pid_alive(grand_pid));
        }
    }
}
