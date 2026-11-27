//! Default terminal shell 3-tier resolution, validation, and clean PTY environment construction.
//! Precedence: `DOOT_TERMINAL_SHELL` env > desktop settings `terminalShell` > platform auto-detection
//! (Windows: `pwsh` -> `powershell.exe` -> `cmd.exe`; Unix: `$SHELL` -> `/bin/zsh` -> `/bin/bash`).

use std::{
    env,
    path::{Path, PathBuf},
};

use super::model::{
    MAX_TERMINAL_SHELL_CHARS, TERMINAL_SHELL_ENV_VAR, TerminalShellInfo, TerminalShellSource,
};

/// Returns whether a stored `terminalShell` setting value satisfies all persistence invariants:
/// trimmed non-empty, <= 1,024 chars, and containing no NUL, CR, or LF characters.
pub fn is_valid_terminal_shell(value: &str) -> bool {
    !value.is_empty()
        && value == value.trim()
        && value.chars().count() <= MAX_TERMINAL_SHELL_CHARS
        && !value.contains(['\0', '\r', '\n'])
}

/// Trims outer whitespace and at most one matching pair of outer single or double quotes.
pub fn strip_outer_quotes(raw: &str) -> &str {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
        .or_else(|| {
            trimmed
                .strip_prefix('\'')
                .and_then(|rest| rest.strip_suffix('\''))
        })
        .unwrap_or(trimmed)
        .trim()
}

/// Normalizes an optional user-supplied terminal shell string (trimming outer whitespace and one
/// matching pair of outer quotes) while strictly rejecting NUL/CR/LF or strings exceeding 1,024 chars.
/// Empty or whitespace-only input normalizes to `Ok(None)` (meaning restore platform auto-detection).
pub fn normalize_terminal_shell_input(raw: Option<&str>) -> Result<Option<String>, &'static str> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.contains(['\0', '\r', '\n']) {
        return Err("终端 Shell 路径不能包含空字符或换行符");
    }
    let unquoted = strip_outer_quotes(raw);
    if unquoted.is_empty() {
        return Ok(None);
    }
    if unquoted.chars().count() > MAX_TERMINAL_SHELL_CHARS {
        return Err("终端 Shell 路径长度不能超过 1024 个字符");
    }
    Ok(Some(unquoted.to_string()))
}

/// Resolves the effective terminal shell using the live process environment, optional `settings.json`
/// `terminalShell` value, and platform auto-detection.
pub fn resolve_terminal_shell(configured_shell: Option<&str>) -> TerminalShellInfo {
    resolve_terminal_shell_with(
        configured_shell,
        |key| env::var(key).ok(),
        |candidate| locate_executable_on_host(candidate).is_some(),
        cfg!(windows),
    )
}

/// Deterministic shell resolution core used by both production resolution and cross-platform unit tests.
pub fn resolve_terminal_shell_with<FEnv, FExists>(
    configured_shell: Option<&str>,
    get_env: FEnv,
    executable_exists: FExists,
    is_windows: bool,
) -> TerminalShellInfo
where
    FEnv: Fn(&str) -> Option<String>,
    FExists: Fn(&str) -> bool,
{
    let env_override = get_env(TERMINAL_SHELL_ENV_VAR)
        .as_deref()
        .and_then(|raw| normalize_terminal_shell_input(Some(raw)).ok().flatten());
    let configured =
        configured_shell.and_then(|raw| normalize_terminal_shell_input(Some(raw)).ok().flatten());
    let auto_detected = auto_detect_shell(&get_env, &executable_exists, is_windows);

    let (effective_shell, source) = if let Some(override_shell) = &env_override {
        (override_shell.clone(), TerminalShellSource::EnvOverride)
    } else if let Some(setting_shell) = &configured {
        (setting_shell.clone(), TerminalShellSource::Settings)
    } else {
        (auto_detected.clone(), TerminalShellSource::AutoDetected)
    };

    TerminalShellInfo {
        effective_shell,
        source,
        env_override,
        configured_shell: configured,
        auto_detected_shell: auto_detected,
    }
}

/// Resolves the platform default shell following ADR 0008 precedence.
fn auto_detect_shell<FEnv, FExists>(
    get_env: &FEnv,
    executable_exists: &FExists,
    is_windows: bool,
) -> String
where
    FEnv: Fn(&str) -> Option<String>,
    FExists: Fn(&str) -> bool,
{
    if is_windows {
        for candidate in ["pwsh", "powershell.exe", "cmd.exe"] {
            if executable_exists(candidate) {
                return candidate.to_string();
            }
        }
        return "cmd.exe".to_string();
    }

    if let Some(env_shell) = get_env("SHELL")
        .as_deref()
        .and_then(|raw| normalize_terminal_shell_input(Some(raw)).ok().flatten())
        && executable_exists(&env_shell)
    {
        return env_shell;
    }
    for candidate in ["/bin/zsh", "/bin/bash", "/bin/sh"] {
        if executable_exists(candidate) {
            return candidate.to_string();
        }
    }
    "/bin/sh".to_string()
}

/// Resolves an executable command or path on the local host (`PATH` / `PATHEXT` on Windows, direct path or `PATH` on Unix).
pub(crate) fn locate_executable_on_host(candidate: &str) -> Option<PathBuf> {
    let candidate_path = Path::new(candidate);
    if candidate_path.is_absolute()
        || candidate.contains(std::path::MAIN_SEPARATOR)
        || candidate.contains('/')
    {
        return candidate_path
            .is_file()
            .then(|| candidate_path.to_path_buf());
    }

    let path_var = env::var_os("PATH")?;
    #[cfg(windows)]
    let extensions: Vec<String> = env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string())
        .split(';')
        .filter(|ext| !ext.trim().is_empty())
        .map(|ext| ext.trim().to_string())
        .collect();

    for dir in env::split_paths(&path_var) {
        let direct = dir.join(candidate);
        if direct.is_file() {
            return Some(direct);
        }
        #[cfg(windows)]
        {
            if candidate_path.extension().is_none() {
                for ext in &extensions {
                    let with_ext = dir.join(format!("{candidate}{ext}"));
                    if with_ext.is_file() {
                        return Some(with_ext);
                    }
                }
            }
        }
    }
    None
}

