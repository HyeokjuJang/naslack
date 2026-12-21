//! 서버 목록 · 앱 상태 (servers.json) 와, 앱에 내장된 첫 화면만 부를 수 있는 명령.
//!
//! 여기의 명령은 capabilities/default.json 으로 앱 내장 화면에만 허용된다.
//! 서버 화면(원격 origin)에는 bridge.rs 의 일곱 명령만, 그것도 지금 연결된 서버에만 허용한다.

use std::{
    collections::{HashMap, HashSet},
    sync::{Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{ipc::CapabilityBuilder, AppHandle, Manager, Runtime, State, Url, Webview};
use tauri_plugin_store::StoreExt;

use crate::probe::{self, ProbeError, ProbeResult};

const STORE_FILE: &str = "servers.json";
/// 저장해 두는 서버 수의 상한
const MAX_SERVERS: usize = 20;
pub const MAIN: &str = "main";
/// 회의용 두 번째 창의 이름 앞부분 (데스크톱)
pub const MEET_PREFIX: &str = "meet-";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedServer {
    pub origin: String,
    #[serde(default)]
    pub workspace_name: String,
    #[serde(default)]
    pub last_used_at: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    None,
    Demo,
}

/// servers.json 의 내용이자 `shell_state` 가 돌려주는 값 (web/src/shell/state.ts 의 `ShellState`)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub mode: Mode,
    pub demo_logged_in: bool,
    pub servers: Vec<SavedServer>,
    pub current: Option<String>,
}

impl Model {
    /// 파일에서 읽은 값을 믿을 수 있는 모양으로 다듬는다: 연결이 허용되지 않는 주소는 버린다.
    pub fn from_values(servers: Option<Value>, current: Option<Value>, mode: Option<Value>, demo_logged_in: Option<Value>) -> Self {
        let mut list: Vec<SavedServer> = servers.and_then(|v| serde_json::from_value::<Vec<Value>>(v).ok()).unwrap_or_default().into_iter().filter_map(|v| serde_json::from_value::<SavedServer>(v).ok()).filter(|s| probe::allowed_origin(&s.origin)).collect();
        let mut seen = HashSet::new();
        list.retain(|s| seen.insert(s.origin.clone()));
        list.sort_by(|a, b| b.last_used_at.cmp(&a.last_used_at));
        list.truncate(MAX_SERVERS);
        let current = current.and_then(|v| v.as_str().map(str::to_string)).filter(|c| list.iter().any(|s| &s.origin == c));
        let mode = mode.and_then(|v| serde_json::from_value::<Mode>(v).ok()).unwrap_or_default();
        Model { mode, demo_logged_in: mode == Mode::Demo && demo_logged_in.and_then(|v| v.as_bool()).unwrap_or(false), servers: list, current }
    }

    pub fn remember(&mut self, origin: &str, workspace_name: Option<&str>, now: u64) {
        let old = self.servers.iter().find(|s| s.origin == origin).map(|s| s.workspace_name.clone());
        let name = workspace_name.map(str::trim).filter(|n| !n.is_empty()).map(|n| n.chars().take(200).collect::<String>()).or(old).unwrap_or_default();
        self.servers.retain(|s| s.origin != origin);
        self.servers.insert(0, SavedServer { origin: origin.to_string(), workspace_name: name, last_used_at: now });
        self.servers.truncate(MAX_SERVERS);
        self.current = Some(origin.to_string());
    }

    pub fn remove(&mut self, origin: &str) {
        self.servers.retain(|s| s.origin != origin);
        if self.current.as_deref() == Some(origin) {
            self.current = None;
        }
    }
}

/// 실행 중에만 있는 상태
#[derive(Default)]
pub struct Live {
    /// 지금 연결된 서버 origin. 이 origin 과 앱 내장 화면만 창에 띄울 수 있다.
    pub connected: Option<String>,
    /// 이번 실행에서 다리(IPC) 권한을 준 origin 들. Tauri 는 준 권한을 거둘 수 없어, 명령마다 `connected` 를 다시 확인한다.
    pub granted: HashSet<String>,
    /// 이번 실행에서 NASlack 서버로 확인된 origin 들. 확인되지 않은 주소에는 연결하지 않는다.
    pub probed: HashSet<String>,
    /// SSO 로그인 중: 이 동안에만 창이 다른 origin(로그인 제공자)으로 갈 수 있다
    pub sso_flow: bool,
    /// 서버 화면이 떴다고 알려 왔는지 (app_ready)
    pub ready: bool,
    /// 서버 origin 의 문서가 다 불렸는지 (on_page_load)
    pub loaded: bool,
    /// 연결 감시의 세대. 새로 연결할 때마다 올라가, 지난 감시가 화면을 바꾸지 못하게 한다.
    pub watch_gen: u64,
    pub last_nav_check: Option<Instant>,
    /// 방금 연결을 끊은 서버. 끊는 순간 아직 진행 중이던 그 서버로의 이동은 조용히 취소한다.
    pub detached: Option<(String, Instant)>,
    pub last_external: Option<Instant>,
    /// 알림 번호 -> 누르면 갈 경로
    pub notice_paths: HashMap<i32, String>,
    /// 내려받는 중인 주소 -> 저장 위치 (데스크톱)
    #[cfg_attr(not(desktop), allow(dead_code))]
    pub downloads: HashMap<String, std::path::PathBuf>,
    #[cfg_attr(not(desktop), allow(dead_code))]
    pub meet_seq: u32,
}

pub struct Shell {
    /// 앱에 내장된 화면의 주소 (tauri://localhost/ 등)
    pub home: Url,
    /// 실행마다 새로 만드는 값. 실행 중에 연결한 서버에 "앱 안이다"를 알릴 때 쓴다 (init.js).
    pub nonce: String,
    pub model: Mutex<Model>,
    pub live: Mutex<Live>,
}

fn guard<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// 서버 안의 경로로 쓸 수 있는지: `/` 로 시작하고 다른 호스트로 새지 않는다.
pub fn valid_path(path: &str) -> bool {
    if path.len() > 2000 || !path.starts_with('/') || path.starts_with("//") {
        return false;
    }
    !(path.chars().any(|c| c.is_control() || c.is_whitespace() || matches!(c, '\\' | '#')) || path.contains("://"))
}

/// 바깥에서 들어온 경로(링크로 열기, 연결 뒤 첫 화면)로 쓸 수 있는지: 화면 경로만 받고 API 는 직접 부르지 않는다.
pub fn entry_path(path: &str) -> bool {
    if !valid_path(path) {
        return false;
    }
    let first = path[1..].split(['/', '?']).next().unwrap_or("").to_ascii_lowercase();
    !matches!(first.as_str(), "api" | "ws")
}

/// origin 과 경로를 합친 주소. 합친 결과가 그 origin 을 벗어나면 None.
pub fn join(origin: &str, path: &str) -> Option<Url> {
    if !valid_path(path) {
        return None;
    }
    let url = Url::parse(&format!("{origin}{path}")).ok()?;
    (url.origin().ascii_serialization() == origin).then_some(url)
}

fn capability_id(origin: &str) -> String {
    // FNV-1a: 식별자로만 쓴다
    let mut h: u64 = 0xcbf29ce484222325;
    for b in origin.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("server-{h:016x}")
}

impl Shell {
    pub fn new(home: Url, nonce: String, model: Model) -> Self {
        Shell { home, nonce, model: Mutex::new(model), live: Mutex::new(Live::default()) }
    }

    pub fn model(&self) -> MutexGuard<'_, Model> {
        guard(&self.model)
    }

    pub fn live(&self) -> MutexGuard<'_, Live> {
        guard(&self.live)
    }

    pub fn connected(&self) -> Option<String> {
        self.live().connected.clone()
    }

    /// 앱에 내장된 화면의 주소인지
    pub fn is_home(&self, url: &Url) -> bool {
        url.scheme() == self.home.scheme() && url.host_str() == self.home.host_str() && url.port_or_known_default() == self.home.port_or_known_default()
    }

    /// 지금 연결된 서버의 주소인지
    pub fn is_connected(&self, url: &Url) -> bool {
        matches!(url.scheme(), "http" | "https") && self.live().connected.as_deref() == Some(url.origin().ascii_serialization().as_str())
    }

    pub fn home_with(&self, query: Option<&str>, fragment: Option<&str>) -> Url {
        let mut url = self.home.clone();
        url.set_path("/");
        url.set_query(query);
        url.set_fragment(fragment);
        url
    }

    /// 서버 화면에서 부른 명령인지 (지금 연결된 origin 의 문서)
    pub fn from_server<R: Runtime>(&self, webview: &Webview<R>) -> bool {
        webview.url().map(|u| self.is_connected(&u)).unwrap_or(false)
    }

    /// 앱 내장 화면에서 부른 명령인지
    pub fn from_home<R: Runtime>(&self, webview: &Webview<R>) -> bool {
        webview.label() == MAIN && webview.url().map(|u| self.is_home(&u)).unwrap_or(false)
    }

    /// origin 을 "연결된 서버"로 삼고, 그 origin 에만 다리 권한(일곱 명령)을 준다.
    pub fn attach<R: Runtime>(&self, app: &AppHandle<R>, origin: &str) -> Result<(), String> {
        if !probe::allowed_origin(origin) {
            return Err("허용되지 않는 주소입니다".into());
        }
        let mut live = self.live();
        if !live.granted.contains(origin) {
            crate::trace!("capability {origin}");
            app.add_capability(CapabilityBuilder::new(capability_id(origin)).remote(format!("{origin}/*")).local(false).window(MAIN).window(format!("{MEET_PREFIX}*")).permission("bridge")).map_err(|e| e.to_string())?;
            live.granted.insert(origin.to_string());
        }
        live.connected = Some(origin.to_string());
        live.sso_flow = false;
        Ok(())
    }

    pub fn detach(&self) {
        let mut live = self.live();
        if let Some(origin) = live.connected.take() {
            live.detached = Some((origin, Instant::now()));
        }
        live.sso_flow = false;
        live.watch_gen += 1;
    }

    pub fn save<R: Runtime>(&self, app: &AppHandle<R>) {
        let model = self.model().clone();
        match app.store(STORE_FILE) {
            Ok(store) => {
                store.set("servers", json!(model.servers));
                store.set("current", json!(model.current));
                store.set("mode", json!(model.mode));
                store.set("demoLoggedIn", json!(model.demo_logged_in));
                if let Err(e) = store.save() {
                    eprintln!("[naslack] servers.json 저장 실패: {e}");
                }
            }
            Err(e) => eprintln!("[naslack] servers.json 열기 실패: {e}"),
        }
    }
}

