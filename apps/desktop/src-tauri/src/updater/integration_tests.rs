//! Real loopback HTTP + Ed25519 minisign integration tests exercising `UpdateService` end-to-end.
//! Covers normal signed updates, safe-exit confirmation/settlement, interrupted downloads,
//! tampered payloads/mismatched signatures, up-to-date/downgrade rejection, and install failure recovery.

use std::{
    collections::HashMap,
    io::Cursor,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use doot_agent_runtime::model::{
    ActiveTurnSummary, DesktopUpdateErrorContext, DesktopUpdateInstallOutcome,
    DesktopUpdatePackagingKind, DesktopUpdateState, DesktopUpdateStatus, PendingInteractionKind,
    PendingInteractionSummary, RuntimeExitSummary, TurnStatus, UnsavedFileBufferSummary,
};
use minisign::{KeyPair, PublicKey, PublicKeyBox, SignatureBox};
use serde::Deserialize;
use tauri::Url;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::oneshot,
};
use uuid::Uuid;

use super::{
    endpoint::{
        EndpointValidationError, ResolvedEndpoint, resolve_endpoint_from_raw, validate_download_url,
    },
    packaging::PackagingCapabilities,
    service::{
        BoxFuture, DiscoveredUpdate, DownloadProgressCallback, UpdateHostHooks, UpdateService,
        UpdateTransport, UpdaterBackendError,
    },
    state::DiscoveredReleaseMeta,
};

