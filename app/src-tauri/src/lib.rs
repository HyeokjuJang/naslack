//! NASlack 앱 셸.
//!
//! 창 하나에 두 가지 origin 이 뜬다.
//! - 앱 내장 화면 (web/dist-app): 서버 주소 입력 · 서버 목록 · 연결 실패 · 심사용 데모. 네트워크에 나가지 않는다.
//! - 연결한 회사 서버의 화면: 그 서버가 주는 UI 를 그대로 쓴다. 앱은 일곱 명령짜리 다리만 놓는다 (bridge.rs).
//!
//! 그 밖의 주소는 창에 띄우지 않고 시스템 브라우저로 넘긴다 (SSO 로그인 중은 예외).

mod bridge;
mod deeplink;
#[cfg(target_os = "ios")]
mod ios_launch;
mod probe;
#[cfg(feature = "selftest")]
mod selftest;
mod servers;

/// 자동 점검 빌드에서만 기록을 남긴다 (src/selftest.rs). 보통 빌드에서는 아무 코드도 남지 않는다.
macro_rules! trace {
    ($($arg:tt)*) => {{
        #[cfg(feature = "selftest")]
        crate::selftest::log(format!($($arg)*));
    }};
}
pub(crate) use trace;

use std::time::{Duration, Instant};

