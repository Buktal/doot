//! Low-level OS PTY handle ownership (`MasterPty`, stdin writer, killer, and `ManagedProcessGuard`)
//! plus graceful-stop, force-reclaim, reader-drain synchronization, and Windows ConPTY DSR detection.

use std::{
    io::Write,
    sync::{
        Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use doot_adapter_support::process::ManagedProcessGuard;
use portable_pty::{ChildKiller, MasterPty, PtySize};
use tokio::sync::Notify;

/// Active OS PTY handles and process-tree ownership for one spawned generation of a session.
pub(super) struct LivePty {
    pub(super) generation: u64,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    process_guard: Mutex<Option<ManagedProcessGuard>>,
    stop_requested: AtomicBool,
    exited: AtomicBool,
    exited_notify: Notify,
    reader_done: Mutex<bool>,
    reader_done_cv: Condvar,
}

impl LivePty {
    /// Constructs a new live PTY handle bundle for `generation`.
    pub(super) fn new(
        generation: u64,
        master: Box<dyn MasterPty + Send>,
        writer: Box<dyn Write + Send>,
        killer: Box<dyn ChildKiller + Send + Sync>,
        process_guard: Option<ManagedProcessGuard>,
    ) -> Self {
        Self {
            generation,
            master: Mutex::new(Some(master)),
            writer: Mutex::new(Some(writer)),
            killer: Mutex::new(killer),
            process_guard: Mutex::new(process_guard),
            stop_requested: AtomicBool::new(false),
            exited: AtomicBool::new(false),
            exited_notify: Notify::new(),
            reader_done: Mutex::new(false),
            reader_done_cv: Condvar::new(),
        }
    }

    /// Writes `data` directly to the PTY stdin writer if still open.
    pub(super) fn write_all(&self, data: &[u8]) -> std::io::Result<bool> {
        let mut writer_guard = self
            .writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(writer) = writer_guard.as_mut() else {
            return Ok(false);
        };
        writer.write_all(data)?;
        writer.flush()?;
        Ok(true)
    }

    /// Resizes the underlying `MasterPty` grid if still open.
    pub(super) fn resize(&self, cols: u16, rows: u16) {
        let master_guard = self
            .master
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(master) = master_guard.as_ref() {
            let _ = master.resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            });
        }
    }

    /// Reports whether this PTY generation has already exited and settled its final state.
    pub(super) fn is_exited(&self) -> bool {
        self.exited.load(Ordering::Acquire)
    }

    /// Signals the reader/coalescer completion condition variable once EOF has been fully flushed.
    pub(super) fn mark_reader_done(&self) {
        let mut done = self
            .reader_done
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *done = true;
        self.reader_done_cv.notify_all();
    }

    /// Waits up to `timeout` for the reader/coalescer pipeline to finish draining output after exit.
    pub(super) fn wait_reader_drained(&self, timeout: Duration) {
        let mut done = self
            .reader_done
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let deadline = Instant::now() + timeout;
        while !*done {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let (guard, result) = self
                .reader_done_cv
                .wait_timeout(done, remaining)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            done = guard;
            if result.timed_out() {
                break;
            }
        }
    }

    /// Drops the PTY writer and master handles, triggering `ClosePseudoConsole` on Windows and EOF on Unix.
    pub(super) fn close_pty_handles(&self) {
        let _ = self
            .writer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        let _ = self
            .master
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
    }

    /// Sends a graceful interrupt (`Ctrl+C` byte, PTY close, and Unix process-group `SIGHUP`/`SIGTERM`).
    pub(super) fn initiate_graceful_stop(&self) {
        self.stop_requested.store(true, Ordering::Release);
        let _ = self.write_all(b"\x03");
        self.close_pty_handles();
        let guard = self
            .process_guard
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(process_guard) = guard.as_ref() {
            let _ = process_guard.terminate_graceful();
        }
    }

    /// Force-terminates the verified OS process tree and underlying child handle, then drops the guard.
    pub(super) fn force_terminate_tree(&self) {
        self.stop_requested.store(true, Ordering::Release);
        self.close_pty_handles();
        {
            let mut guard = self
                .process_guard
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(process_guard) = guard.take() {
                let _ = process_guard.terminate_tree();
                process_guard.mark_reaped();
            }
        }
        if let Ok(mut killer) = self.killer.lock() {
            let _ = killer.kill();
        }
    }

    /// Releases OS process-tree tracking once the child has exited, terminating lingering descendants if stop was requested.
    pub(super) fn release_guard_after_exit(&self) {
        let mut guard = self
            .process_guard
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(process_guard) = guard.take() {
            if self.stop_requested.load(Ordering::Acquire) {
                let _ = process_guard.terminate_tree();
            }
            process_guard.mark_reaped();
        }
    }

    /// Waits asynchronously until this PTY generation has exited and flushed its final state.
    pub(super) async fn wait_exited(&self) {
        loop {
            let notified = self.exited_notify.notified();
            if self.exited.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    }

    /// Marks this PTY generation settled and wakes any callers waiting in `stop()` or `close()`.
    pub(super) fn mark_exited(&self) {
        self.exited.store(true, Ordering::Release);
        self.exited_notify.notify_waiters();
    }
}

/// Finds the first byte offset of `needle` inside `haystack`.
#[cfg(windows)]
pub(super) fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}
