//! Unified desktop host IPC command boundary: main-window `CommandArg` extractor,
//! structured `HostCommandError` wrapper serializing `CommandFailureEnvelope`, and modular
//! domain command fragment router.
//!
//! All host commands accept `MainWindow` and return `HostResult<T>` so main-window enforcement,
//! controlled diagnostic logging, `Pamu 错误编号` correlation, and structured failure codes
//! happen in one place.

use pamu_agent_runtime::{
    CommandFailureCode, CommandFailureEnvelope, DiagnosticBundleError, RuntimeError,
    diagnostics::{self, stage},
    redact_absolute_paths, redact_secrets,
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
            CommandFailureCode::MainWindowRequired,
            stage::WINDOW,
            MAIN_WINDOW_REQUIRED_MESSAGE,
        ))
    }
}

/// Unified serializable host IPC error pairing a stable `CommandFailureCode`, a logged
/// `Pamu 错误编号` (`errorId`), and a sanitized fallback message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostCommandError {
    error_id: Uuid,
    code: CommandFailureCode,
    message: String,
}

impl HostCommandError {
    /// Creates and logs a host error whose fallback message matches its controlled diagnostic summary.
    pub(crate) fn host(
        code: CommandFailureCode,
        stage: &'static str,
        summary: &'static str,
    ) -> Self {
        let error_id = diagnostics::failure(stage, summary);
        Self {
            error_id,
            code,
            message: summary.to_string(),
        }
    }

    /// Creates a host error logging a controlled static summary while scrubbing secrets and
    /// absolute filesystem paths from the fallback message.
    pub(crate) fn host_with_message(
        code: CommandFailureCode,
        stage: &'static str,
        log_summary: &'static str,
        message: impl Into<String>,
    ) -> Self {
        let error_id = diagnostics::failure(stage, log_summary);
        let scrubbed = redact_absolute_paths(&redact_secrets(&message.into()));
        Self {
            error_id,
            code,
            message: if scrubbed.trim().is_empty() {
                log_summary.to_string()
            } else {
                scrubbed
            },
        }
    }

    /// Returns the `Pamu 错误编号` recorded in the diagnostic log stream for this failure.
    #[cfg(test)]
    pub(crate) fn error_id(&self) -> Uuid {
        self.error_id
    }

    /// Returns the stable `CommandFailureCode` attached to this error.
    #[cfg(test)]
    pub(crate) fn code(&self) -> CommandFailureCode {
        self.code
    }

    /// Builds the structured wire `CommandFailureEnvelope` serialized across Tauri IPC.
    pub(crate) fn envelope(&self) -> CommandFailureEnvelope {
        CommandFailureEnvelope {
            code: self.code,
            error_id: self.error_id.to_string(),
            message: self.message.clone(),
        }
    }
}

impl From<RuntimeError> for HostCommandError {
    /// Logs the runtime error's controlled summary and uses it as the sanitized fallback message.
    fn from(error: RuntimeError) -> Self {
        let summary = error.summary();
        let error_id = diagnostics::failure(stage::RUNTIME, summary);
        Self {
            error_id,
            code: error.code(),
            message: summary.to_string(),
        }
    }
}

impl From<SettingsError> for HostCommandError {
    /// Logs the settings error summary under `stage::STORAGE` with its stable failure code.
    fn from(error: SettingsError) -> Self {
        Self::host(error.code(), stage::STORAGE, error.summary())
    }
}

impl From<DiagnosticBundleError> for HostCommandError {
    /// Logs the diagnostic bundle error summary under `stage::DIAGNOSTICS` with its stable failure code.
    fn from(error: DiagnosticBundleError) -> Self {
        Self::host(error.code(), stage::DIAGNOSTICS, error.summary())
    }
}

impl Serialize for HostCommandError {
    /// Serializes as a structured `CommandFailureEnvelope` JSON object (`{ code, errorId, message }`).
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.envelope().serialize(serializer)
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
    use std::{
        io,
        sync::{Mutex, OnceLock},
    };

    use log::{Level, LevelFilter, Log, Metadata, Record};
    use pamu_agent_runtime::{
        CommandFailureCode, CommandFailureEnvelope, DiagnosticBundleError, GitError,
        RuntimeCoreError, RuntimeError, TerminalError, WorkspaceFileError,
        diagnostics::{LOG_TARGET, stage},
    };

    use super::*;

    /// Captured diagnostic log record emitted to `pamu::diagnostics`.
    #[derive(Clone, Debug, PartialEq, Eq)]
    struct CapturedDiagnostic {
        level: Level,
        stage: Option<String>,
        error_id: Option<String>,
        summary: String,
    }

    /// Process-wide test logger capturing structured `pamu::diagnostics` records.
    struct DiagnosticLogCapture {
        records: Mutex<Vec<CapturedDiagnostic>>,
    }

    impl Log for DiagnosticLogCapture {
        /// Accepts only records targeting Pamu's diagnostic log stream.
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

    /// Finds the captured `pamu::diagnostics` log entry matching `error_id`.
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