pub fn load<R: Runtime>(app: &AppHandle<R>) -> Model {
    match app.store(STORE_FILE) {
        Ok(store) => Model::from_values(store.get("servers"), store.get("current"), store.get("mode"), store.get("demoLoggedIn")),
        Err(e) => {
            eprintln!("[naslack] servers.json 읽기 실패: {e}");
            Model::default()
        }
    }
}

/* ───────── 감시: 서버가 답하지 않으면 "연결할 수 없습니다" 화면으로 ───────── */

pub fn go_offline<R: Runtime>(app: &AppHandle<R>, reason: ProbeError) {
    crate::trace!("offline {}", reason.code());
    let shell = app.state::<Shell>();
    shell.detach();
    crate::close_meet_windows(app);
    if let Some(w) = app.get_webview_window(MAIN) {
        let _ = w.navigate(shell.home_with(None, Some(&format!("offline={}", reason.code()))));
    }
}

/// 서버로 막 들어갈 때의 감시. 서버 화면이 `app_ready` 를 알려 오면 끝난다.
///
/// 인증서를 믿지 못하는 등으로 문서가 아예 불리지 않으면 WebView 는 아무 이벤트도 주지 않으므로
/// (스파이크에서 확인), 화면 이벤트가 아니라 이 확인의 결과로 판단한다.
pub fn watch_launch<R: Runtime>(app: &AppHandle<R>, origin: &str) {
    let shell = app.state::<Shell>();
    let gen = {
        let mut live = shell.live();
        live.watch_gen += 1;
        live.ready = false;
        live.loaded = false;
        // 방금 확인을 시작했으니 문서 이동 때의 확인(watch_nav)은 잠시 쉰다
        live.last_nav_check = Some(Instant::now());
        live.watch_gen
    };
    let app = app.clone();
    let origin = origin.to_string();
    tauri::async_runtime::spawn(async move {
        let current = |app: &AppHandle<R>| {
            let shell = app.state::<Shell>();
            let live = shell.live();
            live.watch_gen == gen && live.connected.as_deref() == Some(origin.as_str())
        };
        match probe::health(&origin).await {
            Err(reason) => {
                // 앱의 확인과 WebView 의 판단이 다를 수 있는 실패(인증서 등)는 화면이 뜰 시간을 조금 준다
                if matches!(reason, ProbeError::TlsUntrusted | ProbeError::NotNaslack) {
                    for _ in 0..12 {
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        if !current(&app) || app.state::<Shell>().live().ready {
                            return;
                        }
                    }
                }
                if current(&app) && !app.state::<Shell>().live().ready {
                    go_offline(&app, reason);
                }
            }
            Ok(()) => {
                // 서버는 답하는데 화면이 끝내 뜨지 않는 경우 (기기가 그 주소로의 접속을 막을 때 등)
                tokio::time::sleep(Duration::from_secs(30)).await;
                if current(&app) {
                    let stuck = {
                        let shell = app.state::<Shell>();
                        let live = shell.live();
                        !live.ready && !live.loaded
                    };
                    if stuck {
                        go_offline(&app, ProbeError::Timeout);
                    }
                }
            }
        }
    });
}

