//! Host 子进程生命周期：spawn、stdout 就绪解析、退出清理。
//!
//! 子进程固定以 `dsh` CLI 入口执行 `--profile workbench --no-open --host 127.0.0.1 --port 0`
//! （通过 Node 直接运行 `@deepseek-ai/dsh` 的 bin 入口，等价于 `dsh ...`，避免 Windows `.cmd` 壳进程）。
//! 只认 stdout/stderr 中的 `dsh web: ` 就绪行，不轮询端口。

use std::collections::VecDeque;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// 固定的 Host 启动参数（硬约束：profile workbench、loopback、随机端口、不自动开浏览器）。
pub const HOST_ARGS: [&str; 7] = [
    "--profile",
    "workbench",
    "--no-open",
    "--host",
    "127.0.0.1",
    "--port",
    "0",
];
pub const READY_TIMEOUT: Duration = Duration::from_secs(60);
/// 保留的日志行数上限；错误提示只展示最后 50 行。
pub const LOG_CAP: usize = 200;
pub const LOG_TAIL: usize = 50;

/// 把任何形如 `token=...` 的片段打码，保证日志/错误中不出现 launch token。
pub fn redact_token(line: &str) -> String {
    let lower = line.to_ascii_lowercase();
    let mut out = String::with_capacity(line.len());
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find("token=") {
        let start = cursor + rel;
        let value_start = start + "token=".len();
        let mut value_end = value_start;
        for (offset, ch) in line[value_start..].char_indices() {
            if ch.is_whitespace() || matches!(ch, '&' | '"' | '\'' | '`' | '<' | '>' | ')' | ']' | '}') {
                break;
            }
            value_end = value_start + offset + ch.len_utf8();
        }
        out.push_str(&line[cursor..value_start]);
        out.push_str("<REDACTED>");
        cursor = value_end;
    }
    out.push_str(&line[cursor..]);
    out
}

/// 就绪行格式：`dsh web: http://127.0.0.1:<port>/?token=<token>`（允许行首带日志前缀）。
/// 返回完整 URL（含 token，仅留在内存中用于加载主窗口）。
pub fn parse_ready_line(line: &str) -> Option<String> {
    const PREFIX: &str = "dsh web: ";
    let idx = line.find(PREFIX)?;
    let raw = line[idx + PREFIX.len()..].trim();
    let url = raw.split_whitespace().next()?;
    let rest = url.strip_prefix("http://127.0.0.1:")?;
    let (port, query) = rest.split_once('/')?;
    let port: u16 = port.parse().ok()?;
    if port == 0 {
        return None;
    }
    let token = query.strip_prefix("?token=")?;
    if token.is_empty() {
        return None;
    }
    let token_ok = token
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'%'));
    if !token_ok {
        return None;
    }
    Some(url.to_string())
}

/// 从子进程输出解析出的就绪/普通日志事件。
#[derive(Debug, Clone)]
pub enum HostEvent {
    Line,
    Ready(String),
}

#[derive(Debug)]
pub enum ReadyError {
    Timeout(Duration),
    Exited(String),
}

impl std::fmt::Display for ReadyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ReadyError::Timeout(d) => write!(f, "Host 在 {} 秒内未输出就绪行（dsh web: ...）", d.as_secs()),
            ReadyError::Exited(reason) => write!(f, "Host 提前退出：{reason}"),
        }
    }
}

/// 等待就绪行：忽略普通/非法行；超时或子进程提前退出返回错误。
pub fn wait_for_ready(
    rx: &Receiver<HostEvent>,
    timeout: Duration,
    poll_exit: &mut dyn FnMut() -> Option<String>,
) -> Result<String, ReadyError> {
    let deadline = Instant::now() + timeout;
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Err(ReadyError::Timeout(timeout));
        }
        let slice = Duration::from_millis(50).min(deadline - now);
        match rx.recv_timeout(slice) {
            Ok(HostEvent::Ready(url)) => return Ok(url),
            Ok(HostEvent::Line) => {}
            Err(RecvTimeoutError::Timeout) => {
                if let Some(reason) = poll_exit() {
                    return Err(ReadyError::Exited(reason));
                }
            }
            Err(RecvTimeoutError::Disconnected) => {
                if let Some(reason) = poll_exit() {
                    return Err(ReadyError::Exited(reason));
                }
                return Err(ReadyError::Exited("Host 输出已关闭".to_string()));
            }
        }
    }
}

/// 启动 Host 所需的完整配置（Node 可执行文件 + dsh CLI 入口 + 工作目录 + 白名单环境变量）。
#[derive(Debug, Clone)]
pub struct HostConfig {
    pub node: PathBuf,
    pub dsh_bin: PathBuf,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
}

