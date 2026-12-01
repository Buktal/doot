//! Tracks Pamu-spawned subprocesses with OS-verified ownership so shutdown can reclaim entire
//! process trees without ever signalling external processes outside Pamu's ownership.
//! Windows binds each child to a `KILL_ON_JOB_CLOSE` Job Object; Unix isolates each child in its
//! own process group and only signals that PGID before the child handle is reaped.

use std::{
    collections::HashMap,
    io,
    process::ExitStatus,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};

/// Maximum number of simultaneously tracked Pamu-spawned subprocesses.
/// Exceeding this bound rejects new spawns after pruning already-exited entries.
pub const MAX_MANAGED_PROCESSES: usize = 256;

static NEXT_PROCESS_ID: AtomicU64 = AtomicU64::new(1);

/// Internal registry holding termination handles for currently live Pamu-owned child processes.
/// Entries are pruned automatically when children exit or are dropped.
#[derive(Default)]
struct ProcessRegistry {
    entries: HashMap<u64, Arc<ProcessOwner>>,
}

impl ProcessRegistry {
    // Registers a verified owner handle while enforcing MAX_MANAGED_PROCESSES after pruning dead entries.
    fn register(&mut self, owner: Arc<ProcessOwner>) -> Result<u64, String> {
        self.prune_reaped();
        if self.entries.len() >= MAX_MANAGED_PROCESSES {
            return Err("受管子进程数量已达上限".into());
        }
        let id = NEXT_PROCESS_ID.fetch_add(1, Ordering::Relaxed);
        self.entries.insert(id, owner);
        Ok(id)
    }

    // Removes a child entry once reaped or dropped.
    fn unregister(&mut self, id: u64) {
        self.entries.remove(&id);
    }

    // Removes any entries already marked reaped to free slots before checking the upper bound.
    fn prune_reaped(&mut self) {
        self.entries.retain(|_, owner| !owner.is_reaped());
    }

    // Snapshots all active owners for bulk reclamation during forced shutdown.
    fn snapshot_live(&mut self) -> Vec<Arc<ProcessOwner>> {
        self.prune_reaped();
        self.entries.values().cloned().collect()
    }
}

/// Returns the process-wide registry of Pamu-owned subprocess handles.
fn global_registry() -> &'static Mutex<ProcessRegistry> {
    static REGISTRY: OnceLock<Mutex<ProcessRegistry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(ProcessRegistry::default()))
}

/// Holds OS-verified process-tree termination state shared between `ManagedChild` and the registry.
struct ProcessOwner {
    reaped: AtomicBool,
    platform: PlatformOwner,
}

impl ProcessOwner {
    // Marks the process as reaped so no further termination signal can target a recycled PID.
    fn mark_reaped(&self) {
        self.reaped.store(true, Ordering::Release);
    }

    // Reports whether the underlying child has already been reaped.
    fn is_reaped(&self) -> bool {
        self.reaped.load(Ordering::Acquire)
    }

    // Forcefully terminates the verified process tree if the child has not been reaped yet.
    fn terminate_tree(&self) -> bool {
        if self.is_reaped() {
            return false;
        }
        self.platform.terminate_tree()
    }

    // Sends a graceful process-group termination signal on Unix if the child has not been reaped yet.
    fn terminate_tree_graceful(&self) -> bool {
        if self.is_reaped() {
            return false;
        }
        self.platform.terminate_tree_graceful()
    }
}

/// Registers a verified `ProcessOwner` in the global reclamation registry, terminating its tree on overflow.
fn register_process_owner(owner: &Arc<ProcessOwner>) -> Result<u64, String> {
    let mut registry = global_registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match registry.register(Arc::clone(owner)) {
        Ok(id) => Ok(id),
        Err(error) => {
            owner.terminate_tree();
            Err(error)
        }
    }
}

