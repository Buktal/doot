//! Serial worker loop and per-job subprocess execution helpers for `InstallerEngine`.

use std::sync::{Arc, Mutex};

use pamu_agent_runtime::{
    host_contracts::{
        BuiltinDriver, InstallAction, InstallStage, InstallTaskSummary, ManualUpdateGuidance,
        ProviderInstallProgressEvent,
    },
    model::ProviderStatus,
};
use tokio::sync::oneshot;

use super::{
    super::{
        process::{ProcessOutcome, StreamCollector, run_managed_command},
        progress::{MAX_LOG_BYTES, scrub_secrets},
    },
    ActiveJob, InstallerEngine, QueuedJob, ResolvedExecution, now_ms,
};

impl InstallerEngine {
    /// Drains queued jobs strictly one by one until empty, guaranteeing global serial execution.
    pub(super) async fn run_worker_loop(&self) {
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
    pub(super) fn emit(&self, event: ProviderInstallProgressEvent) {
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
