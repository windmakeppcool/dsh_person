//! 个人工作台桌面壳：splash 窗口 + Host 子进程启动/停止 + 主窗口跳转。
//! 业务全部在 dsh Host（profile = workbench）；主窗口加载 loopback，不授予任何 Tauri 权限。

mod host;
mod profile;

use std::io::Write;
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use host::{HostState, READY_TIMEOUT, LOG_TAIL};
use tauri::{AppHandle, Manager, RunEvent, State, WebviewUrl, WebviewWindowBuilder};

/// 追加一行桌面壳诊断日志（不回写 token；Host 日志行本身已打码）。
/// 位置：`%LOCALAPPDATA%\\com.dsh-person.workbench\\desktop.log`，可用 `DSH_PERSON_LOG` 覆盖。
pub fn app_log(message: &str) {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(value) = std::env::var("DSH_PERSON_LOG") {
        if !value.trim().is_empty() {
            candidates.push(PathBuf::from(value.trim()));
        }
    }
    #[cfg(windows)]
    {
        if let Ok(base) = std::env::var("LOCALAPPDATA") {
            candidates.push(PathBuf::from(base).join("com.dsh-person.workbench").join("desktop.log"));
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(base) = std::env::var("XDG_STATE_HOME") {
            candidates.push(PathBuf::from(base).join("com.dsh-person.workbench").join("desktop.log"));
        }
    }
    candidates.push(std::env::temp_dir().join("com.dsh-person.workbench").join("desktop.log"));
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0);
    let line = format!("[{secs}] {}\n", host::redact_token(message));
    for path in candidates {
        if let Some(parent) = path.parent() {
            if std::fs::create_dir_all(parent).is_err() {
                continue;
            }
        }
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = file.write_all(line.as_bytes());
            break;
        }
    }
}

/// 仅 splash 可调用（由 capabilities/splash.json 授予）：启动 Host、等待就绪并打开主窗口。
#[tauri::command]
async fn host_start(app: AppHandle) -> Result<(), String> {
    if app.get_webview_window("main").is_some() {
        return Ok(());
    }
    let worker_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || start_blocking(worker_app))
        .await
        .map_err(|error| format!("启动任务失败：{error}"))?
}

fn start_blocking(app: AppHandle) -> Result<(), String> {
    let state = app.state::<HostState>();
    let _guard = state
        .start_lock
        .lock()
        .map_err(|_| "启动锁异常，请重启应用".to_string())?;
    if app.get_webview_window("main").is_some() {
        return Ok(());
    }
    // 清理上一次失败/遗留的 Host，保证单实例单 Host。
    state.stop();

    app_log("host_start: preparing profile");
    let (_runtime, config, _hint) = match profile::prepare_host() {
        Ok(value) => value,
        Err(error) => {
            app_log(&format!("host_start: profile preparation failed: {error}"));
            return Err(error);
        }
    };
    app_log(&format!(
        "host_start: spawning host (node={}, cli={})",
        config.node.display(),
        config.dsh_bin.display()
    ));
    let (mut running, events) = match host::spawn_host(&config) {
        Ok(value) => value,
        Err(error) => {
            app_log(&format!("host_start: spawn failed: {error}"));
            return Err(error);
        }
    };
    let logs = running.logs.clone();
    let mut poll_exit = || running.poll_exit();
    match host::wait_for_ready(&events, READY_TIMEOUT, &mut poll_exit) {
        Ok(url) => {
            app_log("host_start: host ready");
            state.replace(running);
            // 窗口创建调度到主线程并等待结果，失败则清理 Host。
            let (tx, rx) = mpsc::channel::<Result<(), String>>();
            let window_app = app.clone();
            app.run_on_main_thread(move || {
                let result = open_main_window(&window_app, &url);
                let _ = tx.send(result);
            })
            .map_err(|error| format!("调度主窗口创建失败：{error}"))?;
            let result = rx
                .recv_timeout(Duration::from_secs(30))
                .map_err(|_| "等待主窗口创建超时".to_string())?;
            if let Err(error) = result {
                app_log(&format!("host_start: main window failed: {error}"));
                state.stop();
                return Err(error);
            }
            app_log("host_start: main window opened");
            Ok(())
        }
        Err(error) => {
            let tail = host::tail_of(&logs, LOG_TAIL);
            app_log(&format!("host_start: host not ready: {error}\n{tail}"));
            // 离开作用域时 RunningHost::Drop 会终止子进程。
            drop(running);
            Err(profile::ready_failure(&error, &tail))
        }
    }
}

