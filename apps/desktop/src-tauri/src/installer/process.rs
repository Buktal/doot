//! Controlled subprocess runner for provider install/upgrade commands.
//! Enforces process-tree ownership (Win32 Job Object + `taskkill /T /F` fallback on Windows;
//! Unix `setsid()` session/group isolation + `killpg` on Unix), 20-minute default timeout,
//! secret-safe environment sanitization, 64 KiB rolling logs, and 150 ms throttled output.

use std::{
    env,
    ffi::OsString,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

#[cfg(windows)]
use doot_adapter_support::process::ManagedChild;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    sync::oneshot,
    time::timeout,
};

use super::{
    channels::CommandSpec,
    progress::{
        MAX_LOG_BYTES, OUTPUT_THROTTLE, OutputThrottle, RollingLogBuffer, clean_progress_line,
    },
};

/// Default single-operation wall-clock timeout budget (20 minutes).
pub const DEFAULT_INSTALL_TIMEOUT: Duration = Duration::from_secs(20 * 60);

/// Maximum time spent draining pipe readers after normal child exit.
const PIPE_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// Sensitive environment variables stripped before spawning any third-party installer script.
const STRIPPED_SECRET_ENV_VARS: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OPENCODE_SERVER_PASSWORD",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "NPM_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
];

/// Configurable execution bounds for `run_managed_command` (injectable for deterministic tests).
#[derive(Clone, Debug)]
pub struct ProcessRunConfig {
    pub timeout: Duration,
    pub throttle_interval: Duration,
    pub max_log_bytes: usize,
    pub extra_secrets: Vec<String>,
}

impl Default for ProcessRunConfig {
    fn default() -> Self {
        Self {
            timeout: DEFAULT_INSTALL_TIMEOUT,
            throttle_interval: OUTPUT_THROTTLE,
            max_log_bytes: MAX_LOG_BYTES,
            extra_secrets: Vec::new(),
        }
    }
}

/// Terminal outcome of one supervised installer subprocess execution.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProcessOutcome {
    Succeeded,
    Failed {
        exit_code: Option<i32>,
        error: String,
    },
    Cancelled,
    TimedOut {
        limit: Duration,
    },
}

/// Shared mutable output stream state combining the 64 KiB rolling buffer and 150 ms throttle.
pub struct StreamCollector {
    pub logs: RollingLogBuffer,
    pub throttle: OutputThrottle,
    pub last_line: Option<String>,
}

impl StreamCollector {
    /// Creates a stream collector with the configured log cap and throttle interval.
    pub fn new(max_log_bytes: usize, throttle_interval: Duration) -> Self {
        Self {
            logs: RollingLogBuffer::new(max_log_bytes),
            throttle: OutputThrottle::new(throttle_interval),
            last_line: None,
        }
    }

    /// Records a sanitized line in the rolling log buffer and returns `Some(line)` if throttle allows emission.
    pub fn ingest(&mut self, cleaned: String) -> Option<String> {
        self.last_line = Some(cleaned.clone());
        self.logs.push(cleaned.clone());
        self.throttle.offer(cleaned)
    }

    /// Flushes any trailing line held by the output throttle.
    pub fn flush(&mut self) -> Option<String> {
        self.throttle.flush()
    }
}

/// Cross-platform isolated subprocess wrapper guaranteeing full process-tree termination.
struct IsolatedChild {
    #[cfg(windows)]
    inner: ManagedChild,
    #[cfg(unix)]
    inner: tokio::process::Child,
    pid: Option<u32>,
}

impl IsolatedChild {
    /// Spawns `command` inside an OS-enforced process tree boundary.
    fn spawn(mut command: Command) -> Result<Self, String> {
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
            let inner =
                ManagedChild::spawn(command).map_err(|err| format!("无法启动安装进程：{err}"))?;
            let pid = inner.id();
            Ok(Self { inner, pid })
        }

