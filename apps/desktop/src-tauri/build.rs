fn main() {
    // 只暴露两个应用命令，且由 splash capability 显式授权；主窗口不授予任何权限。
    let manifest = tauri_build::AppManifest::new().commands(&["host_start", "host_stop"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("failed to run tauri-build");
}
