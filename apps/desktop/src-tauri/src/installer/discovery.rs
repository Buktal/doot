//! Binary discovery, symlink and Windows shim target resolution, 5-class in-place upgrade
//! source classification, and honest read-only fallback guidance for external managers.

use std::{
    collections::HashSet,
    env,
    path::{Path, PathBuf},
};

use doot_adapter_support::process;

use super::{
    channels::{
        CommandSpec, TargetPlatform, build_bun_global_upgrade_command,
        build_codex_standalone_upgrade_command, build_homebrew_upgrade_command,
        build_install_command, build_npm_global_install_command,
        build_pnpm_global_upgrade_command, install_channel_label, parent_dir_str,
    },
    types::{
        BuiltinDriver, InstallPlan, InstallSourceKind, ManualUpdateGuidance,
        RecommendedInstallAction,
    },
};

/// Discovered executable entry along with its canonical symlink/shim target path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiscoveredBinary {
    pub bin_path: String,
    pub real_target: String,
}

/// Classification outcome pairing the detected source with either an automated upgrade command
/// or honest read-only manual update guidance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClassifiedInstallation {
    pub source: InstallSourceKind,
    pub recommended_action: RecommendedInstallAction,
    pub upgrade_command: Option<CommandSpec>,
    pub manual_guidance: Option<ManualUpdateGuidance>,
    pub requires_node_version_check: bool,
    pub anchor_bin_dir: Option<String>,
}

/// Inspects the local environment for `driver` (respecting any instance-configured binary override)
/// and builds a complete `InstallPlan` without mutating the system.
pub fn inspect_install_plan(
    driver: BuiltinDriver,
    instance_id: Option<String>,
    configured_binary: Option<&Path>,
) -> InstallPlan {
    let platform = TargetPlatform::current();
    let channel_label = install_channel_label(driver, platform).to_string();
    let discovered = discover_installed_binary(driver, configured_binary);

    let Some(found) = discovered else {
        return InstallPlan {
            driver: driver.as_str().into(),
            instance_id,
            installed: false,
            binary_path: None,
            resolved_path: None,
            source: InstallSourceKind::NotInstalled,
            recommended_action: RecommendedInstallAction::Install,
            install_channel_label: channel_label,
            manual_guidance: None,
        };
    };

    let pnpm_home = env::var("PNPM_HOME").ok();
    let classified = classify_installation(
        driver,
        &found.bin_path,
        &found.real_target,
        platform,
        pnpm_home.as_deref(),
    );

    InstallPlan {
        driver: driver.as_str().into(),
        instance_id,
        installed: true,
        binary_path: Some(found.bin_path),
        resolved_path: Some(found.real_target),
        source: classified.source,
        recommended_action: classified.recommended_action,
        install_channel_label: channel_label,
        manual_guidance: classified.manual_guidance,
    }
}

/// Resolves an automated in-place upgrade specification for `driver`, or returns read-only
/// `ManualUpdateGuidance` when the installation belongs to an external/unknown manager.
pub fn resolve_upgrade_plan(
    driver: BuiltinDriver,
    configured_binary: Option<&Path>,
) -> Result<ClassifiedInstallation, String> {
    let platform = TargetPlatform::current();
    let Some(found) = discover_installed_binary(driver, configured_binary) else {
        return Err(format!(
            "未检测到已安装的 {}，请先执行一键安装",
            driver.display_name()
        ));
    };
    let pnpm_home = env::var("PNPM_HOME").ok();
    let mut classified = classify_installation(
        driver,
        &found.bin_path,
        &found.real_target,
        platform,
        pnpm_home.as_deref(),
    );

    // Anchor sibling package manager executables on disk when present next to the discovered binary.
    if let Some(ref mut cmd) = classified.upgrade_command
        && let Some(ref bin_dir) = classified.anchor_bin_dir
    {
        match classified.source {
            InstallSourceKind::NpmGlobal => {
                if let Some(sibling) = find_sibling_tool(bin_dir, "npm", platform) {
                    cmd.program = sibling;
                    cmd.prepend_path_dir = Some(bin_dir.clone());
                }
            }
            InstallSourceKind::PnpmGlobal => {
                if let Some(sibling) = find_sibling_tool(bin_dir, "pnpm", platform) {
                    cmd.program = sibling;
                    cmd.prepend_path_dir = Some(bin_dir.clone());
                }
            }
            InstallSourceKind::BunGlobal => {
                if let Some(sibling) = find_sibling_tool(bin_dir, "bun", platform) {
                    cmd.program = sibling;
                    cmd.prepend_path_dir = Some(bin_dir.clone());
                }
            }
            _ => {}
        }
    }
    Ok(classified)
}