        #[cfg(unix)]
        {
            // Use setsid() so the child leads a new session and process group detached from any TTY,
            // preventing SIGTTIN/SIGTTOU stalls and allowing killpg(-pid, SIGKILL) tree cleanup.
            // SAFETY: `setsid` is async-signal-safe and runs in the forked child before exec.
            unsafe {
                command.pre_exec(|| {
                    if libc::setsid() == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
            let inner = command
                .spawn()
                .map_err(|err| format!("无法启动安装进程：{err}"))?;
            let pid = inner.id();
            Ok(Self { inner, pid })
        }
    }

    /// Takes the child's stdout handle.
    fn take_stdout(&mut self) -> Option<tokio::process::ChildStdout> {
        #[cfg(windows)]
        {
            self.inner.take_stdout()
        }
        #[cfg(unix)]
        {
            self.inner.stdout.take()
        }
    }

    /// Takes the child's stderr handle.
    fn take_stderr(&mut self) -> Option<tokio::process::ChildStderr> {
        #[cfg(windows)]
        {
            self.inner.take_stderr()
        }
        #[cfg(unix)]
        {
            self.inner.stderr.take()
        }
    }

    /// Awaits normal exit of the direct child process.
    async fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        self.inner.wait().await
    }

    /// Forcefully terminates the child and all descendant processes, reaping the direct child.
    async fn kill_tree(&mut self) {
        #[cfg(windows)]
        {
            let _ = self.inner.kill_tree().await;
            if let Some(pid) = self.pid {
                // Belt-and-suspenders fallback in case Job Object assignment ever fell back.
                let _ = run_taskkill_fallback(pid).await;
            }
        }

        #[cfg(unix)]
        {
            if let Some(pid) = self.pid.and_then(|id| libc::pid_t::try_from(id).ok())
                && pid > 0
            {
                // SAFETY: `pid` is the session/process-group leader created via `setsid()` and unreaped.
                unsafe {
                    libc::killpg(pid, libc::SIGKILL);
                }
            }
            let _ = self.inner.kill().await;
            let _ = self.inner.wait().await;
        }
    }
}

#[cfg(windows)]
/// Invokes `taskkill /PID <pid> /T /F` silently as a secondary Windows process-tree kill fallback.
async fn run_taskkill_fallback(pid: u32) -> std::io::Result<()> {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut cmd = Command::new("taskkill");
    cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let _ = timeout(Duration::from_secs(3), cmd.status()).await;
    Ok(())
}

/// Builds a sanitized `tokio::process::Command` from `CommandSpec`, stripping sensitive host secrets
/// and prepending any anchored tool directory to `PATH`.
pub fn build_tokio_command(spec: &CommandSpec) -> Command {
    let mut cmd = Command::new(&spec.program);
    cmd.args(&spec.args);

    for key in STRIPPED_SECRET_ENV_VARS {
        cmd.env_remove(key);
    }

    if let Some(ref prepend_dir) = spec.prepend_path_dir {
        let mut next_path = OsString::from(prepend_dir);
        if let Some(existing) = env::var_os("PATH")
            && !existing.is_empty()
        {
            next_path.push(if cfg!(windows) { ";" } else { ":" });
            next_path.push(existing);
        }
        cmd.env("PATH", next_path);
    }

    for (key, value) in &spec.env {
        cmd.env(key, value);
    }

    cmd
}

/// Runs a `CommandSpec` under strict process-tree ownership, streaming sanitized/throttled output
/// lines to `on_output` and updating `collector`, while racing cancellation and `config.timeout`.
pub async fn run_managed_command(
    spec: &CommandSpec,
    config: ProcessRunConfig,
    mut cancel_rx: oneshot::Receiver<()>,
    collector: Arc<Mutex<StreamCollector>>,
    on_output: Arc<dyn Fn(String) + Send + Sync>,
) -> ProcessOutcome {
    let command = build_tokio_command(spec);
    let mut child = match IsolatedChild::spawn(command) {
        Ok(child) => child,
        Err(error) => {
            return ProcessOutcome::Failed {
                exit_code: None,
                error,
            };
        }
    };

    let extra_secrets = Arc::new(config.extra_secrets);
    let stdout_task = child.take_stdout().map(|pipe| {
        tokio::spawn(read_stream(
            pipe,
            collector.clone(),
            on_output.clone(),
            extra_secrets.clone(),
        ))
    });
    let stderr_task = child.take_stderr().map(|pipe| {
        tokio::spawn(read_stream(
            pipe,
            collector.clone(),
            on_output.clone(),
            extra_secrets,
        ))
    });

    let outcome = tokio::select! {
        biased;
        _ = &mut cancel_rx => {
            child.kill_tree().await;
            abort_reader_tasks(stdout_task, stderr_task);
            flush_throttled(&collector, &on_output);
            ProcessOutcome::Cancelled
        }
        _ = tokio::time::sleep(config.timeout) => {
            child.kill_tree().await;
            abort_reader_tasks(stdout_task, stderr_task);
            flush_throttled(&collector, &on_output);
            ProcessOutcome::TimedOut { limit: config.timeout }
        }
        wait_res = child.wait() => {
            drain_reader_tasks(stdout_task, stderr_task).await;
            flush_throttled(&collector, &on_output);
            match wait_res {
                Ok(status) if status.success() => ProcessOutcome::Succeeded,
                Ok(status) => {
                    let tail = collector
                        .lock()
                        .ok()
                        .and_then(|c| c.last_line.clone());
                    let code = status.code();
                    let error = match (code, tail) {
                        (Some(c), Some(line)) => format!("命令退出码 {c}：{line}"),
                        (Some(c), None) => format!("命令执行失败（退出码 {c}）"),
                        (None, Some(line)) => format!("命令异常终止：{line}"),
                        (None, None) => "命令异常终止".into(),
                    };
                    ProcessOutcome::Failed { exit_code: code, error }
                }
                Err(err) => ProcessOutcome::Failed {
                    exit_code: None,
                    error: format!("等待安装进程结束失败：{err}"),
                },
            }
        }
    };

    outcome
}

/// Streams chunks from stdout or stderr, splitting on `\r` and `\n` and emitting cleaned throttled lines.
async fn read_stream<R: AsyncRead + Unpin>(
    mut pipe: R,
    collector: Arc<Mutex<StreamCollector>>,
    on_output: Arc<dyn Fn(String) + Send + Sync>,
    extra_secrets: Arc<Vec<String>>,
) {
    let mut chunk = [0u8; 8192];
    let mut pending = Vec::new();
    loop {
        let n = match pipe.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        for &byte in &chunk[..n] {
            if byte == b'\n' || byte == b'\r' {
                dispatch_raw_line(&pending, &collector, &on_output, &extra_secrets);
                pending.clear();
            } else {
                // Bound raw un-terminated line accumulation to 16 KiB so pathological output cannot OOM.
                if pending.len() < 16 * 1024 {
                    pending.push(byte);
                }
            }
        }
    }
    dispatch_raw_line(&pending, &collector, &on_output, &extra_secrets);
}

/// Cleans, scrubs, buffers, and throttles one raw byte line from child output.
fn dispatch_raw_line(
    bytes: &[u8],
    collector: &Arc<Mutex<StreamCollector>>,
    on_output: &Arc<dyn Fn(String) + Send + Sync>,
    extra_secrets: &[String],
) {
    if bytes.is_empty() {
        return;
    }
    let decoded = String::from_utf8_lossy(bytes);
    let Some(cleaned) = clean_progress_line(&decoded, extra_secrets) else {
        return;
    };
    let to_emit = {
        let mut guard = collector
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.ingest(cleaned)
    };
    if let Some(line) = to_emit {
        on_output(line);
    }
}

/// Flushes any trailing line held in the throttle buffer before terminal settlement.
fn flush_throttled(
    collector: &Arc<Mutex<StreamCollector>>,
    on_output: &Arc<dyn Fn(String) + Send + Sync>,
) {
    let trailing = {
        let mut guard = collector
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.flush()
    };
    if let Some(line) = trailing {
        on_output(line);
    }
}

/// Aborts stdout/stderr reader tasks immediately after forced termination.
fn abort_reader_tasks(
    stdout_task: Option<tokio::task::JoinHandle<()>>,
    stderr_task: Option<tokio::task::JoinHandle<()>>,
) {
    if let Some(handle) = stdout_task {
        handle.abort();
    }
    if let Some(handle) = stderr_task {
        handle.abort();
    }
}

/// Awaits stdout/stderr reader completion up to `PIPE_DRAIN_TIMEOUT` after normal child exit.
async fn drain_reader_tasks(
    stdout_task: Option<tokio::task::JoinHandle<()>>,
    stderr_task: Option<tokio::task::JoinHandle<()>>,
) {
    if let Some(handle) = stdout_task {
        let _ = timeout(PIPE_DRAIN_TIMEOUT, handle).await;
    }
    if let Some(handle) = stderr_task {
        let _ = timeout(PIPE_DRAIN_TIMEOUT, handle).await;
    }
}

#[cfg(test)]
/// Checks whether an OS process with the given PID is currently alive.
pub(crate) fn is_pid_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        let mut cmd = std::process::Command::new("tasklist");
        cmd.args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"]);
        let Ok(output) = cmd.output() else {
            return false;
        };
        let text = String::from_utf8_lossy(&output.stdout);
        text.contains(&format!("\"{pid}\""))
    }
    #[cfg(unix)]
    {
        // SAFETY: Signal 0 only tests process existence without delivering a signal.
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }
}

