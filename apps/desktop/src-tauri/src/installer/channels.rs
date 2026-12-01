//! Official per-platform primary install channels and PowerShell/POSIX command builders
//! for all five built-in providers (`claude`, `codex`, `antigravity`, `opencode`, `pi`).
//!
//! Unix script channels always download to a `mktemp` file before executing (avoiding silent
//! `curl | sh` failures), and Windows PowerShell channels always use UTF-16LE `-EncodedCommand`.

use pamu_provider_api::util::encode_base64;

use super::types::BuiltinDriver;

/// Target operating system class used for deterministic cross-platform command construction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[allow(dead_code)]
pub enum TargetPlatform {
    Windows,
    MacOs,
    Linux,
}

impl TargetPlatform {
    /// Returns the host compilation target platform.
    pub const fn current() -> Self {
        #[cfg(target_os = "windows")]
        {
            Self::Windows
        }
        #[cfg(target_os = "macos")]
        {
            Self::MacOs
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            Self::Linux
        }
    }
}

/// Concrete command specification ready for controlled execution by `installer::process`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommandSpec {
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub prepend_path_dir: Option<String>,
    pub display_summary: String,
    pub requires_node_npm: bool,
}

/// Official install script URLs per built-in provider.
const CLAUDE_INSTALL_SH: &str = "https://claude.ai/install.sh";
const CLAUDE_INSTALL_PS1: &str = "https://claude.ai/install.ps1";
const ANTIGRAVITY_INSTALL_SH: &str = "https://antigravity.google/cli/install.sh";
const ANTIGRAVITY_INSTALL_PS1: &str = "https://antigravity.google/cli/install.ps1";
const CODEX_INSTALL_SH: &str = "https://chatgpt.com/codex/install.sh";
const CODEX_INSTALL_PS1: &str = "https://chatgpt.com/codex/install.ps1";
const OPENCODE_INSTALL_SH: &str = "https://opencode.ai/install";
const OPENCODE_INSTALL_PS1: &str = "https://opencode.ai/install.ps1";

/// Encodes a PowerShell script as UTF-16LE Base64 for `-EncodedCommand`.
pub fn powershell_encoded_command(script: &str) -> String {
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    encode_base64(&bytes)
}

/// Wraps a PowerShell script in a non-interactive, profile-free `-EncodedCommand` invocation.
pub fn build_powershell_script_command(
    script: &str,
    env: Vec<(String, String)>,
    display_summary: impl Into<String>,
) -> CommandSpec {
    CommandSpec {
        program: "powershell.exe".into(),
        args: vec![
            "-NoProfile".into(),
            "-NonInteractive".into(),
            "-ExecutionPolicy".into(),
            "Bypass".into(),
            "-EncodedCommand".into(),
            powershell_encoded_command(script),
        ],
        env,
        prepend_path_dir: None,
        display_summary: display_summary.into(),
        requires_node_npm: false,
    }
}

/// Downloads an official Unix install script to a temporary file via `curl -fsSL`, executes it
/// with `interpreter` (`bash` or `sh`), cleans up the temp file, and preserves its exit status.
pub fn build_unix_temp_script_command(
    url: &str,
    interpreter: &str,
    env: Vec<(String, String)>,
    display_summary: impl Into<String>,
) -> CommandSpec {
    let script = format!(
        "tmp=$(mktemp) && curl -fsSL {url} -o \"$tmp\" && {interpreter} \"$tmp\"; status=$?; rm -f \"$tmp\"; exit $status"
    );
    CommandSpec {
        program: "bash".into(),
        args: vec!["-c".into(), script],
        env,
        prepend_path_dir: None,
        display_summary: display_summary.into(),
        requires_node_npm: false,
    }
}

/// Returns the human-readable primary installation channel label for UI inspection plans.
pub fn install_channel_label(driver: BuiltinDriver, platform: TargetPlatform) -> &'static str {
    match (driver, platform) {
        (BuiltinDriver::Pi, _) => "npm global",
        (BuiltinDriver::Claude, TargetPlatform::Windows) => "Official PowerShell Installer",
        (BuiltinDriver::Claude, _) => "Official Shell Installer",
        (BuiltinDriver::Antigravity, TargetPlatform::Windows) => "Official PowerShell Installer",
        (BuiltinDriver::Antigravity, _) => "Official Shell Installer",
        (BuiltinDriver::Codex, TargetPlatform::Windows) => "Official PowerShell Installer",
        (BuiltinDriver::Codex, _) => "Official Shell Installer",
        (BuiltinDriver::OpenCode, TargetPlatform::Windows) => "Official PowerShell Installer",
        (BuiltinDriver::OpenCode, _) => "Official Shell Installer",
    }
}

