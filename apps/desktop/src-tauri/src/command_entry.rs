//! Unified desktop host IPC command boundary: main-window `CommandArg` extractor,
//! numbered `HostCommandError` wrapper, and modular domain command fragment router.
//!
//! All host commands accept `MainWindow` and return `HostResult<T>` so main-window enforcement,
//! controlled diagnostic logging, and `Doot 错误编号` correlation happen in one place.

use doot_agent_runtime::{
    RuntimeError,
    diagnostics::{self, stage},
};
use serde::{Serialize, Serializer};
use tauri::{
    AppHandle, Manager, Runtime, WebviewWindow, Wry,
    ipc::{CommandArg, CommandItem, Invoke, InvokeError},
};
use uuid::Uuid;

use crate::{settings::SettingsError, startup::MAIN_WINDOW};

/// Controlled user-facing rejection message when a non-main WebView invokes a host command.
pub(crate) const MAIN_WINDOW_REQUIRED_MESSAGE: &str = "仅主窗口允许调用该宿主能力";

/// Uniform result alias returned by every desktop host `#[tauri::command]`.
pub(crate) type HostResult<T> = Result<T, HostCommandError>;

/// Verified main-window extractor that automatically enforces main-window origin before command logic runs.
/// Implements Tauri v2's `CommandArg` trait so individual commands cannot omit the security guard.
pub struct MainWindow<R: Runtime = Wry>(WebviewWindow<R>);

impl<R: Runtime> MainWindow<R> {
    /// Returns the underlying verified primary `WebviewWindow`.
    pub(crate) fn webview_window(&self) -> &WebviewWindow<R> {
        &self.0
    }

    /// Returns the `AppHandle` associated with the verified primary window.
    pub(crate) fn app_handle(&self) -> &AppHandle<R> {
        self.0.app_handle()
    }
}

impl<'de, R: Runtime> CommandArg<'de, R> for MainWindow<R> {
    /// Extracts the caller `WebviewWindow` and rejects any label other than `"main"`.
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        let window = WebviewWindow::<R>::from_command(command)?;
        ensure_main_window_label(window.label()).map_err(InvokeError::from)?;
        Ok(Self(window))
    }
}

/// Validates that an IPC caller belongs to the application's primary `"main"` WebView.
pub(crate) fn ensure_main_window_label(label: &str) -> HostResult<()> {
    if label == MAIN_WINDOW {
        Ok(())
    } else {
        Err(HostCommandError::host(
            stage::WINDOW,
            MAIN_WINDOW_REQUIRED_MESSAGE,
        ))
    }
}

/// Unified serializable host IPC error pairing a logged `Doot 错误编号` with an optional legacy code prefix.
/// Ticket #79 keeps wire serialization string-compatible; Ticket #80 switches `Serialize` to a structured object.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostCommandError {
    error_id: Uuid,
    code: Option<&'static str>,
    message: String,
}

impl HostCommandError {
    /// Creates and logs a host error whose user-facing message matches its controlled diagnostic summary.
    pub(crate) fn host(stage: &'static str, summary: &'static str) -> Self {
        Self::host_with_message(stage, summary, summary)
    }

    /// Creates a host error logging a controlled static summary while preserving a specific user-facing message.
    pub(crate) fn host_with_message(
        stage: &'static str,
        log_summary: &'static str,
        message: impl Into<String>,
    ) -> Self {
        let error_id = diagnostics::failure(stage, log_summary);
        Self {
            error_id,
            code: None,
            message: message.into(),
        }
    }

    /// Returns the `Doot 错误编号` recorded in the diagnostic log stream for this failure.
    #[cfg(test)]
    pub(crate) fn error_id(&self) -> Uuid {
        self.error_id
    }

    /// Returns the optional `[DOOT_*]` machine code prefix attached to this error.
    #[cfg(test)]
    pub(crate) fn code(&self) -> Option<&'static str> {
        self.code
    }

    /// Formats the wire string preserving `[DOOT_*]` prefixes and `\n错误编号：<uuid>` correlation.
    pub(crate) fn wire_message(&self) -> String {
        let numbered = diagnostics::numbered_message(&self.message, self.error_id);
        match self.code {
            Some(code) => format!("{code} {numbered}"),
            None => numbered,
        }
    }
}

impl From<RuntimeError> for HostCommandError {
    /// Logs the runtime error's controlled summary and preserves any `[DOOT_*]` prefix.
    fn from(error: RuntimeError) -> Self {
        let error_id = diagnostics::failure(stage::RUNTIME, error.summary());
        Self {
            error_id,
            code: error.error_code(),
            message: error.to_string(),
        }
    }
}

impl From<SettingsError> for HostCommandError {
    /// Logs the settings error summary under `stage::STORAGE`.
    fn from(error: SettingsError) -> Self {
        Self::host(stage::STORAGE, error.summary())
    }
}

impl Serialize for HostCommandError {
    /// Serializes as the legacy wire string so frontend callers stay compatible prior to Ticket #80.
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.wire_message())
    }
}

