//! 서버 주소 다듬기와 연결 확인.
//!
//! 규칙은 web/src/shell/state.ts 의 `candidates` / `isPrivateHost` 와 같다 (브라우저 개발용 대체 구현).
//! TLS 인증서는 항상 검증한다. 검증에 실패하면 `tls_untrusted` 로 알릴 뿐, 검증을 끄고 다시 시도하지 않는다.

use std::{error::Error as StdError, time::Duration};

use serde::Serialize;
use url::{Host, Url};

/// 연결 확인 한 번의 제한 시간
const PROBE_TIMEOUT: Duration = Duration::from_secs(6);
/// 앱을 켤 때 서버가 살아 있는지 보는 제한 시간
const HEALTH_TIMEOUT: Duration = Duration::from_secs(5);
/// 응답 본문은 이만큼만 읽는다 (NASlack 의 응답은 수백 바이트다)
const MAX_BODY: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeError {
    Dns,
    Timeout,
    Refused,
    NotNaslack,
    TlsUntrusted,
    CleartextBlocked,
}

impl ProbeError {
    pub fn code(self) -> &'static str {
        match self {
            ProbeError::Dns => "dns",
            ProbeError::Timeout => "timeout",
            ProbeError::Refused => "refused",
            ProbeError::NotNaslack => "not_naslack",
            ProbeError::TlsUntrusted => "tls_untrusted",
            ProbeError::CleartextBlocked => "cleartext_blocked",
        }
    }

    /// 후보 주소가 여럿일 때 어느 실패를 보여 줄지: 사용자가 고칠 수 있는 정보가 많은 쪽이 먼저다.
    fn rank(self) -> u8 {
        match self {
            ProbeError::TlsUntrusted => 6,
            ProbeError::NotNaslack => 5,
            ProbeError::CleartextBlocked => 4,
            ProbeError::Timeout => 3,
            ProbeError::Refused => 2,
            ProbeError::Dns => 1,
        }
    }
}

/// `probe_server` 가 화면에 돌려주는 값. state.ts 의 `ProbeResult` 와 같은 모양이다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum ProbeResult {
    #[serde(rename_all = "camelCase")]
    Ok {
        ok: bool,
        origin: String,
        workspace_name: String,
        version: Option<String>,
        needs_setup: bool,
        warnings: Vec<&'static str>,
    },
    Fail {
        ok: bool,
        error: ProbeError,
        #[serde(skip_serializing_if = "Option::is_none")]
        origin: Option<String>,
    },
}

impl ProbeResult {
    fn fail(error: ProbeError, origin: Option<String>) -> Self {
        ProbeResult::Fail { ok: false, error, origin }
    }

    pub fn ok_origin(&self) -> Option<&str> {
        match self {
            ProbeResult::Ok { origin, .. } => Some(origin),
            ProbeResult::Fail { .. } => None,
        }
    }
}

/* ───────── 주소 ───────── */

/// 사내망 주소인지: 사설 IP 대역, Tailscale(100.64/10), 링크 로컬, localhost, *.local, 점 없는 이름.
/// 이런 주소에만 암호화되지 않은 http 를 허용한다.
pub fn is_private_host(host: &Host<&str>) -> bool {
    match host {
        Host::Ipv4(ip) => {
            let [a, b, ..] = ip.octets();
            a == 10 || a == 127 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168) || (a == 100 && (64..=127).contains(&b)) || (a == 169 && b == 254)
        }
        Host::Ipv6(ip) => {
            let first = ip.segments()[0];
            ip.is_loopback() || (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80
        }
        Host::Domain(name) => {
            let h = name.trim_end_matches('.').to_ascii_lowercase();
            h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") || (!h.is_empty() && !h.contains('.'))
        }
    }
}

/// 이미 정리된 origin 문자열(`https://host[:port]`)인지 확인하고 파싱한다.
/// 경로 · 쿼리 · 계정 정보가 붙었거나 http/https 가 아니면 None.
pub fn parse_origin(origin: &str) -> Option<Url> {
    let url = Url::parse(origin).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return None;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    (url.origin().ascii_serialization() == origin).then_some(url)
}

/// http 주소를 써도 되는지 (사내망 주소만)
pub fn cleartext_allowed(url: &Url) -> bool {
    url.scheme() != "http" || url.host().map(|h| is_private_host(&h)).unwrap_or(false)
}

