/**
 * 근태: 출퇴근 기록 · 휴가 종류 · 휴가 신청.
 * 근태 화면은 회사 시간대(db.workspace.timezone)로 날짜와 시각을 보여 주므로, 여기서도 그 시간대로 "오늘" 과 출근 시각을 만든다.
 * hours · ongoing · late · canCancel 처럼 서버가 그때그때 계산하는 값은 routes/attendance.ts 가 다시 채운다.
 */
import type { AttRecord, LeaveRequest, LeaveType, WorkMode } from '../../pages/attendance/util'
import type { DemoDb } from '../types'
import { DAY, HOUR, MIN } from '../util'
import { type DbEvent, CAL, addDaysStr, dayStart } from './calendar'
import { U } from './users'

// ───────── 날짜 · 시간대 (server/src/services/attendance.ts 와 같은 계산) ─────────
const dtf = new Map<string, Intl.DateTimeFormat>()
function parts(ts: number, tz: string) {
  let f = dtf.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    dtf.set(tz, f)
  }
  const o: Record<string, number> = {}
  for (const p of f.formatToParts(new Date(ts))) if (p.type !== 'literal') o[p.type] = Number(p.value)
  return o as { year: number; month: number; day: number; hour: number; minute: number; second: number }
}
const pad = (n: number) => String(n).padStart(2, '0')
const tzOffsetMs = (ts: number, tz: string) => {
  const p = parts(ts, tz)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ts / 1000) * 1000
}
/** 그 시각의 회사 시간대 날짜 'YYYY-MM-DD' */
export function localDate(ts: number, tz: string) {
  const p = parts(ts, tz)
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`
}
/** 'YYYY-MM-DD' 의 회사 시간대 자정 */
export function localMidnight(date: string, tz: string) {
  const [y, m, d] = date.split('-').map(Number)
  const guess = Date.UTC(y, m - 1, d)
  const ts = guess - tzOffsetMs(guess, tz)
  return guess - tzOffsetMs(ts, tz)
}
/** 회사 시간대 기준 하루 중 분 (0~1439) */
export function localMinutes(ts: number, tz: string) {
  const p = parts(ts, tz)
  return p.hour * 60 + p.minute
}

const toUTC = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)))
const fromUTC = (t: number) => new Date(t).toISOString().slice(0, 10)
export const addDays = (d: string, n: number) => fromUTC(toUTC(d) + n * DAY)
export const isWeekend = (d: string) => {
  const w = new Date(toUTC(d)).getUTCDay()
  return w === 0 || w === 6
}
export const isValidDate = (d: unknown): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && fromUTC(toUTC(d)) === d
/** 기간 안 평일(월~금) 수, 양 끝 포함 */
export function businessDays(start: string, end: string) {
  if (end < start) return 0
  let n = 0
  for (let d = start; d <= end; d = addDays(d, 1)) if (!isWeekend(d)) n++
  return n
}
/** date 에서 평일로 n 번째 날 (음수면 앞). 0 은 그날이 평일이면 그날, 아니면 다음 평일 */
export function shiftWorkdays(date: string, n: number) {
  let d = date
  if (n === 0) {
    while (isWeekend(d)) d = addDays(d, 1)
    return d
  }
  const step = n < 0 ? -1 : 1
  for (let left = Math.abs(n); left > 0; ) {
    d = addDays(d, step)
    if (!isWeekend(d)) left--
  }
  return d
}

// ───────── 휴가 ─────────
export const HALF_LABEL = { am: '오전 반차', pm: '오후 반차' } as const
export const DEFAULT_LEAVE_DAYS = 15
/** 휴가 부여 일수 (db.leaveGrants 의 한 칸) */
export interface LeaveGrant {
  userId: string
  year: number
  days: number
  note: string | null
}

/** 승인된 휴가를 휴가 캘린더의 종일 일정으로 만든다 (서버의 createLeaveEvent). 돌려주는 값은 일정 id */
export function addLeaveEvent(db: DemoDb, r: Pick<LeaveRequest, 'userId' | 'typeName' | 'startDate' | 'endDate' | 'half' | 'reason'>, id: string, at = Date.now()) {
  const name = db.users.find((u) => u.id === r.userId)?.name ?? ''
  const e: DbEvent = {
    id,
    calendarId: CAL.leave,
    ownerId: r.userId,
    title: `${name} ${r.typeName}${r.half ? ` (${HALF_LABEL[r.half]})` : ''}`,
    description: r.reason ?? null,
    location: null,
    // 캘린더는 기기 시간대로 그리므로 날짜 문자열을 기기 시간대 자정으로 옮긴다
    startAt: dayStart(r.startDate),
    endAt: dayStart(addDaysStr(r.endDate, 1)),
    allDay: true,
    rrule: null,
    exdates: [],
    visibility: null,
    source: 'leave',
    meetingId: null,
    attendees: [],
    createdAt: at,
    updatedAt: at,
  }
  db.events.push(e)
  return e.id
}

const hash = (s: string) => {
  let h = 7
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0
  // 날짜가 하루 달라도 값이 고르게 흩어지도록 한 번 더 섞는다
  h ^= h >>> 15
  h = Math.imul(h, 0x2c1b3c6d)
  h ^= h >>> 12
  h = Math.imul(h, 0x297a2d39)
  h ^= h >>> 15
  return h >>> 0
}

export function seedAttendance(db: DemoDb) {
  const tz = db.workspace.timezone
  const now = Date.now()
  const today = localDate(now, tz)
  /** 오늘에서 평일로 n 번째 날 */
  const wd = (n: number) => shiftWorkdays(today, n)

  const types: LeaveType[] = [
    { id: 'lt_annual', name: '연차', deducts: true, paid: true, color: '#10b981', sort: 0 },
    { id: 'lt_sick', name: '병가', deducts: false, paid: true, color: '#f59e0b', sort: 1 },
    { id: 'lt_family', name: '경조사', deducts: false, paid: true, color: '#8b5cf6', sort: 2 },
    { id: 'lt_official', name: '공가', deducts: false, paid: true, color: '#0ea5e9', sort: 3 },
    { id: 'lt_unpaid', name: '무급휴가', deducts: false, paid: false, color: '#64748b', sort: 4 },
  ]
  db.leaveTypes = types
  db.leaveGrants = [{ userId: U.me, year: Number(today.slice(0, 4)), days: 16, note: '입사 2년 차' } satisfies LeaveGrant]

  // ───── 휴가 신청 ─────
  db.leaveRequests = []
  let seq = 0
  const leave = (
    userId: string,
    typeId: string,
    startDate: string,
    endDate: string,
    status: LeaveRequest['status'],
    o: { half?: 'am' | 'pm'; reason?: string; approverId?: string; askedDaysAgo?: number; note?: string } = {},
  ) => {
    const t = types.find((x) => x.id === typeId)!
    const id = `lr_demo_${String(++seq).padStart(3, '0')}`
    const createdAt = Math.min(localMidnight(startDate, tz), now) - (o.askedDaysAgo ?? 6) * DAY + 10 * HOUR
    const decided = status === 'approved' || status === 'rejected'
    const r: LeaveRequest = {
      id,
      userId,
      typeId,
      typeName: t.name,
      typeColor: t.color,
      deducts: t.deducts,
      startDate,
      endDate,
      half: o.half ?? null,
      days: o.half ? 0.5 : businessDays(startDate, endDate),
      reason: o.reason ?? null,
      status,
      approverId: decided ? (o.approverId ?? U.lead) : null,
      decidedAt: decided ? createdAt + 3 * HOUR : null,
      decisionNote: o.note ?? null,
      eventId: null,
      createdAt,
      canApprove: false,
      canCancel: false,
    }
    if (status === 'approved') r.eventId = addLeaveEvent(db, r, `ev_demo_leave_${String(seq).padStart(3, '0')}`, r.decidedAt!)
    db.leaveRequests.push(r)
    return r
  }

  // 나: 승인 둘 (지난 연차 하루, 다가오는 연차 이틀) + 승인 대기 하나 (오후 반차)
  leave(U.me, 'lt_annual', wd(-14), wd(-14), 'approved', { reason: '개인 사정', note: '잘 쉬다 오세요' })
  leave(U.me, 'lt_annual', wd(9), wd(10), 'approved', { reason: '가족 여행', askedDaysAgo: 20 })
  leave(U.me, 'lt_annual', wd(4), wd(4), 'pending', { half: 'pm', reason: '병원 진료', askedDaysAgo: 5 })
  // 동료
  leave(U.marketer, 'lt_annual', wd(0), wd(0), 'approved', { approverId: U.ceo, reason: '이사' })
  leave(U.designer, 'lt_annual', wd(3), wd(3), 'approved', { reason: '개인 일정' })
  leave(U.dev2, 'lt_sick', wd(-4), wd(-4), 'approved', { approverId: U.dev1, reason: '몸살' })
  leave(U.office, 'lt_family', wd(-9), wd(-8), 'approved', { approverId: U.ceo, reason: '동생 결혼식' })
  leave(U.dev1, 'lt_annual', wd(6), wd(6), 'pending', { reason: '연말 휴가' })

  // ───── 출퇴근 기록: 지난 50일의 평일 ─────
  /** [평균 출근 시각(분), 흔들림(분)] */
  const habit: Record<string, [number, number]> = {
    [U.me]: [9 * 60 + 25, 20],
    [U.ceo]: [8 * 60 + 40, 15],
    [U.lead]: [9 * 60 + 5, 15],
    [U.designer]: [9 * 60 + 35, 20],
    [U.dev1]: [9 * 60 + 45, 25],
    [U.dev2]: [9 * 60 + 15, 15],
    [U.marketer]: [9 * 60 + 30, 25],
    [U.office]: [8 * 60 + 50, 10],
  }
  const onLeave = (userId: string, date: string) => db.leaveRequests.some((r) => r.userId === userId && r.status === 'approved' && !r.half && r.startDate <= date && r.endDate >= date)
  const lateDay = wd(-7)
  const forgotDay = wd(-2)

  db.attRecords = []
  for (let date = addDays(today, -50); date <= today; date = addDays(date, 1)) {
    // 오늘은 주말이어도 채운다: 심사자가 언제 열어도 팀 현황이 비어 보이지 않게
    if (isWeekend(date) && date !== today) continue
    const midnight = localMidnight(date, tz)
    const weekday = new Date(toUTC(date)).getUTCDay()
    for (const u of db.users) {
      const hb = habit[u.id]
      if (!hb || onLeave(u.id, date)) continue
      // 오늘 내 출근은 비워 둔다 (직접 눌러 볼 수 있게)
      if (u.id === U.me && date === today) continue
      const h = hash(u.id + date)
      let inMin = hb[0] + (h % (2 * hb[1] + 1)) - hb[1]
      let note: string | null = null
      if (u.id === U.me && date === lateDay) {
        inMin = 10 * 60 + 12
        note = '지하철 지연'
      }
      const outMin = 18 * 60 + ((h >>> 8) % 80)
      let checkIn = midnight + inMin * MIN + (h % 50) * 1000
      let checkOut: number | null = midnight + outMin * MIN + ((h >>> 4) % 50) * 1000
      if (checkIn > now) {
        if (date !== today) continue
        // 이른 시각(다른 시간대의 심사자 포함)에 열어도 동료 몇 명은 근무 중으로 보이게: 조금 전에 출근한 것으로 둔다
        checkIn = Math.max(midnight, now - (5 + (h % 40)) * MIN)
      }
      if (checkOut > now) checkOut = null
      if (u.id === U.dev1 && date === forgotDay) checkOut = null

      let mode: WorkMode = 'office'
      if (u.id === U.dev2) mode = h % 5 === 0 ? 'office' : 'remote'
      else if (u.id === U.me && weekday === 3) mode = 'remote'
      else if (u.id === U.marketer && h % 4 === 0) mode = 'field'
      else if (u.id === U.ceo && date >= addDays(today, -1)) mode = 'field'

      const rec: AttRecord = { userId: u.id, date, checkIn, checkOut, mode, note, hours: 0, ongoing: false, late: false, missingCheckout: false }
      db.attRecords.push(rec)
    }
  }
}
