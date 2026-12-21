//! 서버 화면이 부를 수 있는 일곱 명령과, 창마다 심는 스크립트(init.js).
//!
//! 권한은 두 겹이다. (1) Tauri 권한: permissions/bridge.toml 의 `bridge` 를 연결된 origin 에만 실행 중에 준다
//! (servers.rs `Shell::attach`). (2) 명령마다 부른 문서의 주소를 다시 확인한다: 한 번 준 권한은 거둘 수 없어서,
//! 서버를 바꾼 뒤에는 전 서버가 권한을 갖고도 여기서 걸러진다.

use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Manager, Runtime, State, Url, Webview};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

use crate::servers::{self, Shell, MAIN};

/// `naslack-bridge://<명령>?<json>` 내비게이션 방식 (원격 origin 에 IPC 권한을 줄 수 없는 플랫폼용 대체 경로).
/// 확인한 세 플랫폼(macOS · iOS · Android) 모두 IPC 가 되므로 꺼 둔다. 이 방식은 어느 프레임이 보냈는지 알 수 없어
/// 켜려면 `__NASLACK_APP__.bridge = 2` 와 함께, 필요한 플랫폼에서만 켠다.
pub const NAV_BRIDGE: bool = false;
pub const NAV_BRIDGE_SCHEME: &str = "naslack-bridge";

const INIT_JS: &str = include_str!("init.js");
const NOT_ALLOWED: &str = "연결된 서버 화면에서만 쓸 수 있습니다";
/// 한 번에 열어 두는 회의 창 수
#[cfg(desktop)]
const MAX_MEET_WINDOWS: usize = 4;

pub fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        "ios" => "ios",
        "android" => "android",
        other => other,
    }
}

/// 창에 심을 스크립트. `baked` 는 창을 만들 때 연결돼 있는 서버 origin (없으면 빈 목록).
pub fn init_script(nonce: &str, baked: &[String]) -> String {
    INIT_JS
        .replace("__BAKED__", &json!(baked).to_string())
        .replace("__NONCE__", nonce)
        .replace("__PLATFORM__", platform())
        .replace("__VERSION__", env!("CARGO_PKG_VERSION"))
        .replace("__DESKTOP__", if cfg!(desktop) { "true" } else { "false" })
}

/// 서버 화면에 경로 이동을 알린다 (web 의 Layout 이 듣는 `naslack:navigate`).
pub fn navigate_event<R: Runtime>(app: &AppHandle<R>, path: &str) {
    if !servers::valid_path(path) {
        return;
    }
    let shell = app.state::<Shell>();
    let Some(w) = app.get_webview_window(MAIN) else { return };
    if !w.url().map(|u| shell.is_connected(&u)).unwrap_or(false) {
        return;
    }
    let _ = w.eval(format!("window.dispatchEvent(new CustomEvent('naslack:navigate',{{detail:{}}}))", json!(path)));
}

pub fn focus_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window(MAIN) {
        #[cfg(desktop)]
        {
            let _ = w.unminimize();
            let _ = w.show();
        }
        let _ = w.set_focus();
    }
}

/// http/https 주소만 시스템 브라우저로 연다.
pub fn open_in_browser<R: Runtime>(app: &AppHandle<R>, url: &str) -> Result<(), String> {
    let parsed = Url::parse(url).map_err(|_| "주소를 읽을 수 없습니다".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host().is_none() {
        return Err("http/https 주소만 열 수 있습니다".into());
    }
    crate::trace!("browser {parsed}");
    #[cfg(feature = "selftest")]
    if !crate::selftest::browser_allowed() {
        return Ok(());
    }
    app.opener().open_url(parsed.as_str(), None::<&str>).map_err(|e| e.to_string())
}

fn allowed<R: Runtime>(shell: &Shell, webview: &Webview<R>) -> bool {
    shell.from_server(webview) || shell.from_home(webview)
}

/* ───────── 명령 ───────── */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    platform: &'static str,
    app_version: &'static str,
    bridge: u8,
}