/// 연결해도 되는 origin 인지: 정리된 http(s) origin 이고, http 라면 사내망 주소여야 한다.
pub fn allowed_origin(origin: &str) -> bool {
    parse_origin(origin).map(|u| cleartext_allowed(&u)).unwrap_or(false)
}

fn explicit_scheme(text: &str) -> Option<String> {
    let (scheme, _) = text.split_once("://")?;
    let mut chars = scheme.chars();
    let first = chars.next()?;
    if !first.is_ascii_alphabetic() || !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-')) {
        return None;
    }
    Some(scheme.to_ascii_lowercase())
}

/// 입력한 주소로 시도할 origin 목록. 주소로 읽을 수 없으면 빈 목록.
///
/// - 스킴을 적었으면 그 origin 하나.
/// - 공개 호스트는 https 하나.
/// - 사내망 주소를 주소만 적었으면 https 다음 http 를 차례로 (포트가 없으면 기본 포트 8443 / 8787).
pub fn candidates(input: &str) -> Vec<String> {
    let text = input.trim();
    if text.is_empty() || text.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Vec::new();
    }
    let scheme = explicit_scheme(text);
    if let Some(s) = &scheme {
        if s != "http" && s != "https" {
            return Vec::new();
        }
    }
    let parsed = if scheme.is_some() { Url::parse(text) } else { Url::parse(&format!("https://{text}")) };
    let Ok(url) = parsed else { return Vec::new() };
    let Some(host) = url.host() else { return Vec::new() };
    if !url.username().is_empty() || url.password().is_some() {
        return Vec::new();
    }
    let origin = url.origin().ascii_serialization();
    if scheme.is_some() || !is_private_host(&host) {
        return vec![origin];
    }
    // `Host` 의 표시는 IPv6 에 대괄호를 붙여 준다
    let host = host.to_string();
    match url.port() {
        Some(port) => vec![format!("https://{host}:{port}"), format!("http://{host}:{port}")],
        None => vec![format!("https://{host}:8443"), format!("http://{host}:8787")],
    }
}

/* ───────── 실패 가려내기 ───────── */

