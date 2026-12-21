import { q, insert } from '../db'
import { AuthUser, isAdmin } from '../lib/auth'
import { localDate, newId, now, TZ } from '../lib/util'
import { settings } from './settings'

export const DEFAULT_LEAVE_DAYS = 15
/** 이 시각(로컬) 이후 출근이면 지각 */
export const LATE_AFTER_MIN = 10 * 60

export const companyTz = () => settings().workspace.timezone || TZ
export const today = () => localDate(Date.now(), companyTz())

// ───────── 날짜 / 시간대 ─────────
const dtf = new Map<string, Intl.DateTimeFormat>()
function parts(ts: number, tz: string) {
  let f = dtf.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    dtf.set(tz, f)
  }
  const o: Record<string, number> = {}
  for (const p of f.formatToParts(new Date(ts))) if (p.type !== 'literal') o[p.type] = Number(p.value)
  return o as { year: number; month: number; day: number; hour: number; minute: number; second: number }
}
function tzOffsetMs(ts: number, tz: string) {
  const p = parts(ts, tz)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ts / 1000) * 1000
}
/** 'YYYY-MM-DD' 의 회사 시간대 자정 (epoch ms) */
export function localMidnight(date: string, tz = companyTz()) {
  const [y, m, d] = date.split('-').map(Number)
  const guess = Date.UTC(y, m - 1, d)
  let ts = guess - tzOffsetMs(guess, tz)
  ts = guess - tzOffsetMs(ts, tz) // DST 보정
  return ts
}
/** 회사 시간대 기준 하루 중 분 (0~1439) */
export function localMinutes(ts: number, tz = companyTz()) {
  const p = parts(ts, tz)
  return p.hour * 60 + p.minute
}

const toUTC = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)))
const fromUTC = (t: number) => new Date(t).toISOString().slice(0, 10)
export const addDays = (d: string, n: number) => fromUTC(toUTC(d) + n * 86400_000)
export const weekday = (d: string) => new Date(toUTC(d)).getUTCDay()
export const isWeekend = (d: string) => {
  const w = weekday(d)
  return w === 0 || w === 6
}
export const isValidDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && fromUTC(toUTC(d)) === d

/** 기간 내 평일(월~금) 수, 양 끝 포함 */
export function businessDays(start: string, end: string) {
  if (end < start) return 0
  let n = 0
  for (let d = start; d <= end; d = addDays(d, 1)) if (!isWeekend(d)) n++
  return n
}

export function monthRange(month: string) {
  const start = `${month}-01`
  const [y, m] = month.split('-').map(Number)
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
  return { start, end: addDays(next, -1) }
}

// ───────── 휴가 ─────────
export interface LeaveTypeRow {
  id: string
  name: string
  deducts: number
  paid: number
  color: string
  sort: number
}
export interface LeaveRequestRow {
  id: string
  user_id: string
  type_id: string
  start_date: string
  end_date: string
  half: 'am' | 'pm' | null
  days: number
  reason: string | null
  status: 'pending' | 'approved' | 'rejected' | 'cancelled'
  approver_id: string | null
  decided_at: number | null
  decision_note: string | null
  event_id: string | null
  created_at: number
}

export const HALF_LABEL = { am: '오전 반차', pm: '오후 반차' } as const

export function leaveTypes() {
  return q.all<LeaveTypeRow>('SELECT * FROM leave_types ORDER BY sort, name')
}
export function getLeaveType(id: string) {
  return q.get<LeaveTypeRow>('SELECT * FROM leave_types WHERE id=?', [id])
}
export function getLeaveRequest(id: string) {
  return q.get<LeaveRequestRow>('SELECT * FROM leave_requests WHERE id=?', [id])
}

/** 요청 일수 중 [from, to] 구간에 해당하는 일수 */
export function daysWithin(r: Pick<LeaveRequestRow, 'start_date' | 'end_date' | 'half' | 'days'>, from: string, to: string) {
  const s = r.start_date > from ? r.start_date : from
  const e = r.end_date < to ? r.end_date : to
  if (e < s) return 0
  if (r.half) return 0.5
  return businessDays(s, e)
}