#[cfg(test)]
mod tests {
    use doot_adapter_support::process as support_process;

    use super::*;

    /// Resolves local `node` executable for deterministic cross-platform subprocess tests.
    fn node_bin() -> String {
        support_process::resolve_executable("node", None, support_process::native_entry)
            .expect("node must be available in test environment")
            .to_string_lossy()
            .into_owned()
    }

    /// Verifies streaming output applies 200-char line truncation, 64 KiB rolling eviction,
    /// 150 ms throttling with final flush, and secret redaction.
    #[tokio::test]
    async fn streams_cleaned_bounded_output_and_scrubs_secrets() {
        let script = r#"
console.log("first-line ANTHROPIC_API_KEY=sk-ant-secretvalue1234567890");
console.log("x".repeat(260));
for (let i = 0; i < 600; i++) {
  console.log(`chunk-${String(i).padStart(4, "0")}-${"z".repeat(120)}`);
}
console.error("final-stderr-line");
"#;
        let spec = CommandSpec {
            program: node_bin(),
            args: vec!["-e".into(), script.into()],
            env: Vec::new(),
            prepend_path_dir: None,
            display_summary: "fake output test".into(),
            requires_node_npm: false,
        };
        let collector = Arc::new(Mutex::new(StreamCollector::new(
            MAX_LOG_BYTES,
            Duration::from_millis(150),
        )));
        let emitted = Arc::new(Mutex::new(Vec::<String>::new()));
        let emitted_sink = emitted.clone();
        let (_tx, rx) = oneshot::channel();

        let outcome = run_managed_command(
            &spec,
            ProcessRunConfig {
                timeout: Duration::from_secs(15),
                throttle_interval: Duration::from_millis(150),
                max_log_bytes: MAX_LOG_BYTES,
                extra_secrets: Vec::new(),
            },
            rx,
            collector.clone(),
            Arc::new(move |line| emitted_sink.lock().unwrap().push(line)),
        )
        .await;

        assert_eq!(outcome, ProcessOutcome::Succeeded);

        let guard = collector.lock().unwrap();
        assert!(guard.logs.is_truncated(), "600+ lines should exceed 64 KiB");
        assert!(guard.logs.total_bytes() <= MAX_LOG_BYTES);
        for line in guard.logs.lines() {
            assert!(
                line.chars().count() <= 200,
                "line exceeded 200 chars: {line}"
            );
            assert!(!line.contains("sk-ant-secretvalue1234567890"));
        }

        let events = emitted.lock().unwrap();
        assert!(!events.is_empty());
        assert!(
            events.len() < 100,
            "150 ms throttle must coalesce 600+ rapid lines (got {})",
            events.len()
        );
        assert!(
            events
                .iter()
                .all(|l| !l.contains("sk-ant-secretvalue1234567890"))
        );
    }