/// Builds the official primary installation command for `driver` on `platform`.
pub fn build_install_command(driver: BuiltinDriver, platform: TargetPlatform) -> CommandSpec {
    match driver {
        BuiltinDriver::Claude => match platform {
            TargetPlatform::Windows => build_powershell_script_command(
                &format!("irm {CLAUDE_INSTALL_PS1} | iex"),
                Vec::new(),
                "Install Claude Code via official PowerShell installer",
            ),
            TargetPlatform::MacOs | TargetPlatform::Linux => build_unix_temp_script_command(
                CLAUDE_INSTALL_SH,
                "bash",
                Vec::new(),
                "Install Claude Code via official shell installer",
            ),
        },
        BuiltinDriver::Antigravity => match platform {
            TargetPlatform::Windows => build_powershell_script_command(
                &format!("irm {ANTIGRAVITY_INSTALL_PS1} | iex"),
                Vec::new(),
                "Install Google Antigravity via official PowerShell installer",
            ),
            TargetPlatform::MacOs | TargetPlatform::Linux => build_unix_temp_script_command(
                ANTIGRAVITY_INSTALL_SH,
                "bash",
                Vec::new(),
                "Install Google Antigravity via official shell installer",
            ),
        },
        BuiltinDriver::Codex => match platform {
            TargetPlatform::Windows => build_powershell_script_command(
                &format!("$env:CODEX_NON_INTERACTIVE = '1'; irm {CODEX_INSTALL_PS1} | iex"),
                vec![("CODEX_NON_INTERACTIVE".into(), "1".into())],
                "Install Codex via official PowerShell installer",
            ),
            TargetPlatform::MacOs | TargetPlatform::Linux => build_unix_temp_script_command(
                CODEX_INSTALL_SH,
                "sh",
                vec![("CODEX_NON_INTERACTIVE".into(), "1".into())],
                "Install Codex via official shell installer",
            ),
        },
        BuiltinDriver::OpenCode => match platform {
            TargetPlatform::Windows => build_powershell_script_command(
                &format!("irm {OPENCODE_INSTALL_PS1} | iex"),
                Vec::new(),
                "Install OpenCode via official PowerShell installer",
            ),
            TargetPlatform::MacOs | TargetPlatform::Linux => build_unix_temp_script_command(
                OPENCODE_INSTALL_SH,
                "bash",
                Vec::new(),
                "Install OpenCode via official shell installer",
            ),
        },
        BuiltinDriver::Pi => build_npm_global_install_command(
            "@earendil-works/pi-coding-agent",
            platform,
            None,
            "Install Pi via npm global",
        ),
    }
}

/// Builds a Codex standalone in-place upgrade command by re-running the official installer anchored
/// to `install_dir` (and optional `codex_home`), avoiding the silent-success bug in `codex update`.
pub fn build_codex_standalone_upgrade_command(
    install_dir: &str,
    codex_home: Option<&str>,
    platform: TargetPlatform,
) -> CommandSpec {
    let mut env = vec![
        ("CODEX_NON_INTERACTIVE".into(), "1".into()),
        ("CODEX_INSTALL_DIR".into(), install_dir.to_string()),
    ];
    if let Some(home) = codex_home {
        env.push(("CODEX_HOME".into(), home.to_string()));
    }
    match platform {
        TargetPlatform::Windows => {
            let quote = |value: &str| value.replace('\'', "''");
            let mut script = format!(
                "$env:CODEX_NON_INTERACTIVE = '1'; $env:CODEX_INSTALL_DIR = '{}'; ",
                quote(install_dir)
            );
            if let Some(home) = codex_home {
                script.push_str(&format!("$env:CODEX_HOME = '{}'; ", quote(home)));
            }
            script.push_str(&format!("irm {CODEX_INSTALL_PS1} | iex"));
            build_powershell_script_command(
                &script,
                env,
                "Upgrade Codex standalone installation via official installer",
            )
        }
        TargetPlatform::MacOs | TargetPlatform::Linux => build_unix_temp_script_command(
            CODEX_INSTALL_SH,
            "sh",
            env,
            "Upgrade Codex standalone installation via official installer",
        ),
    }
}

/// Builds an npm global install/upgrade command anchored to an explicit `npm` path when available.
pub fn build_npm_global_install_command(
    package: &str,
    platform: TargetPlatform,
    npm_executable: Option<&str>,
    display_summary: impl Into<String>,
) -> CommandSpec {
    let program = npm_executable
        .map(str::to_string)
        .unwrap_or_else(|| match platform {
            TargetPlatform::Windows => "npm.cmd".into(),
            TargetPlatform::MacOs | TargetPlatform::Linux => "npm".into(),
        });
    let prepend_path_dir = npm_executable.and_then(|exe| {
        let dir = parent_dir_str(exe);
        (!dir.is_empty()).then_some(dir)
    });
    CommandSpec {
        program,
        args: vec!["install".into(), "-g".into(), format!("{package}@latest")],
        env: Vec::new(),
        prepend_path_dir,
        display_summary: display_summary.into(),
        requires_node_npm: true,
    }
}