/// Marks a `ProcessOwner` reaped and removes its entry from the global reclamation registry.
fn unregister_process_owner(id: u64, owner: &ProcessOwner) {
    owner.mark_reaped();
    let mut registry = global_registry()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    registry.unregister(id);
}

/// Standalone OS-verified process-tree guard for externally spawned child PIDs (such as `portable-pty` shells).
/// Binds the process to a Windows `KILL_ON_JOB_CLOSE` Job Object or Unix isolated PGID and registers it
/// in the global reclamation registry so shutdown and the 15s exit watchdog reclaim its entire subtree.
pub struct ManagedProcessGuard {
    id: u64,
    owner: Arc<ProcessOwner>,
}

impl ManagedProcessGuard {
    /// Attaches an externally spawned child PID (such as a PTY shell leader) to OS-verified tree ownership.
    pub fn attach_pid(pid: u32) -> Result<Self, String> {
        let platform = PlatformOwner::attach_pid(pid);
        let owner = Arc::new(ProcessOwner {
            reaped: AtomicBool::new(false),
            platform,
        });
        let id = register_process_owner(&owner)?;
        Ok(Self { id, owner })
    }

    /// Sends a graceful termination signal to the tracked process group on Unix (`SIGHUP`/`SIGTERM`).
    /// Returns `false` on Windows where graceful PTY shutdown is driven by closing the ConPTY handle.
    pub fn terminate_graceful(&self) -> bool {
        self.owner.terminate_tree_graceful()
    }

    /// Forcefully terminates the verified process tree (child and all descendants).
    pub fn terminate_tree(&self) -> bool {
        self.owner.terminate_tree()
    }

    /// Reports whether this guard has already been marked reaped.
    pub fn is_reaped(&self) -> bool {
        self.owner.is_reaped()
    }

    /// Marks the underlying process as reaped and removes its entry from the global reclamation registry.
    pub fn mark_reaped(&self) {
        unregister_process_owner(self.id, &self.owner);
    }
}

impl Drop for ManagedProcessGuard {
    // Terminates any still-live owned tree on drop and unregisters from the global table.
    fn drop(&mut self) {
        if !self.owner.is_reaped() {
            let _ = self.owner.terminate_tree();
        }
        self.mark_reaped();
    }
}

/// Subprocess wrapper guaranteeing OS-verified tree ownership and automatic registry cleanup.
/// Dropping or closing a `ManagedChild` cleans up the entire process subtree on Windows and Unix.
pub struct ManagedChild {
    id: u64,
    child: Child,
    owner: Arc<ProcessOwner>,
}

impl ManagedChild {
    /// Spawns a command under OS-verified process-tree ownership and registers it for reclamation.
    pub fn spawn(mut command: Command) -> Result<Self, String> {
        prepare_command(&mut command);
        // Reserve capacity before spawning so overflow never leaves an untracked child process.
        {
            let mut registry = global_registry()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            registry.prune_reaped();
            if registry.entries.len() >= MAX_MANAGED_PROCESSES {
                return Err("受管子进程数量已达上限".into());
            }
        }
        let child = command
            .spawn()
            .map_err(|error| format!("无法启动 Provider 进程：{error}"))?;
        let owner = Arc::new(ProcessOwner {
            reaped: AtomicBool::new(false),
            platform: PlatformOwner::attach(&child),
        });
        let id = register_process_owner(&owner)?;
        Ok(Self { id, child, owner })
    }

    /// Returns the OS process identifier while the child is still running.
    pub fn id(&self) -> Option<u32> {
        self.child.id()
    }

