import { useEffect } from 'react'
import { api } from './api'
import { rt } from './ws'
import { appPlatform, isDemo, isNativeApp } from './runtime'
import { native } from './native'

/**
 * 설치형 웹앱(PWA): 서비스 워커 등록, 푸시 구독, 홈 화면 설치, 앱 아이콘 배지, "지금 화면을 보고 있는지" 알리기.
 */

export const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
export const isAndroid = () => /Android/i.test(navigator.userAgent)
export const isMobile = () => isIOS() || isAndroid()
export const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone === true
/** 앱(WebView)과 데모에는 웹 푸시 · 홈 화면 설치가 없다 */
const noPwa = () => isNativeApp() || isDemo()
export const pushSupported = () => !noPwa() && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window

type Listener = () => void
const listeners = new Set<Listener>()
const changed = () => listeners.forEach((f) => f())
export function onPwaChange(f: Listener) {
  listeners.add(f)
  return () => void listeners.delete(f)
}

// ───────── 서비스 워커 ─────────

export const sw: { reg: ServiceWorkerRegistration | null; error: string | null; detail: string | null; done: boolean } = { reg: null, error: null, detail: null, done: false }
/** 이 기기에서 푸시를 받고 있는지 (그러면 화면의 브라우저 알림은 띄우지 않는다: 같은 알림이 두 번 뜨지 않게) */
export let pushActiveHere = false

export async function registerSW() {
  if (!('serviceWorker' in navigator)) {
    sw.error = '이 브라우저는 서비스 워커를 지원하지 않습니다'
    sw.done = true
    return changed()
  }
  if (!window.isSecureContext) {
    sw.error = 'HTTPS 주소가 아니라 앱 설치와 알림을 쓸 수 없습니다'
    sw.done = true
    return changed()
  }
  try {
    sw.reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' })
    pushActiveHere = Notification.permission === 'granted' && !!(await sw.reg.pushManager?.getSubscription())
  } catch (e: any) {
    // 인증서를 브라우저가 믿지 않으면 여기서 SecurityError 가 난다
    const msg = String(e?.message ?? e)
    sw.error = /SSL|certificate|Security/i.test(msg) ? '이 주소의 HTTPS 인증서를 브라우저가 믿지 않아 앱 설치와 알림을 쓸 수 없습니다' : '이 브라우저에서는 앱 설치와 알림을 준비하지 못했습니다'
    sw.detail = msg
  }
  sw.done = true
  changed()
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'navigate' && e.data.url) window.dispatchEvent(new CustomEvent('naslack:navigate', { detail: e.data.url }))
  })
}

/** 로그아웃 때: 오프라인용으로 저장한 대화 내용을 지운다 */
export function clearOfflineCache() {
  navigator.serviceWorker?.controller?.postMessage({ type: 'clear-api-cache' })
}

// ───────── 푸시 ─────────

const b64ToBytes = (s: string) => {
  const pad = '='.repeat((4 - (s.length % 4)) % 4)
  const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

const APP_OS = { ios: 'iOS', android: 'Android', macos: 'macOS', windows: 'Windows' } as const

export function deviceLabel() {
  const app = appPlatform()
  if (app) return `NASlack 앱 (${APP_OS[app]})`
  const ua = navigator.userAgent
  const os = isIOS() ? (/iPad/.test(ua) || navigator.maxTouchPoints > 1 && !/iPhone/.test(ua) ? 'iPad' : 'iPhone') : isAndroid() ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '기기'
  const br = /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? '삼성 인터넷' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '브라우저'
  return `${os} · ${isStandalone() ? '설치한 앱' : br}`
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  return (await sw.reg?.pushManager?.getSubscription()) ?? null
}

/** 버튼을 눌렀을 때 호출 (아이폰은 사용자가 누른 동작 안에서만 권한을 물을 수 있다) */
export async function enablePush(publicKey: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!pushSupported()) return { ok: false, reason: isIOS() && !isStandalone() ? '아이폰은 홈 화면에 추가한 앱에서만 알림을 받을 수 있습니다' : '이 브라우저는 푸시 알림을 지원하지 않습니다' }
  if (!sw.reg) return { ok: false, reason: sw.error ?? '서비스 워커가 아직 준비되지 않았습니다' }
  const perm = await Notification.requestPermission()
  if (perm !== 'granted') return { ok: false, reason: perm === 'denied' ? '알림이 차단되어 있습니다. 브라우저(또는 휴대폰) 설정에서 이 사이트의 알림을 허용하세요' : '알림 권한을 허용하지 않았습니다' }
  try {
    let sub = await sw.reg.pushManager.getSubscription()
    // 서버 키가 바뀌었으면(데이터를 새로 만든 경우 등) 다시 구독
    const want = b64ToBytes(publicKey)
    const have = sub?.options?.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null
    if (sub && have && (have.length !== want.length || have.some((b, i) => b !== want[i]))) {
      await sub.unsubscribe()
      sub = null
    }
    sub ??= await sw.reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want })
    await api.post('/push/subscribe', { subscription: sub.toJSON(), label: deviceLabel() })
    pushActiveHere = true
    changed()
    return { ok: true }
  } catch (e: any) {
    return { ok: false, reason: `구독하지 못했습니다: ${e?.message ?? e}` }
  }
}

