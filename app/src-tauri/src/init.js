// NASlack 앱이 창의 모든 문서에 심는 스크립트 (bridge.rs 가 __이름__ 자리를 채운다).
// 지금 연결된 서버의 문서가 아니면 아무것도 하지 않는다: 앱 내장 화면, SSO 로그인 제공자, 그 밖의 모든 origin.
(function () {
  'use strict'
  var BAKED = __BAKED__ // 창을 만들 때 연결돼 있던 서버 origin 목록
  var NONCE = '__NONCE__' // 실행마다 새로 만드는 값: 실행 중에 연결한 서버는 `#k=<값>` 으로 알린다
  var PLATFORM = '__PLATFORM__'
  var VERSION = '__VERSION__'
  var DESKTOP = __DESKTOP__
  var KEY = '__naslack_app'

  try {
    if (window.top !== window) return
  } catch (e) {
    return
  }
  if (!/^https?:$/.test(location.protocol) || window.__NASLACK_APP__) return

  var here = location.origin
  var ok = false
  try {
    // 실행 중에 연결한 서버: 앱이 `#k=<값>` 을 붙여 들어온다. 값은 주소에서 지우고 이 탭의 저장소에 남긴다.
    if (location.hash === '#k=' + NONCE) {
      ok = true
      try {
        sessionStorage.setItem(KEY, NONCE)
      } catch (e) {}
      try {
        history.replaceState(history.state, '', location.pathname + location.search)
      } catch (e) {}
    } else if (BAKED.indexOf(here) >= 0) ok = true
    else if (sessionStorage.getItem(KEY) === NONCE) ok = true
  } catch (e) {}
  if (!ok) return

  Object.defineProperty(window, '__NASLACK_APP__', {
    value: Object.freeze({ platform: PLATFORM, appVersion: VERSION, bridge: 1 }),
    writable: false,
    configurable: false,
    enumerable: true,
  })

  function call(cmd, args) {
    try {
      var t = window.__TAURI_INTERNALS__
      if (!t || typeof t.invoke !== 'function') return Promise.resolve()
      return t.invoke(cmd, args).catch(function () {})
    } catch (e) {
      return Promise.resolve()
    }
  }

  // 앱 안에서는 "홈 화면에 추가" 안내가 필요 없다 (앱을 모르는 예전 서버의 화면용)
  try {
    localStorage.setItem('naslack.installBannerDismissed', '1')
  } catch (e) {}

  function resolve(href) {
    try {
      return new URL(String(href), location.href)
    } catch (e) {
      return null
    }
  }
  function web(u) {
    return !!u && (u.protocol === 'http:' || u.protocol === 'https:')
  }

  // window.open: 같은 서버의 주소는 앱 안에서(데스크톱은 새 창), 바깥 주소는 시스템 브라우저로.
  // WebView 의 기본 동작은 기기마다 달라(아무 일도 없거나 그 자리에서 이동) 여기서 하나로 맞춘다.
  var nativeOpen = window.open
  window.open = function (url) {
    var u = url == null || url === '' ? null : resolve(url)
    if (!u) return null
    if (u.origin === here) {
      var path = u.pathname + u.search
      if (DESKTOP) call('open_window', { path: path })
      else location.assign(path + u.hash)
      return null
    }
    if (web(u)) {
      call('open_external', { url: u.href })
      return null
    }
    return nativeOpen ? nativeOpen.apply(window, arguments) : null
  }

  function aware() {
    return !!document.querySelector('meta[name="naslack-app-aware"]')
  }

  var toastEl = null
  var toastTimer = 0
  function toast(text) {
    if (!document.body) return
    if (!toastEl) {
      toastEl = document.createElement('div')
      toastEl.setAttribute('role', 'status')
      toastEl.style.cssText =
        'position:fixed;z-index:2147483001;left:50%;transform:translateX(-50%);bottom:calc(env(safe-area-inset-bottom) + 24px);max-width:86vw;' +
        'padding:10px 16px;border-radius:12px;background:rgba(15,23,42,.92);color:#fff;font:500 14px/1.4 system-ui,-apple-system,sans-serif;' +
        'box-shadow:0 8px 24px rgba(0,0,0,.25);word-break:keep-all;text-align:center;pointer-events:none'
    }
    toastEl.textContent = text
    document.body.appendChild(toastEl)
    clearTimeout(toastTimer)
    toastTimer = setTimeout(function () {
      if (toastEl) toastEl.remove()
    }, 3500)
  }

  // 바깥 링크는 시스템 브라우저로. 같은 서버의 "새 탭" 링크는 데스크톱에서 새 창으로.
  document.addEventListener(
    'click',
    function (e) {
      if (e.defaultPrevented || e.button !== 0) return
      var el = e.target
      while (el && el.nodeType === 1 && !(el.tagName === 'A' && el.hasAttribute('href'))) el = el.parentElement
      if (!el || el.nodeType !== 1) return
      var u = resolve(el.getAttribute('href'))
      if (!web(u)) return
      if (u.origin !== here) {
        e.preventDefault()
        call('open_external', { url: u.href })
        return
      }
      // 휴대폰 WebView 는 파일을 저장하지 못한다. 0.3.0 부터는 서버 화면이 일회용 주소로 직접 처리한다.
      if (!DESKTOP && !aware() && /^\/api\/files\/[^/]+\/raw$/.test(u.pathname) && /(^|[?&])download=1(&|$)/.test(u.search)) {
        e.preventDefault()
        toast('파일 내려받기는 서버 0.3.0 이상에서 됩니다')
        return
      }
      if (el.target === '_blank' && DESKTOP && !el.hasAttribute('download')) {
        e.preventDefault()
        call('open_window', { path: u.pathname + u.search })
      }
    },
    true,
  )

  // 앱을 모르는 예전 서버(0.3.0 이전)의 로그인 화면: 다른 서버로 갈 수 있게 "서버" 버튼 하나를 붙인다.
  function compat() {
    if (aware()) return
    var btn = document.createElement('button')
    btn.type = 'button'
    btn.textContent = '서버'
    btn.setAttribute('aria-label', '서버 바꾸기')
    btn.style.cssText =
      'position:fixed;z-index:2147483000;top:calc(env(safe-area-inset-top) + 12px);right:calc(env(safe-area-inset-right) + 12px);' +
      'height:36px;padding:0 14px;border:1px solid rgba(255,255,255,.35);border-radius:9999px;background:rgba(31,26,61,.85);color:#fff;' +
      'font:600 13px/1 system-ui,-apple-system,sans-serif;cursor:pointer;display:none'
    btn.addEventListener('click', function () {
      call('switch_server')
    })
    var sync = function () {
      if (!btn.isConnected && document.body) document.body.appendChild(btn)
      btn.style.display = location.pathname === '/login' ? 'block' : 'none'
    }
    sync()
    window.addEventListener('popstate', sync)
    setInterval(sync, 1000)
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', compat)
  else compat()
})()
