/* NASlack 서비스 워커: 설치형 웹앱 (오프라인 기본 화면, 푸시 알림, 알림 눌러 열기) */
const SHELL = 'naslack-shell-v1'
const API = 'naslack-api-v1'
const SHELL_FILES = ['/', '/favicon.svg', '/icon-192.png', '/badge-96.png']

// 오프라인일 때 마지막으로 받은 내용을 보여 줄 API (GET 만). 로그아웃하면 지운다
const OFFLINE_API = [/^\/api\/auth\/me$/, /^\/api\/users$/, /^\/api\/channels$/, /^\/api\/channels\/[^/]+$/, /^\/api\/channels\/[^/]+\/messages$/, /^\/api\/notifications$/]

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).catch(() => {}))
  self.skipWaiting()
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      for (const k of await caches.keys()) if (k !== SHELL && k !== API) await caches.delete(k)
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  // 화면 이동: 네트워크 먼저, 안 되면 저장해 둔 앱 화면
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok && (res.headers.get('content-type') || '').includes('text/html')) {
            const copy = res.clone()
            caches.open(SHELL).then((c) => c.put('/', copy))
          }
          return res
        })
        .catch(async () => (await caches.match('/')) || new Response('오프라인입니다', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } })),
    )
    return
  }
  // 빌드된 자산(파일 이름에 해시): 한 번 받으면 그대로 쓴다
  if (url.pathname.startsWith('/assets/')) {
    e.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone()
              caches.open(SHELL).then((c) => c.put(req, copy))
            }
            return res
          }),
      ),
    )
    return
  }
  // 대화 목록/메시지: 네트워크 먼저, 오프라인이면 마지막 내용
  if (OFFLINE_API.some((re) => re.test(url.pathname))) {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone()
            caches.open(API).then((c) => c.put(req, copy))
          }
          return res
        })
        .catch(async () => (await caches.match(req)) || Response.json({ error: '오프라인입니다' }, { status: 503 })),
    )
  }
})

self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'clear-api-cache') e.waitUntil(caches.delete(API))
})

// ───────── 푸시 ─────────

self.addEventListener('push', (e) => {
  let d = {}
  try {
    d = e.data ? e.data.json() : {}
  } catch {
    d = { title: 'NASlack', body: e.data ? e.data.text() : '' }
  }
  e.waitUntil(
    (async () => {
      try {
        if (typeof d.badge === 'number' && self.navigator.setAppBadge) {
          if (d.badge > 0) await self.navigator.setAppBadge(d.badge)
          else await self.navigator.clearAppBadge()
        }
      } catch {
        // 배지를 못 써도 알림은 띄운다
      }
      // iOS 는 푸시마다 알림을 꼭 보여 줘야 한다 (안 보이면 구독이 끊긴다)
      await self.registration.showNotification(d.title || 'NASlack', {
        body: d.body || '',
        icon: '/icon-192.png',
        badge: '/badge-96.png',
        tag: d.tag || undefined,
        data: { url: d.url || '/', kind: d.kind },
        timestamp: Date.now(),
      })
    })(),
  )
})

self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  const target = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin)
  e.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      for (const w of wins) {
        if (new URL(w.url).origin !== target.origin) continue
        await w.focus()
        w.postMessage({ type: 'navigate', url: target.pathname + target.search })
        return
      }
      await self.clients.openWindow(target.href)
    })(),
  )
})

// 브라우저가 구독을 바꾸면 새 구독을 서버에 알린다
self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil(
    (async () => {
      const key = e.oldSubscription && e.oldSubscription.options && e.oldSubscription.options.applicationServerKey
      if (!key) return
      const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
      await fetch('/api/push/subscribe', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subscription: sub.toJSON() }),
      })
    })(),
  )
})
