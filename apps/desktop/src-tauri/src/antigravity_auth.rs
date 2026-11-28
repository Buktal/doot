//! Desktop Tauri IPC controller for Google Antigravity in-app OAuth login, cancellation,
//! logout, and explicit per-model catalog refresh.
//! Emits validated OAuth URLs and lifecycle events on `doot://antigravity-auth-event`.

use std::{path::PathBuf, sync::Arc};

use doot_adapters::antigravity::{
    self, AntigravityAuthController, AntigravityAuthEvent, AntigravityLoginTimeouts,
};
use doot_agent_runtime::{
    AgentRuntime, diagnostics,
    model::{
        ProviderAuthStatus, ProviderCatalogSnapshot, ProviderInstanceResolver, ProviderSettings,
    },
};
use serde::Serialize;
use tauri::{Emitter, Manager, State, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

use crate::{
    provider_instances::DesktopInstanceResolver,
    startup::{MAIN_WINDOW, require_main_window},
};

/// Tauri event channel pushing Antigravity in-app login progress and validated OAuth URLs to the main window.
pub const ANTIGRAVITY_AUTH_EVENT: &str = "doot://antigravity-auth-event";

/// Managed host state supervising active Antigravity OAuth login subprocesses.
#[derive(Clone, Default)]
pub struct AntigravityAuthManager {
    controller: AntigravityAuthController,
}

impl AntigravityAuthManager {
    /// Cancels all active Antigravity login flows during desktop host shutdown.
    pub fn cancel_all(&self) {
        self.controller.cancel_all();
    }
}

/// Immediate response returned when an in-app Antigravity login flow is accepted and spawned.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityLoginStartResult {
    pub instance_id: String,
    pub started: bool,
}

/// Tagged JSON event payload streamed over `doot://antigravity-auth-event` to the desktop UI.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AntigravityAuthEventPayload {
    Started {
        instance_id: String,
    },
    AuthUrl {
        instance_id: String,
        url: String,
    },
    Hint {
        instance_id: String,
        code: String,
        message: String,
    },
    Completed {
        instance_id: String,
        auth: ProviderAuthStatus,
    },
    Cancelled {
        instance_id: String,
    },
    Failed {
        instance_id: String,
        reason: String,
    },
}

impl From<AntigravityAuthEvent> for AntigravityAuthEventPayload {
    fn from(event: AntigravityAuthEvent) -> Self {
        match event {
            AntigravityAuthEvent::Started { instance_id } => Self::Started { instance_id },
            AntigravityAuthEvent::AuthUrl { instance_id, url } => {
                Self::AuthUrl { instance_id, url }
            }
            AntigravityAuthEvent::Hint {
                instance_id,
                code,
                message,
            } => Self::Hint {
                instance_id,
                code,
                message,
            },
            AntigravityAuthEvent::Completed { instance_id, auth } => {
                Self::Completed { instance_id, auth }
            }
            AntigravityAuthEvent::Cancelled { instance_id } => Self::Cancelled { instance_id },
            AntigravityAuthEvent::Failed {
                instance_id,
                reason,
            } => Self::Failed {
                instance_id,
                reason,
            },
        }
    }
}

/// Hydrates and validates that `instance_id` refers to a configured Google Antigravity instance.
fn resolve_antigravity_settings(
    resolver: &dyn ProviderInstanceResolver,
    instance_id: &str,
) -> Result<ProviderSettings, String> {
    let resolved = resolver.resolve(instance_id)?;
    if resolved.runtime_settings.provider != "antigravity" {
        return Err(format!("实例 {instance_id} 不是 Google Antigravity 实例"));
    }
    Ok(resolved.runtime_settings)
}

/// Starts an in-app Antigravity OAuth login flow, opens validated Google OAuth URLs in the OS browser,
/// and forwards live lifecycle events to the main window via `doot://antigravity-auth-event`.
#[tauri::command]
pub async fn antigravity_start_login(
    window: WebviewWindow,
    manager: State<'_, AntigravityAuthManager>,
    instance_id: String,
) -> Result<AntigravityLoginStartResult, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let app = window.app_handle().clone();
    let resolver = app.state::<Arc<DesktopInstanceResolver>>();
    let settings = resolve_antigravity_settings(resolver.inner().as_ref(), &instance_id)?;

    let mut rx = manager
        .controller
        .start_login(settings, AntigravityLoginTimeouts::default())?;

    let target_instance_id = instance_id.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            if let AntigravityAuthEvent::AuthUrl { ref url, .. } = event {
                let _ = app.opener().open_url(url, None::<&str>);
            }
            let completed = matches!(event, AntigravityAuthEvent::Completed { .. });
            let payload: AntigravityAuthEventPayload = event.into();
            let _ = app.emit_to(MAIN_WINDOW, ANTIGRAVITY_AUTH_EVENT, &payload);
            if completed && let Some(runtime) = app.try_state::<AgentRuntime>() {
                runtime
                    .invalidate_provider_catalog(Some(&target_instance_id))
                    .await;
            }
        }
    });

    Ok(AntigravityLoginStartResult {
        instance_id,
        started: true,
    })
}