    /// Verifies only the exact `"main"` label passes and non-main labels serialize a structured
    /// `CommandFailureEnvelope` with `main_window_required` and a correlated logged Error ID.
    #[test]
    fn rejects_non_main_window_labels_with_structured_envelope_and_logged_error_id() {
        let _ = diagnostic_capture();
        assert!(ensure_main_window_label("main").is_ok());

        for rejected in ["", "popup", "settings", "MAIN", "main-2"] {
            let error = ensure_main_window_label(rejected)
                .expect_err(&format!("expected label {rejected:?} to be rejected"));
            assert_eq!(error.code(), CommandFailureCode::MainWindowRequired);
            let wire = serde_json::to_value(&error).unwrap();
            assert_eq!(wire["code"], "main_window_required");
            assert_eq!(wire["errorId"], error.error_id().to_string());
            assert_eq!(wire["message"], MAIN_WINDOW_REQUIRED_MESSAGE);

            let decoded: CommandFailureEnvelope = serde_json::from_value(wire).unwrap();
            assert_eq!(decoded.code, CommandFailureCode::MainWindowRequired);
            assert_eq!(decoded.error_id, error.error_id().to_string());
            assert_eq!(decoded.message, MAIN_WINDOW_REQUIRED_MESSAGE);

            let logged = find_logged_failure(error.error_id())
                .expect("main-window rejection must emit a correlated diagnostic log");
            assert_eq!(logged.level, Level::Error);
            assert_eq!(logged.stage.as_deref(), Some(stage::WINDOW));
            assert_eq!(logged.summary, MAIN_WINDOW_REQUIRED_MESSAGE);
        }
    }

    /// Verifies `HostCommandError::from(RuntimeError)` serializes a structured envelope with exact
    /// `CommandFailureCode`, correlated `errorId`, and zero dynamic path or secret leakage.
    #[test]
    fn runtime_error_serializes_structured_envelope_without_leaking_paths_or_secrets() {
        let _ = diagnostic_capture();

        let terminal_err = HostCommandError::from(RuntimeError::Terminal(TerminalError::NotFound));
        let wire = serde_json::to_value(&terminal_err).unwrap();
        assert_eq!(wire["code"], "terminal_not_found");
        assert_eq!(wire["errorId"], terminal_err.error_id().to_string());
        assert_eq!(wire["message"], TerminalError::NotFound.summary());
        assert!(!wire["message"].as_str().unwrap().contains("[PAMU_"));
        let logged_terminal = find_logged_failure(terminal_err.error_id()).expect("logged");
        assert_eq!(logged_terminal.stage.as_deref(), Some(stage::RUNTIME));
        assert_eq!(logged_terminal.summary, TerminalError::NotFound.summary());

        let busy = HostCommandError::from(RuntimeError::Git(GitError::WriteLeaseBusy));
        assert_eq!(busy.code(), CommandFailureCode::GitWriteLeaseBusy);
        assert_eq!(
            serde_json::to_value(&busy).unwrap()["code"],
            "git_write_lease_busy"
        );

        let secret_path = r"C:\Users\Alice\.ssh\id_rsa_sk-ant-api03-secretvalue1234567890";
        let io_err = HostCommandError::from(RuntimeError::from(io::Error::new(
            io::ErrorKind::PermissionDenied,
            secret_path,
        )));
        let io_wire = serde_json::to_value(&io_err).unwrap();
        assert_eq!(io_wire["code"], "io_error");
        assert_eq!(io_wire["errorId"], io_err.error_id().to_string());
        assert!(!io_wire["message"].as_str().unwrap().contains("Alice"));
        assert!(!io_wire["message"].as_str().unwrap().contains("sk-ant-"));
        let logged_io = find_logged_failure(io_err.error_id()).expect("io logged");
        assert!(!logged_io.summary.contains("Alice"));
        assert!(!logged_io.summary.contains("sk-ant-"));

        let missing_provider = HostCommandError::from(RuntimeError::Core(
            RuntimeCoreError::ProviderInstanceNotFound("secret-id-123".into()),
        ));
        let provider_wire = serde_json::to_value(&missing_provider).unwrap();
        assert_eq!(provider_wire["code"], "provider_instance_not_found");
        assert!(
            !provider_wire["message"]
                .as_str()
                .unwrap()
                .contains("secret-id-123")
        );
        let logged_provider =
            find_logged_failure(missing_provider.error_id()).expect("provider logged");
        assert!(!logged_provider.summary.contains("secret-id-123"));

        let oversized = HostCommandError::from(RuntimeError::WorkspaceFile(
            WorkspaceFileError::FileTooLarge,
        ));
        assert_eq!(
            serde_json::to_value(&oversized).unwrap()["code"],
            "workspace_file_too_large"
        );
    }