/// Builds a pnpm global upgrade command anchored to an explicit `pnpm` path when available.
pub fn build_pnpm_global_upgrade_command(
    package: &str,
    platform: TargetPlatform,
    pnpm_executable: Option<&str>,
) -> CommandSpec {
    let program = pnpm_executable
        .map(str::to_string)
        .unwrap_or_else(|| match platform {
            TargetPlatform::Windows => "pnpm.cmd".into(),
            TargetPlatform::MacOs | TargetPlatform::Linux => "pnpm".into(),
        });
    let prepend_path_dir = pnpm_executable.and_then(|exe| {
        let dir = parent_dir_str(exe);
        (!dir.is_empty()).then_some(dir)
    });
    CommandSpec {
        program,
        args: vec!["add".into(), "-g".into(), format!("{package}@latest")],
        env: Vec::new(),
        prepend_path_dir,
        display_summary: format!("Upgrade {package} via pnpm global"),
        requires_node_npm: true,
    }
}

/// Builds a bun global upgrade command anchored to an explicit `bun` path when available.
pub fn build_bun_global_upgrade_command(
    package: &str,
    platform: TargetPlatform,
    bun_executable: Option<&str>,
) -> CommandSpec {
    let program = bun_executable
        .map(str::to_string)
        .unwrap_or_else(|| match platform {
            TargetPlatform::Windows => "bun.exe".into(),
            TargetPlatform::MacOs | TargetPlatform::Linux => "bun".into(),
        });
    let prepend_path_dir = bun_executable.and_then(|exe| {
        let dir = parent_dir_str(exe);
        (!dir.is_empty()).then_some(dir)
    });
    CommandSpec {
        program,
        args: vec!["add".into(), "-g".into(), format!("{package}@latest")],
        env: Vec::new(),
        prepend_path_dir,
        display_summary: format!("Upgrade {package} via bun global"),
        requires_node_npm: false,
    }
}

/// Builds a macOS Homebrew formula or cask upgrade command anchored to `<prefix>/bin/brew`.
pub fn build_homebrew_upgrade_command(
    brew_executable: &str,
    token: &str,
    is_cask: bool,
) -> CommandSpec {
    let prepend_path_dir = {
        let dir = parent_dir_str(brew_executable);
        (!dir.is_empty()).then_some(dir)
    };
    let args = if is_cask {
        vec!["upgrade".into(), "--cask".into(), token.to_string()]
    } else {
        vec!["upgrade".into(), token.to_string()]
    };
    CommandSpec {
        program: brew_executable.to_string(),
        args,
        env: Vec::new(),
        prepend_path_dir,
        display_summary: if is_cask {
            format!("Upgrade {token} via Homebrew Cask")
        } else {
            format!("Upgrade {token} via Homebrew Formula")
        },
        requires_node_npm: false,
    }
}

