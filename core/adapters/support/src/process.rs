use std::{
    env,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use serde::{Serialize, de::DeserializeOwned};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::timeout,
};

pub fn resolve_executable(
    name: &str,
    configured: Option<&Path>,
    entry_point: impl Fn(&Path) -> Option<PathBuf>,
) -> Result<PathBuf, String> {
    if let Some(path) = configured.filter(|path| !path.as_os_str().is_empty()) {
        return entry_point(path)
            .ok_or_else(|| format!("找不到可执行的 {}：{}", name, path.display()));
    }

    let path = env::var_os("PATH").unwrap_or_default();
    let names = if cfg!(windows) {
        vec![format!("{name}.exe"), format!("{name}.cmd")]
    } else {
        vec![name.into()]
    };
    env::split_paths(&path)
        .filter(|directory| directory.is_absolute())
        .flat_map(|directory| names.iter().map(move |name| directory.join(name)))
        .find_map(|candidate| entry_point(&candidate))
        .ok_or_else(|| format!("在 PATH 中找不到 {name}"))
}

pub fn native_entry(path: &Path) -> Option<PathBuf> {
    let metadata = path.metadata().ok()?;
    if !metadata.is_file() {
        return None;
    }
    #[cfg(windows)]
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    std::path::absolute(path).ok()
}

pub fn is_node_script(path: &Path) -> bool {
    path.extension().is_some_and(|extension| {
        ["js", "mjs", "cjs"]
            .iter()
            .any(|kind| extension.eq_ignore_ascii_case(kind))
    })
}

pub fn node_script_entry(path: &Path) -> Option<PathBuf> {
    if is_node_script(path) && path.is_file() {
        return std::path::absolute(path).ok();
    }
    None
}

pub fn npm_entry(path: &Path, scripts: &[&str]) -> Option<PathBuf> {
    native_entry(path)
        .or_else(|| node_script_entry(path))
        .or_else(|| {
            let is_shim = cfg!(windows)
                && path.extension().is_some_and(|extension| {
                    extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("ps1")
                });
            if !is_shim || !path.is_file() {
                return None;
            }
            let directory = path.parent()?.join("node_modules");
            scripts.iter().find_map(|entry| {
                let candidate = directory.join(entry);
                native_entry(&candidate).or_else(|| node_script_entry(&candidate))
            })
        })
}

pub fn cli_command(path: &Path) -> Result<Command, String> {
    if !is_node_script(path) {
        return Ok(command(path));
    }
    let node = resolve_executable("node", None, native_entry)?;
    let mut command = command(&node);
    command.arg(path);
    Ok(command)
}

pub fn command(path: &Path) -> Command {
    let mut command = Command::new(path);
    command.kill_on_drop(true).env("MISE_OFFLINE", "1");
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    command
}

pub async fn read_version(mut command: Command, name: &str) -> Result<String, String> {
    command.arg("--version").stdin(Stdio::null());
    let output = timeout(Duration::from_secs(6), command.output())
        .await
        .map_err(|_| format!("{name} 版本探测超时"))?
        .map_err(|error| format!("无法启动 {name}：{error}"))?;
    if !output.status.success() {
        return Err(format!("{name} 版本探测失败（{}）", output.status));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    stdout
        .lines()
        .find(|line| !line.trim().is_empty())
        .map(|line| line.trim().into())
        .ok_or_else(|| format!("{name} 未返回版本"))
}

pub struct JsonProcess {
    child: Child,
    stdin: ChildStdin,
    stdout: Lines<BufReader<ChildStdout>>,
}

// Spawns the line-protocol subprocess and splits out its pipes; the caller does its own framing (NDJSON for JsonProcess, line transport for ACP).
pub fn spawn_piped(mut command: Command) -> Result<(Child, ChildStdin, ChildStdout), String> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("无法启动 Provider 进程：{error}"))?;
    let stdin = child.stdin.take().ok_or("Provider 缺少 stdin")?;
    let stdout = child.stdout.take().ok_or("Provider 缺少 stdout")?;
    Ok((child, stdin, stdout))
}

impl JsonProcess {
    pub fn spawn(command: Command) -> Result<Self, String> {
        let (child, stdin, stdout) = spawn_piped(command)?;
        Ok(Self {
            child,
            stdin,
            stdout: BufReader::new(stdout).lines(),
        })
    }

    pub async fn send<T: Serialize>(&mut self, message: &T) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(message).map_err(|error| error.to_string())?;
        bytes.push(b'\n');
        timeout(Duration::from_secs(5), self.stdin.write_all(&bytes))
            .await
            .map_err(|_| "Provider 进程读取命令超时".to_string())?
            .map_err(|error| format!("无法写入 Provider 进程：{error}"))
    }

    pub async fn receive<T: DeserializeOwned>(&mut self) -> Result<Option<T>, String> {
        self.stdout
            .next_line()
            .await
            .map_err(|error| format!("无法读取 Provider 进程：{error}"))?
            .map(|line| {
                serde_json::from_str(&line)
                    .map_err(|error| format!("Provider 事件格式错误：{error}"))
            })
            .transpose()
    }

    pub async fn close(self) {
        let Self {
            mut child, stdin, ..
        } = self;
        drop(stdin);
        if timeout(Duration::from_secs(4), child.wait()).await.is_err() {
            let _ = child.kill().await;
        }
    }
}