    /// Takes the child's stdin pipe if configured as piped.
    pub fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.child.stdin.take()
    }

    /// Takes the child's stdout pipe if configured as piped.
    pub fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.child.stdout.take()
    }

    /// Takes the child's stderr pipe if configured as piped.
    pub fn take_stderr(&mut self) -> Option<ChildStderr> {
        self.child.stderr.take()
    }

    /// Polls for process exit without blocking, releasing ownership tracking once reaped.
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        let status = self.child.try_wait()?;
        if status.is_some() {
            self.release_tracking();
        }
        Ok(status)
    }

    /// Waits asynchronously for the direct child process to exit and releases ownership tracking.
    pub async fn wait(&mut self) -> io::Result<ExitStatus> {
        let status = self.child.wait().await?;
        self.release_tracking();
        Ok(status)
    }

    /// Terminates the verified process tree (child and descendants) and reaps the direct child.
    pub async fn kill_tree(&mut self) -> io::Result<()> {
        let _ = self.owner.terminate_tree();
        // Ensure the direct child handle is killed and reaped even if platform job assignment fell back.
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
        self.release_tracking();
        Ok(())
    }

    // Marks the child reaped and removes its entry from the global reclamation registry.
    fn release_tracking(&self) {
        unregister_process_owner(self.id, &self.owner);
    }
}

impl Drop for ManagedChild {
    // Terminates any still-live owned tree on drop and unregisters from the global table.
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.owner.terminate_tree();
            let _ = self.child.start_kill();
        }
        self.release_tracking();
    }
}

/// Terminates all currently tracked Pamu-spawned child process trees and returns how many were signalled.
pub fn reclaim_all_managed_processes() -> usize {
    let owners = {
        let mut registry = global_registry()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        registry.snapshot_live()
    };
    let mut reclaimed = 0usize;
    for owner in owners {
        if owner.terminate_tree() {
            reclaimed += 1;
        }
    }
    reclaimed
}

#[cfg(windows)]
mod platform {
    use std::{ffi::c_void, mem::size_of, ptr, sync::Mutex};

