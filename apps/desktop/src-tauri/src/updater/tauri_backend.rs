//! Concrete Tauri v2 updater transport (`tauri-plugin-updater`) and host safe-exit hooks.
//! Bridges `UpdateService` to the desktop window, `ExitCoordinator`, and `exit::settle_and_reclaim_host_resources`.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use doot_agent_runtime::{
    AgentRuntime, UPDATER_STATE_EVENT,
    model::{DesktopUpdateState, RuntimeExitSummary},
};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::UpdaterExt;
use tokio::sync::Notify;

use crate::{
    exit::{self, EXIT_SETTLING_EVENT, ExitCoordinator},
    startup::MAIN_WINDOW,
    window_state::persist_current_window_state,
};

use super::{
    endpoint::{ResolvedEndpoint, validate_download_url},
    service::{
        BoxFuture, DiscoveredUpdate, DownloadProgressCallback, UpdateHostHooks, UpdateTransport,
        UpdaterBackendError,
    },
    state::DiscoveredReleaseMeta,
};

/// Network timeout applied to update manifest checks.
const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(60);

/// Tauri v2 updater transport backed by `tauri-plugin-updater` and Ed25519 minisign verification.
pub struct TauriUpdateTransport {
    app: AppHandle,
}

impl TauriUpdateTransport {
    /// Creates a new Tauri updater transport bound to the running application handle.
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl UpdateTransport for TauriUpdateTransport {
    /// Checks the validated manifest endpoint via `tauri-plugin-updater` (with loopback release fallback).
    fn check<'a>(
        &'a self,
        endpoint: &'a ResolvedEndpoint,
    ) -> BoxFuture<'a, Result<Option<DiscoveredUpdate>, UpdaterBackendError>> {
        Box::pin(async move {
            let mut builder = self.app.updater_builder().timeout(UPDATE_CHECK_TIMEOUT);
            if endpoint.is_loopback {
                builder = builder.no_proxy();
            }

            let maybe_update = match builder.endpoints(vec![endpoint.url.clone()]) {
                Ok(configured) => {
                    let updater = configured
                        .build()
                        .map_err(|error| UpdaterBackendError::Check(error.to_string()))?;
                    updater
                        .check()
                        .await
                        .map_err(|error| UpdaterBackendError::Check(error.to_string()))?
                }
                Err(tauri_plugin_updater::Error::InsecureTransportProtocol)
                    if endpoint.is_loopback =>
                {
                    // Release builds keep `dangerousInsecureTransportProtocol` off in `tauri.conf.json`;
                    // explicit loopback overrides fetch the manifest directly and validate via `restore_update`.
                    fetch_loopback_release_update(&self.app, endpoint).await?
                }
                Err(error) => return Err(UpdaterBackendError::Check(error.to_string())),
            };

            let Some(update) = maybe_update else {
                return Ok(None);
            };

            validate_download_url(&update.download_url, endpoint.is_loopback)
                .map_err(|error| UpdaterBackendError::Check(error.summary().to_string()))?;

            let release_date = update
                .raw_json
                .get("pub_date")
                .and_then(|value| value.as_str())
                .map(str::to_string);

            Ok(Some(DiscoveredUpdate {
                meta: DiscoveredReleaseMeta {
                    version: update.version.clone(),
                    release_notes: update.body.clone(),
                    release_date,
                    download_url: update.download_url.to_string(),
                },
                signature: update.signature.clone(),
                tauri_update: Some(Arc::new(update)),
            }))
        })
    }

    /// Streams artifact bytes through `tauri-plugin-updater`, aborting before full buffering if
    /// `max_payload_bytes` is exceeded and enforcing Ed25519 verification before returning.
    fn download_and_verify<'a>(
        &'a self,
        update: &'a DiscoveredUpdate,
        allow_loopback_http: bool,
        max_payload_bytes: u64,
        on_progress: DownloadProgressCallback,
    ) -> BoxFuture<'a, Result<Vec<u8>, UpdaterBackendError>> {
        Box::pin(async move {
            let Some(tauri_update) = update.tauri_update.as_ref() else {
                return Err(UpdaterBackendError::Download("缺少待下载的更新描述".into()));
            };

            validate_download_url(&tauri_update.download_url, allow_loopback_http)
                .map_err(|error| UpdaterBackendError::Download(error.summary().to_string()))?;

            let downloaded_total = AtomicU64::new(0);
            let limit_exceeded = Arc::new(AtomicBool::new(false));
            let abort_notify = Arc::new(Notify::new());
            let limit_flag = Arc::clone(&limit_exceeded);
            let abort_signal = Arc::clone(&abort_notify);

            let download_fut = tauri_update.download(
                move |chunk_len, content_length| {
                    let accumulated = downloaded_total
                        .fetch_add(chunk_len as u64, Ordering::Relaxed)
                        + chunk_len as u64;
                    if content_length.is_some_and(|total| total > max_payload_bytes)
                        || accumulated > max_payload_bytes
                    {
                        limit_flag.store(true, Ordering::SeqCst);
                        abort_signal.notify_one();
                        return;
                    }
                    on_progress(accumulated, content_length);
                },
                || {},
            );

            let bytes = tokio::select! {
                biased;
                _ = abort_notify.notified() => {
                    return Err(UpdaterBackendError::Download("更新包体积超过安全上限".into()));
                }
                result = download_fut => result.map_err(classify_download_or_verify_error)?,
            };

            if limit_exceeded.load(Ordering::SeqCst) || bytes.len() as u64 > max_payload_bytes {
                return Err(UpdaterBackendError::Download(
                    "更新包体积超过安全上限".into(),
                ));
            }
            Ok(bytes)
        })
    }

    /// Re-verifies and installs the downloaded artifact, then restarts the desktop app where required.
    fn install_and_restart<'a>(
        &'a self,
        update: &'a DiscoveredUpdate,
        verified_bytes: &'a [u8],
    ) -> BoxFuture<'a, Result<(), UpdaterBackendError>> {
        Box::pin(async move {
            let Some(tauri_update) = update.tauri_update.as_ref() else {
                return Err(UpdaterBackendError::Install("缺少已校验的更新包".into()));
            };

            let update_handle = tauri_update.clone();
            let payload = verified_bytes.to_vec();
            let app = self.app.clone();
            tauri::async_runtime::spawn_blocking(move || update_handle.install(payload))
                .await
                .map_err(|error| UpdaterBackendError::Install(error.to_string()))?
                .map_err(|error| UpdaterBackendError::Install(error.to_string()))?;

            // On Windows NSIS, `update.install` exits after launching the passive installer;
            // on macOS and Linux AppImage, `app.restart()` relaunches into the replaced bundle.
            #[cfg(not(target_os = "windows"))]
            {
                app.restart();
            }
            #[cfg(target_os = "windows")]
            {
                let _ = app;
                Ok(())
            }
        })
    }
}