/// Windows Job Object 兜底：Rust 进程被强杀时关闭句柄，Job 内所有进程随之终止。
#[cfg(windows)]
pub mod job {
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub struct JobObject {
        handle: HANDLE,
    }

    // HANDLE 是内核对象句柄，可跨线程移动；本模块只在持有 &self 时使用它。
    unsafe impl Send for JobObject {}

    impl JobObject {
        pub fn new() -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle.is_null() {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    CloseHandle(handle);
                    return None;
                }
                Some(Self { handle })
            }
        }

        pub fn assign(&self, child: &Child) -> bool {
            unsafe { AssignProcessToJobObject(self.handle, child.as_raw_handle() as HANDLE) != 0 }
        }

        pub fn terminate(&self) {
            unsafe {
                TerminateJobObject(self.handle, 1);
            }
        }
    }

    impl Drop for JobObject {
        fn drop(&mut self) {
            unsafe {
                TerminateJobObject(self.handle, 1);
                CloseHandle(self.handle);
            }
        }
    }
}

/// 一个正在运行的 Host 子进程；Drop 时确保终止。
pub struct RunningHost {
    child: Child,
    #[cfg(windows)]
    job: Option<job::JobObject>,
    pub logs: Arc<Mutex<VecDeque<String>>>,
}