use serde_json::json;
use tauri::{
    webview::{PageLoadEvent, PageLoadPayload},
    AppHandle, Manager, Runtime, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

use servers::{Mode, Shell, MAIN, MEET_PREFIX};

/// 창 배경. 첫 화면이 그려지기 전에 흰 화면이 번쩍이지 않게 내장 화면과 같은 색으로 둔다.
const BACKGROUND: tauri::window::Color = tauri::window::Color(0x1f, 0x1a, 0x3d, 0xff);

/* ───────── 내비게이션 정책 ───────── */

/// 이 주소를 창에 띄워도 되는지. false 면 이동을 취소한다.
///
/// WebView 는 프레임 구분 없이 주소만 알려 주므로 (iframe 의 이동도 여기로 온다) 주소만으로 판단한다.
fn nav_policy<R: Runtime>(app: &AppHandle<R>, label: &str, url: &Url) -> bool {
    let allow = nav_decide(app, label, url);
    trace!("nav {label} {} {url}", if allow { "ALLOW" } else { "DENY" });
    allow
}

fn nav_decide<R: Runtime>(app: &AppHandle<R>, label: &str, url: &Url) -> bool {
    let shell = app.state::<Shell>();
    match url.scheme() {
        // 빈 문서 · 내장 데이터 (미리보기 iframe 등)
        "about" | "blob" | "data" => return true,
        bridge::NAV_BRIDGE_SCHEME => {
            if bridge::NAV_BRIDGE {
                // 켜는 플랫폼이 생기면 여기서 bridge::parse_nav_call 의 결과를 실행한다
                let _ = bridge::parse_nav_call(url);
            }
            return false;
        }
        "mailto" | "tel" => {
            if external_slot(&shell) {
                let _ = app.opener().open_url(url.as_str(), None::<&str>);
            }
            return false;
        }
        "http" | "https" => {}
        _ => return shell.is_home(url) && label == MAIN,
    }
    if shell.is_home(url) {
        return label == MAIN;
    }

    let origin = url.origin().ascii_serialization();
    let (connected, sso_flow, other_server) = {
        let live = shell.live();
        (live.connected.as_deref() == Some(origin.as_str()), live.sso_flow, live.granted.contains(&origin))
    };

    if connected {
        let path = url.path();
        if path == "/api/auth/sso/start" {
            shell.live().sso_flow = true;
        } else if sso_flow {
            // 로그인 제공자에서 서버로 돌아왔다
            shell.live().sso_flow = false;
        }
        #[cfg(mobile)]
        if is_raw_download(url) {
            // 휴대폰 WebView 는 파일을 저장하지 못한다 (0.3.0 부터는 서버 화면이 일회용 주소로 처리한다)
            if let Some(w) = app.get_webview_window(label) {
                toast(&w, "파일 내려받기는 서버 0.3.0 이상에서 됩니다");
            }
            return false;
        }
        if label == MAIN && !path.starts_with("/api/") {
            servers::watch_nav(app, &origin);
        }
        return true;
    }

    // 방금 연결을 끊은 서버로 가던 이동 (연결 실패 화면으로 넘어가는 순간과 겹친 경우): 브라우저로 넘기지 않고 버린다
    if shell.live().detached.as_ref().map(|(o, at)| o == &origin && at.elapsed() < Duration::from_secs(3)).unwrap_or(false) {
        return false;
    }

    // SSO 로그인 중에만 다른 origin(로그인 제공자)을 창에 띄운다. 전에 연결했던 다른 서버는 이때도 띄우지 않는다.
    if sso_flow && label == MAIN && !other_server {
        return true;
    }

    // 그 밖의 주소는 시스템 브라우저로
    if external_slot(&shell) {
        let _ = bridge::open_in_browser(app, url.as_str());
    }
    false
}

/// 시스템 브라우저를 연달아 여는 것을 막는다 (화면의 스크립트가 반복해서 이동을 시도해도 0.7초에 한 번).
fn external_slot(shell: &Shell) -> bool {
    let mut live = shell.live();
    if live.last_external.map(|t| t.elapsed() < Duration::from_millis(700)).unwrap_or(false) {
        return false;
    }
    live.last_external = Some(Instant::now());
    true
}

#[cfg(any(mobile, test))]
fn is_raw_download(url: &Url) -> bool {
    let mut seg = url.path().trim_start_matches('/').split('/');
    let shape = seg.next() == Some("api") && seg.next() == Some("files") && seg.next().map(|s| !s.is_empty()).unwrap_or(false) && seg.next() == Some("raw") && seg.next().is_none();
    shape && url.query_pairs().any(|(k, v)| k == "download" && v == "1")
}

/// 화면 아래에 잠깐 뜨는 안내. 글자는 textContent 로만 넣는다.
fn toast<R: Runtime>(window: &WebviewWindow<R>, text: &str) {
    let js = format!(
        "(function(){{try{{var d=document.createElement('div');d.setAttribute('role','status');d.textContent={};d.style.cssText='position:fixed;z-index:2147483001;left:50%;transform:translateX(-50%);bottom:calc(env(safe-area-inset-bottom) + 24px);max-width:86vw;padding:10px 16px;border-radius:12px;background:rgba(15,23,42,.92);color:#fff;font:500 14px/1.4 system-ui,-apple-system,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.25);word-break:keep-all;text-align:center;pointer-events:none';document.body.appendChild(d);setTimeout(function(){{d.remove()}},4000)}}catch(e){{}}}})()",
        json!(text)
    );
    let _ = window.eval(js);
}

/* ───────── 창 ───────── */

/// 메인 창의 첫 문서가 뜨기 시작했는지. 그 전에 보낸 이동은 첫 화면에 덮일 수 있다 (deeplink.rs `open`).
pub(crate) static MAIN_STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn page_load<R: Runtime>(window: WebviewWindow<R>, payload: PageLoadPayload<'_>) {
    trace!("load {} {:?} {}", window.label(), payload.event(), payload.url());
    if window.label() == MAIN {
        MAIN_STARTED.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    if payload.event() != PageLoadEvent::Finished || window.label() != MAIN {
        return;
    }
    let app = window.app_handle();
    let shell = app.state::<Shell>();
    let url = payload.url();
    #[cfg(target_os = "android")]
    android_trim_history(&window, &shell, url);
    if !shell.is_connected(url) {
        return;
    }
    shell.live().loaded = true;
    // 앱을 모르는 예전 서버는 app_ready 를 부르지 않으므로 대신 불러 준다.
    // 오류 화면에서는 origin 이 달라(또는 권한이 없어) 불리지 않는다: 서버의 문서가 정말 떴을 때만 감시가 풀린다.
    let origin = url.origin().ascii_serialization();
    let _ = window.eval(format!(
        "(function(){{try{{if(location.origin==={}&&window.__TAURI_INTERNALS__)window.__TAURI_INTERNALS__.invoke('app_ready').catch(function(){{}})}}catch(e){{}}}})()",
        json!(origin)
    ));
}

/// Android: 뒤로 가기 단추가 다른 origin 의 화면으로 돌아가지 않게 방문 기록을 끊는다.
///
/// WebView 의 뒤로 가기는 `on_navigation` 을 거치지 않는다. 그대로 두면 서버 화면에서 뒤로 가기를 눌렀을 때
/// 서버 주소 입력 화면이 다시 뜨고 (에뮬레이터에서 확인), 서버를 바꾼 뒤에는 연결을 끊은 전 서버의 화면이,
/// SSO 로그인 뒤에는 로그인 제공자의 화면이 뜬다. 메인 창이 내장 화면이나 연결된 서버의 문서를 다 불러왔을 때,
/// 그 앞에 다른 origin 이 끼어 있었으면 기록을 지운다 (지금 문서만 남는다: 뒤로 가기는 앱을 내려놓는다).
/// 같은 서버 안에서의 뒤로 가기와, 로그인 제공자 화면에서 서버로 돌아가는 뒤로 가기는 그대로다.
#[cfg(target_os = "android")]
fn android_trim_history<R: Runtime>(window: &WebviewWindow<R>, shell: &Shell, url: &Url) {
    use std::sync::Mutex;
    /// (기록이 시작된 origin, 그 뒤로 다른 origin 의 문서가 떴는지)
    static TRAIL: Mutex<(Option<String>, bool)> = Mutex::new((None, false));

    let own = shell.is_home(url) || shell.is_connected(url);
    let origin = url.origin().ascii_serialization();
    {
        let Ok(mut trail) = TRAIL.lock() else { return };
        if !own {
            trail.1 = true;
            return;
        }
        if trail.0.as_deref() == Some(origin.as_str()) && !trail.1 {
            return;
        }
        let first = trail.0.is_none();
        *trail = (Some(origin), false);
        if first {
            // 앱을 켜고 처음 뜬 문서: 지울 기록이 없다
            return;
        }
    }
    trace!("history trimmed at {url}");
    let _ = window.with_webview(|webview| {
        webview.jni_handle().exec(|env, _activity, webview| {
            if webview.is_null() {
                return;
            }
            if env.call_method(webview, "clearHistory", "()V", &[]).is_err() {
                let _ = env.exception_clear();
            }
        });
    });
}

/// 창을 만든다. `baked` 는 이 창이 처음부터 띄우는 서버 origin (없으면 빈 목록).
pub(crate) fn build_window<R: Runtime>(app: &AppHandle<R>, label: &str, url: WebviewUrl, baked: &[String]) -> tauri::Result<WebviewWindow<R>> {
    let shell = app.state::<Shell>();
    let nav_app = app.clone();
    let nav_label = label.to_string();
    let builder = WebviewWindowBuilder::new(app, label, url)
        .initialization_script(bridge::init_script(&shell.nonce, baked))
        .background_color(BACKGROUND)
        .on_navigation(move |url| nav_policy(&nav_app, &nav_label, url))
        .on_page_load(page_load);

    #[cfg(desktop)]
    let builder = {
        let new_app = app.clone();
        let dl_app = app.clone();
        let (width, height) = if label == MAIN { (1240.0, 820.0) } else { (1100.0, 760.0) };
        builder
            .title("NASlack")
            .inner_size(width, height)
            .min_inner_size(360.0, 560.0)
            // 파일을 끌어다 놓는 동작은 화면(HTML5)이 직접 받는다
            .disable_drag_drop_handler()
            .on_new_window(move |url, _features| {
                // 새 창은 앱이 직접 연다: 같은 서버면 회의 창, 바깥 주소면 시스템 브라우저
                let app = new_app.clone();
                tauri::async_runtime::spawn(async move {
                    let shell = app.state::<Shell>();
                    if shell.is_connected(&url) {
                        let path = match url.query() {
                            Some(q) => format!("{}?{q}", url.path()),
                            None => url.path().to_string(),
                        };
                        let _ = bridge::open_server_window(&app, &path);
                    } else if !shell.is_home(&url) && external_slot(&shell) {
                        let _ = bridge::open_in_browser(&app, url.as_str());
                    }
                });
                tauri::webview::NewWindowResponse::Deny
            })
            .on_download(move |webview, event| on_download(&dl_app, &webview, event))
    };

    builder.build()
}

/// 내려받기 (데스크톱): 연결된 서버의 파일과 내장 화면의 예시 파일만 "다운로드" 폴더에 저장한다.
#[cfg(desktop)]
fn on_download<R: Runtime>(app: &AppHandle<R>, webview: &tauri::Webview<R>, event: tauri::webview::DownloadEvent<'_>) -> bool {
    use tauri::webview::DownloadEvent;
    let shell = app.state::<Shell>();
    match event {
        DownloadEvent::Requested { url, destination } => {
            trace!("download requested {url} -> {}", destination.display());
            let from_page = matches!(url.scheme(), "blob" | "data") && webview.url().map(|u| shell.is_home(&u) || shell.is_connected(&u)).unwrap_or(false);
            if !shell.is_connected(&url) && !from_page {
                return false;
            }
            // WebView 가 "다운로드" 폴더 안의 겹치지 않는 이름을 골라 준다. 그 밖의 위치면 받지 않는다.
            if !destination.is_absolute() {
                return false;
            }
            let mut live = shell.live();
            if live.downloads.len() > 50 {
                live.downloads.clear();
            }
            live.downloads.insert(url.to_string(), destination.clone());
            true
        }
        DownloadEvent::Finished { url, path, success } => {
            trace!("download finished {url} success={success} path={path:?}");
            // macOS 는 저장 위치를 알려 주지 않아, 시작할 때 적어 둔 값을 쓴다
            let saved = shell.live().downloads.remove(url.as_str());
            let name = path.or(saved).and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string()));
            if let Some(w) = app.get_webview_window(webview.label()) {
                match (success, name) {
                    (true, Some(name)) => toast(&w, &format!("다운로드 폴더에 저장했습니다: {name}")),
                    (true, None) => toast(&w, "다운로드 폴더에 저장했습니다"),
                    (false, _) => toast(&w, "내려받지 못했습니다"),
                }
            }
            true
        }
        _ => true,
    }
}

