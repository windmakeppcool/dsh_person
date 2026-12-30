//! workbench profile 引导：定位 dsh CLI / Node、白名单环境变量、首次初始化并安装自有 bundle。
//!
//! 应用内不自建 Cordis 启动树，只按 P0-2 实测的 CLI 序列驱动上游 `dsh`：
//!   1. `dsh --profile workbench --from-default-profile web --help`  （新建 profile 后退出）
//!   2. `dsh plugin --profile workbench add <workbench-bundle 目录>`（写入 profile 依赖与 bundles）
//! 失败时返回带日志尾部的明确错误，由 splash 展示，不静默降级。

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use crate::host::{redact_token, ReadyError};

pub const PROFILE_NAME: &str = "workbench";
pub const BUNDLE_PACKAGE: &str = "@dsh-person/workbench-bundle";

#[derive(Debug, Clone)]
pub struct DshRuntime {
    pub node: PathBuf,
    pub dsh_bin: PathBuf,
    pub cwd: PathBuf,
    pub home: PathBuf,
}

/// 开发期工作区根（编译期路径）。发布形态由 Stage 4 改为资源目录。
pub fn workspace_root() -> Result<PathBuf, String> {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let root = manifest_dir
        .join("..")
        .join("..")
        .join("..")
        .canonicalize()
        .map_err(|error| format!("无法定位工作区根目录：{error}"))?;
    Ok(root)
}

/// 解析 DSH_HOME：非空 `DSH_HOME` 优先，否则 `~/.dsh`（与上游 dsh-home-paths 一致）。
pub fn resolve_dsh_home() -> PathBuf {
    if let Ok(value) = std::env::var("DSH_HOME") {
        if !value.trim().is_empty() {
            return PathBuf::from(value.trim());
        }
    }
    home_dir().join(".dsh")
}

fn home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            if !profile.trim().is_empty() {
                return PathBuf::from(profile);
            }
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home);
        }
    }
    PathBuf::from(".")
}

/// 解析 Node 与 dsh CLI：开发期使用仓库 `node_modules/@deepseek-ai/dsh`；
/// Node 默认系统 `node`，可用 `DSH_PERSON_NODE` 指向 sidecar（Stage 4）。
pub fn resolve_runtime() -> Result<DshRuntime, String> {
    let cwd = workspace_root()?;
    let dsh_bin = cwd
        .join("node_modules")
        .join("@deepseek-ai")
        .join("dsh")
        .join("lib")
        .join("bin.js");
    if !dsh_bin.exists() {
        return Err(format!(
            "找不到 dsh CLI 入口：{}\n请先在仓库根执行 pnpm install。",
            dsh_bin.display()
        ));
    }
    let node = std::env::var("DSH_PERSON_NODE")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(if cfg!(windows) { "node.exe" } else { "node" }));
    let home = resolve_dsh_home();
    Ok(DshRuntime {
        node,
        dsh_bin,
        cwd,
        home,
    })
}

/// 子进程环境变量白名单：不透传桌面进程的无关/敏感变量。
pub fn whitelisted_env(home: &Path, node: Option<&Path>) -> Vec<(String, String)> {
    #[cfg(windows)]
    const ALLOWED: &[&str] = &[
        "SYSTEMROOT",
        "WINDIR",
        "PATH",
        "PATHEXT",
        "COMSPEC",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "HOMEDRIVE",
        "HOMEPATH",
        "SYSTEMDRIVE",
        "PROGRAMDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "COMMONPROGRAMFILES",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "OS",
    ];
    #[cfg(not(windows))]
    const ALLOWED: &[&str] = &["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "SHELL"];

    let mut env: Vec<(String, String)> = Vec::new();
    for (key, value) in std::env::vars() {
        let key_upper = key.to_ascii_uppercase();
        if ALLOWED.iter().any(|allowed| *allowed == key_upper) {
            env.push((key, value));
        }
    }
    // 若指定了 sidecar Node 的绝对路径，把它所在目录前置到 PATH，保证 dsh 子进程能找到 node。
    if let Some(node_path) = node {
        if let Some(parent) = node_path.parent() {
            if !parent.as_os_str().is_empty() && parent.is_absolute() {
                let existing = env
                    .iter()
                    .find(|(key, _)| key.eq_ignore_ascii_case("PATH"))
                    .map(|(_, value)| value.clone())
                    .unwrap_or_default();
                let joined = if existing.is_empty() {
                    parent.display().to_string()
                } else {
                    format!("{};{}", parent.display(), existing)
                };
                env.retain(|(key, _)| !key.eq_ignore_ascii_case("PATH"));
                env.push(("PATH".to_string(), joined));
            }
        }
    }
    env.retain(|(key, _)| !key.eq_ignore_ascii_case("DSH_HOME"));
    env.push(("DSH_HOME".to_string(), home.display().to_string()));
    env
}

/// 构造 Host 进程配置（HostArgs 在 host.rs 中固定）。
pub fn host_config(runtime: &DshRuntime) -> crate::host::HostConfig {
    let node = if runtime.node.is_absolute() {
        runtime.node.clone()
    } else {
        runtime.node.clone()
    };
    crate::host::HostConfig {
        node: node.clone(),
        dsh_bin: runtime.dsh_bin.clone(),
        cwd: runtime.cwd.clone(),
        env: whitelisted_env(
            &runtime.home,
            if runtime.node.is_absolute() {
                Some(runtime.node.as_path())
            } else {
                None
            },
        ),
    }
}

fn run_cli(runtime: &DshRuntime, args: &[&str], timeout: Duration) -> Result<String, String> {
    let env = whitelisted_env(
        &runtime.home,
        if runtime.node.is_absolute() {
            Some(runtime.node.as_path())
        } else {
            None
        },
    );
    let mut command = Command::new(&runtime.node);
    command
        .arg(&runtime.dsh_bin)
        .args(args)
        .current_dir(&runtime.cwd)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in &env {
        command.env(key, value);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法执行 dsh CLI（{}）：{error}", runtime.node.display()))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (tx, rx) = mpsc::channel::<String>();
    let spawn_collect = |reader: Option<Box<dyn Read + Send>>, tx: mpsc::Sender<String>| {
        thread::spawn(move || {
            if let Some(mut reader) = reader {
                let mut buffer = Vec::new();
                let _ = reader.read_to_end(&mut buffer);
                let text = String::from_utf8_lossy(&buffer).to_string();
                let _ = tx.send(text);
            }
        });
    };
    spawn_collect(stdout.map(|value| Box::new(value) as Box<dyn Read + Send>), tx.clone());
    spawn_collect(stderr.map(|value| Box::new(value) as Box<dyn Read + Send>), tx.clone());
    drop(tx);

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("dsh CLI 超时（{} 秒）：{}", timeout.as_secs(), redact_token(&args.join(" "))));
                }
                thread::sleep(Duration::from_millis(100));
            }
            Err(error) => {
                let _ = child.kill();
                return Err(format!("等待 dsh CLI 失败：{error}"));
            }
        }
    };
    let mut output = String::new();
    while let Ok(text) = rx.recv_timeout(Duration::from_millis(200)) {
        output.push_str(&text);
    }
    let output = redact_token(&output);
    if !status.success() {
        let tail: Vec<&str> = output.lines().rev().take(50).collect();
        let tail: Vec<&str> = tail.into_iter().rev().collect();
        return Err(format!(
            "dsh CLI 执行失败（{status}）：{}\n{}",
            redact_token(&args.join(" ")),
            tail.join("\n")
        ));
    }
    Ok(output)
}

