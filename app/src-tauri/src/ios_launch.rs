//! iOS: 앱이 꺼져 있을 때 `naslack://` 링크로 켜진 경우, 그 링크를 읽는다.
//!
//! 앱이 떠 있을 때의 링크는 `scene:openURLContexts:` 로 와서 deep-link 플러그인이 알려 준다.
//! 하지만 꺼져 있다가 링크로 켜지면 iOS 는 주소를 `scene:willConnectToSession:options:` 의
//! `options.URLContexts` 로만 넘겨주는데, tao 0.37.3 (`connect_scene`) 은 이 값을 읽지 않는다.
//! 그래서 `get_current()` 도 비어 있고 `on_open_url` 도 오지 않아, 초대 링크로 처음 앱을 켠 사람이
//! 엉뚱한 화면에 떨어진다 (iOS 26.5 시뮬레이터에서 확인).
//!
//! tao 의 그 메서드 앞에 한 단계를 끼워 주소만 읽고, 원래 구현을 그대로 부른다.
//! - Info.plist 에 scene 선언이 없는 지금 구성에서는 `setup()` 이 먼저 끝나고 화면(scene)이 나중에 붙는다:
//!   그때 읽은 주소를 `on_late` 로 넘겨, 떠 있을 때 받은 링크와 똑같이 처리한다.
//! - scene 선언이 있는 구성에서는 화면이 붙는 도중에 `setup()` 이 돈다: `take()` 로 읽어 첫 화면부터 그 주소로 연다.
//!
//! tao 가 이 값을 직접 넘겨주게 되면 이 파일은 지운다. 클래스나 메서드가 없으면 아무 일도 하지 않는다.

use std::{
    ffi::{c_char, CStr},
    sync::{Mutex, OnceLock},
};

use objc2::{
    msg_send,
    runtime::{AnyClass, AnyObject, Imp, Sel},
    sel,
};

type WillConnect = unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject, *mut AnyObject, *mut AnyObject);

type Late = Box<dyn Fn(String) + Send + Sync>;

static ORIGINAL: OnceLock<Imp> = OnceLock::new();
static LATE: OnceLock<Late> = OnceLock::new();
/// (적어 둔 주소, 이미 읽어 갔는지)
static LAUNCH_URL: Mutex<(Option<String>, bool)> = Mutex::new((None, false));

unsafe fn first_url(options: *mut AnyObject) -> Option<String> {
    if options.is_null() {
        return None;
    }
    let contexts: *mut AnyObject = msg_send![options, URLContexts];
    if contexts.is_null() {
        return None;
    }
    let context: *mut AnyObject = msg_send![contexts, anyObject];
    if context.is_null() {
        return None;
    }
    let url: *mut AnyObject = msg_send![context, URL];
    if url.is_null() {
        return None;
    }
    let text: *mut AnyObject = msg_send![url, absoluteString];
    if text.is_null() {
        return None;
    }
    let utf8: *const c_char = msg_send![text, UTF8String];
    if utf8.is_null() {
        return None;
    }
    Some(CStr::from_ptr(utf8).to_string_lossy().into_owned())
}

unsafe extern "C-unwind" fn will_connect(this: *mut AnyObject, cmd: Sel, scene: *mut AnyObject, session: *mut AnyObject, options: *mut AnyObject) {
    // setup 이 아직 읽어 가지 않았으면 적어 두고, 이미 지나갔으면 화면이 붙은 뒤에 넘긴다
    let mut late = None;
    if let Some(url) = first_url(options) {
        if let Ok(mut slot) = LAUNCH_URL.lock() {
            if slot.1 {
                late = Some(url);
            } else {
                slot.0 = Some(url);
            }
        }
    }
    if let Some(original) = ORIGINAL.get() {
        let original: WillConnect = std::mem::transmute::<Imp, WillConnect>(*original);
        original(this, cmd, scene, session, options);
    }
    if let (Some(url), Some(handler)) = (late, LATE.get()) {
        handler(url);
    }
}

/// 이벤트 루프를 만든 뒤(tao 가 클래스를 등록한 뒤), 앱을 돌리기 전에 한 번 부른다.
pub fn install() {
    if ORIGINAL.get().is_some() {
        return;
    }
    let Some(class) = AnyClass::get(c"TaoSceneDelegate") else { return };
    let Some(method) = class.instance_method(sel!(scene:willConnectToSession:options:)) else { return };
    let _ = ORIGINAL.set(method.implementation());
    // SAFETY: 인자와 반환이 원래 메서드와 같고 (객체 포인터 셋, 반환 없음), 주소를 읽는 것 말고는 원래 구현을 그대로 부른다.
    unsafe {
        method.set_implementation(std::mem::transmute::<WillConnect, Imp>(will_connect));
    }
}

/// `take()` 뒤에 붙는 화면이 들고 온 링크를 받는다 (`setup()` 에서 한 번 등록)
pub fn on_late(handler: impl Fn(String) + Send + Sync + 'static) {
    let _ = LATE.set(Box::new(handler));
}

/// 앱을 켠 링크 (있으면 한 번만 돌려준다). 부른 뒤에 오는 링크는 `on_late` 로 간다.
pub fn take() -> Option<String> {
    let mut slot = LAUNCH_URL.lock().ok()?;
    slot.1 = true;
    slot.0.take()
}