/// Encodes raw bytes into standard RFC 4648 base64 (matching Tauri v2 updater manifest encoding).
fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        output.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        output.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        output.push(if chunk.len() > 1 {
            TABLE[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        output.push(if chunk.len() > 2 {
            TABLE[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    output
}

/// Decodes standard RFC 4648 base64 strings used by Tauri v2 `pubkey` and `.sig` fields.
pub(crate) fn decode_base64_for_test(input: &str) -> Result<Vec<u8>, String> {
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    if !cleaned.len().is_multiple_of(4) {
        return Err("invalid base64 length".into());
    }
    let mut output = Vec::with_capacity(cleaned.len() / 4 * 3);
    for chunk in cleaned.as_chunks::<4>().0 {
        let decode_byte = |byte: u8| -> Result<u32, String> {
            match byte {
                b'A'..=b'Z' => Ok((byte - b'A') as u32),
                b'a'..=b'z' => Ok((byte - b'a' + 26) as u32),
                b'0'..=b'9' => Ok((byte - b'0' + 52) as u32),
                b'+' => Ok(62),
                b'/' => Ok(63),
                _ => Err("invalid base64 character".into()),
            }
        };
        let v0 = decode_byte(chunk[0])?;
        let v1 = decode_byte(chunk[1])?;
        let v2 = if chunk[2] == b'=' {
            0
        } else {
            decode_byte(chunk[2])?
        };
        let v3 = if chunk[3] == b'=' {
            0
        } else {
            decode_byte(chunk[3])?
        };
        let triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
        output.push(((triple >> 16) & 0xff) as u8);
        if chunk[2] != b'=' {
            output.push(((triple >> 8) & 0xff) as u8);
        }
        if chunk[3] != b'=' {
            output.push((triple & 0xff) as u8);
        }
    }
    Ok(output)
}

/// Signs arbitrary artifact bytes with a minisign Ed25519 keypair and returns Tauri's base64 `.sig` value.
fn sign_artifact_base64(keypair: &KeyPair, version: &str, bytes: &[u8]) -> String {
    let trusted_comment = format!("timestamp:1700000000\tfile:doot-update.bin\tversion:{version}");
    let sig_box = minisign::sign(
        Some(&keypair.pk),
        &keypair.sk,
        Cursor::new(bytes),
        Some(&trusted_comment),
        Some("untrusted comment: signature from Doot test signer"),
    )
    .unwrap();
    encode_base64(sig_box.to_string().as_bytes())
}

/// Encodes a minisign `PublicKey` into the base64 string format stored in `tauri.conf.json`.
fn encode_pubkey_base64(pk: &PublicKey) -> String {
    let pk_box = pk.to_box().unwrap();
    encode_base64(pk_box.to_string().as_bytes())
}

/// Compares dotted `major.minor.patch` semver strings for test manifest evaluation.
fn is_newer_version(current: &str, candidate: &str) -> bool {
    let parse = |raw: &str| -> Option<(u64, u64, u64)> {
        let mut parts = raw.trim_start_matches('v').split('.');
        let major = parts.next()?.parse().ok()?;
        let minor = parts.next()?.parse().ok()?;
        let patch = parts.next()?.parse().ok()?;
        Some((major, minor, patch))
    };
    matches!((parse(current), parse(candidate)), (Some(cur), Some(cand)) if cand > cur)
}

/// Subset of Tauri v2 static `latest.json` manifest consumed by the loopback integration transport.
#[derive(Deserialize)]
struct StaticManifest {
    version: String,
    notes: Option<String>,
    pub_date: Option<String>,
    platforms: HashMap<String, StaticManifestPlatform>,
}

/// Single platform entry inside `latest.json`.
#[derive(Deserialize)]
struct StaticManifestPlatform {
    url: String,
    signature: String,
}

/// Real loopback HTTP + Ed25519 minisign transport exercising `UpdateService` without a GUI display.
struct LoopbackHttpMinisignTransport {
    current_version: String,
    target_key: String,
    pubkey_base64: String,
    client: reqwest::Client,
    install_calls: Arc<AtomicUsize>,
    installed_payloads: Arc<Mutex<Vec<Vec<u8>>>>,
    fail_install: Arc<AtomicBool>,
}

impl LoopbackHttpMinisignTransport {
    /// Creates a loopback HTTP + minisign Ed25519 verification transport for integration testing.
    fn new(current_version: &str, pubkey_base64: String) -> Self {
        Self {
            current_version: current_version.to_string(),
            target_key: "windows-x86_64".to_string(),
            pubkey_base64,
            client: reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(10))
                .build()
                .unwrap(),
            install_calls: Arc::new(AtomicUsize::new(0)),
            installed_payloads: Arc::new(Mutex::new(Vec::new())),
            fail_install: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Verifies artifact bytes against the base64 minisign `.sig` and public key before accepting.
    fn verify_ed25519(&self, bytes: &[u8], signature_b64: &str) -> Result<(), UpdaterBackendError> {
        let pk_raw = decode_base64_for_test(&self.pubkey_base64)
            .map_err(|err| UpdaterBackendError::Verify(format!("invalid pubkey base64: {err}")))?;
        let pk_text = String::from_utf8(pk_raw)
            .map_err(|err| UpdaterBackendError::Verify(format!("invalid pubkey utf8: {err}")))?;
        let pk = PublicKeyBox::from_string(&pk_text)
            .and_then(PublicKeyBox::into_public_key)
            .map_err(|err| UpdaterBackendError::Verify(err.to_string()))?;

        let sig_raw = decode_base64_for_test(signature_b64)
            .map_err(|err| UpdaterBackendError::Verify(format!("invalid sig base64: {err}")))?;
        let sig_text = String::from_utf8(sig_raw)
            .map_err(|err| UpdaterBackendError::Verify(format!("invalid sig utf8: {err}")))?;
        let sig_box = SignatureBox::from_string(&sig_text)
            .map_err(|err| UpdaterBackendError::Verify(err.to_string()))?;

        minisign::verify(&pk, &sig_box, Cursor::new(bytes), true, false, false)
            .map_err(|err| UpdaterBackendError::Verify(err.to_string()))
    }
}

impl UpdateTransport for LoopbackHttpMinisignTransport {
    /// Fetches `latest.json` from the real loopback HTTP server and compares versions.
    fn check<'a>(
        &'a self,
        endpoint: &'a ResolvedEndpoint,
    ) -> BoxFuture<'a, Result<Option<DiscoveredUpdate>, UpdaterBackendError>> {
        Box::pin(async move {
            let response = self
                .client
                .get(endpoint.url.as_str())
                .send()
                .await
                .map_err(|err| UpdaterBackendError::Check(err.to_string()))?;
            if response.status() == reqwest::StatusCode::NO_CONTENT {
                return Ok(None);
            }
            if !response.status().is_success() {
                return Err(UpdaterBackendError::Check(format!(
                    "HTTP {}",
                    response.status().as_u16()
                )));
            }
            let manifest: StaticManifest = response
                .json()
                .await
                .map_err(|err| UpdaterBackendError::Check(err.to_string()))?;
            if !is_newer_version(&self.current_version, &manifest.version) {
                return Ok(None);
            }
            let platform = manifest.platforms.get(&self.target_key).ok_or_else(|| {
                UpdaterBackendError::Check(format!("target {} missing", self.target_key))
            })?;
            let download_url = Url::parse(&platform.url)
                .map_err(|err| UpdaterBackendError::Check(err.to_string()))?;
            validate_download_url(&download_url, endpoint.is_loopback)
                .map_err(|err| UpdaterBackendError::Check(err.summary().to_string()))?;

            Ok(Some(DiscoveredUpdate {
                meta: DiscoveredReleaseMeta {
                    version: manifest.version,
                    release_notes: manifest.notes,
                    release_date: manifest.pub_date,
                    download_url: download_url.to_string(),
                },
                signature: platform.signature.clone(),
                tauri_update: None,
            }))
        })
    }

    /// Streams artifact bytes from the real loopback HTTP server, aborting before full buffering on over-limit payloads and enforcing Ed25519 verification.
    fn download_and_verify<'a>(
        &'a self,
        update: &'a DiscoveredUpdate,
        allow_loopback_http: bool,
        max_payload_bytes: u64,
        on_progress: DownloadProgressCallback,
    ) -> BoxFuture<'a, Result<Vec<u8>, UpdaterBackendError>> {
        Box::pin(async move {
            let url = Url::parse(&update.meta.download_url)
                .map_err(|err| UpdaterBackendError::Download(err.to_string()))?;
            validate_download_url(&url, allow_loopback_http)
                .map_err(|err| UpdaterBackendError::Download(err.summary().to_string()))?;

            let mut response = self
                .client
                .get(url.as_str())
                .send()
                .await
                .map_err(|err| UpdaterBackendError::Download(err.to_string()))?;
            if !response.status().is_success() {
                return Err(UpdaterBackendError::Download(format!(
                    "download HTTP {}",
                    response.status().as_u16()
                )));
            }
            let total_len = response.content_length();
            if total_len.is_some_and(|total| total > max_payload_bytes) {
                return Err(UpdaterBackendError::Download(
                    "更新包体积超过安全上限".into(),
                ));
            }
            let mut buffer = Vec::new();
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|err| UpdaterBackendError::Download(err.to_string()))?
            {
                if (buffer.len() as u64).saturating_add(chunk.len() as u64) > max_payload_bytes {
                    return Err(UpdaterBackendError::Download(
                        "更新包体积超过安全上限".into(),
                    ));
                }
                buffer.extend_from_slice(&chunk);
                on_progress(buffer.len() as u64, total_len);
            }
            if let Some(expected) = total_len
                && buffer.len() as u64 != expected
            {
                return Err(UpdaterBackendError::Download(
                    "truncated download stream before expected Content-Length".into(),
                ));
            }

            // Fail closed on any Ed25519 signature mismatch before returning verified bytes.
            self.verify_ed25519(&buffer, &update.signature)?;
            Ok(buffer)
        })
    }

    /// Re-verifies bytes and records installation invocations (or simulates installer failure).
    fn install_and_restart<'a>(
        &'a self,
        update: &'a DiscoveredUpdate,
        verified_bytes: &'a [u8],
    ) -> BoxFuture<'a, Result<(), UpdaterBackendError>> {
        Box::pin(async move {
            self.verify_ed25519(verified_bytes, &update.signature)?;
            self.install_calls.fetch_add(1, Ordering::SeqCst);
            if self.fail_install.load(Ordering::SeqCst) {
                return Err(UpdaterBackendError::Install(
                    "simulated installer launch failure".into(),
                ));
            }
            self.installed_payloads
                .lock()
                .unwrap()
                .push(verified_bytes.to_vec());
            Ok(())
        })
    }
}