fn profile_bundles(profile_dir: &Path) -> Vec<String> {
    let manifest = profile_dir.join("package.json");
    let Ok(text) = std::fs::read_to_string(manifest) else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
        return Vec::new();
    };
    value
        .get("dsh")
        .and_then(|dsh| dsh.get("profile"))
        .and_then(|profile| profile.get("bundles"))
        .and_then(|bundles| bundles.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(|text| text.to_string()))
                .collect()
        })
        .unwrap_or_default()
}

/// 确保 `$DSH_HOME/profiles/workbench` 存在并装入自有 bundle（若工作区中已存在该包）。
pub fn ensure_profile(runtime: &DshRuntime, bundle_dir: &Path) -> Result<(), String> {
    let profile_dir = runtime.home.join("profiles").join(PROFILE_NAME);
    let manifest = profile_dir.join("package.json");
    if !manifest.exists() {
        let fix = "dsh --profile workbench --from-default-profile web --help";
        run_cli(
            runtime,
            &["--profile", PROFILE_NAME, "--from-default-profile", "web", "--help"],
            Duration::from_secs(180),
        )
        .map_err(|error| {
            format!(
                "初始化 workbench profile 失败（网络/权限/引擎不匹配？）\n{error}\n可手动运行：{fix}"
            )
        })?;
        if !manifest.exists() {
            return Err(format!(
                "初始化 workbench profile 后仍未生成 {}。\n可手动运行：{fix}",
                manifest.display()
            ));
        }
    }
    if bundle_dir.join("package.json").exists() {
        if !profile_bundles(&profile_dir).iter().any(|name| name == BUNDLE_PACKAGE) {
            let bundle_arg = bundle_dir.display().to_string();
            let fix = format!("dsh plugin --profile workbench add \"{bundle_arg}\"");
            run_cli(
                runtime,
                &["plugin", "--profile", PROFILE_NAME, "add", &bundle_arg],
                Duration::from_secs(600),
            )
            .map_err(|error| {
                format!(
                    "安装自有 bundle（{}）失败（网络/权限/引擎不匹配？）\n{error}\n可手动运行：{fix}",
                    BUNDLE_PACKAGE
                )
            })?;
            if !profile_bundles(&profile_dir).iter().any(|name| name == BUNDLE_PACKAGE) {
                return Err(format!(
                    "安装后 {} 仍不在 {} 的 dsh.profile.bundles 中。\n可手动运行：{fix}",
                    BUNDLE_PACKAGE,
                    manifest.display()
                ));
            }
        }
    }
    Ok(())
}

/// 首次引导总入口：解析运行时、确保 profile、构造 Host 配置。
pub fn prepare_host() -> Result<(DshRuntime, crate::host::HostConfig, String), String> {
    let runtime = resolve_runtime()?;
    let bundle_dir = runtime.cwd.join("packages").join("workbench-bundle");
    ensure_profile(&runtime, &bundle_dir)?;
    let config = host_config(&runtime);
    let hint = format!(
        "DSH_HOME={}；如需手动修复：dsh --profile workbench --from-default-profile web --help && dsh plugin --profile workbench add \"{}\"",
        runtime.home.display(),
        bundle_dir.display()
    );
    Ok((runtime, config, hint))
}

/// 把等待就绪失败的错误整理为 splash 可见文本（附最后 50 行日志，已打码）。
pub fn ready_failure(error: &ReadyError, logs_tail: &str) -> String {
    let mut message = match error {
        ReadyError::Timeout(_) => format!(
            "Host 启动超时（{} 秒内未就绪）。",
            crate::host::READY_TIMEOUT.as_secs()
        ),
        ReadyError::Exited(reason) => format!("Host 提前退出：{reason}"),
    };
    if !logs_tail.trim().is_empty() {
        message.push_str("\n\nHost 日志（最后 50 行，token 已打码）：\n");
        message.push_str(logs_tail);
    }
    message
}