/// Extracts the parent directory from a POSIX or Windows path string without filesystem calls.
pub(crate) fn parent_dir_str(path: &str) -> String {
    match path.rfind('\\').max(path.rfind('/')) {
        Some(idx) if idx > 0 => path[..idx].to_string(),
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Decodes a UTF-16LE Base64 string back to UTF-8 for verifying PowerShell `-EncodedCommand`.
    fn decode_utf16le_base64(encoded: &str) -> String {
        let table = |c: u8| -> u8 {
            match c {
                b'A'..=b'Z' => c - b'A',
                b'a'..=b'z' => c - b'a' + 26,
                b'0'..=b'9' => c - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                _ => 0,
            }
        };
        let bytes_in = encoded.as_bytes();
        let mut raw = Vec::new();
        for chunk in bytes_in.chunks(4) {
            let v0 = table(chunk[0]) as u32;
            let v1 = table(chunk[1]) as u32;
            let v2 = table(chunk[2]) as u32;
            let v3 = table(chunk[3]) as u32;
            let n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
            raw.push(((n >> 16) & 0xff) as u8);
            if chunk[2] != b'=' {
                raw.push(((n >> 8) & 0xff) as u8);
            }
            if chunk[3] != b'=' {
                raw.push((n & 0xff) as u8);
            }
        }
        let units: Vec<u16> = raw
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_le_bytes(*pair))
            .collect();
        String::from_utf16(&units).unwrap()
    }

    /// Verifies Unix official install commands download to a temp file (never `curl | sh`) for all 5 built-ins.
    #[test]
    fn builds_unix_official_install_channels_for_all_five_builtins() {
        for platform in [TargetPlatform::MacOs, TargetPlatform::Linux] {
            let claude = build_install_command(BuiltinDriver::Claude, platform);
            assert_eq!(claude.program, "bash");
            assert!(claude.args[1].contains("mktemp"));
            assert!(claude.args[1].contains("https://claude.ai/install.sh"));
            assert!(claude.args[1].contains("rm -f"));
            assert!(!claude.args[1].contains("| bash"));
            assert!(!claude.args[1].contains("| sh"));

            let agy = build_install_command(BuiltinDriver::Antigravity, platform);
            assert!(agy.args[1].contains("https://antigravity.google/cli/install.sh"));
            assert!(agy.args[1].contains("mktemp"));

            let codex = build_install_command(BuiltinDriver::Codex, platform);
            assert!(codex.args[1].contains("https://chatgpt.com/codex/install.sh"));
            assert!(
                codex
                    .env
                    .contains(&("CODEX_NON_INTERACTIVE".into(), "1".into()))
            );

            let opencode = build_install_command(BuiltinDriver::OpenCode, platform);
            assert!(opencode.args[1].contains("https://opencode.ai/install"));
            assert!(opencode.args[1].contains("mktemp"));

            let pi = build_install_command(BuiltinDriver::Pi, platform);
            assert_eq!(pi.program, "npm");
            assert_eq!(
                pi.args,
                vec!["install", "-g", "@earendil-works/pi-coding-agent@latest"]
            );
            assert!(pi.requires_node_npm);
        }
    }

    /// Verifies Windows official install commands use PowerShell `-EncodedCommand` and `npm.cmd` for Pi.
    #[test]
    fn builds_windows_official_install_channels_for_all_five_builtins() {
        let cases = [
            (
                BuiltinDriver::Claude,
                "irm https://claude.ai/install.ps1 | iex",
            ),
            (
                BuiltinDriver::Antigravity,
                "irm https://antigravity.google/cli/install.ps1 | iex",
            ),
            (
                BuiltinDriver::Codex,
                "$env:CODEX_NON_INTERACTIVE = '1'; irm https://chatgpt.com/codex/install.ps1 | iex",
            ),
            (
                BuiltinDriver::OpenCode,
                "irm https://opencode.ai/install.ps1 | iex",
            ),
        ];

        for (driver, expected_ps1) in cases {
            let cmd = build_install_command(driver, TargetPlatform::Windows);
            assert_eq!(cmd.program, "powershell.exe");
            assert_eq!(cmd.args[0], "-NoProfile");
            assert_eq!(cmd.args[1], "-NonInteractive");
            assert_eq!(cmd.args[2], "-ExecutionPolicy");
            assert_eq!(cmd.args[3], "Bypass");
            assert_eq!(cmd.args[4], "-EncodedCommand");
            assert_eq!(decode_utf16le_base64(&cmd.args[5]), expected_ps1);
        }

        let pi = build_install_command(BuiltinDriver::Pi, TargetPlatform::Windows);
        assert_eq!(pi.program, "npm.cmd");
        assert_eq!(
            pi.args,
            vec!["install", "-g", "@earendil-works/pi-coding-agent@latest"]
        );
        assert!(pi.requires_node_npm);
    }

    /// Verifies Codex standalone upgrade anchors `CODEX_INSTALL_DIR`, `CODEX_HOME`, and `CODEX_NON_INTERACTIVE=1`.
    #[test]
    fn builds_codex_standalone_upgrade_anchored_on_both_platforms() {
        let unix = build_codex_standalone_upgrade_command(
            "/home/dev/.local/bin",
            Some("/home/dev/.codex"),
            TargetPlatform::Linux,
        );
        assert_eq!(unix.program, "bash");
        assert!(unix.args[1].contains("https://chatgpt.com/codex/install.sh"));
        assert!(
            unix.env
                .contains(&("CODEX_NON_INTERACTIVE".into(), "1".into()))
        );
        assert!(
            unix.env
                .contains(&("CODEX_INSTALL_DIR".into(), "/home/dev/.local/bin".into()))
        );
        assert!(
            unix.env
                .contains(&("CODEX_HOME".into(), "/home/dev/.codex".into()))
        );

        let win = build_codex_standalone_upgrade_command(
            r"C:\Users\dev's\Programs\OpenAI\Codex\bin",
            Some(r"C:\Users\dev's\.codex"),
            TargetPlatform::Windows,
        );
        assert_eq!(win.program, "powershell.exe");
        let decoded = decode_utf16le_base64(&win.args[5]);
        assert!(decoded.contains("$env:CODEX_NON_INTERACTIVE = '1'"));
        assert!(
            decoded
                .contains(r"$env:CODEX_INSTALL_DIR = 'C:\Users\dev''s\Programs\OpenAI\Codex\bin'")
        );
        assert!(decoded.contains(r"$env:CODEX_HOME = 'C:\Users\dev''s\.codex'"));
    }
}