/// Applies clean interactive terminal environment defaults to a `portable-pty` command while
/// preserving the user's inherited `PATH` and host environment variables.
pub(crate) fn apply_clean_terminal_env(cmd: &mut portable_pty::CommandBuilder) {
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");

    #[cfg(unix)]
    {
        let lang_missing = env::var("LANG")
            .map(|value| value.trim().is_empty())
            .unwrap_or(true);
        if lang_missing {
            cmd.env("LANG", "en_US.UTF-8");
        }
        let lc_ctype_missing = env::var("LC_CTYPE")
            .map(|value| value.trim().is_empty())
            .unwrap_or(true);
        if lc_ctype_missing {
            cmd.env("LC_CTYPE", "UTF-8");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verifies 3-tier precedence: `DOOT_TERMINAL_SHELL` > `terminalShell` > platform auto-detection.
    #[test]
    fn resolves_three_tier_shell_precedence_deterministically() {
        // 1. Env override beats settings and auto-detect.
        let env_wins = resolve_terminal_shell_with(
            Some("/custom/bash"),
            |key| (key == TERMINAL_SHELL_ENV_VAR).then(|| "/env/zsh".into()),
            |_| true,
            false,
        );
        assert_eq!(env_wins.effective_shell, "/env/zsh");
        assert_eq!(env_wins.source, TerminalShellSource::EnvOverride);
        assert_eq!(env_wins.env_override.as_deref(), Some("/env/zsh"));
        assert_eq!(env_wins.configured_shell.as_deref(), Some("/custom/bash"));

        // 2. Settings beats auto-detect when env override is absent or blank.
        let settings_wins = resolve_terminal_shell_with(
            Some(r"C:\Program Files\Git\bin\bash.exe"),
            |key| (key == TERMINAL_SHELL_ENV_VAR).then(|| "   ".into()),
            |candidate| candidate == "pwsh",
            true,
        );
        assert_eq!(
            settings_wins.effective_shell,
            r"C:\Program Files\Git\bin\bash.exe"
        );
        assert_eq!(settings_wins.source, TerminalShellSource::Settings);
        assert_eq!(settings_wins.env_override, None);
        assert_eq!(settings_wins.auto_detected_shell, "pwsh");

        // 3. Windows auto-detect order: pwsh -> powershell.exe -> cmd.exe.
        let win_ps = resolve_terminal_shell_with(
            None,
            |_| None,
            |candidate| candidate == "powershell.exe" || candidate == "cmd.exe",
            true,
        );
        assert_eq!(win_ps.effective_shell, "powershell.exe");
        assert_eq!(win_ps.source, TerminalShellSource::AutoDetected);

        let win_cmd = resolve_terminal_shell_with(None, |_| None, |_| false, true);
        assert_eq!(win_cmd.effective_shell, "cmd.exe");

        // 4. Unix auto-detect order: $SHELL -> /bin/zsh -> /bin/bash.
        let unix_shell = resolve_terminal_shell_with(
            None,
            |key| (key == "SHELL").then(|| "/opt/homebrew/bin/fish".into()),
            |candidate| candidate == "/opt/homebrew/bin/fish",
            false,
        );
        assert_eq!(unix_shell.effective_shell, "/opt/homebrew/bin/fish");

        let unix_zsh = resolve_terminal_shell_with(
            None,
            |key| (key == "SHELL").then(|| "/missing/shell".into()),
            |candidate| candidate == "/bin/zsh" || candidate == "/bin/bash",
            false,
        );
        assert_eq!(unix_zsh.effective_shell, "/bin/zsh");

        let unix_bash = resolve_terminal_shell_with(
            None,
            |_| None,
            |candidate| candidate == "/bin/bash",
            false,
        );
        assert_eq!(unix_bash.effective_shell, "/bin/bash");
    }

    /// Verifies terminal shell validation enforces length <= 1,024 and rejects NUL/CR/LF.
    #[test]
    fn validates_and_normalizes_terminal_shell_inputs() {
        assert_eq!(
            normalize_terminal_shell_input(Some(r#"  "C:\Tools\pwsh.exe"  "#)),
            Ok(Some(r"C:\Tools\pwsh.exe".into()))
        );
        assert_eq!(normalize_terminal_shell_input(Some("   ")), Ok(None));
        assert_eq!(normalize_terminal_shell_input(None), Ok(None));

        let exact = "a".repeat(MAX_TERMINAL_SHELL_CHARS);
        assert!(is_valid_terminal_shell(&exact));
        assert_eq!(
            normalize_terminal_shell_input(Some(&exact)),
            Ok(Some(exact))
        );

        let over = "a".repeat(MAX_TERMINAL_SHELL_CHARS + 1);
        assert!(!is_valid_terminal_shell(&over));
        assert!(normalize_terminal_shell_input(Some(&over)).is_err());

        for bad in ["pwsh\0exe", "pwsh\n", "pwsh\r\n", "  \n  "] {
            assert!(!is_valid_terminal_shell(bad));
            assert!(normalize_terminal_shell_input(Some(bad)).is_err());
        }
        assert!(!is_valid_terminal_shell(""));
        assert!(!is_valid_terminal_shell(" pwsh "));
    }
}
