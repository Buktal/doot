//! Shared atomic file replacement helper with bounded retry backoff for transient Windows
//! antivirus, search indexer, or sharing locks (`ERROR_ACCESS_DENIED` / `ERROR_SHARING_VIOLATION`).

use std::{fs, io, path::Path, thread, time::Duration};

/// Maximum number of atomic rename attempts before propagating the OS error.
pub const RENAME_ATTEMPTS: usize = 4;

/// Linear per-attempt backoff base duration in milliseconds between rename retries.
pub const RENAME_BACKOFF_MS: u64 = 50;

// Windows ERROR_ACCESS_DENIED (5) and ERROR_SHARING_VIOLATION (32) can occur transiently during rename.
const WIN_ERROR_ACCESS_DENIED: i32 = 5;
const WIN_ERROR_SHARING_VIOLATION: i32 = 32;

/// Retries `std::fs::rename` briefly to absorb transient Windows file-indexer or antivirus locks.
pub fn rename_with_retry(from: &Path, to: &Path) -> io::Result<()> {
    for attempt in 0..RENAME_ATTEMPTS {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(error) if should_retry_rename(&error) && attempt + 1 < RENAME_ATTEMPTS => {
                thread::sleep(Duration::from_millis(
                    RENAME_BACKOFF_MS * (attempt as u64 + 1),
                ));
            }
            Err(error) => return Err(error),
        }
    }
    unreachable!("RENAME_ATTEMPTS is always non-zero")
}

/// Identifies transient OS errors that warrant retrying atomic file replacement.
fn should_retry_rename(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::PermissionDenied
        || matches!(
            error.raw_os_error(),
            Some(WIN_ERROR_ACCESS_DENIED | WIN_ERROR_SHARING_VIOLATION)
        )
}
