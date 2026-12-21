/**
 * 실행 환경 판별 (브라우저 / NASlack 앱 / 데모).
 * 앱의 다른 모듈을 import 하지 않는다. 설정하지 않으면 모든 값이 일반 브라우저 동작과 같다.
 */
import type { ComponentType } from 'react'

export type AppPlatform = 'ios' | 'android' | 'macos' | 'windows'

/** 앱 셸이 연결된 서버 origin 에 심어 주는 값 (app/src-tauri init.js, mobile/ 의 WebView 화면) */
export interface NativeAppInfo {
  platform: AppPlatform
  appVersion: string
  /** 1 = Tauri IPC, 2 = naslack-bridge:// 내비게이션 방식, 3 = React Native WebView (window.ReactNativeWebView.postMessage) */
  bridge: number
  /** 휴대폰 앱의 화면 하나로 끼워 넣은 서버 화면인지 (위 · 옆 · 아래 바 없이 내용만 그린다) */
  embedded?: boolean
  /** 끼워 넣은 화면이 맡는 경로 (예: /calendar). 벗어나는 이동은 앱에 넘긴다. 없으면 `?embed=` 값을 쓴다 */
  scope?: string
  /** 앱에 든 데모 화면(demo.html)이 처음 열 경로 */
  initialPath?: string
}

declare global {
  interface Window {
    __NASLACK_APP__?: NativeAppInfo
  }
}

const PLATFORMS: readonly string[] = ['ios', 'android', 'macos', 'windows']

/** NASlack 앱(WebView) 안에서 서버 화면이 열려 있는지 */
export const isNativeApp = (): boolean => typeof window !== 'undefined' && !!window.__NASLACK_APP__

export const appPlatform = (): AppPlatform | null => {
  const p = typeof window !== 'undefined' ? window.__NASLACK_APP__?.platform : undefined
  return p && PLATFORMS.includes(p) ? p : null
}

/** 앱 + 휴대폰/태블릿 */
export const isMobileApp = (): boolean => {
  const p = appPlatform()
  return p === 'ios' || p === 'android'
}

/** React Native 앱의 WebView 안인지 (bridge 3) */
export const isRNBridge = (): boolean => typeof window !== 'undefined' && window.__NASLACK_APP__?.bridge === 3

/** 휴대폰 앱이 화면 하나로 끼워 넣은 서버 화면인지. 브라우저 · 데스크톱 앱에서는 항상 false */
export const isEmbedded = (): boolean => typeof window !== 'undefined' && window.__NASLACK_APP__?.embedded === true

const SCOPE_KEY = 'naslack.embedScope'

/** `/calendar` 처럼 `/` 로 시작하는 경로만 받는다 (`//host` 같은 다른 사이트 주소는 버린다) */
const cleanScope = (v: unknown): string | null => {
  if (typeof v !== 'string') return null
  const p = v.trim().replace(/\/+$/, '')
  return /^\/[A-Za-z0-9._~\-/]*$/.test(p) && !p.startsWith('//') && p.length > 1 ? p : null
}

/**
 * 시작할 때 한 번만 정한다: 심어 준 값 → 주소의 `?embed=<scope>` → 같은 화면에서 다시 불러오기 전의 값.
 * `?embed=` 는 읽은 뒤 주소에서 지운다 (화면 안 링크 · 새로 고침에 따라다니지 않게).
 */
let scope: string | null = null
if (isEmbedded()) {
  scope = cleanScope(window.__NASLACK_APP__?.scope)
  try {
    const u = new URL(location.href)
    const q = u.searchParams.get('embed')
    if (q !== null) {
      scope = scope ?? cleanScope(q)
      u.searchParams.delete('embed')
      history.replaceState(history.state, '', u.pathname + u.search + u.hash)
    }
  } catch {
    // file: · about: 주소 등
  }
  try {
    if (scope) sessionStorage.setItem(SCOPE_KEY, scope)
    else scope = cleanScope(sessionStorage.getItem(SCOPE_KEY))
  } catch {
    // 저장소를 못 쓰는 WebView
  }
}

/** 끼워 넣은 화면이 맡는 경로 앞부분 (예: /calendar). 정하지 않았거나 끼워 넣은 화면이 아니면 null */
export const embedScope = (): string | null => scope

/** 경로가 끼워 넣은 화면의 범위 안인지. 회의 화면(/meetings)은 회의 방(/meet/:id)도 맡는다 */
export const inEmbedScope = (pathname: string, s: string | null = scope): boolean => {
  if (!s) return true
  if (pathname === s || pathname.startsWith(s + '/')) return true
  return s === '/meetings' && pathname.startsWith('/meet/')
}

/** 앱 + 데스크톱(macOS/Windows) */
export const isDesktopApp = (): boolean => {
  const p = appPlatform()
  return p === 'macos' || p === 'windows'
}

let demo = false
/** 서버 없이 내장 예시 데이터로 도는 데모 모드인지 */
export const isDemo = (): boolean => demo
export const setDemo = (v: boolean): void => {
  demo = v
}

/** 공유 링크 · 구독 주소에 쓰는 origin. 데모에서는 실제로 열리지 않는 주소를 쓴다. */
export const shareOrigin = (): string => (demo ? 'https://demo.invalid' : location.origin)

/** 데모가 바꿔 끼우는 화면. 비어 있으면 원래 화면을 쓴다. */
export const overrides: { MeetingRoom?: ComponentType } = {}