/// 앱 내장 화면의 주소
fn home_url<R: Runtime>(app: &AppHandle<R>) -> Url {
    // 데스크톱 개발 실행은 Vite 개발 서버(devUrl)가 내장 화면이다
    if tauri::is_dev() && cfg!(desktop) {
        if let Some(url) = app.config().build.dev_url.clone() {
            return url;
        }
    }
    let origin = if cfg!(any(windows, target_os = "android")) { "http://tauri.localhost/" } else { "tauri://localhost/" };
    Url::parse(origin).expect("home url")
}

fn home_webview_url(url: Url) -> WebviewUrl {
    if matches!(url.scheme(), "http" | "https") {
        WebviewUrl::External(url)
    } else {
        WebviewUrl::CustomProtocol(url)
    }
}

/// 연결한 서버의 화면으로 메인 창을 보낸다 (servers.rs `connect` 가 권한을 준 뒤에 부른다).
pub(crate) fn open_server<R: Runtime>(app: &AppHandle<R>, origin: &str, mut url: Url) -> Result<(), String> {
    let shell = app.state::<Shell>();
    let w = app.get_webview_window(MAIN).ok_or("창이 없습니다")?;
    // 창을 만든 뒤에는 심어 둔 스크립트를 바꿀 수 없어, 이번 실행의 값으로 "앱이 연결한 서버"임을 알린다 (init.js)
    url.set_fragment(Some(&format!("k={}", shell.nonce)));
    servers::watch_launch(app, origin);
    w.navigate(url).map_err(|e| e.to_string())
}