/// Recording host hooks verifying emitted states, safe-exit gating, and settlement ordering.
struct RecordingHostHooks {
    emitted: Arc<Mutex<Vec<DesktopUpdateState>>>,
    exit_summary: Arc<Mutex<RuntimeExitSummary>>,
    settle_calls: Arc<AtomicUsize>,
    abort_calls: Arc<AtomicUsize>,
}

impl RecordingHostHooks {
    /// Creates an empty recording host hook harness.
    fn new() -> Self {
        Self {
            emitted: Arc::new(Mutex::new(Vec::new())),
            exit_summary: Arc::new(Mutex::new(RuntimeExitSummary::default())),
            settle_calls: Arc::new(AtomicUsize::new(0)),
            abort_calls: Arc::new(AtomicUsize::new(0)),
        }
    }
}

impl UpdateHostHooks for RecordingHostHooks {
    /// Captures every emitted `DesktopUpdateState` snapshot for assertions.
    fn emit_state(&self, state: &DesktopUpdateState) {
        self.emitted.lock().unwrap().push(state.clone());
    }

    /// Returns the configured synthetic active-turn / pending-interaction summary.
    fn exit_summary(&self) -> BoxFuture<'_, RuntimeExitSummary> {
        let summary = self.exit_summary.lock().unwrap().clone();
        Box::pin(async move { summary })
    }

    /// Records invocation of the safe-exit settlement barrier.
    fn prepare_safe_exit(&self) -> BoxFuture<'_, Result<(), String>> {
        self.settle_calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async { Ok(()) })
    }

    /// Records invocation of the safe-exit rollback hook after a failed install.
    fn abort_safe_exit_on_install_failure(&self) {
        self.abort_calls.fetch_add(1, Ordering::SeqCst);
    }
}

/// Programmed response for a single HTTP request to the loopback test server.
#[derive(Clone)]
enum AssetBehavior {
    Ok(Vec<u8>),
    TruncatedDrop {
        declared_len: usize,
        sent_bytes: Vec<u8>,
    },
    Http500,
}

/// Shared mutable state driving the loopback HTTP update server in tests.
struct LoopbackServerState {
    manifest_json: String,
    asset_queue: Vec<AssetBehavior>,
}

