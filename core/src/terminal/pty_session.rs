//! Single-session PTY lifecycle coordinator owning session metadata, bounded scrollback,
//! subscriber backpressure fan-out, and independent reader/coalescer/waiter threads.

use std::{
    io::Read,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

use doot_adapter_support::process::ManagedProcessGuard;
use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use uuid::Uuid;

use crate::{RuntimeError, time::now_epoch_millis};

#[cfg(windows)]
use super::live_pty::find_subslice;
use super::{
    backpressure::{SubscriberHub, TerminalSubscription},
    live_pty::LivePty,
    model::{
        TERMINAL_MICRO_BATCH_MAX_BYTES, TerminalPolicy, TerminalSessionInfo, TerminalSnapshot,
        TerminalStatus, TerminalStreamEvent,
    },
    scrollback::{IncrementalUtf8Decoder, ScrollbackBuffer},
    shell::apply_clean_terminal_env,
};

/// Maximum wait for the reader/coalescer pipeline to flush trailing bytes after child exit.
const READER_DRAIN_TIMEOUT: Duration = Duration::from_millis(500);

/// Maximum wait after force-killing a stubborn PTY tree before settling state defensively.
const FORCE_KILL_SETTLE_TIMEOUT: Duration = Duration::from_secs(2);

/// Read chunk buffer size for blocking PTY reads.
const PTY_READ_CHUNK_BYTES: usize = 4096;

/// Bounded raw-chunk channel depth between the blocking reader thread and the micro-batch coalescer.
const RAW_CHUNK_CHANNEL_DEPTH: usize = 64;

/// Mutable metadata and bounded scrollback protected by `SessionHandle::state`.
struct SessionState {
    info: TerminalSessionInfo,
    relative_cwd: Option<String>,
    explicit_shell: Option<String>,
    seq: u64,
    scrollback: ScrollbackBuffer,
    generation: u64,
    closed: bool,
}

/// Thread-safe handle representing one managed terminal session across its create/restart/stop/close lifecycle.
pub(crate) struct SessionHandle {
    terminal_id: Uuid,
    workspace_id: Uuid,
    policy: TerminalPolicy,
    state: Mutex<SessionState>,
    live: Mutex<Option<Arc<LivePty>>>,
    subscribers: SubscriberHub,
    next_generation: AtomicU64,
}

impl SessionHandle {
    /// Creates a new session record in `Starting` state prior to spawning its OS PTY process.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        terminal_id: Uuid,
        workspace_id: Uuid,
        cwd: String,
        relative_cwd: Option<String>,
        shell: String,
        explicit_shell: Option<String>,
        label: String,
        cols: u16,
        rows: u16,
        policy: TerminalPolicy,
    ) -> Arc<Self> {
        let now_ms = now_epoch_millis();
        let info = TerminalSessionInfo {
            terminal_id,
            workspace_id,
            cwd,
            shell,
            label,
            status: TerminalStatus::Starting,
            pid: None,
            exit_code: None,
            exit_signal: None,
            cols,
            rows,
            error: None,
            created_at: now_ms,
            updated_at: now_ms,
        };
        Arc::new(Self {
            terminal_id,
            workspace_id,
            policy,
            state: Mutex::new(SessionState {
                info,
                relative_cwd,
                explicit_shell,
                seq: 0,
                scrollback: ScrollbackBuffer::new(
                    policy.scrollback_max_lines,
                    policy.scrollback_max_bytes,
                ),
                generation: 0,
                closed: false,
            }),
            live: Mutex::new(None),
            subscribers: SubscriberHub::new(policy.subscriber_max_pending_bytes),
            next_generation: AtomicU64::new(1),
        })
    }

    /// Returns the workspace identifier owning this terminal session.
    pub(crate) fn workspace_id(&self) -> Uuid {
        self.workspace_id
    }

    /// Returns the stored workspace-relative working directory specification used on restarts.
    pub(crate) fn relative_cwd(&self) -> Option<String> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .relative_cwd
            .clone()
    }

    /// Returns any explicit per-session shell override passed at creation time.
    pub(crate) fn explicit_shell(&self) -> Option<String> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .explicit_shell
            .clone()
    }

    /// Returns a cloned snapshot of the session's current metadata.
    pub(crate) fn info(&self) -> TerminalSessionInfo {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .info
            .clone()
    }

    /// Returns whether this session currently occupies an active PTY slot (`starting` or `running`).
    pub(crate) fn is_active_pty(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .info
            .status
            .is_active_pty()
    }

    /// Atomically captures a sequenced snapshot and registers a live subscriber without missing deltas.
    pub(crate) fn attach(&self) -> Result<TerminalSubscription, RuntimeError> {
        let state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.closed {
            return Err(RuntimeError::TerminalNotFound);
        }
        let (scrollback, truncated) = state.scrollback.snapshot();
        let snapshot = TerminalSnapshot {
            session: state.info.clone(),
            seq: state.seq,
            scrollback,
            truncated,
        };
        Ok(self.subscribers.subscribe(snapshot))
    }

    /// Detaches one subscriber by identifier without disturbing the running PTY.
    pub(crate) fn detach(&self, subscription_id: Uuid) {
        self.subscribers.detach(subscription_id);
    }

    /// Spawns a fresh OS PTY process for this session, attaching process-tree reclamation and reader threads.
    pub(crate) fn spawn_pty(
        self: &Arc<Self>,
        canonical_cwd: &Path,
        shell: &str,
        emit_state_event: bool,
    ) -> Result<TerminalSessionInfo, RuntimeError> {
        let (cols, rows) = {
            let state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.closed {
                return Err(RuntimeError::TerminalNotFound);
            }
            (state.info.cols, state.info.rows)
        };

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|error| RuntimeError::TerminalSpawnFailed(error.to_string()))?;

        let mut cmd = CommandBuilder::new(shell);
        cmd.cwd(canonical_cwd);
        apply_clean_terminal_env(&mut cmd);

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|error| RuntimeError::TerminalSpawnFailed(error.to_string()))?;
        // Drop slave immediately so EOF propagates cleanly on Unix when the shell exits.
        drop(pair.slave);

        let pid = child.process_id();
        let process_guard = match pid {
            Some(pid) => match ManagedProcessGuard::attach_pid(pid) {
                Ok(guard) => Some(guard),
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(RuntimeError::TerminalSpawnFailed(error));
                }
            },
            None => None,
        };

        let killer = child.clone_killer();
        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|error| RuntimeError::TerminalSpawnFailed(error.to_string()))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|error| RuntimeError::TerminalSpawnFailed(error.to_string()))?;

        let generation = self.next_generation.fetch_add(1, Ordering::AcqRel);
        let live = Arc::new(LivePty::new(
            generation,
            pair.master,
            writer,
            killer,
            process_guard,
        ));

        let (info, seq) = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.closed {
                drop(state);
                live.force_terminate_tree();
                return Err(RuntimeError::TerminalNotFound);
            }
            state.generation = generation;
            state.info.cwd = canonical_cwd.to_string_lossy().into_owned();
            state.info.shell = shell.to_string();
            state.info.status = TerminalStatus::Running;
            state.info.pid = pid;
            state.info.exit_code = None;
            state.info.exit_signal = None;
            state.info.error = None;
            state.info.updated_at = now_epoch_millis();
            state.seq = state.seq.saturating_add(1);
            (state.info.clone(), state.seq)
        };

        {
            let mut live_slot = self
                .live
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *live_slot = Some(Arc::clone(&live));
        }

        if emit_state_event {
            self.subscribers.publish(TerminalStreamEvent::StateChanged {
                session: info.clone(),
                seq,
            });
        }

        self.spawn_io_threads(Arc::clone(&live), reader, child);
        Ok(info)
    }

    /// Transitions the session into `Error` state (used when a restart fails validation or spawning).
    pub(crate) fn mark_error(&self, message: String) -> TerminalSessionInfo {
        let (info, seq) = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state.info.status = TerminalStatus::Error;
            state.info.pid = None;
            state.info.error = Some(message);
            state.info.updated_at = now_epoch_millis();
            state.seq = state.seq.saturating_add(1);
            (state.info.clone(), state.seq)
        };
        self.subscribers.publish(TerminalStreamEvent::StateChanged {
            session: info.clone(),
            seq,
        });
        info
    }

    /// Writes validated UTF-8 bytes into the active PTY stdin without holding session metadata locks.
    pub(crate) fn write_bytes(&self, data: &[u8]) -> Result<(), RuntimeError> {
        let live = {
            let state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.closed {
                return Err(RuntimeError::TerminalNotFound);
            }
            if !state.info.status.is_active_pty() {
                return Err(RuntimeError::TerminalNotRunning);
            }
            self.live
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        };
        let Some(live) = live else {
            return Err(RuntimeError::TerminalNotRunning);
        };
        if !live.write_all(data)? {
            return Err(RuntimeError::TerminalNotRunning);
        }
        Ok(())
    }

    /// Resizes the session's PTY dimensions and records the updated `{cols, rows}`.
    pub(crate) fn resize(&self, cols: u16, rows: u16) -> Result<TerminalSessionInfo, RuntimeError> {
        let (info, live) = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.closed {
                return Err(RuntimeError::TerminalNotFound);
            }
            state.info.cols = cols;
            state.info.rows = rows;
            state.info.updated_at = now_epoch_millis();
            let live = self
                .live
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone();
            (state.info.clone(), live)
        };

        if let Some(live) = live {
            live.resize(cols, rows);
        }
        Ok(info)
    }

    /// Clears the in-memory scrollback buffer and broadcasts `Cleared` to attached views.
    pub(crate) fn clear(&self) -> Result<(), RuntimeError> {
        let seq = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.closed {
                return Err(RuntimeError::TerminalNotFound);
            }
            state.scrollback.clear();
            state.seq = state.seq.saturating_add(1);
            state.seq
        };
        self.subscribers.publish(TerminalStreamEvent::Cleared {
            terminal_id: self.terminal_id,
            seq,
        });
        Ok(())
    }

    /// Gracefully stops the active PTY process and force-reclaims its OS process tree after `stop_grace_timeout`.
    /// Retains the session record and scrollback in `Exited` state.
    pub(crate) async fn stop(&self) -> Result<TerminalSessionInfo, RuntimeError> {
        let live = {
            let state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.closed {
                return Err(RuntimeError::TerminalNotFound);
            }
            self.live
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        };

        if let Some(live) = live {
            self.terminate_live_pty(&live).await;
        }
        Ok(self.info())
    }

    /// Marks the session closed, terminates and reclaims any active PTY process tree, and closes subscribers.
    pub(crate) async fn close(&self) {
        let (seq, live) = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.closed {
                return;
            }
            state.closed = true;
            state.seq = state.seq.saturating_add(1);
            let live = self
                .live
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            (state.seq, live)
        };

        if let Some(live) = live {
            self.terminate_live_pty(&live).await;
        }
        self.subscribers.close_all(self.terminal_id, seq);
    }

    /// Runs the bounded graceful-then-force-kill sequence for one `LivePty` generation.
    async fn terminate_live_pty(&self, live: &Arc<LivePty>) {
        if !live.is_exited() {
            let live_for_stop = Arc::clone(live);
            let _ = tokio::task::spawn_blocking(move || {
                live_for_stop.initiate_graceful_stop();
            })
            .await;

            let exited_gracefully =
                tokio::time::timeout(self.policy.stop_grace_timeout, live.wait_exited())
                    .await
                    .is_ok();

            if !exited_gracefully {
                let live_for_kill = Arc::clone(live);
                let _ = tokio::task::spawn_blocking(move || {
                    live_for_kill.force_terminate_tree();
                })
                .await;
                let _ = tokio::time::timeout(FORCE_KILL_SETTLE_TIMEOUT, live.wait_exited()).await;
            }
        }

        // Guarantee any lingering grandchild inside the Job Object / PGID is reclaimed before returning.
        let live_for_cleanup = Arc::clone(live);
        let _ = tokio::task::spawn_blocking(move || {
            live_for_cleanup.force_terminate_tree();
        })
        .await;

        if !live.is_exited() {
            self.finish_generation(live.generation, None, Some("SIGKILL".into()));
            live.mark_exited();
        }
    }

    /// Launches the blocking reader, micro-batch coalescer, and child-waiter threads for one PTY generation.
    fn spawn_io_threads(
        self: &Arc<Self>,
        live: Arc<LivePty>,
        mut reader: Box<dyn Read + Send>,
        mut child: Box<dyn portable_pty::Child + Send + Sync>,
    ) {
        let short_id = &self.terminal_id.simple().to_string()[..8];
        let (raw_tx, raw_rx) = mpsc::sync_channel::<Vec<u8>>(RAW_CHUNK_CHANNEL_DEPTH);

        let live_for_read = Arc::clone(&live);
        let _ = std::thread::Builder::new()
            .name(format!("doot-pty-read-{short_id}"))
            .spawn(move || {
                let mut buf = [0u8; PTY_READ_CHUNK_BYTES];
                #[cfg(windows)]
                let mut answered_initial_dsr = false;
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            #[cfg(windows)]
                            let chunk = if !answered_initial_dsr {
                                if let Some(pos) = find_subslice(&buf[..n], b"\x1b[6n") {
                                    // `portable-pty` opens ConPTY with PSEUDOCONSOLE_INHERIT_CURSOR; answer its
                                    // initial cursor-position probe once so the shell starts before any view attaches.
                                    answered_initial_dsr = true;
                                    let _ = live_for_read.write_all(b"\x1b[1;1R");
                                    let mut stripped = Vec::with_capacity(n - 4);
                                    stripped.extend_from_slice(&buf[..pos]);
                                    stripped.extend_from_slice(&buf[pos + 4..n]);
                                    stripped
                                } else {
                                    buf[..n].to_vec()
                                }
                            } else {
                                buf[..n].to_vec()
                            };
                            #[cfg(not(windows))]
                            let chunk = {
                                let _ = &live_for_read;
                                buf[..n].to_vec()
                            };
                            if !chunk.is_empty() && raw_tx.send(chunk).is_err() {
                                break;
                            }
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
            });

        let session_for_coalesce = Arc::clone(self);
        let live_for_coalesce = Arc::clone(&live);
        let batch_window = self.policy.micro_batch_window;
        let _ = std::thread::Builder::new()
            .name(format!("doot-pty-batch-{short_id}"))
            .spawn(move || {
                let mut decoder = IncrementalUtf8Decoder::default();
                while let Ok(first) = raw_rx.recv() {
                    let mut batch = decoder.decode(&first);
                    let deadline = Instant::now() + batch_window;
                    while batch.len() < TERMINAL_MICRO_BATCH_MAX_BYTES {
                        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                            break;
                        };
                        match raw_rx.recv_timeout(remaining) {
                            Ok(next) => batch.push_str(&decoder.decode(&next)),
                            Err(mpsc::RecvTimeoutError::Timeout)
                            | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        }
                    }
                    if !batch.is_empty() {
                        session_for_coalesce.push_output(live_for_coalesce.generation, batch);
                    }
                }
                let trailing = decoder.finish();
                if !trailing.is_empty() {
                    session_for_coalesce.push_output(live_for_coalesce.generation, trailing);
                }
                live_for_coalesce.mark_reader_done();
            });

        let session_for_wait = Arc::clone(self);
        let live_for_wait = Arc::clone(&live);
        let _ = std::thread::Builder::new()
            .name(format!("doot-pty-wait-{short_id}"))
            .spawn(move || {
                let (exit_code, exit_signal) = match child.wait() {
                    Ok(status) => (
                        Some(status.exit_code() as i32),
                        status.signal().map(str::to_string),
                    ),
                    Err(_) => (None, None),
                };
                live_for_wait.release_guard_after_exit();
                // Closing master triggers ConPTY final flush + EOF so all trailing output lands before `Exited`.
                live_for_wait.close_pty_handles();
                live_for_wait.wait_reader_drained(READER_DRAIN_TIMEOUT);
                session_for_wait.finish_generation(
                    live_for_wait.generation,
                    exit_code,
                    exit_signal,
                );
                live_for_wait.mark_exited();
            });
    }

    /// Appends one coalesced UTF-8 output batch to scrollback and fans it out to attached subscribers.
    fn push_output(&self, generation: u64, data: String) {
        let seq = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.closed || state.generation != generation {
                return;
            }
            state.scrollback.push(&data);
            state.seq = state.seq.saturating_add(1);
            state.seq
        };
        self.subscribers.publish(TerminalStreamEvent::Output {
            terminal_id: self.terminal_id,
            seq,
            data,
        });
    }

    /// Transitions the active generation to `Exited` and emits `StateChanged` if still current.
    fn finish_generation(
        &self,
        generation: u64,
        exit_code: Option<i32>,
        exit_signal: Option<String>,
    ) {
        let event = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.closed || state.generation != generation {
                return;
            }
            if state.info.status == TerminalStatus::Exited {
                return;
            }
            state.info.status = TerminalStatus::Exited;
            state.info.pid = None;
            state.info.exit_code = exit_code;
            state.info.exit_signal = exit_signal;
            state.info.updated_at = now_epoch_millis();
            state.seq = state.seq.saturating_add(1);
            TerminalStreamEvent::StateChanged {
                session: state.info.clone(),
                seq: state.seq,
            }
        };

        {
            let mut live_slot = self
                .live
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if live_slot
                .as_ref()
                .is_some_and(|current| current.generation == generation)
            {
                *live_slot = None;
            }
        }
        self.subscribers.publish(event);
    }
}
