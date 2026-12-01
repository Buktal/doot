//! Detects the desktop packaging format and whether in-app auto-updates are supported.
//! Distinguishes Linux `.AppImage` (in-app updater supported) from `.deb` (manual download fallback).

use std::ffi::OsStr;

use pamu_agent_runtime::updater::DesktopUpdatePackagingKind;

/// Environment variable set automatically by the AppImage runtime on Linux.
const APPIMAGE_ENV_VAR: &str = "APPIMAGE";

/// Resolved packaging classification and in-app updater capability for the running build.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PackagingCapabilities {
    pub kind: DesktopUpdatePackagingKind,
    pub in_app_update_supported: bool,
}

/// Detects the current host binary's packaging format and in-app update capability.
pub fn detect_packaging(endpoint_overridden: bool) -> PackagingCapabilities {
    let appimage_env = std::env::var_os(APPIMAGE_ENV_VAR);
    detect_packaging_for(
        std::env::consts::OS,
        cfg!(debug_assertions),
        appimage_env.as_deref(),
        endpoint_overridden,
    )
}

/// Pure classifier mapping OS, build profile, `APPIMAGE` marker, and endpoint override to packaging capability.
pub fn detect_packaging_for(
    os: &str,
    is_debug: bool,
    appimage_env: Option<&OsStr>,
    endpoint_overridden: bool,
) -> PackagingCapabilities {
    match os {
        "windows" => {
            if is_debug {
                PackagingCapabilities {
                    kind: DesktopUpdatePackagingKind::Dev,
                    in_app_update_supported: endpoint_overridden,
                }
            } else {
                PackagingCapabilities {
                    kind: DesktopUpdatePackagingKind::Nsis,
                    in_app_update_supported: true,
                }
            }
        }
        "macos" => {
            if is_debug {
                PackagingCapabilities {
                    kind: DesktopUpdatePackagingKind::Dev,
                    in_app_update_supported: endpoint_overridden,
                }
            } else {
                PackagingCapabilities {
                    kind: DesktopUpdatePackagingKind::Dmg,
                    in_app_update_supported: true,
                }
            }
        }
        "linux" => {
            let has_appimage = appimage_env.is_some_and(|value| !value.is_empty());
            if has_appimage {
                PackagingCapabilities {
                    kind: DesktopUpdatePackagingKind::Appimage,
                    in_app_update_supported: true,
                }
            } else if is_debug {
                PackagingCapabilities {
                    kind: DesktopUpdatePackagingKind::Dev,
                    in_app_update_supported: endpoint_overridden,
                }
            } else {
                PackagingCapabilities {
                    kind: DesktopUpdatePackagingKind::Deb,
                    in_app_update_supported: false,
                }
            }
        }
        _ => PackagingCapabilities {
            kind: DesktopUpdatePackagingKind::Unknown,
            in_app_update_supported: false,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Verifies Linux `.AppImage` supports in-app updates while `.deb` degrades cleanly to manual download.
    #[test]
    fn distinguishes_linux_appimage_from_deb_and_dev() {
        assert_eq!(
            detect_packaging_for(
                "linux",
                false,
                Some(OsStr::new("/tmp/Pamu.AppImage")),
                false
            ),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Appimage,
                in_app_update_supported: true,
            }
        );
        assert_eq!(
            detect_packaging_for("linux", false, None, false),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Deb,
                in_app_update_supported: false,
            }
        );
        assert_eq!(
            detect_packaging_for("linux", false, Some(OsStr::new("")), true),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Deb,
                in_app_update_supported: false,
            }
        );
        assert_eq!(
            detect_packaging_for("linux", true, None, false),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Dev,
                in_app_update_supported: false,
            }
        );
        assert_eq!(
            detect_packaging_for("linux", true, None, true),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Dev,
                in_app_update_supported: true,
            }
        );
    }

    // Verifies Windows NSIS, macOS DMG, development builds, and unknown platforms classify accurately.
    #[test]
    fn classifies_windows_macos_and_unknown_packaging() {
        assert_eq!(
            detect_packaging_for("windows", false, None, false),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Nsis,
                in_app_update_supported: true,
            }
        );
        assert_eq!(
            detect_packaging_for("macos", false, None, false),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Dmg,
                in_app_update_supported: true,
            }
        );
        assert_eq!(
            detect_packaging_for("windows", true, None, false),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Dev,
                in_app_update_supported: false,
            }
        );
        assert_eq!(
            detect_packaging_for("freebsd", false, None, false),
            PackagingCapabilities {
                kind: DesktopUpdatePackagingKind::Unknown,
                in_app_update_supported: false,
            }
        );
    }
}