/// Descriptor for one domain module's self-owned IPC command registration fragment.
pub(crate) struct CommandFragment {
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) domain: &'static str,
    pub(crate) names: &'static [&'static str],
    pub(crate) dispatch: fn(Invoke<Wry>) -> bool,
}

impl CommandFragment {
    /// Reports whether `command_name` is registered in this domain fragment.
    pub(crate) fn handles(&self, command_name: &str) -> bool {
        self.names.contains(&command_name)
    }
}

/// Resolves the unique domain fragment owning `command_name`, if registered.
pub(crate) fn resolve_fragment<'a>(
    fragments: &'a [&'a CommandFragment],
    command_name: &str,
) -> Option<&'a CommandFragment> {
    fragments
        .iter()
        .copied()
        .find(|fragment| fragment.handles(command_name))
}

/// Builds the Tauri invoke handler dispatching across domain fragments with mandatory main-window enforcement.
pub(crate) fn build_invoke_handler(
    fragments: &'static [&'static CommandFragment],
) -> impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static {
    move |invoke| {
        let Some(fragment) = resolve_fragment(fragments, invoke.message.command()) else {
            return false;
        };
        if let Err(error) = ensure_main_window_label(invoke.message.webview().label()) {
            invoke.resolver.invoke_error(InvokeError::from(error));
            return true;
        }
        (fragment.dispatch)(invoke)
    }
}

/// Declares a domain module's `COMMAND_FRAGMENT` constant owning its command names and Tauri dispatch closure.
#[macro_export]
macro_rules! define_command_fragment {
    ($vis:vis const $ident:ident = $domain:literal => [$($cmd:ident),* $(,)?]) => {
        $vis const $ident: $crate::command_entry::CommandFragment =
            $crate::command_entry::CommandFragment {
                domain: $domain,
                names: &[$(stringify!($cmd)),*],
                dispatch: tauri::generate_handler![$($cmd),*],
            };
    };
}

#[cfg(test)]
mod tests {
    use std::sync::{Mutex, OnceLock};

    use doot_agent_runtime::{
        RuntimeError,
        diagnostics::{ERROR_ID_PREFIX, LOG_TARGET, stage},
    };
    use log::{Level, LevelFilter, Log, Metadata, Record};

    use super::*;

    /// Captured diagnostic log record emitted to `doot::diagnostics`.
    #[derive(Clone, Debug, PartialEq, Eq)]
    struct CapturedDiagnostic {
        level: Level,
        stage: Option<String>,
        error_id: Option<String>,
        summary: String,
    }

    /// Process-wide test logger capturing structured `doot::diagnostics` records.
    struct DiagnosticLogCapture {
        records: Mutex<Vec<CapturedDiagnostic>>,
    }

    impl Log for DiagnosticLogCapture {
        /// Accepts only records targeting Doot's diagnostic log stream.
        fn enabled(&self, metadata: &Metadata<'_>) -> bool {
            metadata.target() == LOG_TARGET
        }

        /// Extracts `stage`, `error_id`, and rendered message from each diagnostic record.
        fn log(&self, record: &Record<'_>) {
            if !self.enabled(record.metadata()) {
                return;
            }
            let kvs = record.key_values();
            let stage = kvs.get(log::kv::Key::from("stage")).map(|v| v.to_string());
            let error_id = kvs
                .get(log::kv::Key::from("error_id"))
                .map(|v| v.to_string());
            let mut guard = self
                .records
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.push(CapturedDiagnostic {
                level: record.level(),
                stage,
                error_id,
                summary: record.args().to_string(),
            });
        }

        /// No-op flush for the in-memory test capture buffer.
        fn flush(&self) {}
    }

