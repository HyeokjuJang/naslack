/**
 * NASlack 앱과의 다리. Tauri 전역 · React Native WebView 전역을 만지는 유일한 파일.
 * bridge 1 · 2 = Tauri 셸 (데스크톱 앱), bridge 3 = 휴대폰 앱(React Native)의 WebView 화면.
 * 앱 밖에서는 모두 아무 일도 하지 않거나 브라우저 동작 그대로다.
 */
import { api, ApiError, fileUrl } from './api'
import { appPlatform, isDemo, isDesktopApp, isMobileApp, isNativeApp, isRNBridge } from './runtime'
import type { NativeAppInfo } from './runtime'
import { toast } from '../components/ui'

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<any>

declare global {
  interface Window {
    /** react-native-webview 가 심는 전역 (bridge 3) */
    ReactNativeWebView?: { postMessage(message: string): void }
  }
}

/**
 * bridge 3 으로 앱에 보내는 메시지. 응답은 없다 (한 방향). 모양은 mobile/ 의 WebView 화면 onMessage 와 맞춘다.
 *
 *   { type: 'appReady' }                                       화면이 떴다
 *   { type: 'notify', title, body, path, tag }                 알림 (path · tag 는 null 일 수 있다)
 *   { type: 'setBadge', count }                                앱 아이콘 배지
 *   { type: 'openExternal', url }                              시스템 브라우저로 열기 (http · https 만)
 *   { type: 'navigate', path }                                 이 화면이 맡지 않는 앱 안 경로 (path + search + hash)
 *   { type: 'switchServer' }                                   서버 목록으로
 *   { type: 'download', id, name, url, isDir }                 파일 내려받기 (url = 세션 쿠키로 받는 절대 주소)
 *   { type: 'unauthorized' }                                   로그인이 풀렸다 (401)
 *   { type: 'exit' }                                           로그아웃 · 데모 나가기
 */
export type RNMessage =
  | { type: 'appReady' }
  | { type: 'notify'; title: string; body: string; path: string | null; tag: string | null }
  | { type: 'setBadge'; count: number }
  | { type: 'openExternal'; url: string }
  | { type: 'navigate'; path: string }
  | { type: 'switchServer' }
  | { type: 'download'; id: string; name: string | null; url: string; isDir: boolean }
  | { type: 'unauthorized' }
  | { type: 'exit' }

/** bridge 3 이면 메시지를 보내고 true. 아니면 아무것도 하지 않고 false */
function rnPost(msg: RNMessage): boolean {
  if (!isRNBridge()) return false
  const rn = window.ReactNativeWebView
  if (!rn) {
    console.warn('[native] ReactNativeWebView 가 없습니다', msg.type)
    return true
  }
  try {
    rn.postMessage(JSON.stringify(msg))
  } catch (e) {
    console.warn('[native] bridge', e)
  }
  return true
}

const tauriInvoke = (): Invoke | null => {
  if (typeof window === 'undefined') return null
  const w = window as any
  const fn = w.__TAURI__?.core?.invoke ?? w.__TAURI_INTERNALS__?.invoke
  return typeof fn === 'function' ? (fn as Invoke) : null
}

/**
 * 대체 경로: 원격 origin 에 IPC 권한을 줄 수 없는 플랫폼에서는 셸이 `__NASLACK_APP__.bridge = 2` 로 알리고,
 * 명령을 `naslack-bridge://<cmd>?<json>` 내비게이션으로 보낸다 (셸이 on_navigation 에서 가로채고 취소). 응답은 없다.
 */
const navBridge = (): boolean => typeof window !== 'undefined' && window.__NASLACK_APP__?.bridge === 2

/** Tauri IPC 를 쓸 수 있는지 (앱의 서버 화면 또는 앱에 내장된 셸 화면) */
export const hasTauri = (): boolean => tauriInvoke() !== null

/**
 * 내비게이션 다리는 한 번에 하나씩만 보낸다. `location.href` 를 연달아 바꾸면 뒤의 것이 앞의 이동을 취소해
 * 명령이 사라진다 (알림 직후의 배지 갱신 등). 줄을 세워 간격을 두고 차례로 보낸다.
 */
const NAV_GAP_MS = 60
const navQueue: string[] = []
let navBusy = false
function pumpNav() {
  const url = navQueue.shift()
  if (url === undefined) {
    navBusy = false
    return
  }
  navBusy = true
  try {
    location.href = url
  } catch (e) {
    console.warn('[native] bridge', e)
  }
  setTimeout(pumpNav, NAV_GAP_MS)
}

