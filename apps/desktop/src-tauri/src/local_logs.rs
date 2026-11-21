//! Configures the official Tauri log writer and enforces Doot's local retention limits.
//! File logging can degrade to stderr without preventing startup.

use std::{
    fs::{self, File, OpenOptions},
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use doot_agent_runtime::diagnostics::{self, LOG_TARGET, stage};
use log::{LevelFilter, Log, Metadata, Record};
use tauri::{AppHandle, Manager};
use tauri_plugin_log::{Builder, FileOpenStrategy, RotationStrategy, Target, TargetKind};
use uuid::Uuid;

const LOG_NAME: &str = "doot";
const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
const ARCHIVE_COUNT: usize = 9;
const RETENTION: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const SWEEP_INTERVAL: Duration = Duration::from_secs(60 * 60);
const ROTATION_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

/// Exposes the directory and any initialization problem to native startup dialogs.
pub struct LocalLogs {
    pub directory: Option<PathBuf>,
    pub log_failure_id: Option<Uuid>,
}

/// Gives each record the same version and run identifier across the host and runtime.
#[derive(Clone)]
struct LogContext {
    version: String,
    run_id: Uuid,
}

/// Serializes writing and maintenance so rotation can safely replace the current sink.
#[derive(Clone)]
struct LogOutput(Arc<Mutex<Option<Box<dyn Log>>>>);

impl Log for LogOutput {
    // Rejects dependency logs and any record outside Doot's controlled stream.
    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        metadata.target() == LOG_TARGET && metadata.level() <= log::Level::Info
    }

    // Sends the record to the active Tauri sink.
    fn log(&self, record: &Record<'_>) {
        if self.enabled(record.metadata())
            && let Ok(output) = self.0.lock()
            && let Some(logger) = output.as_ref()
        {
            logger.log(record);
        }
    }

    // Flushes the active sink during termination.
    fn flush(&self) {
        if let Ok(output) = self.0.lock()
            && let Some(logger) = output.as_ref()
        {
            logger.flush();
        }
    }
}

/// Opens the file sink before database and WebView initialization.
pub fn start(app: &AppHandle, run_id: Uuid) -> LocalLogs {
    let context = LogContext {
        version: app.package_info().version.to_string(),
        run_id,
    };
    let directory = app.path().app_log_dir().ok();
    if let Some(path) = &directory
        && let Ok(lease) = prepare_directory(path)
        && let Ok(logger) = build_logger(app, &context, true)
    {
        let output = LogOutput(Arc::new(Mutex::new(Some(logger))));
        if tauri_plugin_log::attach_logger(LevelFilter::Info, Box::new(output.clone())).is_ok() {
            tauri::async_runtime::spawn(maintain(
                app.clone(),
                path.clone(),
                context,
                output,
                lease,
            ));
            return LocalLogs {
                directory,
                log_failure_id: None,
            };
        }
    }

    if let Ok(logger) = build_logger(app, &context, false) {
        let _ = tauri_plugin_log::attach_logger(LevelFilter::Info, logger);
    }
    // A directory this run cannot write to would only mislead the open-log entry.
    LocalLogs {
        directory: None,
        log_failure_id: Some(diagnostics::failure(stage::LOGGING, "无法写入本地日志")),
    }
}

// Uses a separate lease for the log directory across operating-system sessions.
fn prepare_directory(path: &Path) -> io::Result<File> {
    fs::create_dir_all(path)?;
    let lease = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path.join("doot-log.lock"))?;
    lease.try_lock().map_err(io::Error::other)?;
    sweep(path, SystemTime::now(), true)?;
    Ok(lease)
}