/// 서버 화면을 쓰는 중에 문서를 새로 불러올 때의 확인 (서버가 꺼진 채 새로 고침하면 빈 화면에 갇히지 않게).
/// 확실한 실패(거부 · 시간 초과 · 주소 없음)가 두 번 이어질 때만 화면을 바꾼다.
pub fn watch_nav<R: Runtime>(app: &AppHandle<R>, origin: &str) {
    let shell = app.state::<Shell>();
    let gen = {
        let mut live = shell.live();
        if live.last_nav_check.map(|t| t.elapsed() < Duration::from_secs(5)).unwrap_or(false) {
            return;
        }
        live.last_nav_check = Some(Instant::now());
        live.watch_gen
    };
    let app = app.clone();
    let origin = origin.to_string();
    tauri::async_runtime::spawn(async move {
        let hard = |r: &Result<(), ProbeError>| matches!(r, Err(ProbeError::Refused | ProbeError::Timeout | ProbeError::Dns));
        let first = probe::health(&origin).await;
        if !hard(&first) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let second = probe::health(&origin).await;
        let Err(reason) = second else { return };
        if !hard(&second) {
            return;
        }
        let still = {
            let shell = app.state::<Shell>();
            let live = shell.live();
            live.watch_gen == gen && live.connected.as_deref() == Some(origin.as_str())
        };
        if still {
            go_offline(&app, reason);
        }
    });
}