/// 应用自有 WebView2 数据目录。默认在应用本地数据目录下；可用 `DSH_PERSON_WEBVIEW_DIR` 覆盖
/// （开发/测试时指向工作区内目录，避免受宿主机环境对用户目录写权限的影响）。
fn webview_data_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = match std::env::var("DSH_PERSON_WEBVIEW_DIR") {
        Ok(value) if !value.trim().is_empty() => PathBuf::from(value.trim()),
        _ => app
            .path()
            .app_local_data_dir()
            .map_err(|error| format!("无法定位应用本地数据目录：{error}"))?
            .join("EBWebView"),
    };
    std::fs::create_dir_all(&dir).map_err(|error| format!("无法创建 WebView 数据目录 {}：{error}", dir.display()))?;
    Ok(dir)
}

/// 创建加载 loopback URL 的主窗口并关闭 splash；主窗口不挂任何 capability。
fn open_main_window(app: &AppHandle, url: &str) -> Result<(), String> {
    let parsed = url
        .parse::<tauri::Url>()
        .map_err(|error| format!("就绪 URL 解析失败：{error}"))?;
    let data_dir = webview_data_dir(app)?;
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(parsed))
        .title("个人工作台")
        .data_directory(data_dir)
        .inner_size(1360.0, 860.0)
        .min_inner_size(1000.0, 680.0)
        .build()
        .map_err(|error| format!("打开主窗口失败：{error}"))?;
    let _ = window.set_focus();
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.close();
    }
    Ok(())
}

/// 仅 splash 可调用：停止 Host。
#[tauri::command]
fn host_stop(app: AppHandle, state: State<'_, HostState>) -> Result<(), String> {
    state.stop();
    let _ = app;
    Ok(())
}

/// 启动 Tauri 应用。
pub fn run() {
    let builder = tauri::Builder::default()
        // 必须最先注册 single-instance：第二实例聚焦已有窗口后退出。
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            } else if let Some(window) = app.get_webview_window("splash") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .manage(HostState::new())
        .invoke_handler(tauri::generate_handler![host_start, host_stop])
        .setup(|app| {
            // 只定义 splash 窗口；主窗口在 Host 就绪后创建。
            app_log("setup: starting");
            let data_dir = webview_data_dir(app.handle())?;
            app_log(&format!("setup: creating splash window (data dir: {})", data_dir.display()));
            let window = WebviewWindowBuilder::new(app, "splash", WebviewUrl::App("index.html".into()))
                .title("个人工作台")
                .data_directory(data_dir)
                .inner_size(520.0, 380.0)
                .resizable(false)
                .maximizable(false)
                .minimizable(false)
                .center()
                .build()
                .map_err(|error| {
                    app_log(&format!("setup: splash window failed: {error:?}"));
                    error
                })?;
            app_log(&format!("setup: splash window created: {}", window.label()));
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                if window.label() == "main" {
                    // 关闭主窗口 = 退出应用：先终止 Host。
                    window.app_handle().state::<HostState>().stop();
                }
            }
        });

    let app = builder
        .build(tauri::generate_context!())
        .expect("failed to build 个人工作台");
    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { .. } | RunEvent::Exit => {
            app_handle.state::<HostState>().stop();
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_args_are_fixed_launch_contract() {
        assert_eq!(
            host::HOST_ARGS,
            [
                "--profile",
                "workbench",
                "--no-open",
                "--host",
                "127.0.0.1",
                "--port",
                "0"
            ]
        );
        for forbidden in ["--public-url", "--trusted-host", "0.0.0.0"] {
            assert!(!host::HOST_ARGS.contains(&forbidden));
        }
    }
}