/// 서버 화면이 떴다 (연결 실패 감시 해제)
#[tauri::command]
pub fn app_ready<R: Runtime>(webview: Webview<R>, shell: State<'_, Shell>) -> Result<(), String> {
    if !shell.from_server(&webview) {
        return Err(NOT_ALLOWED.into());
    }
    if webview.label() == MAIN {
        crate::trace!("app_ready");
        shell.live().ready = true;
    }
    Ok(())
}

#[tauri::command]
pub fn app_info<R: Runtime>(webview: Webview<R>, shell: State<'_, Shell>) -> Result<AppInfo, String> {
    if !allowed(&shell, &webview) {
        return Err(NOT_ALLOWED.into());
    }
    Ok(AppInfo { platform: platform(), app_version: env!("CARGO_PKG_VERSION"), bridge: 1 })
}

fn clip(s: &str, max: usize) -> String {
    s.chars().filter(|c| !c.is_control() || *c == '\n').take(max).collect()
}

fn notice_id(tag: Option<&str>) -> i32 {
    let seed = match tag {
        Some(t) if !t.is_empty() => t.to_string(),
        _ => format!("{}", servers::now_ms()),
    };
    let mut h: u32 = 0x811c9dc5;
    for b in seed.bytes() {
        h ^= b as u32;
        h = h.wrapping_mul(0x01000193);
    }
    ((h & 0x7fff_ffff) as i32).max(1)
}

/// 기기 알림을 띄운다. 누르면 창을 앞으로 가져오고 `path` 로 이동한다.
#[tauri::command]
pub fn notify<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, shell: State<'_, Shell>, title: String, body: String, path: Option<String>, tag: Option<String>) -> Result<(), String> {
    if !shell.from_server(&webview) {
        return Err(NOT_ALLOWED.into());
    }
    let id = notice_id(tag.as_deref());
    {
        let mut live = shell.live();
        if live.notice_paths.len() > 200 {
            live.notice_paths.clear();
        }
        match path.filter(|p| servers::valid_path(p)) {
            Some(p) => live.notice_paths.insert(id, p),
            None => live.notice_paths.remove(&id),
        };
    }
    let title = clip(&title, 120);
    let body = clip(&body, 400);
    // 휴대폰은 권한을 물어야 하고, 그 호출은 답을 기다리므로 따로 돌린다
    tauri::async_runtime::spawn_blocking(move || {
        let n = app.notification();
        #[cfg(mobile)]
        {
            use tauri::plugin::PermissionState;
            match n.permission_state() {
                Ok(PermissionState::Granted) => {}
                Ok(PermissionState::Denied) => return,
                _ => {
                    if !matches!(n.request_permission(), Ok(PermissionState::Granted)) {
                        return;
                    }
                }
            }
        }
        let mut b = n.builder().id(id).body(body);
        if !title.is_empty() {
            b = b.title(title);
        }
        let shown = b.show();
        crate::trace!("notify id={id} shown={}", shown.is_ok());
        if let Err(e) = shown {
            eprintln!("[naslack] 알림 실패: {e}");
        }
    });
    Ok(())
}

/// 알림을 눌렀을 때 (lib.rs 가 플러그인에 등록한다)
pub fn on_notice_tap<R: Runtime>(app: &AppHandle<R>, id: Option<i32>) {
    let path = id.and_then(|id| app.state::<Shell>().live().notice_paths.remove(&id));
    crate::trace!("notice tap id={id:?} path={path:?}");
    focus_main(app);
    if let Some(path) = path {
        navigate_event(app, &path);
    }
}

/// 앱 아이콘의 숫자 배지 (macOS Dock). Tauri 2.12 는 데스크톱에서만 배지를 지원해, 휴대폰에서는 받아만 두고 아무 일도 하지 않는다.
#[tauri::command]
pub fn set_badge<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, shell: State<'_, Shell>, count: i64) -> Result<(), String> {
    if !shell.from_server(&webview) {
        return Err(NOT_ALLOWED.into());
    }
    apply_badge(&app, count);
    Ok(())
}