    /// Verifies cancelling an active command terminates both the direct child and its grandchild process.
    #[tokio::test]
    async fn cancel_terminates_entire_process_tree_leaving_zero_orphans() {
        let script = r#"
const { spawn } = require("node:child_process");
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 30000);"], { stdio: "ignore" });
console.log("PIDS:" + process.pid + ":" + grand.pid);
setInterval(() => {}, 30000);
"#;
        let spec = CommandSpec {
            program: node_bin(),
            args: vec!["-e".into(), script.into()],
            env: Vec::new(),
            prepend_path_dir: None,
            display_summary: "cancel tree test".into(),
            requires_node_npm: false,
        };
        let collector = Arc::new(Mutex::new(StreamCollector::new(
            MAX_LOG_BYTES,
            Duration::from_millis(10),
        )));
        let (pids_tx, pids_rx) = oneshot::channel::<(u32, u32)>();
        let pids_tx = Arc::new(Mutex::new(Some(pids_tx)));
        let (cancel_tx, cancel_rx) = oneshot::channel();

        let task = tokio::spawn(async move {
            run_managed_command(
                &spec,
                ProcessRunConfig {
                    timeout: Duration::from_secs(30),
                    throttle_interval: Duration::from_millis(10),
                    max_log_bytes: MAX_LOG_BYTES,
                    extra_secrets: Vec::new(),
                },
                cancel_rx,
                collector,
                Arc::new(move |line| {
                    if let Some(rest) = line.strip_prefix("PIDS:") {
                        let mut parts = rest.split(':');
                        if let (Some(p1), Some(p2)) = (parts.next(), parts.next())
                            && let (Ok(child_pid), Ok(grand_pid)) =
                                (p1.parse::<u32>(), p2.parse::<u32>())
                            && let Some(tx) = pids_tx.lock().unwrap().take()
                        {
                            let _ = tx.send((child_pid, grand_pid));
                        }
                    }
                }),
            )
            .await
        });

