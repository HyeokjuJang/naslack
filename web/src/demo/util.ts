/** 데모 백엔드 공용 도우미: id · 시간 · 오류 */
import { ApiError } from '../lib/api'

export const now = () => Date.now()

export const MIN = 60_000
export const HOUR = 60 * MIN
export const DAY = 24 * HOUR

const ALPHA = '0123456789abcdefghijklmnopqrstuvwxyz'
/** 서버와 같은 모양의 id: 접두사 + 16자 (예: newId('m_') → 'm_4k2…') */
export const newId = (prefix = '') => {
  let s = prefix
  for (let i = 0; i < 16; i++) s += ALPHA[Math.floor(Math.random() * ALPHA.length)]
  return s
}

/** 지금부터 ms 전 */
export const ago = (ms: number) => Date.now() - ms

/**
 * 오늘에서 days 일 전(음수면 뒤)의 hh:mm (기기 시간대).
 * 예: at(1, 9, 30) = 어제 09:30, at(-2, 14) = 모레 14:00
 */
export const at = (days: number, hh = 9, mm = 0) => {
  const d = new Date()
  d.setHours(hh, mm, 0, 0)
  d.setDate(d.getDate() - days)
  return d.getTime()
}

/** at() 과 같지만 지금보다 뒤가 되지 않게 한다 (오늘 일어난 일을 미래로 만들지 않으려고) */
export const past = (days: number, hh = 9, mm = 0) => Math.min(at(days, hh, mm), Date.now() - 2 * MIN)

/** 기기 시간대의 'YYYY-MM-DD'. days 는 오늘에서 며칠 전인지 (음수면 뒤) */
export const dateStr = (days = 0, base = Date.now()) => {
  const d = new Date(base)
  d.setDate(d.getDate() - days)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** JSON 으로 오갈 때와 같은 복사 (undefined 는 빠진다) */
export const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T))

// ───────── 오류: 서버와 같은 상태 코드 · 문구를 ApiError 로 던진다 ─────────
export const httpError = (status: number, message: string) => new ApiError(status, message, { error: message })
export const badRequest = (m: string) => httpError(400, m)
export const unauthorized = (m = '로그인이 필요합니다') => httpError(401, m)
export const forbidden = (m = '권한이 없습니다') => httpError(403, m)
export const notFound = (m = '찾을 수 없습니다') => httpError(404, m)

export const DEMO_UNAVAILABLE = '데모에서는 쓸 수 없습니다'
/** 데모에서 막아 둔 기능 */
export const demoUnavailable = () => badRequest(DEMO_UNAVAILABLE)

/** 서버의 pickColor 와 같은 색 목록 */
export const AVATAR_COLORS = ['#ef4444', '#f97316', '#eab308', '#22c55e', '#14b8a6', '#0ea5e9', '#6366f1', '#a855f7', '#ec4899']
export const pickColor = (seed: string) => {
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0
  return AVATAR_COLORS[h % AVATAR_COLORS.length]
}
