fn main() {
    // 앱의 명령을 모두 적어 둔다: 이렇게 해야 명령마다 권한(permissions/bridge.toml)이 있어야만 부를 수 있고,
    // 원격 origin(서버 화면)에서는 아무 명령도 저절로 허용되지 않는다.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
        // 앱 내장 화면 전용 (servers.rs)
        "shell_state",
        "servers_list",
        "server_remove",
        "probe_server",
        "connect",
        "enter_demo",
        "exit_demo",
        // 서버 화면이 부를 수 있는 다리 (bridge.rs)
        "app_ready",
        "app_info",
        "notify",
        "set_badge",
        "open_external",
        "open_window",
        "switch_server",
    ])))
    .expect("tauri 빌드 설정에 실패했습니다");
}
