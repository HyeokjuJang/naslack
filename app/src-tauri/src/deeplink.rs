//! 링크로 열기: `naslack://open?server=<origin>&path=/invite/<토큰>`
//!
//! 바깥에서 들어오는 값이라 그대로 믿지 않는다. 주소는 http/https origin 이어야 하고 경로는 화면 경로여야 한다.
//! 지금 연결된 서버면 그 안에서 이동만 하고, 다른 서버면 확인 화면(`#open=…`)을 거친 뒤에야 연결한다.

use tauri::{AppHandle, Manager, Runtime, Url};

use crate::{
    bridge,
    probe,
    servers::{self, Mode, Shell, MAIN},
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub origin: String,
    pub path: String,
}

/// 링크를 읽는다. 조금이라도 이상하면 None (아무 일도 하지 않는다).
pub fn parse(link: &str) -> Option<Target> {
    if link.len() > 4096 {
        return None;
    }
    let url = Url::parse(link).ok()?;
    if url.scheme() != "naslack" || url.host_str() != Some("open") || !matches!(url.path(), "" | "/") {
        return None;
    }
    let mut server = None;
    let mut path = None;
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "server" if server.is_none() => server = Some(v.into_owned()),
            "path" if path.is_none() => path = Some(v.into_owned()),
            _ => {}
        }
    }
    // 끝의 `/` 하나까지는 봐준다 (location.origin 을 손으로 고쳐 적은 링크)
    let server = server?;
    let server = server.strip_suffix('/').unwrap_or(&server);
    let origin = probe::parse_origin(server)?.origin().ascii_serialization();
    let path = path.filter(|p| !p.is_empty()).unwrap_or_else(|| "/".into());
    if !servers::entry_path(&path) {
        return None;
    }
    Some(Target { origin, path })
}

fn encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// 확인 화면의 해시 값 (web/src/shell/Onboarding.tsx `parseOpen` 이 읽는다)
pub fn confirm_fragment(t: &Target) -> String {
    format!("open={}", encode(&format!("server={}&path={}", encode(&t.origin), encode(&t.path))))
}