/// Pure, filesystem-independent installation source classifier and upgrade command builder.
/// Evaluates both the launcher `bin_path` and its canonical `real_target` in strict confidence order.
pub fn classify_installation(
    driver: BuiltinDriver,
    bin_path: &str,
    real_target: &str,
    platform: TargetPlatform,
    pnpm_home: Option<&str>,
) -> ClassifiedInstallation {
    let norm_bin = normalize_for_match(bin_path);
    let norm_real = normalize_for_match(real_target);
    let bin_dir = parent_dir_str(bin_path);

    // 1. Read-only / external system package managers: degrade honestly without installing duplicates.
    if let Some(guidance) = detect_read_only_manager(driver, &norm_bin, &norm_real) {
        return manual_only(guidance);
    }

    // 2. macOS Homebrew (Formula in Cellar / Cask in Caskroom).
    if platform == TargetPlatform::MacOs {
        if let Some((prefix, formula)) = extract_brew_prefix_and_token(real_target, "Cellar") {
            let brew = format!("{prefix}/bin/brew");
            return ClassifiedInstallation {
                source: InstallSourceKind::HomebrewFormula,
                recommended_action: RecommendedInstallAction::Upgrade,
                upgrade_command: Some(build_homebrew_upgrade_command(&brew, &formula, false)),
                manual_guidance: None,
                requires_node_version_check: false,
                anchor_bin_dir: Some(format!("{prefix}/bin")),
            };
        }
        if let Some((prefix, cask)) = extract_brew_prefix_and_token(real_target, "Caskroom") {
            let brew = format!("{prefix}/bin/brew");
            return ClassifiedInstallation {
                source: InstallSourceKind::HomebrewCask,
                recommended_action: RecommendedInstallAction::Upgrade,
                upgrade_command: Some(build_homebrew_upgrade_command(&brew, &cask, true)),
                manual_guidance: None,
                requires_node_version_check: false,
                anchor_bin_dir: Some(format!("{prefix}/bin")),
            };
        }
    }

    // 3. Bun global installation (`~/.bun/...`).
    if is_bun_path(&norm_bin, &norm_real)
        && let Some(pkg) = driver.npm_package()
    {
        let sibling_bun = sibling_tool_path(&bin_dir, "bun", platform);
        return ClassifiedInstallation {
            source: InstallSourceKind::BunGlobal,
            recommended_action: RecommendedInstallAction::Upgrade,
            upgrade_command: Some(build_bun_global_upgrade_command(
                pkg,
                platform,
                sibling_bun.as_deref(),
            )),
            manual_guidance: None,
            requires_node_version_check: false,
            anchor_bin_dir: (!bin_dir.is_empty()).then_some(bin_dir),
        };
    }

    // 4. pnpm global installation (`PNPM_HOME`, `/pnpm/global/`, platform pnpm dirs).
    if is_pnpm_path(&norm_bin, &norm_real, pnpm_home)
        && let Some(pkg) = driver.npm_package()
    {
        let sibling_pnpm = sibling_tool_path(&bin_dir, "pnpm", platform);
        return ClassifiedInstallation {
            source: InstallSourceKind::PnpmGlobal,
            recommended_action: RecommendedInstallAction::Upgrade,
            upgrade_command: Some(build_pnpm_global_upgrade_command(
                pkg,
                platform,
                sibling_pnpm.as_deref(),
            )),
            manual_guidance: None,
            requires_node_version_check: true,
            anchor_bin_dir: (!bin_dir.is_empty()).then_some(bin_dir),
        };
    }

    // 5. npm global installation (`.../node_modules/<pkg>/...` or npm global prefix).
    if is_npm_global_path(driver, &norm_bin, &norm_real)
        && let Some(pkg) = driver.npm_package()
    {
        let sibling_npm = sibling_tool_path(&bin_dir, "npm", platform);
        return ClassifiedInstallation {
            source: InstallSourceKind::NpmGlobal,
            recommended_action: RecommendedInstallAction::Upgrade,
            upgrade_command: Some(build_npm_global_install_command(
                pkg,
                platform,
                sibling_npm.as_deref(),
                format!("Upgrade {} via npm global", driver.display_name()),
            )),
            manual_guidance: None,
            requires_node_version_check: true,
            anchor_bin_dir: (!bin_dir.is_empty()).then_some(bin_dir),
        };
    }

    // 6. CLI native self-update (or standalone Codex official installer re-run).
    if let Some(self_update) =
        classify_native_self_update(driver, bin_path, real_target, &norm_bin, &norm_real, platform)
    {
        return self_update;
    }

    // 7. Unknown native/external binary path: honestly instruct manual upgrade instead of duplicating.
    manual_only(ManualUpdateGuidance {
        manager: "Manual".into(),
        command: suggested_manual_command(driver, bin_path),
        reason: format!(
            "检测到 {} 安装在非受管路径（{}）。为避免重复安装冲突副本，请使用原安装方式手动更新。",
            driver.display_name(),
            bin_path
        ),
    })
}

