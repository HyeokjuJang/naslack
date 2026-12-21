//! 자동 점검용 창구. cargo feature `selftest` 를 켠 빌드에만 들어가며 (`--features selftest`),
//! 그때도 환경 변수 `NASLACK_SELFTEST=<폴더>` 가 있어야 움직인다. 배포 빌드에는 이 파일이 컴파일되지 않는다.
//!
//! - `<폴더>/cmd-*.js` 를 이름순으로 읽어 창에서 실행하고, 결과(JSON)를 `out-*.json` 에 쓴다.
//!   첫 줄이 `//@ <창 이름>` 이면 그 창에서 실행한다 (기본 main).
//! - 내비게이션 판단, 화면 불러오기, 연결 감시 결과를 `<폴더>/log.txt` 에 적는다.
//! - `NASLACK_SELFTEST_NO_BROWSER=1` 이면 시스템 브라우저를 실제로 열지 않고 기록만 한다.

use std::{
    fs,
    io::Write,
    path::PathBuf,
    sync::OnceLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use tauri::{AppHandle, Manager, Runtime};

static DIR: OnceLock<Option<PathBuf>> = OnceLock::new();

fn dir() -> Option<&'static PathBuf> {
    DIR.get_or_init(|| std::env::var_os("NASLACK_SELFTEST").map(PathBuf::from).filter(|p| p.is_dir())).as_ref()
}

pub fn log(line: String) {
    let Some(dir) = dir() else { return };
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(dir.join("log.txt")) {
        let _ = writeln!(f, "{ms} {line}");
    }
}

/// 시스템 브라우저를 실제로 열어도 되는지
pub fn browser_allowed() -> bool {
    !(dir().is_some() && std::env::var_os("NASLACK_SELFTEST_NO_BROWSER").is_some())
}

pub fn start<R: Runtime>(app: &AppHandle<R>) {
    let Some(dir) = dir() else { return };
    log("selftest start".into());
    let app = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(120));
        let Ok(entries) = fs::read_dir(dir) else { continue };
        let mut cmds: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|e| e.path())).filter(|p| p.file_name().and_then(|n| n.to_str()).map(|n| n.starts_with("cmd-") && n.ends_with(".js")).unwrap_or(false)).collect();
        cmds.sort();
        for path in cmds {
            let Ok(js) = fs::read_to_string(&path) else { continue };
            let _ = fs::remove_file(&path);
            let name = path.file_stem().and_then(|n| n.to_str()).unwrap_or("cmd").trim_start_matches("cmd-").to_string();
            let label = js.lines().next().and_then(|l| l.strip_prefix("//@ ")).map(|l| l.trim().to_string()).unwrap_or_else(|| "main".into());
            let out = dir.join(format!("out-{name}.json"));
            match app.get_webview_window(&label) {
                Some(w) => {
                    let out2 = out.clone();
                    if let Err(e) = w.eval_with_callback(js, move |result| {
                        let _ = fs::write(&out2, result);
                    }) {
                        let _ = fs::write(&out, format!("{{\"selftestError\":{:?}}}", e.to_string()));
                    }
                }
                None => {
                    let _ = fs::write(&out, format!("{{\"selftestError\":\"no window {label}\"}}"));
                }
            }
        }
    });
}