    /// Verifies `SettingsError`, `DiagnosticBundleError`, and `HostCommandError::host_with_message`
    /// emit structured envelopes, correlate Error IDs, and scrub secrets from dynamic messages.
    #[test]
    fn host_and_settings_errors_serialize_structured_envelopes_and_scrub_secrets() {
        let _ = diagnostic_capture();

        let settings_err = HostCommandError::from(SettingsError::InstanceLimitReached);
        let settings_wire = serde_json::to_value(&settings_err).unwrap();
        assert_eq!(settings_wire["code"], "provider_instance_limit_reached");
        assert_eq!(
            settings_wire["errorId"],
            settings_err.error_id().to_string()
        );
        let logged_settings =
            find_logged_failure(settings_err.error_id()).expect("settings logged");
        assert_eq!(logged_settings.stage.as_deref(), Some(stage::STORAGE));

        let diag_err = HostCommandError::from(DiagnosticBundleError::BudgetTooSmall);
        let diag_wire = serde_json::to_value(&diag_err).unwrap();
        assert_eq!(diag_wire["code"], "diagnostic_bundle_budget_too_small");
        let logged_diag = find_logged_failure(diag_err.error_id()).expect("diag logged");
        assert_eq!(logged_diag.stage.as_deref(), Some(stage::DIAGNOSTICS));

        let contextual = HostCommandError::host_with_message(
            CommandFailureCode::ProviderAuthFailed,
            stage::PROVIDER,
            "Provider 认证失败",
            "请求被拒绝：Authorization: Bearer sk-live-supersecret9876543210",
        );
        let ctx_wire = serde_json::to_value(&contextual).unwrap();
        assert_eq!(ctx_wire["code"], "provider_auth_failed");
        assert_eq!(ctx_wire["errorId"], contextual.error_id().to_string());
        assert!(
            !ctx_wire["message"]
                .as_str()
                .unwrap()
                .contains("sk-live-supersecret9876543210")
        );
        let logged_ctx = find_logged_failure(contextual.error_id()).expect("contextual logged");
        assert_eq!(logged_ctx.stage.as_deref(), Some(stage::PROVIDER));
        assert_eq!(logged_ctx.summary, "Provider 认证失败");
    }

    /// Verifies `host_with_message` scrubbing of realistic installer and Antigravity resolver
    /// messages proves no unredacted dynamic filesystem paths or credentials reach the envelope,
    /// while static log summaries and non-path identifiers stay readable.
    #[test]
    fn dynamic_host_messages_never_leak_raw_paths_or_credentials() {
        let _ = diagnostic_capture();

        // Installer status probe failure carrying a spaced Windows executable path.
        let installer_err = HostCommandError::host_with_message(
            CommandFailureCode::ProviderInstallFailed,
            stage::PROVIDER,
            "探测 Provider 安装状态失败",
            format!(
                "探测安装状态失败：无法启动安装进程：程序 \"{}\" 无法启动（os error 2）",
                r"C:\Users\Alice\AppData\Local\Programs\Vendor App\claude.exe"
            ),
        );
        let installer_wire = serde_json::to_value(&installer_err).unwrap();
        let installer_message = installer_wire["message"].as_str().unwrap();
        assert!(installer_message.contains("探测安装状态失败"));
        assert!(!installer_message.contains("Alice"));
        assert!(!installer_message.contains("C:\\"));
        assert!(!installer_message.contains("claude.exe"));
        assert!(!installer_message.contains("Vendor App"));

        // Antigravity resolver / adapter message carrying a POSIX configured executable path.
        let posix_err = HostCommandError::host_with_message(
            CommandFailureCode::ProviderAuthFailed,
            stage::PROVIDER,
            "Antigravity 实例解析失败",
            "找不到可执行的 agy：/Users/alice/.local/bin/agy（权限不足）",
        );
        let posix_wire = serde_json::to_value(&posix_err).unwrap();
        let posix_message = posix_wire["message"].as_str().unwrap();
        assert!(posix_message.contains("[PATH]"));
        assert!(!posix_message.contains("alice"));
        assert!(!posix_message.contains(".local/bin"));

        // Auth rejection carrying both a bearer credential and a request URL that must stay readable.
        let auth_err = HostCommandError::host_with_message(
            CommandFailureCode::ProviderAuthFailed,
            stage::PROVIDER,
            "Provider 认证失败",
            "请求被拒绝：Authorization: Bearer sk-live-supersecret9876543210 at https://api.example.com/v1/chat",
        );
        let auth_wire = serde_json::to_value(&auth_err).unwrap();
        let auth_message = auth_wire["message"].as_str().unwrap();
        assert!(!auth_message.contains("sk-live-supersecret9876543210"));
        assert!(
            auth_message.contains("https://api.example.com/v1/chat"),
            "URL must stay readable: {auth_message}"
        );

        // Non-path instance identifiers stay readable in resolver failures.
        let resolver_err = HostCommandError::host_with_message(
            CommandFailureCode::ProviderInstanceNotFound,
            stage::PROVIDER,
            "Antigravity 实例解析失败",
            "找不到 Provider 实例：claude-work",
        );
        let resolver_wire = serde_json::to_value(&resolver_err).unwrap();
        assert_eq!(
            resolver_wire["message"].as_str().unwrap(),
            "找不到 Provider 实例：claude-work"
        );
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