/// Detects read-only or external system package managers that Doot must never overwrite.
fn detect_read_only_manager(
    driver: BuiltinDriver,
    norm_bin: &str,
    norm_real: &str,
) -> Option<ManualUpdateGuidance> {
    let any = |pred: &dyn Fn(&str) -> bool| pred(norm_bin) || pred(norm_real);

    if any(&|p| p.contains("/nix/store/")) {
        return Some(ManualUpdateGuidance {
            manager: "Nix".into(),
            command: format!("nix profile upgrade '{}'", driver.binary_name()),
            reason: format!(
                "{} 由 Nix 只读存储管理，无法原地写入，请通过 Nix 升级。",
                driver.display_name()
            ),
        });
    }

    if any(&|p| p.contains("/winget/packages/") || p.contains("/microsoft/winget/")) {
        let winget_id = match driver {
            BuiltinDriver::Claude => "Anthropic.ClaudeCode",
            BuiltinDriver::Codex => "OpenAI.Codex",
            BuiltinDriver::Antigravity => "Google.Antigravity",
            BuiltinDriver::OpenCode => "SST.opencode",
            BuiltinDriver::Pi => "pi",
        };
        return Some(ManualUpdateGuidance {
            manager: "WinGet".into(),
            command: format!("winget upgrade {winget_id}"),
            reason: format!(
                "{} 由 Windows Winget 管理，请使用 Winget 原地升级以避免冲突副本。",
                driver.display_name()
            ),
        });
    }

    if any(&|p| p.contains("/programdata/chocolatey/")) {
        return Some(ManualUpdateGuidance {
            manager: "Chocolatey".into(),
            command: format!("choco upgrade {}", driver.binary_name()),
            reason: format!(
                "{} 由 Chocolatey 管理，请使用 Chocolatey 原地升级。",
                driver.display_name()
            ),
        });
    }

    if any(&|p| p.starts_with("/opt/local/")) {
        return Some(ManualUpdateGuidance {
            manager: "MacPorts".into(),
            command: format!("sudo port upgrade {}", driver.binary_name()),
            reason: format!(
                "{} 由 MacPorts 管理，请使用 port 命令原地升级。",
                driver.display_name()
            ),
        });
    }

    if driver == BuiltinDriver::OpenCode
        && any(&|p| {
            p.contains("/applications/opencode.app/")
                || p.contains("/opencode desktop/")
                || p.ends_with("/resources/opencode-cli.exe")
        })
    {
        return Some(ManualUpdateGuidance {
            manager: "OpenCode Desktop".into(),
            command: "Open OpenCode Desktop → Check for Updates".into(),
            reason: "OpenCode CLI 随 OpenCode Desktop 桌面端打包分发，请在 OpenCode Desktop 应用内更新。".into(),
        });
    }

    None
}