/// Spawns a real loopback TCP HTTP server serving `/latest.json` and `/update.bin`.
async fn spawn_loopback_update_server(
    state: Arc<Mutex<LoopbackServerState>>,
) -> (String, oneshot::Sender<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                accepted = listener.accept() => {
                    let Ok((mut socket, _)) = accepted else { break };
                    let state = state.clone();
                    tokio::spawn(async move {
                        let mut req_buf = [0u8; 2048];
                        let n = socket.read(&mut req_buf).await.unwrap_or(0);
                        let request = String::from_utf8_lossy(&req_buf[..n]);
                        let path = request
                            .lines()
                            .next()
                            .and_then(|line| line.split_whitespace().nth(1))
                            .unwrap_or("/");

                        if path == "/latest.json" {
                            let body = state.lock().unwrap().manifest_json.clone();
                            let response = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                body.len(),
                                body
                            );
                            let _ = socket.write_all(response.as_bytes()).await;
                            let _ = socket.shutdown().await;
                        } else if path == "/update.bin" {
                            let behavior = {
                                let mut guard = state.lock().unwrap();
                                if guard.asset_queue.len() > 1 {
                                    guard.asset_queue.remove(0)
                                } else {
                                    guard.asset_queue.first().cloned().unwrap_or(AssetBehavior::Http500)
                                }
                            };
                            match behavior {
                                AssetBehavior::Ok(bytes) => {
                                    let header = format!(
                                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                        bytes.len()
                                    );
                                    let _ = socket.write_all(header.as_bytes()).await;
                                    // Stream in multiple chunks so progress events fire deterministically.
                                    for chunk in bytes.chunks(1024) {
                                        let _ = socket.write_all(chunk).await;
                                    }
                                    let _ = socket.shutdown().await;
                                }
                                AssetBehavior::TruncatedDrop { declared_len, sent_bytes } => {
                                    let header = format!(
                                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                        declared_len
                                    );
                                    let _ = socket.write_all(header.as_bytes()).await;
                                    let _ = socket.write_all(&sent_bytes).await;
                                    // Drop socket immediately without writing the remaining declared bytes.
                                    drop(socket);
                                }
                                AssetBehavior::Http500 => {
                                    let response = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 5\r\nConnection: close\r\n\r\nerror";
                                    let _ = socket.write_all(response.as_bytes()).await;
                                    let _ = socket.shutdown().await;
                                }
                            }
                        } else {
                            let response = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                            let _ = socket.write_all(response.as_bytes()).await;
                            let _ = socket.shutdown().await;
                        }
                    });
                }
            }
        }
    });

    (format!("http://{addr}"), shutdown_tx)
}

/// Builds a valid static Tauri v2 `latest.json` manifest string pointing at `asset_url`.
fn build_manifest_json(version: &str, notes: &str, asset_url: &str, signature_b64: &str) -> String {
    serde_json::json!({
        "version": version,
        "notes": notes,
        "pub_date": "2026-11-28T00:00:00Z",
        "platforms": {
            "windows-x86_64": {
                "url": asset_url,
                "signature": signature_b64
            }
        }
    })
    .to_string()
}