export function grantedDays(userId: string, year: number) {
  return q.get<{ days: number }>('SELECT days FROM leave_grants WHERE user_id=? AND year=?', [userId, year])?.days ?? DEFAULT_LEAVE_DAYS
}

export function leaveBalance(userId: string, year: number) {
  const from = `${year}-01-01`
  const to = `${year}-12-31`
  const granted = grantedDays(userId, year)
  const rows = q.all<LeaveRequestRow & { deducts: number }>(
    `SELECT r.*, t.deducts FROM leave_requests r JOIN leave_types t ON t.id=r.type_id
      WHERE r.user_id=? AND r.status IN ('pending','approved') AND r.start_date<=? AND r.end_date>=?`,
    [userId, to, from],
  )
  let used = 0
  let pending = 0
  let otherUsed = 0
  for (const r of rows) {
    const d = daysWithin(r, from, to)
    if (!r.deducts) {
      if (r.status === 'approved') otherUsed += d
      continue
    }
    if (r.status === 'approved') used += d
    else pending += d
  }
  return { year, granted, used, pending, remaining: granted - used, available: granted - used - pending, otherUsed }
}

/** 승인 권한: 관리자 또는 신청자의 상급자(users.manager_id) */
export function canApprove(u: AuthUser, requesterId: string) {
  if (isAdmin(u)) return true
  const m = q.get<{ manager_id: string | null }>('SELECT manager_id FROM users WHERE id=?', [requesterId])
  return !!m && m.manager_id === u.id
}
export function isManagerOfAnyone(userId: string) {
  return !!q.get('SELECT 1 FROM users WHERE manager_id=? AND active=1', [userId])
}

/** 신청자에 대한 승인자 목록 (관리자 + 상급자) */
export function approversFor(requesterId: string) {
  const ids = new Set(q.all<{ id: string }>("SELECT id FROM users WHERE role IN ('owner','admin') AND active=1").map((r) => r.id))
  const m = q.get<{ manager_id: string | null }>('SELECT manager_id FROM users WHERE id=?', [requesterId])?.manager_id
  if (m && q.get('SELECT 1 FROM users WHERE id=? AND active=1', [m])) ids.add(m)
  return [...ids]
}

export function leaveTitle(userName: string, typeName: string, half: 'am' | 'pm' | null) {
  return `${userName} ${typeName}${half ? ` (${HALF_LABEL[half]})` : ''}`
}

export const LEAVE_CALENDAR_ID = 'cal_leave'
export function ensureLeaveCalendar() {
  if (!q.get('SELECT 1 FROM calendars WHERE id=?', [LEAVE_CALENDAR_ID])) {
    insert('calendars', { id: LEAVE_CALENDAR_ID, owner_id: null, name: '휴가/부재', color: '#10b981', kind: 'leave', visibility: 'public', created_at: now() })
  }
}

/** 승인된 휴가 → 휴가 캘린더 종일 일정 */
export function createLeaveEvent(r: LeaveRequestRow, userName: string, typeName: string) {
  ensureLeaveCalendar()
  const id = newId('ev_')
  const tz = companyTz()
  insert('events', {
    id,
    calendar_id: LEAVE_CALENDAR_ID,
    owner_id: r.user_id,
    title: leaveTitle(userName, typeName, r.half),
    description: r.reason ?? null,
    start_at: localMidnight(r.start_date, tz),
    end_at: localMidnight(addDays(r.end_date, 1), tz),
    all_day: 1,
    source: 'leave',
    created_at: now(),
    updated_at: now(),
  })
  return id
}

export const fmtDays = (d: number) => (Number.isInteger(d) ? String(d) : d.toFixed(1))
export const fmtRange = (r: Pick<LeaveRequestRow, 'start_date' | 'end_date' | 'half'>) =>
  r.start_date === r.end_date ? `${r.start_date}${r.half ? ` ${HALF_LABEL[r.half]}` : ''}` : `${r.start_date} ~ ${r.end_date}`