impl RunningHost {
    pub fn terminate(&mut self) {
        #[cfg(windows)]
        if let Some(job) = self.job.take() {
            job.terminate();
            drop(job);
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    /// 轮询子进程是否已退出；返回退出原因描述。
    pub fn poll_exit(&mut self) -> Option<String> {
        exit_reason(&mut self.child)
    }
}

impl Drop for RunningHost {
    fn drop(&mut self) {
        self.terminate();
    }
}

pub fn tail_of(logs: &Arc<Mutex<VecDeque<String>>>, count: usize) -> String {
    match logs.lock() {
        Ok(lines) => lines
            .iter()
            .rev()
            .take(count)
            .rev()
            .cloned()
            .collect::<Vec<_>>()
            .join("\n"),
        Err(_) => String::new(),
    }
}

pub type LogBuffer = Arc<Mutex<VecDeque<String>>>;

pub fn new_log_buffer() -> LogBuffer {
    Arc::new(Mutex::new(VecDeque::new()))
}

pub fn push_log(logs: &LogBuffer, line: &str) {
    if let Ok(mut guard) = logs.lock() {
        if guard.len() >= LOG_CAP {
            guard.pop_front();
        }
        guard.push_back(line.to_string());
    }
}

fn spawn_reader<R: std::io::Read + Send + 'static>(
    reader: R,
    logs: LogBuffer,
    tx: mpsc::Sender<HostEvent>,
) {
    thread::spawn(move || {
        let buffered = BufReader::new(reader);
        for line in buffered.lines() {
            let Ok(line) = line else { break };
            let redacted = redact_token(&line);
            push_log(&logs, &redacted);
            match parse_ready_line(&line) {
                Some(url) => {
                    let _ = tx.send(HostEvent::Ready(url));
                }
                None => {
                    let _ = tx.send(HostEvent::Line);
                }
            }
        }
    });
}

/// 启动 Host。返回运行句柄与就绪事件通道；stdout/stderr 读取线程持续写入共享日志。
pub fn spawn_host(config: &HostConfig) -> Result<(RunningHost, Receiver<HostEvent>), String> {
    let logs = new_log_buffer();
    let mut command = Command::new(&config.node);
    command
        .arg(&config.dsh_bin)
        .args(HOST_ARGS)
        .current_dir(&config.cwd)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in &config.env {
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
        .map_err(|error| format!("无法启动 Host（{}）：{error}", config.node.display()))?;

    #[cfg(windows)]
    let job = match job::JobObject::new() {
        Some(job) => {
            if job.assign(&child) {
                Some(job)
            } else {
                push_log(&logs, "[host] 警告：无法把 Host 加入 Job Object，将仅依赖显式 kill");
                None
            }
        }
        None => {
            push_log(&logs, "[host] 警告：创建 Job Object 失败，将仅依赖显式 kill");
            None
        }
    };

    let (tx, rx) = mpsc::channel::<HostEvent>();
    let stdout = child.stdout.take().ok_or_else(|| "无法获取 Host stdout".to_string())?;
    let stderr = child.stderr.take().ok_or_else(|| "无法获取 Host stderr".to_string())?;
    spawn_reader(stdout, logs.clone(), tx.clone());
    spawn_reader(stderr, logs.clone(), tx);

    Ok((
        RunningHost {
            child,
            #[cfg(windows)]
            job,
            logs,
        },
        rx,
    ))
}

pub fn exit_reason(child: &mut Child) -> Option<String> {
    match child.try_wait() {
        Ok(Some(status)) => Some(format!("退出码 {status}")),
        Ok(None) => None,
        Err(error) => Some(format!("无法查询子进程状态：{error}")),
    }
}

/// Host 运行状态（Tauri managed state）。
pub struct HostState {
    running: Mutex<Option<RunningHost>>,
    /// 串行化 host_start，避免 splash 连点导致并发启动。
    pub start_lock: Mutex<()>,
}

impl HostState {
    pub fn new() -> Self {
        Self {
            running: Mutex::new(None),
            start_lock: Mutex::new(()),
        }
    }

    pub fn replace(&self, host: RunningHost) {
        let previous = self.running.lock().ok().and_then(|mut guard| guard.replace(host));
        drop(previous);
    }

    pub fn stop(&self) {
        let previous = self.running.lock().ok().and_then(|mut guard| guard.take());
        if let Some(mut host) = previous {
            host.terminate();
        }
    }
}

impl Default for HostState {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(port: u16) -> String {
        format!("dsh web: http://127.0.0.1:{port}/?token=abcDEF123456")
    }

    #[test]
    fn parses_ready_line_with_prefix() {
        let line = format!("[stdout] +5105ms {}", sample(6034));
        let expected = "http://127.0.0.1:6034/?token=abcDEF123456";
        assert_eq!(parse_ready_line(&line).as_deref(), Some(expected));
    }

    #[test]
    fn ignores_invalid_ready_lines() {
        assert!(parse_ready_line("dsh web: http://0.0.0.0:6034/?token=x").is_none());
        assert!(parse_ready_line("dsh web: http://127.0.0.1:0/?token=x").is_none());
        assert!(parse_ready_line("dsh web: http://127.0.0.1:6034/").is_none());
        assert!(parse_ready_line("dsh web: http://127.0.0.1:6034/?token=").is_none());
        assert!(parse_ready_line("dsh web: not-a-url").is_none());
        assert!(parse_ready_line("dsh web: http://localhost:6034/?token=x").is_none());
        assert!(parse_ready_line("starting host...").is_none());
        assert!(parse_ready_line("dsh web: http://127.0.0.1:99999/?token=x").is_none());
    }

    #[test]
    fn redacts_tokens_in_logs() {
        let line = "connecting http://127.0.0.1:6034/?token=abcDEF123456&x=1 done";
        let redacted = redact_token(line);
        assert!(!redacted.contains("abcDEF123456"));
        assert!(redacted.contains("token=<REDACTED>&x=1"));
        assert_eq!(redact_token("token=verysecret\" rest"), "token=<REDACTED>\" rest");
    }

    #[test]
    fn waits_through_invalid_lines_until_ready() {
        let (tx, rx) = mpsc::channel();
        tx.send(HostEvent::Line).unwrap();
        tx.send(HostEvent::Line).unwrap();
        tx.send(HostEvent::Ready(sample(6100))).unwrap();
        let mut poll = || None;
        let url = wait_for_ready(&rx, Duration::from_secs(5), &mut poll).unwrap();
        assert_eq!(url, sample(6100));
    }

    #[test]
    fn times_out_without_ready_line() {
        let (tx, rx) = mpsc::channel::<HostEvent>();
        let mut poll = || None;
        let started = Instant::now();
        let error = wait_for_ready(&rx, Duration::from_millis(120), &mut poll).unwrap_err();
        assert!(matches!(error, ReadyError::Timeout(_)), "unexpected: {error}");
        assert!(started.elapsed() >= Duration::from_millis(120));
        // 通道仍被持有，防止 Disconnected 分支干扰超时断言。
        drop(tx);
    }

    #[test]
    fn reports_early_exit() {
        let (_tx, rx) = mpsc::channel::<HostEvent>();
        let mut poll = || Some("退出码 exit code: 1".to_string());
        let error = wait_for_ready(&rx, Duration::from_secs(5), &mut poll).unwrap_err();
        match error {
            ReadyError::Exited(reason) => assert!(reason.contains("退出码")),
            other => panic!("unexpected: {other}"),
        }
    }

    #[test]
    fn log_buffer_is_bounded_and_redacted_by_reader() {
        let logs = new_log_buffer();
        for index in 0..(LOG_CAP + 10) {
            push_log(&logs, &redact_token(&format!("line {index} token=secret{index}")));
        }
        let tail = tail_of(&logs, LOG_TAIL);
        assert_eq!(tail.lines().count(), LOG_TAIL);
        assert!(!tail.contains("secret"));
        assert!(tail.ends_with("line 209 token=<REDACTED>"));
    }
}
