/**
 * 휴대폰 앱에 든 데모 화면(dist-embed/demo.html)의 실행 환경. main.tsx 가 가장 먼저 import 한다:
 * lib/runtime.ts 가 읽기 전에 `window.__NASLACK_APP__` 를 끼워 넣은 화면 · bridge 3 으로 맞춰 둔다.
 *
 * 처음 열 경로: 앱이 심은 `__NASLACK_APP__.initialPath` → 주소의 `#/calendar` → `/c`.
 * 맡는 경로(scope): 앱이 심은 `__NASLACK_APP__.scope` → 처음 경로의 첫 마디 (/meet/… 은 /meetings).
 */
import type { AppPlatform } from '../lib/runtime'

const PATH_RE = /^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%\-/?#]*$/

const cleanPath = (v: unknown): string | null => (typeof v === 'string' && PATH_RE.test(v) ? v : null)

/** `#/calendar?x=1` → `/calendar?x=1` */
export function pathFromHash(hash: string): string | null {
  let h = hash.replace(/^#/, '')
  try {
    h = decodeURIComponent(h)
  } catch {
    return null
  }
  return cleanPath(h)
}

const given = window.__NASLACK_APP__
const platform: AppPlatform = given?.platform === 'android' || given?.platform === 'ios' ? given.platform : /Android/i.test(navigator.userAgent) ? 'android' : 'ios'

export const initialPath: string = cleanPath(given?.initialPath) ?? pathFromHash(location.hash) ?? '/c'

const first = initialPath.split(/[?#]/)[0].split('/')[1] ?? ''
const scope = typeof given?.scope === 'string' ? given.scope : first === 'meet' ? '/meetings' : `/${first}`

window.__NASLACK_APP__ = { appVersion: '', ...given, platform, bridge: 3, embedded: true, scope }