/// Classifies native CLI installations that support in-place self-update (or Codex standalone installer re-run).
fn classify_native_self_update(
    driver: BuiltinDriver,
    bin_path: &str,
    real_target: &str,
    norm_bin: &str,
    norm_real: &str,
    platform: TargetPlatform,
) -> Option<ClassifiedInstallation> {
    let bin_dir = parent_dir_str(bin_path);
    let prepend_path_dir = (!bin_dir.is_empty()).then_some(bin_dir.clone());

    match driver {
        BuiltinDriver::Claude => {
            let is_native = [norm_bin, norm_real].iter().any(|p| {
                p.contains("/.local/share/claude/")
                    || p.contains("/claude/versions/")
                    || p.contains("/.claude/local/")
                    || p.contains("/programs/claude/")
                    || p.contains("/.local/bin/claude")
            });
            if !is_native {
                return None;
            }
            Some(ClassifiedInstallation {
                source: InstallSourceKind::CliSelfUpdate,
                recommended_action: RecommendedInstallAction::Upgrade,
                upgrade_command: Some(CommandSpec {
                    program: bin_path.to_string(),
                    args: vec!["update".into()],
                    env: Vec::new(),
                    prepend_path_dir,
                    display_summary: "Upgrade Claude Code via `claude update`".into(),
                    requires_node_npm: false,
                }),
                manual_guidance: None,
                requires_node_version_check: false,
                anchor_bin_dir: None,
            })
        }
        BuiltinDriver::Antigravity => {
            let is_native = [norm_bin, norm_real].iter().any(|p| {
                p.contains("/.local/bin/agy")
                    || p.contains("/agy/bin/")
                    || p.contains("/antigravity/")
                    || p.ends_with("/agy")
                    || p.ends_with("/agy.exe")
            });
            if !is_native {
                return None;
            }
            // Reject unrecognized system-owned paths (e.g. `/usr/bin/agy`, `/opt/custom/agy`).
            let is_managed_native = [norm_bin, norm_real].iter().any(|p| {
                p.contains("/.local/bin/")
                    || p.contains("/agy/bin/")
                    || p.contains("/antigravity/")
                    || p.contains("/appdata/local/agy/")
            });
            if !is_managed_native {
                return None;
            }
            Some(ClassifiedInstallation {
                source: InstallSourceKind::CliSelfUpdate,
                recommended_action: RecommendedInstallAction::Upgrade,
                upgrade_command: Some(CommandSpec {
                    program: bin_path.to_string(),
                    args: vec!["update".into()],
                    env: Vec::new(),
                    prepend_path_dir,
                    display_summary: "Upgrade Google Antigravity via `agy update`".into(),
                    requires_node_npm: false,
                }),
                manual_guidance: None,
                requires_node_version_check: false,
                anchor_bin_dir: None,
            })
        }
        BuiltinDriver::Codex => {
            // Standalone Codex installations NEVER invoke `codex update` (which runs `curl | sh`
            // without pipefail and exits 0 silently when offline). Re-run the official installer
            // anchored to the discovered install directory and CODEX_HOME.
            let standalone = detect_codex_standalone(bin_path, real_target)?;
            let cmd = build_codex_standalone_upgrade_command(
                &standalone.install_dir,
                standalone.codex_home.as_deref(),
                platform,
            );
            Some(ClassifiedInstallation {
                source: InstallSourceKind::CliSelfUpdate,
                recommended_action: RecommendedInstallAction::Upgrade,
                upgrade_command: Some(cmd),
                manual_guidance: None,
                requires_node_version_check: false,
                anchor_bin_dir: None,
            })
        }
        BuiltinDriver::OpenCode => {
            let is_native = [norm_bin, norm_real].iter().any(|p| {
                p.contains("/.opencode/bin/")
                    || p.contains("/.local/bin/opencode")
                    || p.contains("/appdata/local/opencode/")
            });
            if !is_native {
                return None;
            }
            let upgrade_command = match platform {
                TargetPlatform::Windows => {
                    // Per CC-Switch findings, `opencode upgrade` on Windows can block on interactive
                    // prompts; re-running the official PowerShell installer stays non-interactive.
                    build_install_command(BuiltinDriver::OpenCode, TargetPlatform::Windows)
                }
                TargetPlatform::MacOs | TargetPlatform::Linux => CommandSpec {
                    program: bin_path.to_string(),
                    args: vec!["upgrade".into()],
                    env: Vec::new(),
                    prepend_path_dir,
                    display_summary: "Upgrade OpenCode via `opencode upgrade`".into(),
                    requires_node_npm: false,
                },
            };
            Some(ClassifiedInstallation {
                source: InstallSourceKind::CliSelfUpdate,
                recommended_action: RecommendedInstallAction::Upgrade,
                upgrade_command: Some(upgrade_command),
                manual_guidance: None,
                requires_node_version_check: false,
                anchor_bin_dir: None,
            })
        }
        BuiltinDriver::Pi => {
            let is_native = [norm_bin, norm_real].iter().any(|p| {
                p.contains("/.local/bin/pi") || p.contains("/.pi/bin/pi")
            });
            if !is_native {
                return None;
            }
            Some(ClassifiedInstallation {
                source: InstallSourceKind::CliSelfUpdate,
                recommended_action: RecommendedInstallAction::Upgrade,
                upgrade_command: Some(CommandSpec {
                    program: bin_path.to_string(),
                    args: vec!["update".into()],
                    env: Vec::new(),
                    prepend_path_dir,
                    display_summary: "Upgrade Pi via `pi update`".into(),
                    requires_node_npm: false,
                }),
                manual_guidance: None,
                requires_node_version_check: false,
                anchor_bin_dir: None,
            })
        }
    }
}

/// Coordinates extracted from an official standalone Codex installation.
struct CodexStandaloneLayout {
    install_dir: String,
    codex_home: Option<String>,
}

/// Detects official standalone Codex layouts (`<CODEX_HOME>/packages/standalone/...` or Windows default).
fn detect_codex_standalone(bin_path: &str, real_target: &str) -> Option<CodexStandaloneLayout> {
    let install_dir = parent_dir_str(bin_path);
    if install_dir.is_empty() {
        return None;
    }
    let clean_real = strip_verbatim_prefix(real_target);
    let norm_real = clean_real.replace('\\', "/").to_ascii_lowercase();
    if let Some(idx) = norm_real.find("/packages/standalone/") {
        let home = &clean_real[..idx];
        if !home.is_empty() {
            return Some(CodexStandaloneLayout {
                install_dir,
                codex_home: Some(home.to_string()),
            });
        }
    }
    let norm_bin = normalize_for_match(bin_path);
    if norm_bin.contains("/programs/openai/codex/bin/") {
        return Some(CodexStandaloneLayout {
            install_dir,
            codex_home: None,
        });
    }
    None
}