/// Fetches a validated loopback manifest JSON in release builds and hydrates an `Update` via `restore_update`.
async fn fetch_loopback_release_update(
    app: &AppHandle,
    endpoint: &ResolvedEndpoint,
) -> Result<Option<tauri_plugin_updater::Update>, UpdaterBackendError> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(UPDATE_CHECK_TIMEOUT)
        .build()
        .map_err(|error| UpdaterBackendError::Check(error.to_string()))?;
    let response = client
        .get(endpoint.url.as_str())
        .send()
        .await
        .map_err(|error| UpdaterBackendError::Check(error.to_string()))?;
    if response.status() == reqwest::StatusCode::NO_CONTENT {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(UpdaterBackendError::Check(format!(
            "Update endpoint returned HTTP {}",
            response.status().as_u16()
        )));
    }
    let raw_json: serde_json::Value = response
        .json()
        .await
        .map_err(|error| UpdaterBackendError::Check(error.to_string()))?;
    let updater = app
        .updater_builder()
        .no_proxy()
        .timeout(UPDATE_CHECK_TIMEOUT)
        .build()
        .map_err(|error| UpdaterBackendError::Check(error.to_string()))?;
    updater
        .restore_update(raw_json)
        .map_err(|error| UpdaterBackendError::Check(error.to_string()))
}

