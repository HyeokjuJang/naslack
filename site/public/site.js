// NASlack 안내 사이트의 유일한 스크립트. 외부로 보내는 것은 없다.
//  1) ?from=app (&platform=ios|android|mac|win) : 앱에서 연 사람에게 맞는 안내를 앞에 보여 준다
//  2) /open/ : #server=…&path=… 를 읽어 naslack://open 으로 넘긴다
//  3) 머리말의 <details data-pop> (언어 · 메뉴): 바깥을 누르거나 Esc 를 누르면 닫는다
(function () {
  var root = document.documentElement
  var q = new URLSearchParams(location.search)
  if (q.get('from') === 'app') root.classList.add('from-app')
  var platform = q.get('platform')
  if (['ios', 'android', 'mac', 'win'].indexOf(platform) >= 0) root.setAttribute('data-platform', platform)

  // 앱이 여는 경로만 넘긴다 (초대, 외부인 회의 참가, 채널)
  var PATH_OK = /^\/(invite|join|c)(\/[A-Za-z0-9._~%-]*)*$/

  function parseTarget() {
    var h = new URLSearchParams(location.hash.replace(/^#/, ''))
    var server = h.get('server') || ''
    var path = h.get('path') || '/'
    var u
    try { u = new URL(server) } catch (e) { return null }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
    if (u.username || u.password) return null
    if (path.length > 512 || path.indexOf('://') >= 0 || path.indexOf('//') === 0 || path.indexOf('\\') >= 0) return null
    if (path !== '/' && !PATH_OK.test(path)) return null
    return { origin: u.origin, host: u.host, path: path }
  }

  function setupOpen() {
    var box = document.getElementById('open-box')
    if (!box) return
    var ok = document.getElementById('open-ok')
    var bad = document.getElementById('open-bad')
    var t = parseTarget()
    ok.hidden = !t
    bad.hidden = !!t
    if (!t) return
    var deep = 'naslack://open?server=' + encodeURIComponent(t.origin) + '&path=' + encodeURIComponent(t.path)
    document.getElementById('open-host').textContent = t.host
    document.getElementById('open-app').setAttribute('href', deep)
    document.getElementById('open-web').setAttribute('href', t.origin + t.path)
    // 앱이 깔려 있으면 바로 넘어간다. 없으면 이 화면에 그대로 남는다.
    if (!setupOpen.tried) {
      setupOpen.tried = true
      setTimeout(function () { location.href = deep }, 400)
    }
  }

  function setupPopovers() {
    var pops = document.querySelectorAll('details[data-pop]')
    if (!pops.length) return
    function closeAll(except) {
      for (var i = 0; i < pops.length; i++) if (pops[i] !== except) pops[i].open = false
    }
    document.addEventListener('click', function (e) {
      var inside = e.target.closest ? e.target.closest('details[data-pop]') : null
      closeAll(inside)
      // 메뉴 안의 같은 페이지 링크(#features 등)를 누르면 메뉴를 닫는다
      if (inside && e.target.closest('a')) inside.open = false
    })
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return
      for (var i = 0; i < pops.length; i++) {
        if (pops[i].open) { pops[i].open = false; pops[i].querySelector('summary').focus() }
      }
    })
  }

  function ready() { setupOpen(); setupPopovers() }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready)
  else ready()
  window.addEventListener('hashchange', setupOpen)
})()