/// Cancels an active Antigravity login flow for `instance_id` and terminates its subprocess tree.
#[tauri::command]
pub fn antigravity_cancel_login(
    window: WebviewWindow,
    manager: State<'_, AntigravityAuthManager>,
    instance_id: String,
) -> Result<bool, String> {
    require_main_window(&window).map_err(str::to_string)?;
    Ok(manager.controller.cancel_login(&instance_id))
}

/// Logs out an Antigravity instance by clearing its isolated OAuth credentials and invalidating caches.
#[tauri::command]
pub async fn antigravity_logout(
    window: WebviewWindow,
    manager: State<'_, AntigravityAuthManager>,
    instance_id: String,
) -> Result<ProviderAuthStatus, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let app = window.app_handle();
    let resolver = app.state::<Arc<DesktopInstanceResolver>>();
    let settings = resolve_antigravity_settings(resolver.inner().as_ref(), &instance_id)?;
    let status = manager.controller.logout(&settings)?;
    if let Some(runtime) = app.try_state::<AgentRuntime>() {
        runtime
            .invalidate_provider_catalog(Some(&instance_id))
            .await;
    }
    Ok(status)
}

/// Explicitly refreshes an Antigravity instance's model catalog (including per-model thought levels)
/// by clearing its profile disk cache and forcing a live runtime catalog probe.
#[tauri::command]
pub async fn antigravity_refresh_models(
    window: WebviewWindow,
    runtime: State<'_, AgentRuntime>,
    instance_id: String,
    workspace_path: PathBuf,
) -> Result<ProviderCatalogSnapshot, String> {
    require_main_window(&window).map_err(str::to_string)?;
    let app = window.app_handle();
    let resolver = app.state::<Arc<DesktopInstanceResolver>>();
    let settings = resolve_antigravity_settings(resolver.inner().as_ref(), &instance_id)?;
    let profile_dir = antigravity::resolve_profile_dir(&settings);
    antigravity::invalidate_model_catalog_cache(&profile_dir);
    runtime
        .list_instance_catalog(&instance_id, workspace_path, true)
        .await
        .map_err(|error| {
            let id = diagnostics::failure(diagnostics::stage::RUNTIME, error.summary());
            diagnostics::numbered_message(error, id)
        })
}

/// Helper invoked at startup to clean orphaned Antigravity per-run temp directories.
pub fn sweep_startup_temp_dirs(data_dir: &std::path::Path) {
    let _ = antigravity::sweep_stale_run_temp_dirs(data_dir);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{secrets::InstanceSecretStore, settings::SettingsStore};

    /// Verifies AntigravityAuthEventPayload serializes to the exact camelCase tagged JSON mirrored by TS.
    #[test]
    fn serializes_auth_event_payload_variants() {
        let url_event = AntigravityAuthEventPayload::from(AntigravityAuthEvent::AuthUrl {
            instance_id: "antigravity".into(),
            url: "https://accounts.google.com/o/oauth2/v2/auth".into(),
        });
        let url_json = serde_json::to_value(&url_event).unwrap();
        assert_eq!(url_json["type"], "authUrl");
        assert_eq!(url_json["instanceId"], "antigravity");
        assert_eq!(
            url_json["url"],
            "https://accounts.google.com/o/oauth2/v2/auth"
        );

        let done_event = AntigravityAuthEventPayload::from(AntigravityAuthEvent::Completed {
            instance_id: "antigravity".into(),
            auth: ProviderAuthStatus::Authenticated {
                label: Some("Google Account".into()),
                account: Some("dev@example.com".into()),
            },
        });
        let done_json = serde_json::to_value(&done_event).unwrap();
        assert_eq!(done_json["type"], "completed");
        assert_eq!(done_json["auth"]["status"], "authenticated");
        assert_eq!(done_json["auth"]["account"], "dev@example.com");
    }

    /// Verifies resolving a non-Antigravity instance fails cleanly before spawning any auth command.
    #[test]
    fn rejects_non_antigravity_instance_resolution() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Arc::new(SettingsStore::load(dir.path()).unwrap());
        let secrets = Arc::new(InstanceSecretStore::new(dir.path()));
        let resolver =
            DesktopInstanceResolver::new_ready(dir.path().to_path_buf(), settings, secrets);

        assert!(resolve_antigravity_settings(&resolver, "antigravity").is_ok());
        let err = resolve_antigravity_settings(&resolver, "claude").unwrap_err();
        assert!(err.contains("Google Antigravity"));
    }
}