        let (child_pid, grand_pid) = timeout(Duration::from_secs(5), pids_rx)
            .await
            .expect("timed out waiting for spawned PIDs")
            .unwrap();
        assert!(is_pid_alive(child_pid));
        assert!(is_pid_alive(grand_pid));

        // Cancel mid-flight and confirm prompt process-tree cleanup.
        let _ = cancel_tx.send(());
        let outcome = timeout(Duration::from_secs(5), task)
            .await
            .expect("cancel did not settle promptly")
            .unwrap();
        assert_eq!(outcome, ProcessOutcome::Cancelled);

        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while (is_pid_alive(child_pid) || is_pid_alive(grand_pid))
            && tokio::time::Instant::now() < deadline
        {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!is_pid_alive(child_pid), "child {child_pid} leaked");
        assert!(!is_pid_alive(grand_pid), "grandchild {grand_pid} leaked");
    }

    /// Verifies exceeding the operation timeout kills both child and grandchild and returns `TimedOut`.
    #[tokio::test]
    async fn timeout_kills_entire_process_tree_and_returns_timed_out() {
        let script = r#"
const { spawn } = require("node:child_process");
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 30000);"], { stdio: "ignore" });
console.log("PIDS:" + process.pid + ":" + grand.pid);
setInterval(() => {}, 30000);
"#;
        let spec = CommandSpec {
            program: node_bin(),
            args: vec!["-e".into(), script.into()],
            env: Vec::new(),
            prepend_path_dir: None,
            display_summary: "timeout tree test".into(),
            requires_node_npm: false,
        };
        let collector = Arc::new(Mutex::new(StreamCollector::new(
            MAX_LOG_BYTES,
            Duration::from_millis(10),
        )));
        let pids = Arc::new(Mutex::new(None::<(u32, u32)>));
        let pids_sink = pids.clone();
        let (_cancel_tx, cancel_rx) = oneshot::channel();
        let started = std::time::Instant::now();

        let outcome = run_managed_command(
            &spec,
            ProcessRunConfig {
                timeout: Duration::from_millis(600),
                throttle_interval: Duration::from_millis(10),
                max_log_bytes: MAX_LOG_BYTES,
                extra_secrets: Vec::new(),
            },
            cancel_rx,
            collector,
            Arc::new(move |line| {
                if let Some(rest) = line.strip_prefix("PIDS:") {
                    let mut parts = rest.split(':');
                    if let (Some(p1), Some(p2)) = (parts.next(), parts.next())
                        && let (Ok(c), Ok(g)) = (p1.parse::<u32>(), p2.parse::<u32>())
                    {
                        *pids_sink.lock().unwrap() = Some((c, g));
                    }
                }
            }),
        )
        .await;

        assert_eq!(
            outcome,
            ProcessOutcome::TimedOut {
                limit: Duration::from_millis(600)
            }
        );
        assert!(started.elapsed() < Duration::from_secs(5));

        let captured_pids = *pids.lock().unwrap();
        if let Some((child_pid, grand_pid)) = captured_pids {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            while (is_pid_alive(child_pid) || is_pid_alive(grand_pid))
                && tokio::time::Instant::now() < deadline
            {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            assert!(
                !is_pid_alive(child_pid),
                "timed-out child {child_pid} leaked"
            );
            assert!(
                !is_pid_alive(grand_pid),
                "timed-out grandchild {grand_pid} leaked"
            );
        }
    }
}