/** Rust 명령 호출. 앱 밖에서는 reject 한다 (셸 화면 전용 명령은 web/src/shell/state.ts 가 감싼다). */
export function invoke<T = any>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  // 휴대폰 앱(bridge 3)에는 Rust 명령이 없다. 쓰는 명령은 아래 native.* 가 메시지로 바꿔 보낸다
  if (isRNBridge()) return Promise.reject(new Error('앱에서 지원하지 않는 명령입니다'))
  if (navBridge()) {
    navQueue.push(`naslack-bridge://${cmd}?${encodeURIComponent(JSON.stringify(args ?? {}))}`)
    if (!navBusy) pumpNav()
    return Promise.resolve(undefined as T)
  }
  const fn = tauriInvoke()
  if (!fn) return Promise.reject(new Error('앱에서만 쓸 수 있습니다'))
  return fn(cmd, args) as Promise<T>
}

/** 실패해도 화면 동작에는 영향이 없어야 하는 호출 */
const quiet = (cmd: string, args?: Record<string, unknown>): Promise<void> =>
  invoke(cmd, args).then(
    () => undefined,
    (e) => console.warn(`[native] ${cmd}`, e),
  )

const bridged = (): boolean => navBridge() || hasTauri()

export interface NativeNotice {
  title: string
  body: string
  /** 알림을 누르면 이동할 앱 안 경로 */
  path?: string | null
  tag?: string | null
}

export type DownloadableFile = { id: string; name?: string; isDir?: boolean }

/** 내려받기 링크를 앱이 대신 처리해야 하는지 (휴대폰 · 태블릿 앱, 데모) */
export const interceptsDownload = (): boolean => isDemo() || isMobileApp()

/**
 * 데모가 채우는 자리 (web/src/demo/index.ts). 일반 빌드에서는 비어 있다.
 * preview: 내려받는 대신 앱 안에서 파일을 보여 준다.
 */
export const demoHooks: { preview?: (file: DownloadableFile) => void } = {}