/// Extracts `(brew_prefix, token)` from a Homebrew `Cellar` or `Caskroom` real path.
fn extract_brew_prefix_and_token(real_target: &str, marker: &str) -> Option<(String, String)> {
    let normalized = real_target.replace('\\', "/");
    let segments: Vec<&str> = normalized.split('/').collect();
    for (index, segment) in segments.iter().enumerate() {
        if segment.eq_ignore_ascii_case(marker) {
            let token = segments.get(index + 1).copied().filter(|s| !s.is_empty())?;
            let prefix = segments[..index].join("/");
            if prefix.is_empty() {
                return None;
            }
            return Some((prefix, token.to_string()));
        }
    }
    None
}

/// Returns whether either launcher or resolved path belongs to Bun's global directory.
fn is_bun_path(norm_bin: &str, norm_real: &str) -> bool {
    norm_bin.contains("/.bun/") || norm_real.contains("/.bun/")
}

/// Returns whether either launcher or resolved path belongs to pnpm's global directory.
fn is_pnpm_path(norm_bin: &str, norm_real: &str, pnpm_home: Option<&str>) -> bool {
    if let Some(home) = pnpm_home.map(str::trim).filter(|s| !s.is_empty()) {
        let norm_home = format!("{}/", normalize_for_match(home).trim_end_matches('/'));
        if norm_bin.starts_with(&norm_home) || norm_real.starts_with(&norm_home) {
            return true;
        }
    }
    [norm_bin, norm_real].iter().any(|p| {
        p.contains("/pnpm/global/")
            || p.contains("/library/pnpm/")
            || p.contains("/.local/share/pnpm/")
            || p.contains("/appdata/local/pnpm/")
    })
}

/// Returns whether the installation lives in an npm global `node_modules` tree.
fn is_npm_global_path(driver: BuiltinDriver, norm_bin: &str, norm_real: &str) -> bool {
    let Some(pkg) = driver.npm_package() else {
        return false;
    };
    let pkg_marker = format!("/node_modules/{}/", pkg.to_ascii_lowercase());
    if norm_real.contains(&pkg_marker) || norm_bin.contains(&pkg_marker) {
        return true;
    }
    // Also recognize generic `node_modules` resolution or Windows `%APPDATA%\npm\<bin>.cmd`.
    norm_real.contains("/node_modules/")
        || norm_bin.contains("/appdata/roaming/npm/")
        || norm_bin.contains("/.npm-global/bin/")
}

/// Builds a sibling package manager path string using the platform's path separator and extension.
fn sibling_tool_path(bin_dir: &str, tool: &str, platform: TargetPlatform) -> Option<String> {
    if bin_dir.is_empty() {
        return None;
    }
    let sep = if platform == TargetPlatform::Windows {
        '\\'
    } else {
        '/'
    };
    let exe_name = match (platform, tool) {
        (TargetPlatform::Windows, "bun") => "bun.exe".to_string(),
        (TargetPlatform::Windows, other) => format!("{other}.cmd"),
        (_, other) => other.to_string(),
    };
    let trimmed = bin_dir.trim_end_matches(['/', '\\']);
    Some(format!("{trimmed}{sep}{exe_name}"))
}