pub fn apply_badge<R: Runtime>(app: &AppHandle<R>, count: i64) {
    #[cfg(desktop)]
    if let Some(w) = app.get_webview_window(MAIN) {
        let n = count.clamp(0, 99_999);
        let _ = w.set_badge_count(if n > 0 { Some(n) } else { None });
    }
    #[cfg(not(desktop))]
    let _ = (app, count);
}

/// 시스템 브라우저로 연다 (http/https 만)
#[tauri::command]
pub fn open_external<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, shell: State<'_, Shell>, url: String) -> Result<(), String> {
    if !allowed(&shell, &webview) {
        return Err(NOT_ALLOWED.into());
    }
    if url.len() > 4096 {
        return Err("주소가 너무 깁니다".into());
    }
    open_in_browser(&app, &url)
}

/// 같은 서버의 경로를 새 창으로 연다 (데스크톱: 회의 방). 휴대폰은 창이 하나라 그 자리에서 이동한다.
#[tauri::command]
pub async fn open_window<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, shell: State<'_, Shell>, path: String) -> Result<(), String> {
    if !shell.from_server(&webview) {
        return Err(NOT_ALLOWED.into());
    }
    open_server_window(&app, &path)
}

pub fn open_server_window<R: Runtime>(app: &AppHandle<R>, path: &str) -> Result<(), String> {
    let shell = app.state::<Shell>();
    let origin = shell.connected().ok_or(NOT_ALLOWED)?;
    let url = servers::join(&origin, path).ok_or("열 수 없는 경로입니다")?;

    #[cfg(desktop)]
    {
        // 같은 주소의 창이 이미 있으면 그 창을 앞으로
        let windows = app.webview_windows();
        let meets: Vec<_> = windows.iter().filter(|(label, _)| label.starts_with(servers::MEET_PREFIX)).collect();
        if let Some((_, w)) = meets.iter().find(|(_, w)| w.url().map(|u| u.path() == url.path()).unwrap_or(false)) {
            let _ = w.unminimize();
            let _ = w.set_focus();
            return Ok(());
        }
        if meets.len() >= MAX_MEET_WINDOWS {
            return Err("창을 더 열 수 없습니다".into());
        }
        let label = {
            let mut live = shell.live();
            live.meet_seq += 1;
            format!("{}{}", servers::MEET_PREFIX, live.meet_seq)
        };
        crate::build_window(app, &label, tauri::WebviewUrl::External(url), &[origin]).map(|_| ()).map_err(|e| e.to_string())
    }
    #[cfg(mobile)]
    {
        let w = app.get_webview_window(MAIN).ok_or("창이 없습니다")?;
        w.navigate(url).map_err(|e| e.to_string())
    }
}

/// 서버 목록 화면으로 돌아간다
#[tauri::command]
pub fn switch_server<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, shell: State<'_, Shell>) -> Result<(), String> {
    if !allowed(&shell, &webview) {
        return Err(NOT_ALLOWED.into());
    }
    go_servers(&app);
    Ok(())
}

pub fn go_servers<R: Runtime>(app: &AppHandle<R>) {
    let shell = app.state::<Shell>();
    shell.detach();
    crate::close_meet_windows(app);
    apply_badge(app, 0);
    if let Some(w) = app.get_webview_window(MAIN) {
        // 내장 화면에 이미 있으면 해시만 바뀌어 화면이 스스로 바뀐다
        let _ = w.navigate(shell.home_with(None, Some("servers")));
    }
    focus_main(app);
}

/* ───────── 대체 경로: naslack-bridge://<명령>?<json> ───────── */

/// 서버 화면이 부를 수 있는 명령 이름
pub const BRIDGE_COMMANDS: [&str; 7] = ["app_ready", "app_info", "notify", "set_badge", "open_external", "open_window", "switch_server"];

#[derive(Debug, PartialEq)]
pub struct NavCall {
    pub cmd: String,
    pub args: serde_json::Map<String, serde_json::Value>,
}