    use tokio::process::{Child, Command};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, HANDLE},
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
                SetInformationJobObject, TerminateJobObject,
            },
            Threading::{
                GetCurrentProcess, OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
                TerminateProcess,
            },
        },
    };

    /// Wraps an owned Win32 kernel handle closed automatically on drop.
    struct OwnedHandle(HANDLE);

    // SAFETY: Win32 Job Object and process handles are kernel handles safe to send behind a Mutex.
    unsafe impl Send for OwnedHandle {}

    impl Drop for OwnedHandle {
        // Closes the kernel handle; for Job Objects this also triggers KILL_ON_JOB_CLOSE.
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is an exclusively owned valid handle.
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    enum WindowsHandle {
        Job(OwnedHandle),
        Process(OwnedHandle),
    }

    /// Windows ownership handle backed by a `KILL_ON_JOB_CLOSE` Job Object with a duplicated process-handle fallback.
    pub(super) struct PlatformOwner {
        handle: Mutex<Option<WindowsHandle>>,
    }

    // Configures Windows child spawns; Job Object assignment happens right after spawn on the live handle.
    pub(super) fn prepare_command(_command: &mut Command) {}

    impl PlatformOwner {
        // Binds the newly spawned child to a KILL_ON_JOB_CLOSE Job Object, falling back to a duplicated process handle.
        pub(super) fn attach(child: &Child) -> Self {
            let Some(raw_process) = child.raw_handle() else {
                return Self {
                    handle: Mutex::new(None),
                };
            };
            if let Some(job) = create_and_assign_job(raw_process as HANDLE) {
                return Self {
                    handle: Mutex::new(Some(WindowsHandle::Job(job))),
                };
            }
            let fallback =
                duplicate_process_handle(raw_process as HANDLE).map(WindowsHandle::Process);
            Self {
                handle: Mutex::new(fallback),
            }
        }

        // Opens a live child PID and binds it to a KILL_ON_JOB_CLOSE Job Object, falling back to the opened handle.
        pub(super) fn attach_pid(pid: u32) -> Self {
            // SAFETY: Standard Win32 OpenProcess with quota + terminate rights for an owned child PID.
            let raw_process = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid) };
            if raw_process.is_null() {
                return Self {
                    handle: Mutex::new(None),
                };
            }
            let owned_process = OwnedHandle(raw_process);
            if let Some(job) = create_and_assign_job(owned_process.0) {
                return Self {
                    handle: Mutex::new(Some(WindowsHandle::Job(job))),
                };
            }
            Self {
                handle: Mutex::new(Some(WindowsHandle::Process(owned_process))),
            }
        }

        // Windows graceful PTY shutdown is driven by closing the ConPTY handle; no separate OS signal is used.
        pub(super) fn terminate_tree_graceful(&self) -> bool {
            false
        }

        // Terminates every process in the verified Job Object tree, or the verified child process handle on fallback.
        pub(super) fn terminate_tree(&self) -> bool {
            let guard = self
                .handle
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match guard.as_ref() {
                // SAFETY: `job.0` is an active Job Object handle protected by `self.handle`.
                Some(WindowsHandle::Job(job)) => unsafe { TerminateJobObject(job.0, 1) != 0 },
                // SAFETY: `proc_handle.0` is a duplicated handle to the exact child spawned by Pamu.
                Some(WindowsHandle::Process(proc_handle)) => unsafe {
                    TerminateProcess(proc_handle.0, 1) != 0
                },
                None => false,
            }
        }

        #[cfg(test)]
        // Constructs an inert Windows owner handle for deterministic registry cap tests.
        pub(super) fn empty_for_test() -> Self {
            Self {
                handle: Mutex::new(None),
            }
        }
    }

    // Creates a KILL_ON_JOB_CLOSE Job Object and assigns the child process handle to it.
    fn create_and_assign_job(raw_process: HANDLE) -> Option<OwnedHandle> {
        // SAFETY: Null security attributes and name create an anonymous local Job Object.
        let job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        if job.is_null() {
            return None;
        }
        let handle = OwnedHandle(job);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: `limits` matches `JobObjectExtendedLimitInformation` and its exact byte size.
        let configured = unsafe {
            SetInformationJobObject(
                handle.0,
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast::<c_void>(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if configured == 0 {
            return None;
        }
        // SAFETY: `raw_process` is the live OS handle of the child process owned by `Child`.
        let assigned = unsafe { AssignProcessToJobObject(handle.0, raw_process) };
        (assigned != 0).then_some(handle)
    }

    // Duplicates the child's OS process handle so fallback termination stays bound to the exact spawned process.
    fn duplicate_process_handle(raw_process: HANDLE) -> Option<OwnedHandle> {
        let mut duplicated: HANDLE = ptr::null_mut();
        // SAFETY: Duplicates `raw_process` within the current process using standard Win32 handle duplication.
        let ok = unsafe {
            let current = GetCurrentProcess();
            DuplicateHandle(
                current,
                raw_process,
                current,
                &raw mut duplicated,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            )
        };
        (ok != 0 && !duplicated.is_null()).then_some(OwnedHandle(duplicated))
    }
}

#[cfg(unix)]
mod platform {
    use tokio::process::{Child, Command};

    /// Unix ownership handle backed by the child's isolated process group ID (`pgid == pid`).
    pub(super) struct PlatformOwner {
        pgid: Option<libc::pid_t>,
    }

    // Places the child into its own process group so tree termination only affects Pamu descendants.
    pub(super) fn prepare_command(command: &mut Command) {
        command.process_group(0);
    }

    impl PlatformOwner {
        // Records the child's process group identifier while the `Child` handle remains unreaped.
        pub(super) fn attach(child: &Child) -> Self {
            let pgid = child
                .id()
                .and_then(|pid| libc::pid_t::try_from(pid).ok())
                .filter(|pgid| *pgid > 0);
            Self { pgid }
        }

        // Records a PTY session leader PID whose `setsid()` places it in its own process group (`pgid == pid`).
        pub(super) fn attach_pid(pid: u32) -> Self {
            let pgid = libc::pid_t::try_from(pid).ok().filter(|pgid| *pgid > 0);
            Self { pgid }
        }

        // Signals the isolated process group with SIGHUP and SIGTERM for graceful interactive shell exit.
        pub(super) fn terminate_tree_graceful(&self) -> bool {
            let Some(pgid) = self.pgid else {
                return false;
            };
            // SAFETY: `pgid` belongs to a Pamu-spawned isolated process group and is guaranteed unreaped.
            let hup = unsafe { libc::killpg(pgid, libc::SIGHUP) == 0 };
            let term = unsafe { libc::killpg(pgid, libc::SIGTERM) == 0 };
            hup || term
        }

        // Signals the isolated process group with SIGKILL while `ProcessOwner` guarantees it is unreaped.
        pub(super) fn terminate_tree(&self) -> bool {
            let Some(pgid) = self.pgid else {
                return false;
            };
            // SAFETY: `pgid` was created via `process_group(0)` and `ProcessOwner` ensures it is unreaped.
            unsafe { libc::killpg(pgid, libc::SIGKILL) == 0 }
        }

        #[cfg(test)]
        // Constructs an inert Unix owner handle for deterministic registry cap tests.
        pub(super) fn empty_for_test() -> Self {
            Self { pgid: None }
        }
    }
}

use platform::{PlatformOwner, prepare_command};

#[cfg(test)]
mod tests {
    use std::{process::Stdio, time::Duration};

    use tokio::io::{AsyncBufReadExt, BufReader};

    use super::*;
    use crate::process;

    // Serializes tests that interact with the process-wide managed-process registry so bulk
    // reclamation never terminates another concurrent test's live child process.
    fn global_registry_test_lock() -> &'static tokio::sync::Mutex<()> {
        static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
        LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
    }

    // Verifies the process registry accepts up to MAX_MANAGED_PROCESSES, rejects overflow, and reclaims pruned slots.
    #[test]
    fn registry_enforces_upper_bound_and_prunes_reaped_entries() {
        let mut registry = ProcessRegistry::default();
        let mut owners = Vec::with_capacity(MAX_MANAGED_PROCESSES);

        for _ in 0..MAX_MANAGED_PROCESSES {
            let owner = Arc::new(ProcessOwner {
                reaped: AtomicBool::new(false),
                platform: PlatformOwner::empty_for_test(),
            });
            let id = registry.register(Arc::clone(&owner)).unwrap();
            owners.push((id, owner));
        }

        let overflow_owner = Arc::new(ProcessOwner {
            reaped: AtomicBool::new(false),
            platform: PlatformOwner::empty_for_test(),
        });
        assert!(registry.register(Arc::clone(&overflow_owner)).is_err());

        owners[0].1.mark_reaped();
        assert!(registry.register(overflow_owner).is_ok());
        assert_eq!(registry.entries.len(), MAX_MANAGED_PROCESSES);
    }

    // Checks whether an OS process with the given PID is currently alive.
    fn is_pid_alive(pid: u32) -> bool {
        #[cfg(windows)]
        {
            use windows_sys::Win32::{
                Foundation::{CloseHandle, STILL_ACTIVE},
                System::Threading::{
                    GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
                },
            };
            // SAFETY: Standard Win32 query handle opened and closed within this helper.
            unsafe {
                let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                if handle.is_null() {
                    return false;
                }
                let mut exit_code: u32 = 0;
                let ok = GetExitCodeProcess(handle, &raw mut exit_code) != 0;
                CloseHandle(handle);
                ok && exit_code == STILL_ACTIVE as u32
            }
        }
        #[cfg(unix)]
        {
            // SAFETY: Signal 0 only tests process existence without delivering a signal.
            unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
        }
    }

    // Verifies reclaiming managed processes kills both the direct child and its grandchild while leaving external processes untouched.
    #[tokio::test]
    async fn reclaims_managed_child_and_grandchild_without_touching_external_process() {
        let _registry_lock = global_registry_test_lock().lock().await;
        let Ok(node) = process::resolve_executable("node", None, process::native_entry) else {
            return;
        };

        // Spawn an independent external process NOT managed by ManagedChild.
        let mut external_cmd = process::command(&node);
        external_cmd
            .args(["-e", "setInterval(() => {}, 10000);"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut external_child = external_cmd.spawn().unwrap();
        let external_pid = external_child.id().unwrap();

        // Spawn a managed child that immediately spawns a sleeping grandchild and prints its PID.
        let script = r#"
const { spawn } = require("node:child_process");
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000);"], { stdio: "ignore" });
console.log(String(grand.pid));
setInterval(() => {}, 10000);
"#;
        let mut managed_cmd = process::command(&node);
        managed_cmd
            .args(["-e", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut managed = ManagedChild::spawn(managed_cmd).unwrap();
        let managed_pid = managed.id().unwrap();
        let stdout = managed.take_stdout().unwrap();
        let mut lines = BufReader::new(stdout).lines();
        let grandchild_pid: u32 = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
            .await
            .expect("timed out waiting for grandchild pid")
            .expect("failed reading grandchild pid from child stdout")
            .expect("child closed stdout before printing grandchild pid")
            .trim()
            .parse()
            .unwrap();

        assert!(is_pid_alive(managed_pid));
        assert!(is_pid_alive(grandchild_pid));
        assert!(is_pid_alive(external_pid));

        let reclaimed = reclaim_all_managed_processes();
        assert!(reclaimed >= 1);

        // Wait briefly for OS termination to complete on both managed child and grandchild.
        let _ = tokio::time::timeout(Duration::from_secs(3), managed.wait()).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while is_pid_alive(grandchild_pid) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        assert!(
            !is_pid_alive(managed_pid),
            "managed child {managed_pid} should be terminated"
        );
        assert!(
            !is_pid_alive(grandchild_pid),
            "managed grandchild {grandchild_pid} should be terminated"
        );
        assert!(
            is_pid_alive(external_pid),
            "unowned external process {external_pid} must not be terminated"
        );

        let _ = external_child.kill().await;
        let _ = external_child.wait().await;
    }

    // Verifies ManagedProcessGuard::attach_pid reclaims an externally spawned child and its grandchild via the global registry.
    #[tokio::test]
    async fn managed_process_guard_attaches_pid_and_reclaims_subtree() {
        let _registry_lock = global_registry_test_lock().lock().await;
        let Ok(node) = process::resolve_executable("node", None, process::native_entry) else {
            return;
        };

        let script = r#"
const { spawn } = require("node:child_process");
const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000);"], { stdio: "ignore" });
console.log(String(grand.pid));
setInterval(() => {}, 10000);
"#;
        let mut cmd = process::command(&node);
        cmd.args(["-e", script])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = cmd.spawn().unwrap();
        let child_pid = child.id().unwrap();
        let guard = ManagedProcessGuard::attach_pid(child_pid).unwrap();

        let stdout = child.stdout.take().unwrap();
        let mut lines = BufReader::new(stdout).lines();
        let grandchild_pid: u32 = tokio::time::timeout(Duration::from_secs(5), lines.next_line())
            .await
            .expect("timed out waiting for grandchild pid")
            .expect("failed reading grandchild pid from child stdout")
            .expect("child closed stdout before printing grandchild pid")
            .trim()
            .parse()
            .unwrap();

        assert!(is_pid_alive(child_pid));
        assert!(is_pid_alive(grandchild_pid));

        assert!(guard.terminate_tree());
        let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
        guard.mark_reaped();

        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while is_pid_alive(grandchild_pid) && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(!is_pid_alive(child_pid));
        assert!(!is_pid_alive(grandchild_pid));
    }
}