/* ───────── 명령 (앱 내장 화면 전용) ───────── */

const NOT_HOME: &str = "앱의 첫 화면에서만 쓸 수 있습니다";

#[tauri::command]
pub fn shell_state<R: Runtime>(webview: Webview<R>, shell: State<'_, Shell>) -> Result<Model, String> {
    if !shell.from_home(&webview) {
        return Err(NOT_HOME.into());
    }
    let model = shell.model().clone();
    Ok(model)
}

#[tauri::command]
pub fn servers_list<R: Runtime>(webview: Webview<R>, shell: State<'_, Shell>) -> Result<Vec<SavedServer>, String> {
    if !shell.from_home(&webview) {
        return Err(NOT_HOME.into());
    }
    let servers = shell.model().servers.clone();
    Ok(servers)
}

#[tauri::command]
pub fn server_remove<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, shell: State<'_, Shell>, origin: String) -> Result<Model, String> {
    if !shell.from_home(&webview) {
        return Err(NOT_HOME.into());
    }
    shell.model().remove(&origin);
    {
        let mut live = shell.live();
        if live.connected.as_deref() == Some(origin.as_str()) {
            live.connected = None;
        }
    }
    shell.save(&app);
    let model = shell.model().clone();
    Ok(model)
}

#[tauri::command]
pub async fn probe_server<R: Runtime>(webview: Webview<R>, shell: State<'_, Shell>, input: String) -> Result<ProbeResult, String> {
    if !shell.from_home(&webview) {
        return Err(NOT_HOME.into());
    }
    if input.len() > 2048 {
        return Ok(ProbeResult::Fail { ok: false, error: ProbeError::Dns, origin: None });
    }
    let result = probe::probe(&input).await;
    if let Some(origin) = result.ok_origin() {
        let mut live = shell.live();
        if live.probed.len() >= 64 {
            live.probed.clear();
        }
        live.probed.insert(origin.to_string());
    }
    Ok(result)
}