/// Verifies signed update check, streaming download, Ed25519 verify, active-turn confirmation gate, and safe-exit settlement.
#[tokio::test]
async fn signed_loopback_update_completes_and_enforces_safe_exit_barrier() {
    let keypair = KeyPair::generate_unencrypted_keypair().unwrap();
    let payload = vec![0x42u8; 8192];
    let signature_b64 = sign_artifact_base64(&keypair, "0.2.0", &payload);

    let server_state = Arc::new(Mutex::new(LoopbackServerState {
        manifest_json: String::new(),
        asset_queue: vec![AssetBehavior::Ok(payload.clone())],
    }));
    let (base_url, shutdown_tx) = spawn_loopback_update_server(server_state.clone()).await;
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.2.0",
        "## What's New\n- Signed updater",
        &format!("{base_url}/update.bin"),
        &signature_b64,
    );

    let endpoint = resolve_endpoint_from_raw(Some(&format!("{base_url}/latest.json"))).unwrap();
    assert!(endpoint.overridden);
    assert!(endpoint.is_loopback);

    let transport = Arc::new(LoopbackHttpMinisignTransport::new(
        "0.1.0",
        encode_pubkey_base64(&keypair.pk),
    ));
    let hooks = Arc::new(RecordingHostHooks::new());
    let service = UpdateService::new(
        "0.1.0".into(),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Nsis,
            in_app_update_supported: true,
        },
        Some(endpoint),
        None,
        None,
        transport.clone(),
        hooks.clone(),
    );

    let after_check = service.check_for_updates().await;
    assert_eq!(after_check.status, DesktopUpdateStatus::Available);
    assert_eq!(after_check.available_version.as_deref(), Some("0.2.0"));
    assert_eq!(
        after_check.release_notes.as_deref(),
        Some("## What's New\n- Signed updater")
    );
    assert!(after_check.endpoint_overridden);

    let after_download = service.download_update().await;
    assert_eq!(after_download.status, DesktopUpdateStatus::Downloaded);
    assert_eq!(after_download.downloaded_version.as_deref(), Some("0.2.0"));
    assert_eq!(after_download.download_progress.unwrap().percent, Some(100));
    assert_eq!(after_download.error_id, None);
    assert!(
        hooks
            .emitted
            .lock()
            .unwrap()
            .iter()
            .any(|snapshot| snapshot.status == DesktopUpdateStatus::Downloading)
    );

    // Seed active turn + pending approval: unconfirmed install MUST gate with NeedsConfirmation.
    *hooks.exit_summary.lock().unwrap() = RuntimeExitSummary {
        shutting_down: false,
        active_turns: vec![ActiveTurnSummary {
            thread_id: Uuid::new_v4(),
            thread_title: Some("Refactor updater".into()),
            provider: "codex".into(),
            turn_id: Uuid::new_v4(),
            status: TurnStatus::Running,
            pending_requests: 1,
        }],
        pending_interactions: vec![PendingInteractionSummary {
            thread_id: Uuid::new_v4(),
            thread_title: Some("Refactor updater".into()),
            turn_id: Uuid::new_v4(),
            request_id: Uuid::new_v4(),
            kind: PendingInteractionKind::Approval,
            summary: "Run cargo test".into(),
        }],
        unsaved_files: Vec::new(),
    };

    let gated = service.install_update_and_restart(false).await;
    match gated {
        DesktopUpdateInstallOutcome::NeedsConfirmation {
            active_turns,
            pending_approvals,
            unsaved_files,
            ..
        } => {
            assert_eq!(active_turns, 1);
            assert_eq!(pending_approvals, 1);
            assert_eq!(unsaved_files, 0);
        }
        other => panic!("expected NeedsConfirmation, got {other:?}"),
    }
    assert_eq!(hooks.settle_calls.load(Ordering::SeqCst), 0);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);
    assert_eq!(service.get_state().status, DesktopUpdateStatus::Downloaded);

    // Zero active turns + zero pending interactions + unsaved file buffers MUST still gate update install.
    *hooks.exit_summary.lock().unwrap() = RuntimeExitSummary {
        shutting_down: false,
        active_turns: Vec::new(),
        pending_interactions: Vec::new(),
        unsaved_files: vec![UnsavedFileBufferSummary {
            workspace_id: Uuid::new_v4(),
            workspace_name: Some("Doot".into()),
            relative_path: "src/lib.rs".into(),
            has_conflict: false,
            missing_on_disk: false,
        }],
    };
    let unsaved_gated = service.install_update_and_restart(false).await;
    match unsaved_gated {
        DesktopUpdateInstallOutcome::NeedsConfirmation {
            active_turns,
            pending_approvals,
            unsaved_files,
            summary,
        } => {
            assert_eq!(active_turns, 0);
            assert_eq!(pending_approvals, 0);
            assert_eq!(unsaved_files, 1);
            assert_eq!(summary.unsaved_files.len(), 1);
            assert_eq!(summary.unsaved_files[0].relative_path, "src/lib.rs");
        }
        other => panic!("expected NeedsConfirmation for unsaved buffers, got {other:?}"),
    }
    assert_eq!(hooks.settle_calls.load(Ordering::SeqCst), 0);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);

    // Confirmed install MUST run safe-exit settlement hook before invoking installer.
    let started = service.install_update_and_restart(true).await;
    match started {
        DesktopUpdateInstallOutcome::Started { state } => {
            assert_eq!(state.status, DesktopUpdateStatus::Installing);
        }
        other => panic!("expected Started, got {other:?}"),
    }
    assert_eq!(hooks.settle_calls.load(Ordering::SeqCst), 1);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 1);
    assert_eq!(transport.installed_payloads.lock().unwrap()[0], payload);

    let statuses: Vec<_> = hooks
        .emitted
        .lock()
        .unwrap()
        .iter()
        .map(|s| s.status)
        .collect();
    assert!(statuses.contains(&DesktopUpdateStatus::Preparing));
    assert!(statuses.contains(&DesktopUpdateStatus::Installing));

    let _ = shutdown_tx.send(());
}