/// 바깥에서 들어온 링크를 처리한다. 화면(UI) 스레드가 아닌 곳에서 돌아야 한다 (lib.rs `setup` 의 설명).
///
/// 앱이 링크로 막 켜진 경우, 메인 창의 첫 문서가 뜨기 시작할 때까지 기다린다 (최대 5초).
/// 그 전에 보낸 이동은 첫 화면에 덮여 사라진다 (Android 에뮬레이터에서 확인).
pub async fn open<R: Runtime>(app: AppHandle<R>, link: String) {
    use std::sync::atomic::Ordering;
    for _ in 0..50 {
        if crate::MAIN_STARTED.load(Ordering::Relaxed) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    handle(&app, &link);
}

pub fn handle<R: Runtime>(app: &AppHandle<R>, link: &str) {
    let Some(target) = parse(link) else {
        crate::trace!("deeplink ignored");
        eprintln!("[naslack] 읽을 수 없는 링크를 무시했습니다");
        return;
    };
    crate::trace!("deeplink {} {}", target.origin, target.path);
    let shell = app.state::<Shell>();
    let Some(w) = app.get_webview_window(MAIN) else { return };
    bridge::focus_main(app);

    // 지금 연결된 서버의 링크: 그 안에서 이동만 한다.
    // 창이 내장 화면에 있을 때만 아래의 확인 화면으로 보낸다. 앱이 링크로 막 켜져 서버 화면을 불러오는 중이면
    // 창의 주소가 아직 비어 있을 수 있는데 (Android 에서 확인), 그때도 같은 서버이므로 그 주소로 바로 간다.
    let at_home = w.url().map(|u| shell.is_home(&u)).unwrap_or(false);
    if !at_home && shell.connected().as_deref() == Some(target.origin.as_str()) {
        // 대화 링크는 화면 안에서 바로 이동한다. 초대 · 참여 링크는 로그인 전에도 열려야 하므로
        // (이동 알림은 로그인한 화면만 듣는다) 그 주소를 새로 불러온다.
        let in_app = shell.live().ready && (target.path == "/c" || target.path.starts_with("/c/"));
        if in_app {
            bridge::navigate_event(app, &target.path);
        } else if let Some(url) = servers::join(&target.origin, &target.path) {
            let _ = w.navigate(url);
        }
        return;
    }

    // 다른 서버: 확인 화면으로. 데모 중이었다면 데모를 끝낸다 (내장 화면이 확인 화면을 그려야 하므로).
    let was_demo = {
        let mut model = shell.model();
        let demo = model.mode == Mode::Demo;
        model.mode = Mode::None;
        model.demo_logged_in = false;
        demo
    };
    if was_demo {
        shell.save(app);
    }
    shell.detach();
    crate::close_meet_windows(app);
    // 데모 화면은 해시만 바뀌어서는 다시 그려지지 않으므로 주소를 달리해 새로 불러온다
    let query = was_demo.then(|| format!("t={}", servers::now_ms()));
    let _ = w.navigate(shell.home_with(query.as_deref(), Some(&confirm_fragment(&target))));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(origin: &str, path: &str) -> Option<Target> {
        Some(Target { origin: origin.into(), path: path.into() })
    }

    #[test]
    fn good_links() {
        assert_eq!(parse("naslack://open?server=https%3A%2F%2Facme.ts.net&path=%2Finvite%2FabcDEF"), t("https://acme.ts.net", "/invite/abcDEF"));
        assert_eq!(parse("naslack://open?server=https://acme.ts.net&path=/join/xyz"), t("https://acme.ts.net", "/join/xyz"));
        assert_eq!(parse("naslack://open/?server=http%3A%2F%2F192.168.0.10%3A8787&path=%2Fc"), t("http://192.168.0.10:8787", "/c"));
        assert_eq!(parse("naslack://open?server=https%3A%2F%2Facme.ts.net"), t("https://acme.ts.net", "/"));
        assert_eq!(parse("naslack://open?server=https%3A%2F%2Facme.ts.net%2F&path="), t("https://acme.ts.net", "/"));
        // 공개 호스트의 http 도 여기서는 읽힌다: 확인 화면의 연결 확인이 "HTTPS 주소가 필요합니다"로 막는다
        assert_eq!(parse("naslack://open?server=http%3A%2F%2Fexample.com&path=%2Fc"), t("http://example.com", "/c"));
    }

    #[test]
    fn bad_links() {
        for link in [
            "",
            "naslack://open",
            "naslack://open?path=/c",
            "naslack://other?server=https://a.example",
            "naslack://open/extra?server=https://a.example",
            "https://open?server=https://a.example",
            "naslack://open?server=a.example&path=/c",
            "naslack://open?server=ftp://a.example&path=/c",
            "naslack://open?server=javascript:alert(1)&path=/c",
            "naslack://open?server=https://user:pw@a.example&path=/c",
            "naslack://open?server=https://a.example/evil&path=/c",
            "naslack://open?server=https://a.example?x=1&path=/c",
            "naslack://open?server=tauri://localhost&path=/",
            "naslack://open?server=https://a.example&path=c",
            "naslack://open?server=https://a.example&path=//evil.example",
            "naslack://open?server=https://a.example&path=https://evil.example",
            "naslack://open?server=https://a.example&path=/x%3Fnext%3Dhttps%3A%2F%2Fevil.example",
            "naslack://open?server=https://a.example&path=/%5Cevil.example",
            "naslack://open?server=https://a.example&path=/c%23k%3Dnonce",
            "naslack://open?server=https://a.example&path=/api/auth/logout",
            "naslack://open?server=https://a.example&path=/a%0Ab",
        ] {
            assert_eq!(parse(link), None, "{link}");
        }
        assert_eq!(parse(&format!("naslack://open?server=https://a.example&path=/{}", "a".repeat(5000))), None);
    }

    #[test]
    fn confirm_fragment_round_trips_like_the_web_side() {
        let target = Target { origin: "http://192.168.0.10:8787".into(), path: "/invite/a b&c=d".into() };
        let frag = confirm_fragment(&target);
        assert!(frag.starts_with("open="));
        // Onboarding.parseOpen: decodeURIComponent 한 번, 그다음 URLSearchParams
        let inner = url::form_urlencoded::parse(frag["open=".len()..].as_bytes()).next().map(|(k, _)| k.into_owned()).unwrap();
        let pairs: Vec<(String, String)> = url::form_urlencoded::parse(inner.as_bytes()).into_owned().collect();
        assert_eq!(pairs, [("server".to_string(), target.origin.clone()), ("path".to_string(), target.path.clone())]);
        assert!(!frag.contains('#') && !frag.contains(' ') && !frag.contains('&'));
    }
}