/// `naslack-bridge://notify?%7B%22title%22%3A…%7D` 를 읽는다. 일곱 명령이 아니거나 인자가 객체가 아니면 None.
pub fn parse_nav_call(url: &Url) -> Option<NavCall> {
    if url.scheme() != NAV_BRIDGE_SCHEME {
        return None;
    }
    let cmd = url.host_str()?.to_string();
    if !BRIDGE_COMMANDS.contains(&cmd.as_str()) {
        return None;
    }
    let raw = url.query().unwrap_or("");
    if raw.len() > 16 * 1024 {
        return None;
    }
    let decoded = percent_decode(raw)?;
    let args = if decoded.is_empty() { serde_json::Map::new() } else { serde_json::from_str::<serde_json::Value>(&decoded).ok()?.as_object()?.clone() };
    Some(NavCall { cmd, args })
}

fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn init_script_is_filled_in() {
        let js = init_script("abc123", &["https://a.example".to_string()]);
        assert!(js.contains(r#"var BAKED = ["https://a.example"]"#));
        assert!(js.contains("var NONCE = 'abc123'"));
        assert!(js.contains(&format!("var VERSION = '{}'", env!("CARGO_PKG_VERSION"))));
        assert!(!js.contains("__BAKED__") && !js.contains("__NONCE__") && !js.contains("__PLATFORM__") && !js.contains("__VERSION__") && !js.contains("__DESKTOP__"));
        assert!(init_script("n", &[]).contains("var BAKED = []"));
    }

    #[test]
    fn nav_bridge_parser() {
        let u = Url::parse("naslack-bridge://notify?%7B%22title%22%3A%22%EC%83%88%20%EB%A9%94%EC%8B%9C%EC%A7%80%22%2C%22body%22%3A%22hi%22%7D").unwrap();
        let call = parse_nav_call(&u).unwrap();
        assert_eq!(call.cmd, "notify");
        assert_eq!(call.args["title"], json!("새 메시지"));
        assert_eq!(call.args["body"], json!("hi"));
        assert_eq!(parse_nav_call(&Url::parse("naslack-bridge://switch_server").unwrap()), Some(NavCall { cmd: "switch_server".into(), args: serde_json::Map::new() }));
        assert_eq!(parse_nav_call(&Url::parse("naslack-bridge://app_ready?%7B%7D").unwrap()).unwrap().cmd, "app_ready");
        // 앱 내장 화면 전용 명령은 이 길로 부를 수 없다
        for cmd in ["connect", "probe_server", "shell_state", "servers_list", "server_remove", "enter_demo", "exit_demo", "plugin:store|get", ""] {
            assert!(parse_nav_call(&Url::parse(&format!("naslack-bridge://{cmd}?%7B%7D")).unwrap_or_else(|_| Url::parse("naslack-bridge://x").unwrap())).is_none(), "{cmd}");
        }
        // 인자는 JSON 객체여야 한다
        assert!(parse_nav_call(&Url::parse("naslack-bridge://notify?%5B1%5D").unwrap()).is_none());
        assert!(parse_nav_call(&Url::parse("naslack-bridge://notify?not-json").unwrap()).is_none());
        assert!(parse_nav_call(&Url::parse("naslack-bridge://notify?%zz").unwrap()).is_none());
        assert!(parse_nav_call(&Url::parse("https://notify/?%7B%7D").unwrap()).is_none());
    }

    #[test]
    fn notice_ids_follow_the_tag() {
        assert_eq!(notice_id(Some("n_1")), notice_id(Some("n_1")));
        assert_ne!(notice_id(Some("n_1")), notice_id(Some("n_2")));
        assert!(notice_id(Some("n_1")) > 0);
        assert!(notice_id(None) > 0);
    }

    #[test]
    fn text_is_clipped() {
        assert_eq!(clip("가나다라", 2), "가나");
        assert_eq!(clip("a\u{0007}b\nc", 10), "ab\nc");
    }
}