/// Verifies mid-download socket drops and HTTP 500 errors fall back to retryable state with Error ID and recover cleanly on retry.
#[tokio::test]
async fn interrupted_download_and_http_500_return_retryable_state_and_recover() {
    let keypair = KeyPair::generate_unencrypted_keypair().unwrap();
    let payload = vec![0x7au8; 4096];
    let signature_b64 = sign_artifact_base64(&keypair, "0.2.0", &payload);

    let server_state = Arc::new(Mutex::new(LoopbackServerState {
        manifest_json: String::new(),
        asset_queue: vec![
            AssetBehavior::TruncatedDrop {
                declared_len: 16_384,
                sent_bytes: vec![0x7au8; 2048],
            },
            AssetBehavior::Http500,
            AssetBehavior::Ok(payload.clone()),
        ],
    }));
    let (base_url, shutdown_tx) = spawn_loopback_update_server(server_state.clone()).await;
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.2.0",
        "Retry test",
        &format!("{base_url}/update.bin"),
        &signature_b64,
    );

    let endpoint = resolve_endpoint_from_raw(Some(&format!("{base_url}/latest.json"))).unwrap();
    let transport = Arc::new(LoopbackHttpMinisignTransport::new(
        "0.1.0",
        encode_pubkey_base64(&keypair.pk),
    ));
    let hooks = Arc::new(RecordingHostHooks::new());
    let service = UpdateService::new(
        "0.1.0".into(),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Nsis,
            in_app_update_supported: true,
        },
        Some(endpoint),
        None,
        None,
        transport.clone(),
        hooks.clone(),
    );

    assert_eq!(
        service.check_for_updates().await.status,
        DesktopUpdateStatus::Available
    );

    // Attempt 1: mid-stream TCP drop -> retryable Available + Download context + Doot Error ID.
    let after_drop = service.download_update().await;
    assert_eq!(after_drop.status, DesktopUpdateStatus::Available);
    assert_eq!(
        after_drop.error_context,
        Some(DesktopUpdateErrorContext::Download)
    );
    assert!(after_drop.error_id.is_some());
    assert!(after_drop.can_retry);
    assert_eq!(after_drop.downloaded_version, None);

    // Attempt 2: HTTP 500 -> still retryable Available + Download context + new Doot Error ID.
    let after_500 = service.download_update().await;
    assert_eq!(after_500.status, DesktopUpdateStatus::Available);
    assert_eq!(
        after_500.error_context,
        Some(DesktopUpdateErrorContext::Download)
    );
    assert!(after_500.error_id.is_some());
    assert_ne!(after_500.error_id, after_drop.error_id);
    assert!(after_500.can_retry);

    // Attempt 3: server recovers -> download & Ed25519 verify succeeds cleanly.
    let recovered = service.download_update().await;
    assert_eq!(recovered.status, DesktopUpdateStatus::Downloaded);
    assert_eq!(recovered.downloaded_version.as_deref(), Some("0.2.0"));
    assert_eq!(recovered.error_context, None);
    assert_eq!(recovered.error_id, None);

    let _ = shutdown_tx.send(());
}

/// Verifies tampered payloads and signatures from an untrusted keypair fail closed before `downloaded` or install.
#[tokio::test]
async fn tampered_payload_and_wrong_key_signature_fail_closed_before_install() {
    let trusted_keypair = KeyPair::generate_unencrypted_keypair().unwrap();
    let attacker_keypair = KeyPair::generate_unencrypted_keypair().unwrap();
    let genuine_payload = vec![0x11u8; 4096];
    let mut tampered_payload = genuine_payload.clone();
    tampered_payload[128] ^= 0x01;

    let genuine_sig = sign_artifact_base64(&trusted_keypair, "0.2.0", &genuine_payload);
    let wrong_key_sig = sign_artifact_base64(&attacker_keypair, "0.2.0", &genuine_payload);

    let server_state = Arc::new(Mutex::new(LoopbackServerState {
        manifest_json: String::new(),
        asset_queue: vec![AssetBehavior::Ok(tampered_payload)],
    }));
    let (base_url, shutdown_tx) = spawn_loopback_update_server(server_state.clone()).await;
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.2.0",
        "Tampered binary test",
        &format!("{base_url}/update.bin"),
        &genuine_sig,
    );

    let endpoint = resolve_endpoint_from_raw(Some(&format!("{base_url}/latest.json"))).unwrap();
    let transport = Arc::new(LoopbackHttpMinisignTransport::new(
        "0.1.0",
        encode_pubkey_base64(&trusted_keypair.pk),
    ));
    let hooks = Arc::new(RecordingHostHooks::new());
    let service = UpdateService::new(
        "0.1.0".into(),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Nsis,
            in_app_update_supported: true,
        },
        Some(endpoint),
        None,
        None,
        transport.clone(),
        hooks.clone(),
    );

    assert_eq!(
        service.check_for_updates().await.status,
        DesktopUpdateStatus::Available
    );
    let after_tamper = service.download_update().await;
    assert_eq!(after_tamper.status, DesktopUpdateStatus::Available);
    assert_eq!(
        after_tamper.error_context,
        Some(DesktopUpdateErrorContext::Verify)
    );
    assert!(after_tamper.error_id.is_some());
    assert!(after_tamper.can_retry);
    assert_eq!(after_tamper.downloaded_version, None);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);

    // Attempting install while verification failed must refuse without running safe-exit or installer.
    let refused = service.install_update_and_restart(true).await;
    assert!(matches!(
        refused,
        DesktopUpdateInstallOutcome::Failed { .. }
    ));
    assert_eq!(hooks.settle_calls.load(Ordering::SeqCst), 0);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);

    // Now serve genuine payload signed by the WRONG Ed25519 keypair: must also fail closed.
    {
        let mut guard = server_state.lock().unwrap();
        guard.manifest_json = build_manifest_json(
            "0.2.0",
            "Wrong key test",
            &format!("{base_url}/update.bin"),
            &wrong_key_sig,
        );
        guard.asset_queue = vec![AssetBehavior::Ok(genuine_payload)];
    }
    assert_eq!(
        service.check_for_updates().await.status,
        DesktopUpdateStatus::Available
    );
    let after_wrong_key = service.download_update().await;
    assert_eq!(after_wrong_key.status, DesktopUpdateStatus::Available);
    assert_eq!(
        after_wrong_key.error_context,
        Some(DesktopUpdateErrorContext::Verify)
    );
    assert!(after_wrong_key.error_id.is_some());
    assert_eq!(after_wrong_key.downloaded_version, None);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);

    let _ = shutdown_tx.send(());
}