// Configures JSON lines and caps the active file plus nine archives at 50 MiB.
fn build_logger(
    app: &AppHandle,
    context: &LogContext,
    persist: bool,
) -> Result<Box<dyn Log>, tauri_plugin_log::Error> {
    let context = context.clone();
    let mut builder = Builder::new()
        .targets([Target::new(TargetKind::Stderr)])
        .level(LevelFilter::Info)
        .filter(|metadata| metadata.target() == LOG_TARGET)
        .format(move |out, message, record| {
            let fields = record.key_values();
            let string = |key| fields.get(log::kv::Key::from_str(key)).and_then(|v| v.to_borrowed_str());
            let entry = serde_json::json!({
                "timestamp_ms": SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64,
                "version": context.version,
                "run_id": context.run_id,
                "stage": string("stage"),
                "level": record.level().as_str(),
                "error_id": string("error_id"),
                "previous_run_id": string("previous_run_id"),
                "summary": message.to_string(),
            });
            out.finish(format_args!("{entry}"));
        });
    if persist {
        builder = builder
            .target(Target::new(TargetKind::LogDir {
                file_name: Some(LOG_NAME.into()),
            }))
            .max_file_size(MAX_FILE_BYTES.into())
            .rotation_strategy(RotationStrategy::KeepSome(ARCHIVE_COUNT))
            .file_open_strategy(FileOpenStrategy::Rotate);
    }
    let (_, _, logger) = builder.split(app)?;
    Ok(logger)
}

// Sweeps aged archives and rolls quiet logs daily even when they stay below the size threshold.
async fn maintain(
    app: AppHandle,
    directory: PathBuf,
    context: LogContext,
    output: LogOutput,
    _lease: File,
) {
    let mut rotated_at = Instant::now();
    loop {
        tokio::time::sleep(SWEEP_INTERVAL).await;
        let rotate = rotated_at.elapsed() >= ROTATION_INTERVAL;
        let Ok(mut sink) = output.0.lock() else {
            return;
        };
        let result = if rotate {
            *sink = None;
            rotated_at = Instant::now();
            let logger = sweep(&directory, SystemTime::now(), true)
                .ok()
                .and_then(|()| build_logger(&app, &context, true).ok());
            let ok = logger.is_some();
            *sink = logger.or_else(|| build_logger(&app, &context, false).ok());
            ok
        } else {
            sweep(&directory, SystemTime::now(), false).is_ok()
        };
        drop(sink);
        if !result {
            diagnostics::failure(stage::LOGGING, "无法维护本地日志");
        }
    }
}

// Expires only Doot log files and rejects oversized files left by previous builds.
fn sweep(directory: &Path, now: SystemTime, include_active: bool) -> io::Result<()> {
    let active_name = format!("{LOG_NAME}.log");
    let archive_prefix = format!("{LOG_NAME}_");
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let is_active = name == active_name;
        let is_archive = name.starts_with(&archive_prefix)
            && (name.ends_with(".log") || name.ends_with(".log.bak"));
        if !(is_archive || (include_active && is_active)) {
            continue;
        }
        let kind = entry.file_type()?;
        if is_active && !kind.is_file() {
            return Err(io::Error::other(
                "The active log path is not a regular file",
            ));
        }
        if kind.is_file() {
            let metadata = entry.metadata()?;
            let age = now.duration_since(metadata.modified()?).unwrap_or_default();
            if age >= RETENTION || metadata.len() > MAX_FILE_BYTES {
                fs::remove_file(entry.path())?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Removes only expired or oversized logs, while retaining the active log during a sweep.
    #[test]
    fn sweeps_only_owned_closed_logs() {
        let directory = tempfile::tempdir().unwrap();
        let now = SystemTime::now();
        let old = now - RETENTION - Duration::from_secs(1);
        for name in ["doot.log", "doot_old.log", "unrelated.log"] {
            File::create(directory.path().join(name))
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
        File::create(directory.path().join("doot_large.log"))
            .unwrap()
            .set_len(MAX_FILE_BYTES + 1)
            .unwrap();

        sweep(directory.path(), now, false).unwrap();
        assert!(directory.path().join("doot.log").exists());
        assert!(directory.path().join("unrelated.log").exists());
        assert!(!directory.path().join("doot_old.log").exists());
        assert!(!directory.path().join("doot_large.log").exists());

        sweep(directory.path(), now, true).unwrap();
        assert!(!directory.path().join("doot.log").exists());
    }
}