export async function disablePush() {
  const sub = await currentSubscription()
  if (sub) {
    await api.post('/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {})
    await sub.unsubscribe().catch(() => {})
  }
  pushActiveHere = false
  changed()
}

// ───────── 홈 화면 설치 (안드로이드·컴퓨터 크롬/엣지) ─────────

let deferredPrompt: any = null
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault()
  deferredPrompt = e
  changed()
})
window.addEventListener('appinstalled', () => {
  deferredPrompt = null
  changed()
})
export const canInstall = () => !noPwa() && !!deferredPrompt
export async function promptInstall() {
  if (!deferredPrompt) return false
  deferredPrompt.prompt()
  const r = await deferredPrompt.userChoice.catch(() => null)
  deferredPrompt = null
  changed()
  return r?.outcome === 'accepted'
}

// ───────── 앱 아이콘 배지 ─────────

export function setAppBadge(n: number) {
  if (isNativeApp()) return void native.setBadge(n)
  const nav = navigator as any
  try {
    if (n > 0) nav.setAppBadge?.(n)?.catch?.(() => {})
    else nav.clearAppBadge?.()?.catch?.(() => {})
  } catch {
    // 지원하지 않는 브라우저
  }
}

// ───────── 지금 화면을 보고 있는지 서버에 알리기 ─────────
// 보이는 화면에서 2분 안에 만졌으면 서버가 폰 푸시를 보내지 않는다 (설정에서 끌 수 있다)

let reporting = false
export function startAttentionReporting() {
  if (reporting) return
  reporting = true
  const send = (d: { visible?: boolean; interacted?: boolean }) => void rt.request('client.state', d).catch(() => {})
  document.addEventListener('visibilitychange', () => send({ visible: !document.hidden }))
  let last = 0
  const touch = () => {
    if (document.hidden || Date.now() - last < 45_000) return
    last = Date.now()
    send({ interacted: true })
  }
  for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart']) window.addEventListener(ev, touch, { passive: true })
  rt.on('_open', () => send({ visible: !document.hidden, interacted: !document.hidden }))
}

// ───────── 회의 중 화면 꺼짐 막기 ─────────

/** active 동안 화면이 자동으로 꺼지지 않게 한다 (다른 앱에 갔다 오면 다시 잡는다) */
export function useWakeLock(active: boolean) {
  useEffect(() => {
    const nav = navigator as any
    if (!active || !nav.wakeLock) return
    let lock: any = null
    let stopped = false
    const acquire = async () => {
      try {
        lock = await nav.wakeLock.request('screen')
      } catch {
        // 배터리 절약 모드 등에서는 거절될 수 있다
      }
    }
    const onVis = () => {
      if (!document.hidden && !stopped) void acquire()
    }
    void acquire()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      stopped = true
      document.removeEventListener('visibilitychange', onVis)
      lock?.release?.().catch?.(() => {})
    }
  }, [active])
}
