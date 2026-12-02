//! Shared atomic file-replacement retry helper absorbing transient Windows antivirus,
//! search-indexer, and sharing locks (`ERROR_ACCESS_DENIED`, `ERROR_SHARING_VIOLATION`,
//! `ERROR_LOCK_VIOLATION`, `PermissionDenied`, and `ResourceBusy`) across core and desktop host.

use std::{
    fs,
    io::{self, ErrorKind},
    path::Path,
    thread,
    time::Duration,
};

/// Bounded exponential retry backoff delays (ms) absorbing transient OS file locks on rename.
pub const DEFAULT_RENAME_RETRY_DELAYS_MS: &[u64] = &[50, 100, 200, 400];

// Windows ERROR_ACCESS_DENIED (5), ERROR_SHARING_VIOLATION (32), and ERROR_LOCK_VIOLATION (33).
pub(crate) const WIN_ERROR_ACCESS_DENIED: i32 = 5;
pub(crate) const WIN_ERROR_SHARING_VIOLATION: i32 = 32;
pub(crate) const WIN_ERROR_LOCK_VIOLATION: i32 = 33;

/// Retries `std::fs::rename` over `DEFAULT_RENAME_RETRY_DELAYS_MS` to absorb transient file locks.
pub fn rename_with_retry(from: &Path, to: &Path) -> io::Result<()> {
    rename_with_retry_fn(from, to, DEFAULT_RENAME_RETRY_DELAYS_MS, &mut |src, dst| {
        fs::rename(src, dst)
    })
}

/// Retries an injectable atomic rename operation over caller-provided backoff delays.
pub fn rename_with_retry_fn(
    from: &Path,
    to: &Path,
    retry_delays_ms: &[u64],
    rename_fn: &mut dyn FnMut(&Path, &Path) -> io::Result<()>,
) -> io::Result<()> {
    let mut attempt = 0usize;
    loop {
        match rename_fn(from, to) {
            Ok(()) => return Ok(()),
            Err(error) if is_retryable_rename_error(&error) => {
                let Some(&delay_ms) = retry_delays_ms.get(attempt) else {
                    return Err(error);
                };
                attempt += 1;
                if delay_ms > 0 {
                    thread::sleep(Duration::from_millis(delay_ms));
                }
            }
            Err(error) => return Err(error),
        }
    }
}

/// Classifies transient OS errors (`EPERM`/`EACCES`/`EBUSY` and Windows sharing/lock errors) eligible for retry.
pub fn is_retryable_rename_error(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        ErrorKind::PermissionDenied | ErrorKind::ResourceBusy
    ) || matches!(
        error.raw_os_error(),
        Some(WIN_ERROR_ACCESS_DENIED | WIN_ERROR_SHARING_VIOLATION | WIN_ERROR_LOCK_VIOLATION)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies retryable error classification covers PermissionDenied, ResourceBusy, and Windows 5/32/33 only.
    #[test]
    fn classifies_retryable_and_non_retryable_rename_errors() {
        assert!(is_retryable_rename_error(&io::Error::new(
            ErrorKind::PermissionDenied,
            "denied"
        )));
        assert!(is_retryable_rename_error(&io::Error::new(
            ErrorKind::ResourceBusy,
            "busy"
        )));
        assert!(is_retryable_rename_error(&io::Error::from_raw_os_error(
            WIN_ERROR_ACCESS_DENIED
        )));
        assert!(is_retryable_rename_error(&io::Error::from_raw_os_error(
            WIN_ERROR_SHARING_VIOLATION
        )));
        assert!(is_retryable_rename_error(&io::Error::from_raw_os_error(
            WIN_ERROR_LOCK_VIOLATION
        )));
        assert!(!is_retryable_rename_error(&io::Error::new(
            ErrorKind::NotFound,
            "missing"
        )));
    }

    /// Verifies transient lock errors retry up to the bounded delay schedule and non-retryable errors abort immediately.
    #[test]
    fn retries_transient_errors_and_stops_on_exhaustion_or_fatal_error() {
        let mut calls = 0usize;
        let ok = rename_with_retry_fn(Path::new("a"), Path::new("b"), &[0, 0, 0], &mut |_, _| {
            calls += 1;
            if calls < 3 {
                Err(io::Error::from_raw_os_error(WIN_ERROR_LOCK_VIOLATION))
            } else {
                Ok(())
            }
        });
        assert!(ok.is_ok());
        assert_eq!(calls, 3);

        let mut exhausted_calls = 0usize;
        let err = rename_with_retry_fn(Path::new("a"), Path::new("b"), &[0, 0], &mut |_, _| {
            exhausted_calls += 1;
            Err(io::Error::new(ErrorKind::ResourceBusy, "still locked"))
        })
        .unwrap_err();
        assert_eq!(err.kind(), ErrorKind::ResourceBusy);
        assert_eq!(exhausted_calls, 3);

        let mut fatal_calls = 0usize;
        let fatal = rename_with_retry_fn(Path::new("a"), Path::new("b"), &[0, 0], &mut |_, _| {
            fatal_calls += 1;
            Err(io::Error::new(ErrorKind::NotFound, "missing"))
        })
        .unwrap_err();
        assert_eq!(fatal.kind(), ErrorKind::NotFound);
        assert_eq!(fatal_calls, 1);
    }
}