    /// Installs the shared diagnostic capture logger once and returns its static handle.
    fn diagnostic_capture() -> &'static DiagnosticLogCapture {
        static CAPTURE: OnceLock<DiagnosticLogCapture> = OnceLock::new();
        let capture = CAPTURE.get_or_init(|| DiagnosticLogCapture {
            records: Mutex::new(Vec::new()),
        });
        let _ = log::set_logger(capture);
        log::set_max_level(LevelFilter::Info);
        capture
    }

    /// Finds the captured `doot::diagnostics` log entry matching `error_id`.
    fn find_logged_failure(error_id: Uuid) -> Option<CapturedDiagnostic> {
        let needle = error_id.to_string();
        let guard = diagnostic_capture()
            .records
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .iter()
            .rev()
            .find(|entry| entry.error_id.as_deref() == Some(needle.as_str()))
            .cloned()
    }

    /// Verifies only the exact `"main"` label passes and non-main labels are rejected with a logged Error ID.
    #[test]
    fn rejects_non_main_window_labels_with_logged_error_id() {
        let _ = diagnostic_capture();
        assert!(ensure_main_window_label("main").is_ok());

        for rejected in ["", "popup", "settings", "MAIN", "main-2"] {
            let error = ensure_main_window_label(rejected)
                .expect_err(&format!("expected label {rejected:?} to be rejected"));
            assert_eq!(error.code(), None);
            let wire = serde_json::to_value(&error).unwrap();
            let wire_str = wire.as_str().expect("wire format must remain a string");
            assert_eq!(
                wire_str,
                format!(
                    "{MAIN_WINDOW_REQUIRED_MESSAGE}{ERROR_ID_PREFIX}{}",
                    error.error_id()
                )
            );

            let logged = find_logged_failure(error.error_id())
                .expect("main-window rejection must emit a correlated diagnostic log");
            assert_eq!(logged.level, Level::Error);
            assert_eq!(logged.stage.as_deref(), Some(stage::WINDOW));
            assert_eq!(logged.summary, MAIN_WINDOW_REQUIRED_MESSAGE);
        }
    }

    /// Verifies `HostCommandError` preserves `[DOOT_*]` prefixes for coded runtime errors and logs controlled summaries.
    #[test]
    fn runtime_error_preserves_code_prefix_and_correlates_error_id() {
        let _ = diagnostic_capture();

        let coded = HostCommandError::from(RuntimeError::TerminalNotFound);
        assert_eq!(coded.code(), Some("[DOOT_TERMINAL_NOT_FOUND]"));
        let coded_wire = serde_json::to_value(&coded).unwrap();
        let coded_str = coded_wire.as_str().unwrap();
        assert!(coded_str.starts_with("[DOOT_TERMINAL_NOT_FOUND] "));
        assert!(coded_str.ends_with(&format!("{ERROR_ID_PREFIX}{}", coded.error_id())));
        let logged_coded = find_logged_failure(coded.error_id()).expect("coded error logged");
        assert_eq!(logged_coded.stage.as_deref(), Some(stage::RUNTIME));
        assert_eq!(
            logged_coded.summary,
            RuntimeError::TerminalNotFound.summary()
        );

        let busy = HostCommandError::from(RuntimeError::GitWriteLeaseBusy);
        assert_eq!(busy.code(), Some("[DOOT_WRITE_LEASE_BUSY]"));
        assert!(busy.wire_message().starts_with("[DOOT_WRITE_LEASE_BUSY] "));

        let uncoded = HostCommandError::from(RuntimeError::ProviderInstanceNotFound(
            "secret-id-123".into(),
        ));
        assert_eq!(uncoded.code(), None);
        let uncoded_wire = uncoded.wire_message();
        assert!(uncoded_wire.contains("secret-id-123"));
        assert!(uncoded_wire.ends_with(&format!("{ERROR_ID_PREFIX}{}", uncoded.error_id())));
        let logged_uncoded = find_logged_failure(uncoded.error_id()).expect("uncoded error logged");
        assert_eq!(logged_uncoded.stage.as_deref(), Some(stage::RUNTIME));
        // Controlled log summary must never leak dynamic payload strings.
        assert!(!logged_uncoded.summary.contains("secret-id-123"));
    }

    /// Verifies `HostCommandError::host` and `host_with_message` emit correlated logs without leaking dynamic payloads.
    #[test]
    fn host_error_correlates_error_id_and_isolates_log_summary() {
        let _ = diagnostic_capture();

        let direct = HostCommandError::host(stage::UPDATER, "更新服务尚未初始化");
        assert_eq!(
            direct.wire_message(),
            format!("更新服务尚未初始化{ERROR_ID_PREFIX}{}", direct.error_id())
        );
        let logged_direct = find_logged_failure(direct.error_id()).expect("direct error logged");
        assert_eq!(logged_direct.stage.as_deref(), Some(stage::UPDATER));
        assert_eq!(logged_direct.summary, "更新服务尚未初始化");

        let contextual = HostCommandError::host_with_message(
            stage::PROVIDER,
            "Provider 实例操作失败",
            "找不到 Provider 实例：custom-42",
        );
        assert_eq!(
            contextual.wire_message(),
            format!(
                "找不到 Provider 实例：custom-42{ERROR_ID_PREFIX}{}",
                contextual.error_id()
            )
        );
        let logged_ctx = find_logged_failure(contextual.error_id()).expect("contextual logged");
        assert_eq!(logged_ctx.stage.as_deref(), Some(stage::PROVIDER));
        assert_eq!(logged_ctx.summary, "Provider 实例操作失败");
        assert!(!logged_ctx.summary.contains("custom-42"));
    }

    /// Verifies modular command fragment lookup routes known commands to their owning domain and rejects unknown names.
    #[test]
    fn resolves_command_fragments_by_command_name() {
        fn noop_dispatch(_invoke: Invoke<Wry>) -> bool {
            false
        }

        const ALPHA: CommandFragment = CommandFragment {
            domain: "alpha",
            names: &["alpha_one", "alpha_two"],
            dispatch: noop_dispatch,
        };
        const BETA: CommandFragment = CommandFragment {
            domain: "beta",
            names: &["beta_one"],
            dispatch: noop_dispatch,
        };
        let fragments = [&ALPHA, &BETA];

        assert_eq!(
            resolve_fragment(&fragments, "alpha_two").map(|f| f.domain),
            Some("alpha")
        );
        assert_eq!(
            resolve_fragment(&fragments, "beta_one").map(|f| f.domain),
            Some("beta")
        );
        assert!(resolve_fragment(&fragments, "unknown_cmd").is_none());
    }
}