/// 오류 하나와 그 안팎의 원인을 모두 방문한다. `io::Error` 는 감싼 오류를 `source()` 로 내주지 않아 따로 들여다본다.
fn walk<'a>(err: &'a (dyn StdError + 'static), depth: u8, visit: &mut dyn FnMut(&'a (dyn StdError + 'static))) {
    if depth > 16 {
        return;
    }
    visit(err);
    if let Some(inner) = err.downcast_ref::<std::io::Error>().and_then(|io| io.get_ref()) {
        walk(inner, depth + 1, visit);
    }
    if let Some(source) = err.source() {
        walk(source, depth + 1, visit);
    }
}

/// 오류와 그 원인들을 훑어 실패 종류를 정한다.
pub fn classify(err: &(dyn StdError + 'static), timed_out: bool) -> ProbeError {
    if timed_out {
        return ProbeError::Timeout;
    }
    let mut text = String::new();
    let mut cert = false;
    let mut tls_protocol = false;
    let mut io_kind = None;
    walk(err, 0, &mut |e| {
        match e.downcast_ref::<rustls::Error>() {
            // 인증서를 기기가 믿지 못함: 자체 서명, 만료, 이름 불일치 등
            Some(rustls::Error::InvalidCertificate(_) | rustls::Error::NoCertificatesPresented) => cert = true,
            Some(_) => tls_protocol = true,
            None => {}
        }
        if let Some(io) = e.downcast_ref::<std::io::Error>() {
            if io.get_ref().is_none() || !matches!(io.kind(), std::io::ErrorKind::Other | std::io::ErrorKind::InvalidData) {
                io_kind.get_or_insert(io.kind());
            }
        }
        text.push_str(&e.to_string().to_ascii_lowercase());
        text.push('\n');
    });
    if cert || text.contains("invalid peer certificate") || text.contains("certificate verify failed") {
        return ProbeError::TlsUntrusted;
    }
    if text.contains("dns error") || text.contains("failed to lookup address") || text.contains("nodename nor servname") || text.contains("name or service not known") || text.contains("no such host") {
        return ProbeError::Dns;
    }
    if tls_protocol {
        // TLS 로 말을 걸었는데 TLS 가 아닌 답이 왔다 (http 포트에 https 로 접속한 경우 등)
        return ProbeError::NotNaslack;
    }
    match io_kind {
        Some(std::io::ErrorKind::TimedOut) => ProbeError::Timeout,
        _ => ProbeError::Refused,
    }
}

fn classify_reqwest(err: &reqwest::Error) -> ProbeError {
    classify(err, err.is_timeout())
}

/* ───────── HTTP ───────── */

/// rustls 가 쓸 암호 구현을 한 번 정해 둔다 (ring). 여러 번 불러도 된다.
pub fn install_crypto() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

fn client(timeout: Duration) -> Result<reqwest::Client, ProbeError> {
    install_crypto();
    let builder = reqwest::Client::builder()
        .timeout(timeout)
        .connect_timeout(timeout)
        // 확인한 origin 이 실제로 답한 origin 이어야 하므로 다른 곳으로 따라가지 않는다
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("NASlack-App/", env!("CARGO_PKG_VERSION")));
    #[cfg(target_os = "android")]
    let builder = builder.tls_backend_preconfigured(android_tls());
    builder.build().map_err(|_| ProbeError::Refused)
}

/// Android: 내장된 공인 루트 인증서로 검증한다 (검증을 끄는 것이 아니다).
#[cfg(target_os = "android")]
fn android_tls() -> rustls::ClientConfig {
    let roots = rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
    rustls::ClientConfig::builder().with_root_certificates(roots).with_no_client_auth()
}

struct Reply {
    status: u16,
    json: Option<serde_json::Value>,
}

async fn get_json(client: &reqwest::Client, url: &str) -> Result<Reply, ProbeError> {
    let mut res = client.get(url).header("accept", "application/json").send().await.map_err(|e| classify_reqwest(&e))?;
    let status = res.status().as_u16();
    let mut body: Vec<u8> = Vec::new();
    loop {
        match res.chunk().await {
            Ok(Some(chunk)) => {
                if body.len() + chunk.len() > MAX_BODY {
                    return Ok(Reply { status, json: None });
                }
                body.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(e) => return Err(classify_reqwest(&e)),
        }
    }
    Ok(Reply { status, json: serde_json::from_slice(&body).ok() })
}

fn text_of(v: &serde_json::Value, key: &str) -> String {
    v.get(key).and_then(|x| x.as_str()).unwrap_or("").chars().take(200).collect()
}

async fn probe_origin(origin: &str) -> ProbeResult {
    let Some(url) = parse_origin(origin) else {
        return ProbeResult::fail(ProbeError::Dns, None);
    };
    if !cleartext_allowed(&url) {
        return ProbeResult::fail(ProbeError::CleartextBlocked, Some(origin.to_string()));
    }
    let warnings: Vec<&'static str> = if url.scheme() == "http" { vec!["insecure_http"] } else { Vec::new() };
    let fail = |e: ProbeError| ProbeResult::fail(e, Some(origin.to_string()));
    let client = match client(PROBE_TIMEOUT) {
        Ok(c) => c,
        Err(e) => return fail(e),
    };

    let info = match get_json(&client, &format!("{origin}/api/app-info")).await {
        Ok(r) => r,
        Err(e) => return fail(e),
    };
    if info.status == 200 {
        if let Some(j) = info.json.as_ref().filter(|j| j.get("app").and_then(|a| a.as_str()) == Some("naslack")) {
            return ProbeResult::Ok {
                ok: true,
                origin: origin.to_string(),
                workspace_name: text_of(j, "workspaceName"),
                version: j.get("version").and_then(|v| v.as_str()).map(|s| s.chars().take(40).collect()),
                needs_setup: j.get("needsSetup").and_then(|v| v.as_bool()).unwrap_or(false),
                warnings,
            };
        }
        return fail(ProbeError::NotNaslack);
    }
    if info.status != 404 {
        return fail(ProbeError::NotNaslack);
    }
    // 0.3.0 이전 서버: 로그인 상태 응답의 모양으로 알아본다
    let status = match get_json(&client, &format!("{origin}/api/auth/status")).await {
        Ok(r) => r,
        Err(e) => return fail(e),
    };
    match status.json.as_ref().filter(|j| status.status == 200 && j.get("needsSetup").is_some() && j.get("workspaceName").is_some()) {
        Some(j) => ProbeResult::Ok {
            ok: true,
            origin: origin.to_string(),
            workspace_name: text_of(j, "workspaceName"),
            version: None,
            needs_setup: j.get("needsSetup").and_then(|v| v.as_bool()).unwrap_or(false),
            warnings,
        },
        None => fail(ProbeError::NotNaslack),
    }
}

/// 입력한 주소가 NASlack 서버인지 확인한다. 후보가 여럿이면 차례로 시도해 처음 성공한 것을 돌려준다.
pub async fn probe(input: &str) -> ProbeResult {
    let list = candidates(input);
    if list.is_empty() {
        return ProbeResult::fail(ProbeError::Dns, None);
    }
    let mut worst: Option<ProbeResult> = None;
    for origin in &list {
        let r = probe_origin(origin).await;
        if r.ok_origin().is_some() {
            return r;
        }
        let better = match (&worst, &r) {
            (Some(ProbeResult::Fail { error: old, .. }), ProbeResult::Fail { error: new, .. }) => new.rank() > old.rank(),
            _ => true,
        };
        if better {
            worst = Some(r);
        }
    }
    worst.unwrap_or_else(|| ProbeResult::fail(ProbeError::Dns, None))
}

/// 저장된 서버가 지금 답하는지 본다 (앱을 켤 때의 감시용).
pub async fn health(origin: &str) -> Result<(), ProbeError> {
    let url = parse_origin(origin).ok_or(ProbeError::Dns)?;
    if !cleartext_allowed(&url) {
        return Err(ProbeError::CleartextBlocked);
    }
    let client = client(HEALTH_TIMEOUT)?;
    let res = client.get(format!("{origin}/api/health")).send().await.map_err(|e| classify_reqwest(&e))?;
    // 답이 오기만 하면 살아 있는 것이다. 서버가 아닌 무언가(프록시의 5xx 등)만 실패로 본다.
    if res.status().is_server_error() {
        return Err(ProbeError::Refused);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fmt,
        io::{Read, Write},
        net::TcpListener,
    };

    fn c(input: &str) -> Vec<String> {
        candidates(input)
    }

    #[test]
    fn public_host_uses_https_and_drops_path() {
        assert_eq!(c("acme.ts.net"), ["https://acme.ts.net"]);
        assert_eq!(c("  chat.example.com/login?x=1#y "), ["https://chat.example.com"]);
        assert_eq!(c("chat.example.com:8443"), ["https://chat.example.com:8443"]);
        assert_eq!(c("CHAT.Example.COM"), ["https://chat.example.com"]);
        // 기본 포트는 origin 에서 빠진다
        assert_eq!(c("https://chat.example.com:443/c/abc"), ["https://chat.example.com"]);
    }

    #[test]
    fn explicit_scheme_is_kept() {
        assert_eq!(c("http://192.168.0.10:8787/c"), ["http://192.168.0.10:8787"]);
        assert_eq!(c("https://192.168.0.10"), ["https://192.168.0.10"]);
        assert_eq!(c("HTTP://nas.local"), ["http://nas.local"]);
        assert_eq!(c("http://example.com"), ["http://example.com"]);
    }

    #[test]
    fn bare_private_host_tries_https_then_http() {
        assert_eq!(c("192.168.0.10"), ["https://192.168.0.10:8443", "http://192.168.0.10:8787"]);
        assert_eq!(c("192.168.0.10:9000"), ["https://192.168.0.10:9000", "http://192.168.0.10:9000"]);
        assert_eq!(c("macmini.local"), ["https://macmini.local:8443", "http://macmini.local:8787"]);
        assert_eq!(c("macmini"), ["https://macmini:8443", "http://macmini:8787"]);
        assert_eq!(c("localhost:8787"), ["https://localhost:8787", "http://localhost:8787"]);
        assert_eq!(c("100.101.102.103"), ["https://100.101.102.103:8443", "http://100.101.102.103:8787"]);
        assert_eq!(c("[::1]"), ["https://[::1]:8443", "http://[::1]:8787"]);
    }

    #[test]
    fn unreadable_input_gives_nothing() {
        assert!(c("").is_empty());
        assert!(c("   ").is_empty());
        assert!(c("my server").is_empty());
        assert!(c("ftp://example.com").is_empty());
        assert!(c("javascript://example.com/%0aalert(1)").is_empty());
        assert!(c("file:///etc/passwd").is_empty());
        assert!(c("user:pw@example.com").is_empty());
        assert!(c("https://user@example.com").is_empty());
        assert!(c("https://").is_empty());
    }

    fn private(host: &str) -> bool {
        let url = Url::parse(&format!("http://{host}/")).unwrap();
        is_private_host(&url.host().unwrap())
    }

    #[test]
    fn private_ranges() {
        for h in ["10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.1.1", "100.64.0.1", "100.127.255.254", "169.254.1.1", "127.0.0.1", "localhost", "a.localhost", "nas.local", "macmini", "[::1]", "[fd12:3456::1]", "[fe80::1]"] {
            assert!(private(h), "{h} 는 사내망 주소여야 한다");
        }
        for h in ["8.8.8.8", "172.32.0.1", "172.15.0.1", "100.63.0.1", "100.128.0.1", "192.169.0.1", "example.com", "acme.ts.net", "local.example.com", "10.0.0.1.example.com", "[2001:db8::1]"] {
            assert!(!private(h), "{h} 는 공개 주소여야 한다");
        }
        // 숫자를 다르게 적어도 같은 주소로 읽는다
        assert!(private("0x7f.1"));
        assert!(private("2130706433"));
    }

    #[test]
    fn origin_rules() {
        assert!(allowed_origin("https://chat.example.com"));
        assert!(allowed_origin("https://chat.example.com:8443"));
        assert!(allowed_origin("http://192.168.0.10:8787"));
        assert!(allowed_origin("http://localhost:8787"));
        // 공개 호스트에 http
        assert!(!allowed_origin("http://chat.example.com"));
        // origin 이 아닌 것
        assert!(!allowed_origin("https://chat.example.com/"));
        assert!(!allowed_origin("https://chat.example.com/c"));
        assert!(!allowed_origin("https://user@chat.example.com"));
        assert!(!allowed_origin("HTTPS://chat.example.com"));
        assert!(!allowed_origin("https://chat.example.com:443"));
        assert!(!allowed_origin("tauri://localhost"));
        assert!(!allowed_origin("file:///tmp"));
        assert!(!allowed_origin(""));
    }

    /* ── 실패 가려내기: 만든 오류 ── */

    #[derive(Debug)]
    struct Wrap(&'static str, Option<Box<dyn StdError + 'static>>);
    impl fmt::Display for Wrap {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str(self.0)
        }
    }
    impl StdError for Wrap {
        fn source(&self) -> Option<&(dyn StdError + 'static)> {
            self.1.as_deref()
        }
    }
    fn wrap(msg: &'static str, inner: impl StdError + 'static) -> Wrap {
        Wrap(msg, Some(Box::new(inner)))
    }

    #[test]
    fn classify_made_errors() {
        use std::io::{Error as Io, ErrorKind};
        assert_eq!(classify(&Wrap("anything", None), true), ProbeError::Timeout);
        assert_eq!(classify(&wrap("error sending request", wrap("client error (Connect)", Io::from(ErrorKind::ConnectionRefused))), false), ProbeError::Refused);
        assert_eq!(classify(&wrap("error sending request", Io::from(ErrorKind::TimedOut)), false), ProbeError::Timeout);
        assert_eq!(classify(&wrap("error sending request", wrap("dns error", Io::other("failed to lookup address information: nodename nor servname provided, or not known"))), false), ProbeError::Dns);
        let cert = rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer);
        assert_eq!(classify(&wrap("error sending request", Io::other(cert.clone())), false), ProbeError::TlsUntrusted);
        assert_eq!(classify(&wrap("error sending request", cert), false), ProbeError::TlsUntrusted);
        let expired = rustls::Error::InvalidCertificate(rustls::CertificateError::Expired);
        assert_eq!(classify(&wrap("x", Io::other(expired)), false), ProbeError::TlsUntrusted);
        let garbage = rustls::Error::InvalidMessage(rustls::InvalidMessage::InvalidContentType);
        assert_eq!(classify(&wrap("x", Io::other(garbage.clone())), false), ProbeError::NotNaslack);
        // reqwest 가 실제로 주는 모양: io::Error 안의 io::Error 안의 rustls 오류
        assert_eq!(classify(&wrap("client error (Connect)", Io::other(Io::new(ErrorKind::InvalidData, garbage))), false), ProbeError::NotNaslack);
        let unknown = rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer);
        assert_eq!(classify(&wrap("client error (Connect)", Io::other(Io::new(ErrorKind::InvalidData, unknown))), false), ProbeError::TlsUntrusted);
        assert_eq!(classify(&Wrap("something else", None), false), ProbeError::Refused);
    }

    #[test]
    fn result_json_shape_matches_the_web_side() {
        let ok = ProbeResult::Ok { ok: true, origin: "https://a.example".into(), workspace_name: "한빛".into(), version: None, needs_setup: false, warnings: vec!["insecure_http"] };
        assert_eq!(
            serde_json::to_value(&ok).unwrap(),
            serde_json::json!({"ok": true, "origin": "https://a.example", "workspaceName": "한빛", "version": null, "needsSetup": false, "warnings": ["insecure_http"]})
        );
        let fail = ProbeResult::fail(ProbeError::TlsUntrusted, Some("https://a.example".into()));
        assert_eq!(serde_json::to_value(&fail).unwrap(), serde_json::json!({"ok": false, "error": "tls_untrusted", "origin": "https://a.example"}));
        let fail = ProbeResult::fail(ProbeError::CleartextBlocked, None);
        assert_eq!(serde_json::to_value(&fail).unwrap(), serde_json::json!({"ok": false, "error": "cleartext_blocked"}));
        for e in [ProbeError::Dns, ProbeError::Timeout, ProbeError::Refused, ProbeError::NotNaslack, ProbeError::TlsUntrusted, ProbeError::CleartextBlocked] {
            assert_eq!(serde_json::to_value(e).unwrap(), serde_json::json!(e.code()));
        }
    }

    /* ── 실제 소켓으로 ── */

    /// 요청 경로를 받아 (상태, 본문)을 돌려주는 작은 HTTP 서버. 돌려주는 값은 포트.
    fn serve(handler: impl Fn(&str) -> (u16, &'static str) + Send + 'static) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { continue };
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                let path = head.split_whitespace().nth(1).unwrap_or("/").to_string();
                let (status, body) = handler(&path);
                let _ = write!(s, "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
            }
        });
        port
    }

    fn closed_port() -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    }

    #[tokio::test]
    async fn probe_app_info() {
        let port = serve(|path| match path {
            "/api/app-info" => (200, r#"{"app":"naslack","version":"0.3.0","workspaceName":"한빛디자인","needsSetup":false,"appBridge":1}"#),
            _ => (404, "{}"),
        });
        let r = probe(&format!("http://127.0.0.1:{port}")).await;
        assert_eq!(
            r,
            ProbeResult::Ok { ok: true, origin: format!("http://127.0.0.1:{port}"), workspace_name: "한빛디자인".into(), version: Some("0.3.0".into()), needs_setup: false, warnings: vec!["insecure_http"] }
        );
        assert!(health(&format!("http://127.0.0.1:{port}")).await.is_ok());
    }

    #[tokio::test]
    async fn probe_old_server_falls_back_to_auth_status() {
        let port = serve(|path| match path {
            "/api/auth/status" => (200, r#"{"needsSetup":true,"workspaceName":"NASlack","sso":null,"passwordLogin":true}"#),
            _ => (404, r#"{"error":"not found"}"#),
        });
        let r = probe(&format!("http://127.0.0.1:{port}")).await;
        assert_eq!(r, ProbeResult::Ok { ok: true, origin: format!("http://127.0.0.1:{port}"), workspace_name: "NASlack".into(), version: None, needs_setup: true, warnings: vec!["insecure_http"] });
    }

    #[tokio::test]
    async fn probe_bare_private_address_reaches_http_candidate() {
        let port = serve(|path| match path {
            "/api/app-info" => (200, r#"{"app":"naslack","version":"0.3.0","workspaceName":"W","needsSetup":false}"#),
            _ => (404, "{}"),
        });
        // https 후보는 TLS 가 아닌 답을 받고, http 후보가 성공한다
        let r = probe(&format!("127.0.0.1:{port}")).await;
        assert_eq!(r.ok_origin(), Some(format!("http://127.0.0.1:{port}").as_str()));
    }

    #[tokio::test]
    async fn probe_other_services_are_not_naslack() {
        let html = serve(|_| (200, "<html>hello</html>"));
        assert_eq!(probe(&format!("http://127.0.0.1:{html}")).await, ProbeResult::fail(ProbeError::NotNaslack, Some(format!("http://127.0.0.1:{html}"))));
        let other_json = serve(|_| (200, r#"{"app":"something-else"}"#));
        assert_eq!(probe(&format!("http://127.0.0.1:{other_json}")).await, ProbeResult::fail(ProbeError::NotNaslack, Some(format!("http://127.0.0.1:{other_json}"))));
        let redirect = serve(|_| (302, ""));
        assert_eq!(probe(&format!("http://127.0.0.1:{redirect}")).await, ProbeResult::fail(ProbeError::NotNaslack, Some(format!("http://127.0.0.1:{redirect}"))));
        let half = serve(|path| if path == "/api/auth/status" { (200, r#"{"needsSetup":false}"#) } else { (404, "{}") });
        assert_eq!(probe(&format!("http://127.0.0.1:{half}")).await, ProbeResult::fail(ProbeError::NotNaslack, Some(format!("http://127.0.0.1:{half}"))));
        // http 포트에 https 로
        assert_eq!(probe(&format!("https://127.0.0.1:{html}")).await, ProbeResult::fail(ProbeError::NotNaslack, Some(format!("https://127.0.0.1:{html}"))));
    }

    #[tokio::test]
    async fn probe_refused_and_dns_and_cleartext() {
        let port = closed_port();
        assert_eq!(probe(&format!("http://127.0.0.1:{port}")).await, ProbeResult::fail(ProbeError::Refused, Some(format!("http://127.0.0.1:{port}"))));
        assert_eq!(health(&format!("http://127.0.0.1:{port}")).await, Err(ProbeError::Refused));
        // .invalid 는 절대 해석되지 않는 이름이다 (RFC 6761)
        assert_eq!(probe("https://naslack-probe-test.invalid").await, ProbeResult::fail(ProbeError::Dns, Some("https://naslack-probe-test.invalid".into())));
        // 공개 호스트의 http 는 접속조차 하지 않는다
        assert_eq!(probe("http://example.com").await, ProbeResult::fail(ProbeError::CleartextBlocked, Some("http://example.com".into())));
        assert_eq!(health("http://example.com").await, Err(ProbeError::CleartextBlocked));
        assert_eq!(probe("not a host").await, ProbeResult::fail(ProbeError::Dns, None));
    }

    /// 기기가 믿지 않는 인증서(자체 서명)를 쓰는 HTTPS 서버. 검증이 살아 있으면 `tls_untrusted` 가 나와야 한다.
    #[tokio::test]
    async fn probe_self_signed_certificate_is_untrusted() {
        install_crypto();
        let cert = rcgen::generate_simple_self_signed(vec!["127.0.0.1".to_string(), "localhost".to_string()]).unwrap();
        let cert_der = cert.cert.der().clone();
        let key_der = rustls::pki_types::PrivateKeyDer::try_from(cert.signing_key.serialize_der()).unwrap();
        let config = std::sync::Arc::new(rustls::ServerConfig::builder().with_no_client_auth().with_single_cert(vec![cert_der], key_der).unwrap());
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let served = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let served2 = served.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut tcp) = stream else { continue };
                let Ok(mut conn) = rustls::ServerConnection::new(config.clone()) else { continue };
                let mut tls = rustls::Stream::new(&mut conn, &mut tcp);
                let mut buf = [0u8; 2048];
                // 검증을 건너뛴 클라이언트만 여기까지 와서 요청을 보낸다
                if tls.read(&mut buf).map(|n| n > 0).unwrap_or(false) {
                    served2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let body = r#"{"app":"naslack","version":"0.3.0","workspaceName":"W","needsSetup":false}"#;
                    let _ = write!(tls, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
                }
            }
        });
        let origin = format!("https://127.0.0.1:{port}");
        assert_eq!(probe(&origin).await, ProbeResult::fail(ProbeError::TlsUntrusted, Some(origin.clone())));
        assert_eq!(health(&origin).await, Err(ProbeError::TlsUntrusted));
        // 주소만 적어도 인증서 문제가 가려지지 않는다 (http 후보의 실패보다 먼저 보인다)
        assert_eq!(probe(&format!("127.0.0.1:{port}")).await, ProbeResult::fail(ProbeError::TlsUntrusted, Some(origin)));
        assert_eq!(served.load(std::sync::atomic::Ordering::SeqCst), 0, "검증되지 않은 연결로 요청이 나갔다");
    }
}
