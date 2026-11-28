//! Host-independent desktop auto-updater DTOs and shared protocol constants.
//! Exported to `@doot/contracts` via `ts-rs` so Rust and TypeScript share one source of truth.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::model::{CONTRACTS_FILE, RuntimeExitSummary};

/// Tauri event emitted whenever the desktop auto-updater state transitions or reports progress.
pub const UPDATER_STATE_EVENT: &str = "doot://updater-state";

/// Default static GitHub Releases manifest endpoint consumed by the Tauri v2 updater.
pub const DEFAULT_UPDATE_ENDPOINT: &str =
    "https://github.com/Buktal/Doot/releases/latest/download/latest.json";

/// Official GitHub Releases fallback URL for manual download flows (such as Linux `.deb`).
pub const DEFAULT_RELEASES_PAGE_URL: &str = "https://github.com/Buktal/Doot/releases/latest";

/// Delay after startup before running a single silent update check when `autoCheckUpdates` is enabled.
pub const AUTO_UPDATE_STARTUP_DELAY_MS: u64 = 15_000;

/// Explicit lifecycle state of the desktop auto-updater state machine.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum DesktopUpdateStatus {
    Disabled,
    #[default]
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Downloaded,
    Preparing,
    Installing,
    Error,
}

/// Phase in which the most recent recoverable desktop updater failure occurred.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum DesktopUpdateErrorContext {
    Check,
    Download,
    Verify,
    Install,
}

/// Packaging format detected for the running desktop binary.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum DesktopUpdatePackagingKind {
    Nsis,
    Dmg,
    Appimage,
    Deb,
    Dev,
    #[default]
    Unknown,
}

/// Streaming byte progress reported while downloading an update artifact.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct DesktopUpdateDownloadProgress {
    #[ts(type = "number")]
    pub downloaded_bytes: u64,
    #[ts(type = "number | null")]
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
}

/// Complete host-owned snapshot of the desktop auto-updater state pushed to the renderer.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = CONTRACTS_FILE)]
pub struct DesktopUpdateState {
    pub status: DesktopUpdateStatus,
    pub current_version: String,
    pub available_version: Option<String>,
    pub downloaded_version: Option<String>,
    pub release_notes: Option<String>,
    pub release_date: Option<String>,
    pub download_url: Option<String>,
    pub in_app_update_supported: bool,
    pub packaging_kind: DesktopUpdatePackagingKind,
    pub checked_at: Option<String>,
    pub download_progress: Option<DesktopUpdateDownloadProgress>,
    pub message: Option<String>,
    pub error_context: Option<DesktopUpdateErrorContext>,
    pub error_id: Option<String>,
    pub can_retry: bool,
    pub endpoint_overridden: bool,
}

/// Result returned when the UI requests installing a verified update and restarting Doot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = CONTRACTS_FILE)]
pub enum DesktopUpdateInstallOutcome {
    /// Active turns, pending approvals, or unsaved file buffers require explicit user confirmation before settling.
    NeedsConfirmation {
        active_turns: usize,
        pending_approvals: usize,
        unsaved_files: usize,
        summary: RuntimeExitSummary,
    },
    /// Safe-exit settlement completed and installer handoff started.
    Started { state: DesktopUpdateState },
    /// Precondition or installer handoff failed before exiting; state preserves retry context.
    Failed { state: DesktopUpdateState },
}

#[cfg(test)]
mod tests {
    use super::*;

    // Verifies updater enums serialize to the exact kebab-case tags documented in ADR 0009.
    #[test]
    fn serializes_updater_status_and_context_literals() {
        assert_eq!(
            serde_json::to_string(&DesktopUpdateStatus::UpToDate).unwrap(),
            r#""up-to-date""#
        );
        assert_eq!(
            serde_json::to_string(&DesktopUpdateStatus::Preparing).unwrap(),
            r#""preparing""#
        );
        assert_eq!(
            serde_json::to_string(&DesktopUpdateErrorContext::Verify).unwrap(),
            r#""verify""#
        );
        assert_eq!(
            serde_json::to_string(&DesktopUpdatePackagingKind::Appimage).unwrap(),
            r#""appimage""#
        );
    }

    // Verifies DesktopUpdateInstallOutcome uses snake_case tag with camelCase variant fields.
    #[test]
    fn serializes_install_outcome_tagged_union() {
        let outcome = DesktopUpdateInstallOutcome::NeedsConfirmation {
            active_turns: 2,
            pending_approvals: 1,
            unsaved_files: 3,
            summary: RuntimeExitSummary::default(),
        };
        let value = serde_json::to_value(&outcome).unwrap();
        assert_eq!(value["kind"], "needs_confirmation");
        assert_eq!(value["activeTurns"], 2);
        assert_eq!(value["pendingApprovals"], 1);
        assert_eq!(value["unsavedFiles"], 3);
    }
}