/// Verifies equal and older versions resolve to `up-to-date` (never downgrading), and install errors recover cleanly.
#[tokio::test]
async fn rejects_downgrades_recovers_on_install_failure_and_supports_deb_check_only() {
    let keypair = KeyPair::generate_unencrypted_keypair().unwrap();
    let payload = vec![0x99u8; 2048];
    let sig_downgrade = sign_artifact_base64(&keypair, "0.0.9", &payload);
    let sig_upgrade = sign_artifact_base64(&keypair, "0.2.0", &payload);

    let server_state = Arc::new(Mutex::new(LoopbackServerState {
        manifest_json: String::new(),
        asset_queue: vec![AssetBehavior::Ok(payload.clone())],
    }));
    let (base_url, shutdown_tx) = spawn_loopback_update_server(server_state.clone()).await;
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.0.9",
        "Older release",
        &format!("{base_url}/update.bin"),
        &sig_downgrade,
    );

    let endpoint = resolve_endpoint_from_raw(Some(&format!("{base_url}/latest.json"))).unwrap();
    let transport = Arc::new(LoopbackHttpMinisignTransport::new(
        "0.1.0",
        encode_pubkey_base64(&keypair.pk),
    ));
    let hooks = Arc::new(RecordingHostHooks::new());
    let service = UpdateService::new(
        "0.1.0".into(),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Nsis,
            in_app_update_supported: true,
        },
        Some(endpoint.clone()),
        None,
        None,
        transport.clone(),
        hooks.clone(),
    );

    // Exact same version (`0.1.0 == 0.1.0`) resolves cleanly to `up-to-date`.
    let sig_same = sign_artifact_base64(&keypair, "0.1.0", &payload);
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.1.0",
        "Current release",
        &format!("{base_url}/update.bin"),
        &sig_same,
    );
    let same_version_check = service.check_for_updates().await;
    assert_eq!(same_version_check.status, DesktopUpdateStatus::UpToDate);
    assert_eq!(same_version_check.available_version, None);

    // Older version (`0.0.9 < 0.1.0`) never triggers a downgrade.
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.0.9",
        "Older release",
        &format!("{base_url}/update.bin"),
        &sig_downgrade,
    );
    let downgrade_check = service.check_for_updates().await;
    assert_eq!(downgrade_check.status, DesktopUpdateStatus::UpToDate);
    assert_eq!(downgrade_check.available_version, None);

    // Upgrade to 0.2.0 and simulate installer handoff failure: must recover to Downloaded + Install error.
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.2.0",
        "Upgrade release",
        &format!("{base_url}/update.bin"),
        &sig_upgrade,
    );
    assert_eq!(
        service.check_for_updates().await.status,
        DesktopUpdateStatus::Available
    );
    assert_eq!(
        service.download_update().await.status,
        DesktopUpdateStatus::Downloaded
    );
    transport.fail_install.store(true, Ordering::SeqCst);
    let failed_install = service.install_update_and_restart(true).await;
    match failed_install {
        DesktopUpdateInstallOutcome::Failed { state } => {
            assert_eq!(state.status, DesktopUpdateStatus::Downloaded);
            assert_eq!(
                state.error_context,
                Some(DesktopUpdateErrorContext::Install)
            );
            assert!(state.error_id.is_some());
            assert!(state.can_retry);
        }
        other => panic!("expected Failed outcome on install error, got {other:?}"),
    }
    assert_eq!(hooks.abort_calls.load(Ordering::SeqCst), 1);

    // Linux `.deb` mode: checks discover available version + release notes, but download refuses in-app download.
    let deb_service = UpdateService::new(
        "0.1.0".into(),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Deb,
            in_app_update_supported: false,
        },
        Some(endpoint),
        None,
        None,
        transport.clone(),
        hooks.clone(),
    );
    let deb_check = deb_service.check_for_updates().await;
    assert_eq!(deb_check.status, DesktopUpdateStatus::Available);
    assert!(!deb_check.in_app_update_supported);
    assert_eq!(deb_check.packaging_kind, DesktopUpdatePackagingKind::Deb);
    assert_eq!(
        deb_check.download_url.as_deref(),
        Some("https://github.com/Buktal/Doot/releases/tag/v0.2.0")
    );
    let deb_download = deb_service.download_update().await;
    assert_eq!(deb_download.status, DesktopUpdateStatus::Available);
    assert_eq!(deb_download.downloaded_version, None);

    let _ = shutdown_tx.send(());
}

