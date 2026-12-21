// 릴리스 빌드의 Windows 에서 콘솔 창이 함께 뜨지 않게 한다
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    naslack_app_lib::run()
}