/// Classifies `tauri-plugin-updater` download errors into cryptographic `Verify` vs transport `Download`.
fn classify_download_or_verify_error(error: tauri_plugin_updater::Error) -> UpdaterBackendError {
    match error {
        tauri_plugin_updater::Error::Minisign(_)
        | tauri_plugin_updater::Error::Base64(_)
        | tauri_plugin_updater::Error::SignatureUtf8(_)
        | tauri_plugin_updater::Error::SignedVersionMismatch { .. }
        | tauri_plugin_updater::Error::MissingSignedVersion => {
            UpdaterBackendError::Verify(error.to_string())
        }
        other => UpdaterBackendError::Download(other.to_string()),
    }
}

/// Concrete host hooks binding `UpdateService` to Tauri events and Doot's Step-09 safe-exit barrier.
pub struct TauriUpdateHostHooks {
    app: AppHandle,
}

impl TauriUpdateHostHooks {
    /// Creates host hooks bound to the running Tauri application handle.
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

impl UpdateHostHooks for TauriUpdateHostHooks {
    /// Emits updater state updates exclusively to the primary desktop window.
    fn emit_state(&self, state: &DesktopUpdateState) {
        let _ = self.app.emit_to(MAIN_WINDOW, UPDATER_STATE_EVENT, state);
    }

    /// Queries active turns, pending interactions, and registered unsaved editor buffers before update install.
    fn exit_summary(&self) -> BoxFuture<'_, RuntimeExitSummary> {
        Box::pin(async move {
            let runtime_summary = match self.app.try_state::<AgentRuntime>() {
                Some(runtime) => runtime.exit_summary().await,
                None => RuntimeExitSummary::default(),
            };
            self.app
                .state::<ExitCoordinator>()
                .merge_exit_summary(runtime_summary)
        })
    }

    /// Claims shutdown ownership, locks UI into settling mode, persists window bounds, and reclaims all children.
    fn prepare_safe_exit(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            let coordinator = self.app.state::<ExitCoordinator>();
            if !coordinator.begin_shutdown() {
                return Err("应用正在退出或安装更新，请稍候".into());
            }

            let _ = self.app.emit_to(MAIN_WINDOW, EXIT_SETTLING_EVENT, ());

            let window_host = self.app.clone();
            let _ = self.app.run_on_main_thread(move || {
                if let Some(window) = window_host.get_webview_window(MAIN_WINDOW) {
                    persist_current_window_state(&window);
                }
            });

            exit::settle_and_reclaim_host_resources(&self.app).await;
            self.app.state::<ExitCoordinator>().mark_ready_to_exit();
            Ok(())
        })
    }

    /// Releases shutdown ownership if installer handoff fails before the process terminates.
    fn abort_safe_exit_on_install_failure(&self) {
        self.app
            .state::<ExitCoordinator>()
            .abort_shutdown_on_install_failure();
    }
}

#[cfg(test)]
mod tests {
    use super::super::integration_tests::decode_base64_for_test;

    // Verifies `tauri.conf.json` configures updater artifacts, HTTPS endpoint, passive NSIS mode, and a valid minisign Ed25519 public key.
    #[test]
    fn tauri_conf_contains_valid_updater_config_and_minisign_pubkey() {
        let raw = include_str!("../../tauri.conf.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).unwrap();

        assert_eq!(parsed["bundle"]["createUpdaterArtifacts"], true);
        let updater = &parsed["plugins"]["updater"];
        assert_eq!(updater["windows"]["installMode"], "passive");
        let endpoints = updater["endpoints"].as_array().unwrap();
        assert_eq!(
            endpoints[0].as_str(),
            Some("https://github.com/Buktal/Doot/releases/latest/download/latest.json")
        );

        let pubkey_b64 = updater["pubkey"].as_str().unwrap();
        let pubkey_text = String::from_utf8(decode_base64_for_test(pubkey_b64).unwrap()).unwrap();
        let pk_box = minisign::PublicKeyBox::from_string(&pubkey_text).unwrap();
        assert!(pk_box.into_public_key().is_ok());
    }
}