/// Checks the real filesystem for a sibling package manager executable (`npm`/`pnpm`/`bun`).
fn find_sibling_tool(bin_dir: &str, tool: &str, platform: TargetPlatform) -> Option<String> {
    let dir = Path::new(bin_dir);
    let names: Vec<String> = match platform {
        TargetPlatform::Windows => vec![format!("{tool}.cmd"), format!("{tool}.exe")],
        TargetPlatform::MacOs | TargetPlatform::Linux => vec![tool.to_string()],
    };
    for name in names {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

/// Wraps `ManualUpdateGuidance` into a `ManualOnly` `ClassifiedInstallation`.
fn manual_only(guidance: ManualUpdateGuidance) -> ClassifiedInstallation {
    ClassifiedInstallation {
        source: InstallSourceKind::ManualExternal,
        recommended_action: RecommendedInstallAction::ManualOnly,
        upgrade_command: None,
        manual_guidance: Some(guidance),
        requires_node_version_check: false,
        anchor_bin_dir: None,
    }
}

/// Produces a conservative manual command hint for unknown binary locations.
fn suggested_manual_command(driver: BuiltinDriver, bin_path: &str) -> String {
    match driver {
        BuiltinDriver::Claude => format!("{bin_path} update"),
        BuiltinDriver::Antigravity => format!("{bin_path} update"),
        BuiltinDriver::OpenCode => format!("{bin_path} upgrade"),
        BuiltinDriver::Codex => "npm install -g @openai/codex@latest".into(),
        BuiltinDriver::Pi => "npm install -g @earendil-works/pi-coding-agent@latest".into(),
    }
}

/// Normalizes a path string to forward slashes and ASCII lowercase for cross-platform matching.
fn normalize_for_match(path: &str) -> String {
    strip_verbatim_prefix(path)
        .replace('\\', "/")
        .to_ascii_lowercase()
}

/// Strips Windows `\\?\` / `\\?\UNC\` verbatim prefixes returned by `std::fs::canonicalize`.
pub(crate) fn strip_verbatim_prefix(path: &str) -> String {
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        path.strip_prefix(r"\\?\").unwrap_or(path).to_string()
    }
}

/// Discovers an installed CLI binary on the local host (checking `configured_binary` first,
/// then vendor native locations, package manager directories, and `PATH`).
pub fn discover_installed_binary(
    driver: BuiltinDriver,
    configured_binary: Option<&Path>,
) -> Option<DiscoveredBinary> {
    if let Some(explicit) = process::sanitize_configured_path(configured_binary)
        && is_launchable_candidate(&explicit)
    {
        return Some(resolve_discovered_pair(&explicit));
    }

    let bin_name = driver.binary_name();
    let candidate_names = executable_names(bin_name);
    for dir in build_driver_search_dirs(driver) {
        for name in &candidate_names {
            let candidate = dir.join(name);
            if is_launchable_candidate(&candidate) {
                return Some(resolve_discovered_pair(&candidate));
            }
        }
    }
    None
}

/// Resolves both the user-visible launcher path and its canonical symlink or `.cmd` shim target.
fn resolve_discovered_pair(candidate: &Path) -> DiscoveredBinary {
    let bin_path = strip_verbatim_prefix(&candidate.to_string_lossy());
    let real_target_path = process::cmd_shim_entry(candidate)
        .and_then(|target| dunce::canonicalize(&target).ok().or(Some(target)))
        .or_else(|| dunce::canonicalize(candidate).ok())
        .unwrap_or_else(|| candidate.to_path_buf());
    let real_target = strip_verbatim_prefix(&real_target_path.to_string_lossy());
    DiscoveredBinary {
        bin_path,
        real_target,
    }
}

/// Checks whether `path` is a runnable file on the current OS.
fn is_launchable_candidate(path: &Path) -> bool {
    let Ok(meta) = path.metadata() else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Returns ordered executable filename variants for `bin_name` on the current platform.
fn executable_names(bin_name: &str) -> Vec<String> {
    #[cfg(windows)]
    {
        vec![
            format!("{bin_name}.exe"),
            format!("{bin_name}.cmd"),
            format!("{bin_name}.bat"),
        ]
    }
    #[cfg(not(windows))]
    {
        vec![bin_name.to_string()]
    }
}

/// Builds deduplicated search directories for `driver` with vendor-native directories ahead of `PATH`.
fn build_driver_search_dirs(driver: BuiltinDriver) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    let mut dirs = Vec::new();
    let mut push = |dir: PathBuf| {
        if !dir.as_os_str().is_empty() && seen.insert(dir.clone()) {
            dirs.push(dir);
        }
    };

    let home = if cfg!(windows) {
        env::var_os("USERPROFILE").map(PathBuf::from)
    } else {
        env::var_os("HOME").map(PathBuf::from)
    };

    if let Some(ref home) = home {
        push(home.join(".local").join("bin"));
        if driver == BuiltinDriver::OpenCode {
            if let Some(custom) = env::var_os("OPENCODE_INSTALL_DIR").filter(|v| !v.is_empty()) {
                push(PathBuf::from(custom));
            }
            push(home.join(".opencode").join("bin"));
        }
        if driver == BuiltinDriver::Claude {
            push(home.join(".claude").join("local"));
        }
        push(home.join(".bun").join("bin"));
        push(home.join(".npm-global").join("bin"));
    }

    if let Some(pnpm_home) = env::var_os("PNPM_HOME").filter(|v| !v.is_empty()) {
        let p = PathBuf::from(pnpm_home);
        push(p.join("bin"));
        push(p);
    }

    #[cfg(windows)]
    {
        if let Some(local) = env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            match driver {
                BuiltinDriver::Codex => {
                    push(local.join("Programs").join("OpenAI").join("Codex").join("bin"));
                }
                BuiltinDriver::Claude => {
                    push(local.join("Programs").join("claude"));
                }
                BuiltinDriver::Antigravity => {
                    push(local.join("agy").join("bin"));
                }
                BuiltinDriver::OpenCode => {
                    push(local.join("opencode").join("bin"));
                }
                BuiltinDriver::Pi => {}
            }
            push(local.join("pnpm"));
        }
        if let Some(appdata) = env::var_os("APPDATA").map(PathBuf::from) {
            push(appdata.join("npm"));
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(ref home) = home {
            push(home.join("Library").join("pnpm"));
        }
        push(PathBuf::from("/opt/homebrew/bin"));
        push(PathBuf::from("/usr/local/bin"));
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(ref home) = home {
            push(home.join(".local").join("share").join("pnpm"));
        }
        push(PathBuf::from("/usr/local/bin"));
        push(PathBuf::from("/usr/bin"));
    }

    if let Some(path_env) = env::var_os("PATH") {
        for dir in env::split_paths(&path_env) {
            push(dir);
        }
    }

    dirs
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies all 5 high-confidence in-place upgrade sources are classified accurately.
    #[test]
    fn classifies_all_five_high_confidence_upgrade_sources() {
        // 1a. CLI self-update: Claude native
        let claude = classify_installation(
            BuiltinDriver::Claude,
            "/Users/dev/.local/bin/claude",
            "/Users/dev/.local/share/claude/versions/2.1.0",
            TargetPlatform::MacOs,
            None,
        );
        assert_eq!(claude.source, InstallSourceKind::CliSelfUpdate);
        assert_eq!(claude.recommended_action, RecommendedInstallAction::Upgrade);
        assert!(!claude.requires_node_version_check);
        assert_eq!(claude.upgrade_command.as_ref().unwrap().args, vec!["update"]);

        // 1b. CLI self-update: Antigravity native
        let agy = classify_installation(
            BuiltinDriver::Antigravity,
            r"C:\Users\dev\AppData\Local\agy\bin\agy.exe",
            r"C:\Users\dev\AppData\Local\agy\bin\agy.exe",
            TargetPlatform::Windows,
            None,
        );
        assert_eq!(agy.source, InstallSourceKind::CliSelfUpdate);
        assert_eq!(agy.upgrade_command.as_ref().unwrap().args, vec!["update"]);

        // 1c. CLI self-update: OpenCode native Unix uses `opencode upgrade`
        let oc = classify_installation(
            BuiltinDriver::OpenCode,
            "/home/dev/.opencode/bin/opencode",
            "/home/dev/.opencode/bin/opencode",
            TargetPlatform::Linux,
            None,
        );
        assert_eq!(oc.source, InstallSourceKind::CliSelfUpdate);
        assert_eq!(oc.upgrade_command.as_ref().unwrap().args, vec!["upgrade"]);

        // 1d. CLI self-update: Standalone Codex re-runs official installer (NEVER `codex update`)
        let codex = classify_installation(
            BuiltinDriver::Codex,
            "/Users/dev/.local/bin/codex",
            "/Users/dev/.codex/packages/standalone/releases/0.40.0-aarch64/codex",
            TargetPlatform::MacOs,
            None,
        );
        assert_eq!(codex.source, InstallSourceKind::CliSelfUpdate);
        let codex_cmd = codex.upgrade_command.unwrap();
        assert_eq!(codex_cmd.program, "bash");
        assert!(codex_cmd.args[1].contains("chatgpt.com/codex/install.sh"));
        assert!(codex_cmd.env.contains(&("CODEX_NON_INTERACTIVE".into(), "1".into())));
        assert!(
            codex_cmd
                .env
                .contains(&("CODEX_INSTALL_DIR".into(), "/Users/dev/.local/bin".into()))
        );
        assert!(
            codex_cmd
                .env
                .contains(&("CODEX_HOME".into(), "/Users/dev/.codex".into()))
        );

        // 1e. CLI self-update: Pi native
        let pi_native = classify_installation(
            BuiltinDriver::Pi,
            "/home/dev/.local/bin/pi",
            "/home/dev/.local/bin/pi",
            TargetPlatform::Linux,
            None,
        );
        assert_eq!(pi_native.source, InstallSourceKind::CliSelfUpdate);
        assert_eq!(pi_native.upgrade_command.unwrap().args, vec!["update"]);

        // 2. npm global (requires Node pre-check!)
        let npm_pi = classify_installation(
            BuiltinDriver::Pi,
            r"C:\Users\dev\AppData\Roaming\npm\pi.cmd",
            r"C:\Users\dev\AppData\Roaming\npm\node_modules\@earendil-works\pi-coding-agent\bin\pi.js",
            TargetPlatform::Windows,
            None,
        );
        assert_eq!(npm_pi.source, InstallSourceKind::NpmGlobal);
        assert!(npm_pi.requires_node_version_check);
        let npm_cmd = npm_pi.upgrade_command.unwrap();
        assert!(npm_cmd.program.ends_with("npm.cmd"));
        assert_eq!(
            npm_cmd.args,
            vec!["install", "-g", "@earendil-works/pi-coding-agent@latest"]
        );

        // 3. pnpm global (requires Node pre-check!)
        let pnpm_codex = classify_installation(
            BuiltinDriver::Codex,
            "/Users/dev/Library/pnpm/codex",
            "/Users/dev/Library/pnpm/global/5/node_modules/@openai/codex/bin/codex.js",
            TargetPlatform::MacOs,
            Some("/Users/dev/Library/pnpm"),
        );
        assert_eq!(pnpm_codex.source, InstallSourceKind::PnpmGlobal);
        assert!(pnpm_codex.requires_node_version_check);
        assert_eq!(
            pnpm_codex.upgrade_command.unwrap().args,
            vec!["add", "-g", "@openai/codex@latest"]
        );

        // 4. bun global (skips Node pre-check)
        let bun_oc = classify_installation(
            BuiltinDriver::OpenCode,
            "/home/dev/.bun/bin/opencode",
            "/home/dev/.bun/install/global/node_modules/opencode-ai/bin/opencode",
            TargetPlatform::Linux,
            None,
        );
        assert_eq!(bun_oc.source, InstallSourceKind::BunGlobal);
        assert!(!bun_oc.requires_node_version_check);
        assert_eq!(
            bun_oc.upgrade_command.unwrap().args,
            vec!["add", "-g", "opencode-ai@latest"]
        );

        // 5a. macOS Homebrew Formula
        let brew_formula = classify_installation(
            BuiltinDriver::OpenCode,
            "/opt/homebrew/bin/opencode",
            "/opt/homebrew/Cellar/opencode/2.0.1/bin/opencode",
            TargetPlatform::MacOs,
            None,
        );
        assert_eq!(brew_formula.source, InstallSourceKind::HomebrewFormula);
        assert!(!brew_formula.requires_node_version_check);
        let brew_cmd = brew_formula.upgrade_command.unwrap();
        assert_eq!(brew_cmd.program, "/opt/homebrew/bin/brew");
        assert_eq!(brew_cmd.args, vec!["upgrade", "opencode"]);

        // 5b. macOS Homebrew Cask
        let brew_cask = classify_installation(
            BuiltinDriver::Codex,
            "/opt/homebrew/bin/codex",
            "/opt/homebrew/Caskroom/codex/0.40.0/bin/codex",
            TargetPlatform::MacOs,
            None,
        );
        assert_eq!(brew_cask.source, InstallSourceKind::HomebrewCask);
        let cask_cmd = brew_cask.upgrade_command.unwrap();
        assert_eq!(cask_cmd.program, "/opt/homebrew/bin/brew");
        assert_eq!(cask_cmd.args, vec!["upgrade", "--cask", "codex"]);
    }

    /// Verifies Nix, WinGet, Chocolatey, MacPorts, OpenCode Desktop, and unknown paths degrade to honest read-only guidance.
    #[test]
    fn degrades_read_only_managers_and_unknown_paths_without_installing_duplicates() {
        let cases = [
            (
                BuiltinDriver::Claude,
                "/run/current-system/sw/bin/claude",
                "/nix/store/abcd1234-claude-code/bin/claude",
                TargetPlatform::Linux,
                "Nix",
                "nix profile upgrade",
            ),
            (
                BuiltinDriver::Claude,
                r"C:\Users\dev\AppData\Local\Microsoft\WinGet\Packages\Anthropic.ClaudeCode\claude.exe",
                r"C:\Users\dev\AppData\Local\Microsoft\WinGet\Packages\Anthropic.ClaudeCode\claude.exe",
                TargetPlatform::Windows,
                "WinGet",
                "winget upgrade Anthropic.ClaudeCode",
            ),
            (
                BuiltinDriver::OpenCode,
                r"C:\ProgramData\chocolatey\bin\opencode.exe",
                r"C:\ProgramData\chocolatey\lib\opencode\tools\opencode.exe",
                TargetPlatform::Windows,
                "Chocolatey",
                "choco upgrade opencode",
            ),
            (
                BuiltinDriver::Codex,
                "/opt/local/bin/codex",
                "/opt/local/bin/codex",
                TargetPlatform::MacOs,
                "MacPorts",
                "sudo port upgrade codex",
            ),
            (
                BuiltinDriver::OpenCode,
                "/Applications/OpenCode.app/Contents/MacOS/opencode",
                "/Applications/OpenCode.app/Contents/MacOS/opencode",
                TargetPlatform::MacOs,
                "OpenCode Desktop",
                "OpenCode Desktop",
            ),
            (
                BuiltinDriver::Codex,
                "/opt/custom-vendor/bin/codex",
                "/opt/custom-vendor/bin/codex",
                TargetPlatform::Linux,
                "Manual",
                "npm install -g @openai/codex@latest",
            ),
        ];

        for (driver, bin, real, platform, expected_manager, expected_cmd_fragment) in cases {
            let result = classify_installation(driver, bin, real, platform, None);
            assert_eq!(result.source, InstallSourceKind::ManualExternal, "{bin}");
            assert_eq!(
                result.recommended_action,
                RecommendedInstallAction::ManualOnly,
                "{bin}"
            );
            assert!(
                result.upgrade_command.is_none(),
                "must never generate duplicate install command for {bin}"
            );
            let guidance = result.manual_guidance.expect("manual guidance expected");
            assert_eq!(guidance.manager, expected_manager);
            assert!(
                guidance.command.contains(expected_cmd_fragment),
                "expected '{}' in '{}'",
                expected_cmd_fragment,
                guidance.command
            );
        }
    }
}
