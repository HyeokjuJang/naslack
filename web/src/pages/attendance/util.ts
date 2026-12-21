import { useStore } from '../../lib/store'

export type WorkMode = 'office' | 'remote' | 'field'
export type BoardStatus = WorkMode | 'out' | 'leave' | 'none'

export interface AttRecord {
  userId: string
  date: string
  checkIn: number | null
  checkOut: number | null
  mode: WorkMode
  note: string | null
  hours: number
  ongoing: boolean
  late: boolean
  missingCheckout: boolean
}

export interface TodayData {
  date: string
  now: number
  weekend: boolean
  me: AttRecord | null
  users: {
    userId: string
    status: BoardStatus
    mode: WorkMode | null
    checkIn: number | null
    checkOut: number | null
    leave: { requestId: string; typeName: string; typeColor: string; half: 'am' | 'pm' | null } | null
  }[]
}

export interface MonthData {
  month: string
  userId: string
  today: string
  records: AttRecord[]
  leaves: { id: string; typeName: string; typeColor: string; startDate: string; endDate: string; half: 'am' | 'pm' | null; days: number }[]
  totalHours: number
  presentDays: number
  lateCount: number
  workdays: number
}

export interface LeaveType {
  id: string
  name: string
  deducts: boolean
  paid: boolean
  color: string
  sort: number
}

export interface Balance {
  userId: string
  year: number
  granted: number
  used: number
  pending: number
  remaining: number
  available: number
  otherUsed: number
}

export type LeaveStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'
export interface LeaveRequest {
  id: string
  userId: string
  typeId: string
  typeName: string
  typeColor: string
  deducts: boolean
  startDate: string
  endDate: string
  half: 'am' | 'pm' | null
  days: number
  reason: string | null
  status: LeaveStatus
  approverId: string | null
  decidedAt: number | null
  decisionNote: string | null
  eventId: string | null
  createdAt: number
  canApprove: boolean
  canCancel: boolean
}

export const MODE_LABEL: Record<WorkMode, string> = { office: '사무실', remote: '재택', field: '외근' }
export const HALF_LABEL = { am: '오전 반차', pm: '오후 반차' } as const
export const LEAVE_STATUS: Record<LeaveStatus, { label: string; color: 'amber' | 'green' | 'rose' | 'slate' }> = {
  pending: { label: '승인 대기', color: 'amber' },
  approved: { label: '승인', color: 'green' },
  rejected: { label: '반려', color: 'rose' },
  cancelled: { label: '취소', color: 'slate' },
}

export const useTz = () => useStore((s) => s.workspace.timezone) || 'Asia/Seoul'

const fmtCache = new Map<string, Intl.DateTimeFormat>()
function fmt(tz: string, kind: 'hm' | 'hms' | 'date') {
  const k = tz + kind
  let f = fmtCache.get(k)
  if (!f) {
    f =
      kind === 'date'
        ? new Intl.DateTimeFormat('ko-KR', { timeZone: tz, year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' })
        : new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', second: kind === 'hms' ? '2-digit' : undefined, hourCycle: 'h23' })
    fmtCache.set(k, f)
  }
  return f
}
export const fmtHM = (ts: number | null | undefined, tz: string) => (ts ? fmt(tz, 'hm').format(ts) : '-')
export const fmtHMS = (ts: number, tz: string) => fmt(tz, 'hms').format(ts)
export const fmtLongDate = (ts: number, tz: string) => fmt(tz, 'date').format(ts)

export function fmtHours(h: number) {
  const m = Math.max(0, Math.round(h * 60))
  const hh = Math.floor(m / 60)
  const mm = m % 60
  if (!hh) return `${mm}분`
  return mm ? `${hh}시간 ${mm}분` : `${hh}시간`
}
export const fmtDays = (d: number) => (Number.isInteger(d) ? `${d}` : d.toFixed(1))

// ───────── 날짜 문자열 계산 (YYYY-MM-DD) ─────────
const toUTC = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)))
const fromUTC = (t: number) => new Date(t).toISOString().slice(0, 10)
export const addDays = (d: string, n: number) => fromUTC(toUTC(d) + n * 86400_000)
export const weekday = (d: string) => new Date(toUTC(d)).getUTCDay()
export const isWeekend = (d: string) => weekday(d) === 0 || weekday(d) === 6
export function businessDays(start: string, end: string) {
  if (!start || !end || end < start) return 0
  let n = 0
  for (let d = start; d <= end; d = addDays(d, 1)) if (!isWeekend(d)) n++
  return n
}
export function monthDays(month: string) {
  const start = `${month}-01`
  const out: string[] = []
  for (let d = start; d.slice(0, 7) === month; d = addDays(d, 1)) out.push(d)
  return out
}
export function shiftMonth(month: string, n: number) {
  const [y, m] = month.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1 + n, 1))
  return t.toISOString().slice(0, 7)
}
const WD = ['일', '월', '화', '수', '목', '금', '토']
export const fmtMD = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))} (${WD[weekday(d)]})`
export const fmtRange = (r: { startDate: string; endDate: string; half: 'am' | 'pm' | null }) =>
  r.startDate === r.endDate ? `${fmtMD(r.startDate)}${r.half ? ` ${HALF_LABEL[r.half]}` : ''}` : `${fmtMD(r.startDate)} ~ ${fmtMD(r.endDate)}`

/** 브라우저 기준이 아닌 회사 시간대 기준 오늘 */
export function todayIn(tz: string) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(Date.now())
}