pub(crate) fn close_meet_windows<R: Runtime>(app: &AppHandle<R>) {
    for (label, w) in app.webview_windows() {
        if label.starts_with(MEET_PREFIX) {
            let _ = w.close();
        }
    }
}

fn random_nonce() -> String {
    use std::{
        collections::hash_map::RandomState,
        hash::{BuildHasher, Hasher},
    };
    // 표준 라이브러리의 해시 시드는 실행마다 OS 난수로 정해진다
    let mut out = String::new();
    for i in 0..3u8 {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(servers::now_ms());
        h.write_u8(i);
        out.push_str(&format!("{:016x}", h.finish()));
    }
    out
}

fn setup<R: Runtime>(app: &mut tauri::App<R>) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let mut model = servers::load(&handle);

    // 링크로 켜진 경우 (휴대폰 · Windows). macOS 는 켜진 뒤에 on_open_url 로 온다.
    let pending = handle.deep_link().get_current().ok().flatten().and_then(|urls| urls.first().and_then(|u| deeplink::parse(u.as_str())));
    // iOS 는 꺼져 있다가 링크로 켜질 때 위 값이 비어 있다 (ios_launch.rs)
    #[cfg(target_os = "ios")]
    let pending = pending.or_else(|| ios_launch::take().and_then(|link| deeplink::parse(&link)));
    let fast = match (&pending, model.current.clone()) {
        // 지금 서버의 링크: 그 경로로 바로
        (Some(t), Some(cur)) if t.origin == cur && model.mode != Mode::Demo => Some((cur, t.path.clone())),
        (Some(_), _) => None,
        (None, Some(cur)) if model.mode != Mode::Demo => Some((cur, "/c".to_string())),
        _ => None,
    };
    let confirm = pending.as_ref().filter(|_| fast.is_none());
    if confirm.is_some() && model.mode == Mode::Demo {
        model.mode = Mode::None;
        model.demo_logged_in = false;
    }

    let home = home_url(&handle);
    app.manage(Shell::new(home, random_nonce(), model));
    let shell = handle.state::<Shell>();

    // 알림 누르기 · 링크로 열기는 화면(UI) 스레드에서 불릴 수 있다. 처리하면서 창의 주소를 물어보는데,
    // Android 에서는 그 물음이 UI 스레드의 답을 기다리므로 같은 스레드에서 하면 멈췄다가 앱이 죽는다
    // (wry main_pipe 의 GetUrl. 에뮬레이터에서 링크를 열 때마다 죽는 것을 확인). 그래서 늘 다른 스레드로 넘긴다.

    // 알림을 누르면 창을 앞으로 가져오고 그 경로로 간다
    {
        let h = handle.clone();
        let registered = handle.notification().on_action(move |performed| {
            eprintln!("[naslack][dbg] action {:?} id={:?}", performed.action_id(), performed.notification().map(|n| n.id()));
            if performed.action_id() == "tap" {
                let h = h.clone();
                let id = performed.notification().map(|n| n.id());
                tauri::async_runtime::spawn(async move { bridge::on_notice_tap(&h, id) });
            }
        });
        if let Err(e) = registered {
            eprintln!("[naslack] 알림 누르기를 받을 수 없습니다: {e}");
        }
    }
    {
        let h = handle.clone();
        handle.deep_link().on_open_url(move |event| {
            if let Some(url) = event.urls().first() {
                tauri::async_runtime::spawn(deeplink::open(h.clone(), url.to_string()));
            }
        });
    }

    // iOS: 링크로 켜졌을 때 그 링크는 화면이 붙으면서 뒤늦게 온다 (ios_launch.rs). 떠 있을 때 받은 링크와 똑같이 처리한다.
    #[cfg(target_os = "ios")]
    {
        let h = handle.clone();
        ios_launch::on_late(move |link| {
            tauri::async_runtime::spawn(deeplink::open(h.clone(), link));
        });
    }

    let fast_url = fast.as_ref().and_then(|(origin, path)| servers::join(origin, path).map(|u| (origin.clone(), u)));
    match fast_url {
        // 빠른 길: 저장된 서버의 화면을 곧바로 띄우고, 서버가 살아 있는지는 옆에서 확인한다
        Some((origin, url)) if shell.attach(&handle, &origin).is_ok() => {
            build_window(&handle, MAIN, WebviewUrl::External(url), &[origin.clone()])?;
            servers::watch_launch(&handle, &origin);
        }
        _ => {
            let fragment = confirm.map(deeplink::confirm_fragment);
            build_window(&handle, MAIN, home_webview_url(shell.home_with(None, fragment.as_deref())), &[])?;
        }
    }
    #[cfg(feature = "selftest")]
    selftest::start(&handle);
    Ok(())
}