#[tauri::command]
pub async fn connect<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, shell: State<'_, Shell>, origin: String, workspace_name: Option<String>, path: Option<String>, remember: Option<bool>) -> Result<(), String> {
    if !shell.from_home(&webview) {
        return Err(NOT_HOME.into());
    }
    // 앱 내장 화면의 주소(tauri.localhost 등)를 서버로 삼을 수는 없다
    if !probe::allowed_origin(&origin) || probe::parse_origin(&origin).map(|u| shell.is_home(&u)).unwrap_or(true) {
        return Err("허용되지 않는 주소입니다".into());
    }
    // 방금 NASlack 서버로 확인된 주소에만 연결한다
    if !shell.live().probed.contains(&origin) {
        return Err("먼저 서버를 확인해야 합니다".into());
    }
    let path = path.unwrap_or_else(|| "/".into());
    let target = Some(path.as_str()).filter(|p| entry_path(p)).and_then(|p| join(&origin, p)).ok_or("열 수 없는 경로입니다")?;

    {
        let mut model = shell.model();
        if remember.unwrap_or(true) {
            model.remember(&origin, workspace_name.as_deref(), now_ms());
        }
        model.mode = Mode::None;
        model.demo_logged_in = false;
    }
    shell.save(&app);
    shell.attach(&app, &origin)?;
    crate::open_server(&app, &origin, target)
}

#[tauri::command]
pub fn enter_demo<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, shell: State<'_, Shell>, logged_in: bool) -> Result<(), String> {
    if !shell.from_home(&webview) {
        return Err(NOT_HOME.into());
    }
    shell.detach();
    {
        let mut model = shell.model();
        model.mode = Mode::Demo;
        model.demo_logged_in = logged_in;
    }
    shell.save(&app);
    Ok(())
}