function clickAnchor(href: string, name?: string) {
  const a = document.createElement('a')
  a.href = href
  if (name) a.download = name
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

export const native = {
  /** 서버 화면이 떴음을 셸에 알린다 (연결 실패 감시 해제) */
  appReady: (): Promise<void> => (rnPost({ type: 'appReady' }) || !isNativeApp() ? Promise.resolve() : quiet('app_ready')),

  appInfo: async (): Promise<NativeAppInfo | null> => {
    const local = typeof window !== 'undefined' ? (window.__NASLACK_APP__ ?? null) : null
    if (isRNBridge() || navBridge() || !hasTauri()) return local
    try {
      return (await invoke<NativeAppInfo | null>('app_info')) ?? local
    } catch {
      return local
    }
  },

  notify: (n: NativeNotice): Promise<void> => {
    const args = { title: n.title, body: n.body, path: n.path ?? null, tag: n.tag ?? null }
    if (rnPost({ type: 'notify', ...args }) || !isNativeApp()) return Promise.resolve()
    return quiet('notify', args)
  },

  setBadge: (n: number): Promise<void> => {
    const count = Math.max(0, Math.round(n) || 0)
    if (rnPost({ type: 'setBadge', count }) || !isNativeApp()) return Promise.resolve()
    return quiet('set_badge', { count })
  },

  /** 시스템 브라우저로 연다 (http/https 만). 브라우저에서는 새 탭. */
  openExternal: (url: string): Promise<void> => {
    if (!/^https?:\/\//i.test(url)) return Promise.resolve()
    if (rnPost({ type: 'openExternal', url })) return Promise.resolve()
    if (bridged()) return quiet('open_external', { url })
    window.open(url, '_blank', 'noopener')
    return Promise.resolve()
  },

  /** 같은 서버의 경로를 새 창으로 연다 (데스크톱 앱). 휴대폰 앱은 창이 하나라 그 자리에서 이동한다. */
  openWindow: (path: string): Promise<void> => {
    // 휴대폰 앱의 WebView 화면: 다시 불러오지 않고 화면 안에서 이동한다 (맡지 않는 경로는 App 의 EmbedGuard 가 앱에 넘긴다)
    if (isRNBridge()) {
      window.dispatchEvent(new CustomEvent('naslack:navigate', { detail: path }))
      return Promise.resolve()
    }
    if (isDesktopApp()) return quiet('open_window', { path })
    if (isMobileApp()) {
      location.assign(path)
      return Promise.resolve()
    }
    window.open(path, '_blank')
    return Promise.resolve()
  },

  /** 서버 목록 화면으로 돌아간다. 앱 밖에서는 아무 일도 하지 않는다. */
  switchServer: (): Promise<void> => (rnPost({ type: 'switchServer' }) || !isNativeApp() ? Promise.resolve() : quiet('switch_server')),

  /**
   * 이 WebView 화면이 맡지 않는 앱 안 경로를 앱에 넘긴다 (휴대폰 앱이 대화 · 검색 등은 네이티브 화면으로, 나머지는 다른 화면으로 연다).
   * 앱 밖에서는 화면 안에서 이동한다.
   */
  navigate: (path: string): Promise<void> => {
    if (!rnPost({ type: 'navigate', path })) window.dispatchEvent(new CustomEvent('naslack:navigate', { detail: path }))
    return Promise.resolve()
  },

  /** 로그인이 풀렸음을 앱에 알린다 (앱이 로그인 화면을 연다). 앱 밖에서는 false */
  unauthorized: (): boolean => rnPost({ type: 'unauthorized' }),

  /** 로그아웃 · 데모 나가기를 앱에 맡긴다. 앱 밖이면 false (부른 쪽이 원래 동작을 한다) */
  exit: (): boolean => rnPost({ type: 'exit' }),

  /**
   * 파일 내려받기.
   * 브라우저 · 데스크톱 앱: 기존 내려받기 주소 그대로. 휴대폰 앱: 일회용 주소를 받아 시스템 브라우저가 저장.
   * 데모: 브라우저에서는 내장 파일을 내려받고, 앱 안에서는 미리보기를 연다.
   */
  download: async (file: DownloadableFile): Promise<void> => {
    if (isDemo()) {
      // 폴더 묶음(ZIP)은 서버가 만든다
      if (file.isDir) {
        toast.info('데모에서는 폴더를 내려받을 수 없습니다')
        return
      }
      // 앱의 WebView(WKWebView · Android WebView)는 blob: · data: · 내장 파일의 <a download> 를 취소한다.
      // 눌러도 아무 일이 없는 대신 앱 안에서 미리보기를 연다. 일반 브라우저에서는 그대로 내려받는다.
      if (bridged() || isNativeApp()) {
        if (demoHooks.preview) demoHooks.preview(file)
        else toast.info('데모에서는 파일을 내려받을 수 없습니다')
        return
      }
      clickAnchor(fileUrl(file.id, true), file.name ?? 'download')
      return
    }
    // 휴대폰 앱: 앱이 세션 쿠키로 받아 공유 시트 · 미리보기로 연다
    if (rnPost({ type: 'download', id: file.id, name: file.name ?? null, url: new URL(fileUrl(file.id, true), location.href).href, isDir: !!file.isDir })) return
    if (!isMobileApp()) {
      clickAnchor(fileUrl(file.id, true))
      return
    }
    try {
      const r = await api.post<{ url: string }>(`/files/${file.id}/download-ticket`)
      await native.openExternal(location.origin + r.url)
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) toast.error('서버를 0.3.0 이상으로 업데이트하면 앱에서 내려받을 수 있습니다')
      else toast.error(e instanceof Error && e.message ? e.message : '내려받지 못했습니다')
    }
  },
}

/**
 * 내려받기 `<a href={fileUrl(id, true)}>` 에 붙이는 onClick.
 * 브라우저와 데스크톱 앱에서는 아무것도 하지 않아 링크가 그대로 동작한다.
 */
export const downloadClick = (file: DownloadableFile) => (e: { preventDefault(): void }) => {
  if (!interceptsDownload()) return
  e.preventDefault()
  void native.download(file)
}

/**
 * 회의 방 열기. 브라우저: 지금처럼 새 창. 데스크톱 앱: 앱의 두 번째 창. 휴대폰 앱 · 데모: 앱 안에서 이동.
 */
export function openMeeting(id: string, nav: (path: string) => void): void {
  const path = `/meet/${id}`
  if (isDemo() || isMobileApp()) nav(path)
  else if (isDesktopApp()) void native.openWindow(path)
  else window.open(path, `meet-${id}`)
}

/** PDF 를 `<iframe>` 으로 보여 줄 수 없는 환경 (Android WebView) */
export const pdfNeedsExternal = (): boolean => appPlatform() === 'android' || (isDemo() && /Android/i.test(navigator.userAgent))
