// 不弹控制台窗口（debug 与 release 均如此）：运行诊断写入 app_log 的日志文件。
#![windows_subsystem = "windows"]

fn main() {
    dsh_person_desktop_lib::run();
}