#[tauri::command]
pub fn exit_demo<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, shell: State<'_, Shell>) -> Result<(), String> {
    if !shell.from_home(&webview) {
        return Err(NOT_HOME.into());
    }
    {
        let mut model = shell.model();
        model.mode = Mode::None;
        model.demo_logged_in = false;
    }
    shell.save(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths() {
        for ok in ["/", "/c", "/c/ch_1", "/invite/abcDEF123", "/join/x?name=a", "/meet/m_1", "/apiary", "/wsx"] {
            assert!(valid_path(ok) && entry_path(ok), "{ok}");
        }
        for bad in ["", "c", "//evil.example", "/\\evil.example", "/c#k=1", "/a b", "/a\n", "/x?u=http://evil.example", "https://evil.example/"] {
            assert!(!valid_path(bad) && !entry_path(bad), "{bad}");
        }
        // 화면 경로가 아닌 것: 같은 서버 안에서는 열 수 있지만(파일 보기) 바깥 링크로는 받지 않는다
        for api in ["/api/auth/logout", "/API/files/1/raw", "/api", "/ws", "/ws?x=1"] {
            assert!(valid_path(api) && !entry_path(api), "{api}");
        }
    }

    #[test]
    fn join_stays_on_origin() {
        assert_eq!(join("https://a.example", "/invite/t1").unwrap().as_str(), "https://a.example/invite/t1");
        assert_eq!(join("http://192.168.0.10:8787", "/").unwrap().as_str(), "http://192.168.0.10:8787/");
        assert_eq!(join("https://a.example", "/api/files/f_1/raw").unwrap().as_str(), "https://a.example/api/files/f_1/raw");
        assert!(join("https://a.example", "//b.example").is_none());
        assert!(join("https://a.example", "@b.example/").is_none());
        assert!(join("https://a.example", ".b.example/").is_none());
    }

    #[test]
    fn model_is_cleaned_on_load() {
        let servers = json!([
            {"origin": "https://a.example", "workspaceName": "A", "lastUsedAt": 5},
            {"origin": "http://192.168.0.10:8787", "workspaceName": "B", "lastUsedAt": 9},
            {"origin": "http://public.example", "workspaceName": "평문 공개 주소"},
            {"origin": "https://a.example/path"},
            {"origin": "javascript:alert(1)"},
            {"origin": "https://a.example", "workspaceName": "중복", "lastUsedAt": 1},
            {"nope": true},
            "text"
        ]);
        let m = Model::from_values(Some(servers.clone()), Some(json!("https://a.example")), Some(json!("none")), Some(json!(true)));
        assert_eq!(m.servers.iter().map(|s| s.origin.as_str()).collect::<Vec<_>>(), ["http://192.168.0.10:8787", "https://a.example"]);
        assert_eq!(m.current.as_deref(), Some("https://a.example"));
        assert_eq!(m.mode, Mode::None);
        assert!(!m.demo_logged_in, "데모가 아니면 데모 로그인 상태도 없다");
        // 목록에 없는 current 는 버린다
        let m = Model::from_values(Some(servers), Some(json!("https://evil.example")), Some(json!("demo")), Some(json!(true)));
        assert_eq!(m.current, None);
        assert_eq!(m.mode, Mode::Demo);
        assert!(m.demo_logged_in);
        // 망가진 파일
        assert_eq!(Model::from_values(Some(json!("x")), Some(json!(3)), Some(json!("weird")), None), Model::default());
        assert_eq!(Model::from_values(None, None, None, None), Model::default());
    }

    #[test]
    fn model_json_matches_the_web_side() {
        let mut m = Model::default();
        m.remember("https://a.example", Some(" 한빛디자인 "), 42);
        assert_eq!(
            serde_json::to_value(&m).unwrap(),
            json!({"mode": "none", "demoLoggedIn": false, "servers": [{"origin": "https://a.example", "workspaceName": "한빛디자인", "lastUsedAt": 42}], "current": "https://a.example"})
        );
        // 이름 없이 다시 연결하면 전의 이름을 지킨다
        m.remember("https://a.example", None, 50);
        assert_eq!(m.servers[0].workspace_name, "한빛디자인");
        assert_eq!(m.servers[0].last_used_at, 50);
        m.remember("https://b.example", Some("B"), 60);
        assert_eq!(m.servers.len(), 2);
        assert_eq!(m.current.as_deref(), Some("https://b.example"));
        m.remove("https://b.example");
        assert_eq!(m.current, None);
        assert_eq!(m.servers.len(), 1);
        m.mode = Mode::Demo;
        assert_eq!(serde_json::to_value(&m).unwrap()["mode"], json!("demo"));
    }

    #[test]
    fn capability_ids_are_stable_and_distinct() {
        assert_eq!(capability_id("https://a.example"), capability_id("https://a.example"));
        assert_ne!(capability_id("https://a.example"), capability_id("https://b.example"));
        assert!(capability_id("https://a.example").starts_with("server-"));
    }
}