/// Verifies exact-limit (`== max_payload_bytes`) acceptance, over-limit (`max_payload_bytes + 1`) fail-closed
/// rejection before install, and plaintext non-loopback HTTP endpoint / download URL rejection.
#[tokio::test]
async fn enforces_exact_and_over_limit_payload_bounds_and_rejects_insecure_endpoints() {
    let keypair = KeyPair::generate_unencrypted_keypair().unwrap();
    let bound_bytes: usize = 4_096;
    let exact_payload = vec![0x55u8; bound_bytes];
    let over_payload = vec![0x66u8; bound_bytes + 1];
    let sig_exact = sign_artifact_base64(&keypair, "0.2.0", &exact_payload);
    let sig_over = sign_artifact_base64(&keypair, "0.3.0", &over_payload);

    let server_state = Arc::new(Mutex::new(LoopbackServerState {
        manifest_json: String::new(),
        asset_queue: vec![AssetBehavior::Ok(exact_payload.clone())],
    }));
    let (base_url, shutdown_tx) = spawn_loopback_update_server(server_state.clone()).await;
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.2.0",
        "Exact limit release",
        &format!("{base_url}/update.bin"),
        &sig_exact,
    );

    let endpoint = resolve_endpoint_from_raw(Some(&format!("{base_url}/latest.json"))).unwrap();
    let transport = Arc::new(LoopbackHttpMinisignTransport::new(
        "0.1.0",
        encode_pubkey_base64(&keypair.pk),
    ));
    let hooks = Arc::new(RecordingHostHooks::new());
    let service = UpdateService::new(
        "0.1.0".into(),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Nsis,
            in_app_update_supported: true,
        },
        Some(endpoint),
        None,
        None,
        transport.clone(),
        hooks.clone(),
    )
    .with_max_payload_bytes(bound_bytes as u64);

    // 1. Exact limit: payload == max_payload_bytes passes Ed25519 verify and enters Downloaded.
    assert_eq!(
        service.check_for_updates().await.status,
        DesktopUpdateStatus::Available
    );
    let at_limit = service.download_update().await;
    assert_eq!(at_limit.status, DesktopUpdateStatus::Downloaded);
    assert_eq!(at_limit.downloaded_version.as_deref(), Some("0.2.0"));
    assert_eq!(
        at_limit.download_progress.unwrap().downloaded_bytes,
        bound_bytes as u64
    );
    assert_eq!(at_limit.error_id, None);

    // 2. Over limit: payload == max_payload_bytes + 1 fails closed before Downloaded & install.
    {
        let mut guard = server_state.lock().unwrap();
        guard.manifest_json = build_manifest_json(
            "0.3.0",
            "Oversized release",
            &format!("{base_url}/update.bin"),
            &sig_over,
        );
        guard.asset_queue = vec![AssetBehavior::Ok(over_payload)];
    }
    assert_eq!(
        service.check_for_updates().await.status,
        DesktopUpdateStatus::Available
    );
    let over_limit = service.download_update().await;
    assert_eq!(over_limit.status, DesktopUpdateStatus::Available);
    assert_eq!(over_limit.downloaded_version, None);
    assert_eq!(
        over_limit.error_context,
        Some(DesktopUpdateErrorContext::Download)
    );
    assert!(over_limit.error_id.is_some());
    assert!(over_limit.can_retry);
    assert!(matches!(
        service.install_update_and_restart(true).await,
        DesktopUpdateInstallOutcome::Failed { .. }
    ));
    assert_eq!(hooks.settle_calls.load(Ordering::SeqCst), 0);
    assert_eq!(transport.install_calls.load(Ordering::SeqCst), 0);

    // 3. Manifest announcing a non-loopback plaintext HTTP download URL fails closed at check time.
    server_state.lock().unwrap().manifest_json = build_manifest_json(
        "0.4.0",
        "Insecure download URL",
        "http://evil.example.com/update.bin",
        &sig_exact,
    );
    let insecure_check = service.check_for_updates().await;
    assert_eq!(insecure_check.status, DesktopUpdateStatus::Error);
    assert_eq!(
        insecure_check.error_context,
        Some(DesktopUpdateErrorContext::Check)
    );
    assert!(insecure_check.error_id.is_some());
    assert!(insecure_check.can_retry);

    // 4. Non-loopback plaintext HTTP DOOT_UPDATE_ENDPOINT disables updater cleanly with traceable error.
    let err = resolve_endpoint_from_raw(Some("http://updates.example.com/latest.json"))
        .expect_err("non-loopback plaintext HTTP endpoint must be rejected");
    assert_eq!(err, EndpointValidationError::InsecureOrUnsupportedScheme);
    let disabled_service = UpdateService::new(
        "0.1.0".into(),
        PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Nsis,
            in_app_update_supported: true,
        },
        None,
        Some(err.summary().to_string()),
        Some("DOOT-ENDPOINT-001".to_string()),
        transport.clone(),
        hooks.clone(),
    );
    assert_eq!(
        disabled_service.check_for_updates().await.status,
        DesktopUpdateStatus::Disabled
    );
    assert_eq!(
        disabled_service.download_update().await.status,
        DesktopUpdateStatus::Disabled
    );
    assert!(matches!(
        disabled_service.install_update_and_restart(true).await,
        DesktopUpdateInstallOutcome::Failed { .. }
    ));

    let _ = shutdown_tx.send(());
}