#[cfg(desktop)]
fn app_menu<R: Runtime>(handle: &AppHandle<R>) -> tauri::Result<tauri::menu::Menu<R>> {
    use tauri::menu::{Menu, MenuItemBuilder, SubmenuBuilder};
    let menu = Menu::default(handle)?;
    let server = SubmenuBuilder::new(handle, "서버")
        .item(&MenuItemBuilder::with_id("switch-server", "서버 바꾸기…").build(handle)?)
        .item(&MenuItemBuilder::with_id("reload", "새로 고침").accelerator("CmdOrCtrl+R").build(handle)?)
        .build()?;
    // 창 · 도움말 메뉴 앞에 둔다
    let count = menu.items()?.len();
    menu.insert(&server, count.saturating_sub(2))?;
    Ok(menu)
}

#[cfg(desktop)]
fn on_menu<R: Runtime>(app: &AppHandle<R>, id: &str) {
    match id {
        "switch-server" => bridge::go_servers(app),
        "reload" => {
            let windows = app.webview_windows();
            let target = windows.values().find(|w| w.is_focused().unwrap_or(false)).or_else(|| windows.get(MAIN));
            if let Some(w) = target {
                let _ = w.reload();
            }
        }
        _ => {}
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    probe::install_crypto();

    let builder = tauri::Builder::default();

    // 앱은 하나만 띄운다: 두 번째 실행(링크로 열기 포함)은 이미 떠 있는 창으로 넘긴다. 가장 먼저 등록해야 한다.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| bridge::focus_main(app)))
        // 창 크기 · 위치를 기억한다. "숨김"은 기억하지 않는다 (Dock 으로 닫아 둔 채 끝내도 다음에는 창이 보여야 한다).
        .plugin(tauri_plugin_window_state::Builder::new().with_state_flags(tauri_plugin_window_state::StateFlags::all() & !tauri_plugin_window_state::StateFlags::VISIBLE).build())
        .menu(app_menu)
        .on_menu_event(|app, event| on_menu(app, event.id().as_ref()));

    let app = builder
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_notification::init())
        // 링크 처리는 앱이 직접 한다 (init.js · nav_policy): 플러그인이 화면에 심는 스크립트는 끈다
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .plugin(tauri_plugin_deep_link::init())
        .invoke_handler(tauri::generate_handler![
            servers::shell_state,
            servers::servers_list,
            servers::server_remove,
            servers::probe_server,
            servers::connect,
            servers::enter_demo,
            servers::exit_demo,
            bridge::app_ready,
            bridge::app_info,
            bridge::notify,
            bridge::set_badge,
            bridge::open_external,
            bridge::open_window,
            bridge::switch_server,
        ])
        .on_window_event(|window, event| match event {
            // macOS: 창을 닫아도 앱은 Dock 에 남아 알림을 계속 받는다
            #[cfg(target_os = "macos")]
            tauri::WindowEvent::CloseRequested { api, .. } if window.label() == MAIN => {
                api.prevent_close();
                let _ = window.hide();
            }
            // 메인 창이 사라지면 회의 창만 남지 않게 앱을 끝낸다
            tauri::WindowEvent::Destroyed if window.label() == MAIN => {
                window.app_handle().exit(0);
            }
            _ => {}
        })
        .setup(setup)
        .build(tauri::generate_context!())
        .expect("NASlack 앱을 시작하지 못했습니다");

    #[cfg(target_os = "ios")]
    ios_launch::install();

    app.run(|_app, _event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = _event {
            bridge::focus_main(_app);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_download_shape() {
        let u = |s: &str| Url::parse(s).unwrap();
        assert!(is_raw_download(&u("https://a.example/api/files/f_1/raw?download=1")));
        assert!(is_raw_download(&u("https://a.example/api/files/f_1/raw?v=2&download=1")));
        assert!(!is_raw_download(&u("https://a.example/api/files/f_1/raw")));
        assert!(!is_raw_download(&u("https://a.example/api/files/f_1/raw?download=0")));
        assert!(!is_raw_download(&u("https://a.example/api/files/f_1/thumb?download=1")));
        assert!(!is_raw_download(&u("https://a.example/api/files//raw?download=1")));
        assert!(!is_raw_download(&u("https://a.example/c/files/f_1/raw?download=1")));
    }

    #[test]
    fn nonce_is_long_and_changes() {
        let a = random_nonce();
        let b = random_nonce();
        assert_eq!(a.len(), 48);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }
}
