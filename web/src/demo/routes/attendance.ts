/**
 * 근태 · 휴가 (server/src/routes/attendance.ts, services/attendance.ts 와 같은 경로 · 응답 모양)
 * 맡은 경로: /attendance*, /leave*
 * 날짜와 지각 판정은 서버처럼 회사 시간대(db.workspace.timezone) 기준이다.
 */
import type { User } from '../../lib/types'
import type { AttRecord, Balance, LeaveRequest, LeaveType, WorkMode } from '../../pages/attendance/util'
import { db, findUser, need } from '../db'
import { publish } from '../rt'
import { route } from '../router'
import { HOUR, badRequest, forbidden, newId, now } from '../util'
import {
  type LeaveGrant,
  DEFAULT_LEAVE_DAYS,
  HALF_LABEL,
  addDays,
  addLeaveEvent,
  businessDays,
  isValidDate,
  isWeekend,
  localDate,
  localMinutes,
} from '../seed/attendance'
import { CAL } from '../seed/calendar'

/** 이 시각(회사 시간대) 이후 출근이면 지각 */
const LATE_AFTER_MIN = 10 * 60
const MODES: WorkMode[] = ['office', 'remote', 'field']

const tz = () => db.workspace.timezone || 'Asia/Seoul'
const today = () => localDate(Date.now(), tz())
const isAdmin = (u: User) => u.role === 'owner' || u.role === 'admin'
const grants = () => db.leaveGrants as LeaveGrant[]
const getType = (id: string): LeaveType | undefined => db.leaveTypes.find((t) => t.id === id)
const getRequest = (id: string) => db.leaveRequests.find((r) => r.id === id)
const activeUsers = () => db.users.filter((u) => u.active && u.role !== 'bot').sort((a, b) => a.name.localeCompare(b.name))

const fmtDays = (d: number) => (Number.isInteger(d) ? `${d}` : d.toFixed(1))
const WD = ['일', '월', '화', '수', '목', '금', '토']
const fmtMD = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))} (${WD[new Date(`${d}T00:00:00Z`).getUTCDay()]})`
const fmtRange = (r: Pick<LeaveRequest, 'startDate' | 'endDate' | 'half'>) =>
  r.startDate === r.endDate ? `${fmtMD(r.startDate)}${r.half ? ` ${HALF_LABEL[r.half]}` : ''}` : `${fmtMD(r.startDate)} ~ ${fmtMD(r.endDate)}`

function monthRange(month: string) {
  const [y, m] = month.split('-').map(Number)
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
  return { start: `${month}-01`, end: addDays(next, -1) }
}
function parseMonth(v: string | undefined) {
  if (v === undefined) return today().slice(0, 7)
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(v)) throw badRequest('월 형식은 YYYY-MM 입니다')
  return v
}
function parseYear(v: unknown) {
  if (v === undefined || v === '') return Number(today().slice(0, 4))
  const y = Number(v)
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw badRequest('연도가 올바르지 않습니다')
  return y
}

// ───────── 권한 ─────────
/** 승인 권한: 관리자 또는 신청자의 상급자 */
const canApprove = (u: User, requesterId: string) => isAdmin(u) || findUser(requesterId)?.managerId === u.id
const isManagerOfAnyone = (userId: string) => db.users.some((u) => u.managerId === userId && u.active)

// ───────── DTO ─────────
function recordDTO(r: AttRecord, todayStr = today()): AttRecord {
  const ongoing = !!r.checkIn && !r.checkOut && r.date === todayStr
  const end = r.checkOut ?? (ongoing ? now() : null)
  const hours = r.checkIn && end ? Math.max(0, (end - r.checkIn) / HOUR) : 0
  return {
    userId: r.userId,
    date: r.date,
    checkIn: r.checkIn,
    checkOut: r.checkOut,
    mode: r.mode,
    note: r.note,
    hours: Math.round(hours * 100) / 100,
    ongoing,
    late: !!r.checkIn && localMinutes(r.checkIn, tz()) > LATE_AFTER_MIN,
    missingCheckout: !!r.checkIn && !r.checkOut && r.date < todayStr,
  }
}

function requestDTO(r: LeaveRequest, viewer: User): LeaveRequest {
  const t = getType(r.typeId)
  const todayStr = today()
  const own = r.userId === viewer.id
  const admin = isAdmin(viewer)
  return {
    ...r,
    typeName: t?.name ?? r.typeId,
    typeColor: t?.color ?? '#64748b',
    deducts: !!t?.deducts,
    canApprove: r.status === 'pending' && canApprove(viewer, r.userId),
    canCancel: (own || admin) && (r.status === 'pending' || (r.status === 'approved' && (r.startDate > todayStr || admin))),
  }
}

// ───────── 계산 ─────────
/** 신청 일수 중 [from, to] 구간에 드는 일수 */
function daysWithin(r: Pick<LeaveRequest, 'startDate' | 'endDate' | 'half'>, from: string, to: string) {
  const s = r.startDate > from ? r.startDate : from
  const e = r.endDate < to ? r.endDate : to
  if (e < s) return 0
  if (r.half) return 0.5
  return businessDays(s, e)
}

const grantedDays = (userId: string, year: number) => grants().find((g) => g.userId === userId && g.year === year)?.days ?? DEFAULT_LEAVE_DAYS

function leaveBalance(userId: string, year: number): Omit<Balance, 'userId'> {
  const from = `${year}-01-01`
  const to = `${year}-12-31`
  const granted = grantedDays(userId, year)
  let used = 0
  let pending = 0
  let otherUsed = 0
  for (const r of db.leaveRequests) {
    if (r.userId !== userId || (r.status !== 'pending' && r.status !== 'approved') || r.startDate > to || r.endDate < from) continue
    const d = daysWithin(r, from, to)
    if (!getType(r.typeId)?.deducts) {
      if (r.status === 'approved') otherUsed += d
      continue
    }
    if (r.status === 'approved') used += d
    else pending += d
  }
  return { year, granted, used, pending, remaining: granted - used, available: granted - used - pending, otherUsed }
}

/** 그 기간에 걸친 승인된 휴가 */
const approvedLeavesBetween = (from: string, to: string, userId?: string) =>
  db.leaveRequests
    .filter((r) => r.status === 'approved' && r.startDate <= to && r.endDate >= from && (!userId || r.userId === userId))
    .sort((a, b) => a.startDate.localeCompare(b.startDate))

function monthlyReport(month: string) {
  const { start, end } = monthRange(month)
  const todayStr = today()
  const leaves = approvedLeavesBetween(start, end)
  const lastDay = end < todayStr ? end : todayStr
  const rows = activeUsers().map((u) => {
    const mine = db.attRecords.filter((r) => r.userId === u.id && r.date >= start && r.date <= end)
    const myLeaves = leaves.filter((l) => l.userId === u.id)
    const amHalf = new Set(myLeaves.filter((l) => l.half === 'am').map((l) => l.startDate))
    let totalHours = 0
    let present = 0
    let late = 0
    let remote = 0
    let field = 0
    let missing = 0
    for (const r of mine) {
      const d = recordDTO(r, todayStr)
      if (!r.checkIn) continue
      present++
      if (!d.ongoing) totalHours += d.hours
      if (d.late && !amHalf.has(r.date)) late++
      if (r.mode === 'remote') remote++
      if (r.mode === 'field') field++
      if (d.missingCheckout) missing++
    }
    return {
      userId: u.id,
      name: u.name,
      handle: u.handle,
      department: u.department,
      presentDays: present,
      totalHours: Math.round(totalHours * 100) / 100,
      avgHours: present ? Math.round((totalHours / present) * 100) / 100 : 0,
      lateCount: late,
      leaveDays: myLeaves.reduce((n, l) => n + daysWithin(l, start, end), 0),
      remoteDays: remote,
      fieldDays: field,
      missingCheckout: missing,
    }
  })
  return { month, workdays: businessDays(start, end), workdaysSoFar: lastDay >= start ? businessDays(start, lastDay) : 0, rows }
}

const findRecord = (userId: string, date: string) => db.attRecords.find((r) => r.userId === userId && r.date === date)
const requireAdmin = (u: User) => {
  if (!isAdmin(u)) throw forbidden('관리자 권한이 필요합니다')
}

export function registerAttendance() {
  // ───────── 출퇴근 ─────────
  route('POST', '/attendance/check-in', (c) => {
    const mode: WorkMode = c.body.mode ?? 'office'
    if (!MODES.includes(mode)) throw badRequest('근무 형태가 올바르지 않습니다')
    const date = today()
    const ts = now()
    let cur = findRecord(c.me.id, date)
    if (cur?.checkIn && !cur.checkOut) throw badRequest('이미 출근 처리되었습니다')
    if (cur) {
      // 퇴근 후 다시 출근 → 퇴근 기록을 지우고 근무 재개 (최초 출근 시각 유지)
      cur.checkIn = cur.checkIn ?? ts
      cur.checkOut = null
      cur.mode = mode
      cur.note = c.body.note ?? cur.note
    } else {
      cur = { userId: c.me.id, date, checkIn: ts, checkOut: null, mode, note: c.body.note ?? null, hours: 0, ongoing: true, late: false, missingCheckout: false }
      db.attRecords.push(cur)
    }
    publish('attendance.changed', { userId: c.me.id, date })
    return recordDTO(cur)
  })

  route('POST', '/attendance/check-out', (c) => {
    const date = today()
    let row = db.attRecords.find((r) => r.userId === c.me.id && r.date === date && !!r.checkIn)
    // 자정을 넘긴 야간 근무: 전날 퇴근 기록이 없으면 그 기록을 마감
    if (!row) row = db.attRecords.find((r) => r.userId === c.me.id && r.date === addDays(date, -1) && !!r.checkIn && !r.checkOut)
    if (!row) throw badRequest('오늘 출근 기록이 없습니다')
    row.checkOut = now()
    if (c.body.note !== undefined) row.note = c.body.note
    publish('attendance.changed', { userId: c.me.id, date: row.date })
    return recordDTO(row)
  })

  route('GET', '/attendance/me', (c) => {
    const userId = c.query.userId ?? c.me.id
    if (userId !== c.me.id && !canApprove(c.me, userId)) throw forbidden()
    const month = parseMonth(c.query.month)
    const { start, end } = monthRange(month)
    const todayStr = today()
    const records = db.attRecords
      .filter((r) => r.userId === userId && r.date >= start && r.date <= end)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((r) => recordDTO(r, todayStr))
    const leaves = approvedLeavesBetween(start, end, userId).map((l) => {
      const t = getType(l.typeId)
      return { id: l.id, typeName: t?.name ?? l.typeName, typeColor: t?.color ?? l.typeColor, startDate: l.startDate, endDate: l.endDate, half: l.half, days: daysWithin(l, start, end) }
    })
    const worked = records.filter((r) => r.checkIn)
    return {
      month,
      userId,
      today: todayStr,
      records,
      leaves,
      totalHours: Math.round(worked.reduce((n, r) => n + r.hours, 0) * 100) / 100,
      presentDays: worked.length,
      lateCount: worked.filter((r) => r.late).length,
      workdays: businessDays(start, end),
    }
  })

  route('GET', '/attendance/today', (c) => {
    const date = today()
    const records = new Map(db.attRecords.filter((r) => r.date === date).map((r) => [r.userId, r]))
    // 자정을 넘겨 근무 중인 사람 (전날 출근, 퇴근 전)
    for (const r of db.attRecords) {
      if (r.date === addDays(date, -1) && r.checkIn && !r.checkOut && !records.has(r.userId) && now() - r.checkIn < 18 * HOUR) records.set(r.userId, r)
    }
    const leaves = approvedLeavesBetween(date, date)
    const users = activeUsers().map((u) => {
      const r = records.get(u.id)
      const l = leaves.find((x) => x.userId === u.id)
      const t = l ? getType(l.typeId) : undefined
      const leave = l ? { requestId: l.id, typeName: t?.name ?? l.typeName, typeColor: t?.color ?? l.typeColor, half: l.half } : null
      let status: WorkMode | 'out' | 'leave' | 'none' = 'none'
      if (r?.checkIn && !r.checkOut) status = r.mode
      else if (r?.checkIn && r.checkOut) status = 'out'
      else if (leave) status = 'leave'
      return { userId: u.id, status, mode: r?.mode ?? null, checkIn: r?.checkIn ?? null, checkOut: r?.checkOut ?? null, leave }
    })
    const mine = records.get(c.me.id)
    return { date, now: now(), weekend: isWeekend(date), me: mine ? recordDTO(mine, date) : null, users }
  })

  // ───────── 휴가 ─────────
  route('GET', '/leave/types', () => [...db.leaveTypes].sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name)))

  route('GET', '/leave/balance', (c) => {
    const userId = c.query.userId ?? c.me.id
    if (userId !== c.me.id && !canApprove(c.me, userId)) throw forbidden()
    return { userId, ...leaveBalance(userId, parseYear(c.query.year)) }
  })

  route('GET', '/leave/preview', (c) => {
    const f = c.query
    if (!isValidDate(f.startDate) || !isValidDate(f.endDate)) throw badRequest('날짜 형식은 YYYY-MM-DD 입니다')
    return { days: f.half ? (isWeekend(f.startDate) ? 0 : 0.5) : businessDays(f.startDate, f.endDate) }
  })

  route('POST', '/leave/requests', (c) => {
    const b = c.body
    if (!isValidDate(b.startDate) || !isValidDate(b.endDate)) throw badRequest('날짜 형식은 YYYY-MM-DD 입니다')
    const startDate: string = b.startDate
    const endDate: string = b.endDate
    const type = getType(b.typeId)
    if (!type) throw badRequest('휴가 종류를 찾을 수 없습니다')
    if (endDate < startDate) throw badRequest('종료일이 시작일보다 빠릅니다')
    const half: 'am' | 'pm' | null = b.half === 'am' || b.half === 'pm' ? b.half : null
    if (half && startDate !== endDate) throw badRequest('반차는 하루만 신청할 수 있습니다')
    if (half && isWeekend(startDate)) throw badRequest('주말에는 반차를 신청할 수 없습니다')
    const days = half ? 0.5 : businessDays(startDate, endDate)
    if (days <= 0) throw badRequest('선택한 기간에 근무일(월~금)이 없습니다')
    if (businessDays(startDate, endDate) > 120) throw badRequest('기간이 너무 깁니다')

    const overlaps = db.leaveRequests
      .filter((o) => o.userId === c.me.id && (o.status === 'pending' || o.status === 'approved') && o.startDate <= endDate && o.endDate >= startDate)
      .filter((o) => !(half && o.half && o.startDate === o.endDate && o.startDate === startDate && o.half !== half))
    if (overlaps.length) throw badRequest(`이미 신청한 휴가와 기간이 겹칩니다 (${fmtRange(overlaps[0])})`)

    if (type.deducts) {
      for (let y = Number(startDate.slice(0, 4)); y <= Number(endDate.slice(0, 4)); y++) {
        const wanted = half ? 0.5 : businessDays(startDate > `${y}-01-01` ? startDate : `${y}-01-01`, endDate < `${y}-12-31` ? endDate : `${y}-12-31`)
        const bal = leaveBalance(c.me.id, y)
        if (wanted > bal.available) throw badRequest(`${y}년 잔여 휴가 일수가 부족합니다 (${type.name} 신청 ${fmtDays(wanted)}일 / 사용 가능 ${fmtDays(Math.max(0, bal.available))}일)`)
      }
    }

    const r: LeaveRequest = {
      id: newId('lr_'),
      userId: c.me.id,
      typeId: type.id,
      typeName: type.name,
      typeColor: type.color,
      deducts: type.deducts,
      startDate,
      endDate,
      half,
      days,
      reason: (typeof b.reason === 'string' && b.reason.trim()) || null,
      status: 'pending',
      approverId: null,
      decidedAt: null,
      decisionNote: null,
      eventId: null,
      createdAt: now(),
      canApprove: false,
      canCancel: true,
    }
    db.leaveRequests.push(r)
    publish('leave.changed', { requestId: r.id, status: 'pending' })
    return requestDTO(r, c.me)
  })

  route('GET', '/leave/requests', (c) => {
    const f = c.query
    const scope = f.scope ?? 'mine'
    if (!['mine', 'approvals', 'all'].includes(scope)) throw badRequest('조회 범위가 올바르지 않습니다')
    const admin = isAdmin(c.me)
    const managed = (r: LeaveRequest) => findUser(r.userId)?.managerId === c.me.id
    let rows = db.leaveRequests.filter((r) => !!findUser(r.userId))
    if (scope === 'mine') rows = rows.filter((r) => r.userId === c.me.id)
    else if (scope === 'approvals') rows = rows.filter((r) => r.status === 'pending' && (admin || managed(r)))
    else if (!admin) rows = rows.filter((r) => managed(r) || r.userId === c.me.id)
    if (f.status && scope !== 'approvals') rows = rows.filter((r) => r.status === f.status)
    if (f.userId && scope !== 'mine') rows = rows.filter((r) => r.userId === f.userId)
    if (f.year) {
      const y = parseYear(f.year)
      rows = rows.filter((r) => r.startDate <= `${y}-12-31` && r.endDate >= `${y}-01-01`)
    }
    rows.sort((a, b) => (scope === 'approvals' ? a.startDate.localeCompare(b.startDate) || a.createdAt - b.createdAt : b.startDate.localeCompare(a.startDate) || b.createdAt - a.createdAt))
    return rows.slice(0, 500).map((r) => requestDTO(r, c.me))
  })

  route('GET', '/leave/approver', (c) => ({ canApprove: isAdmin(c.me) || isManagerOfAnyone(c.me.id) }))

  const decide = (decision: 'approved' | 'rejected') => (c: { params: Record<string, string>; body: any; me: User }) => {
    const r = need(getRequest(c.params.id), '휴가 신청을 찾을 수 없습니다')
    if (!canApprove(c.me, r.userId)) throw forbidden('승인 권한이 없습니다')
    if (r.status !== 'pending') throw badRequest('이미 처리된 신청입니다')
    const type = getType(r.typeId)
    const note = (typeof c.body.note === 'string' && c.body.note.trim()) || null
    if (decision === 'approved') {
      if (type?.deducts) {
        // 대기 중인 이 신청 자신은 pending 에 포함되어 있으므로 사용분만 비교
        const sy = Number(r.startDate.slice(0, 4))
        const bal = leaveBalance(r.userId, sy)
        if (daysWithin(r, `${sy}-01-01`, `${sy}-12-31`) > bal.remaining) throw badRequest(`잔여 휴가 일수가 부족합니다 (잔여 ${fmtDays(bal.remaining)}일)`)
      }
      r.eventId = addLeaveEvent(db, { ...r, typeName: type?.name ?? '휴가' }, newId('ev_'))
      publish('calendar.changed', { calendarId: CAL.leave, eventId: r.eventId })
      publish('attendance.changed', { userId: r.userId })
    }
    r.status = decision
    r.approverId = c.me.id
    r.decidedAt = now()
    r.decisionNote = note
    publish('leave.changed', { requestId: r.id, status: decision })
    return requestDTO(r, c.me)
  }
  route('POST', '/leave/requests/:id/approve', decide('approved'))
  route('POST', '/leave/requests/:id/reject', decide('rejected'))

  route('POST', '/leave/requests/:id/cancel', (c) => {
    const r = need(getRequest(c.params.id), '휴가 신청을 찾을 수 없습니다')
    const admin = isAdmin(c.me)
    if (r.userId !== c.me.id && !admin) throw forbidden()
    if (r.status === 'approved' && !(r.startDate > today() || admin)) throw badRequest('이미 시작된 휴가는 관리자만 취소할 수 있습니다')
    if (r.status !== 'pending' && r.status !== 'approved') throw badRequest('취소할 수 없는 상태입니다')
    const wasApproved = r.status === 'approved'
    r.status = 'cancelled'
    r.decidedAt = now()
    if (r.eventId) {
      // 휴가 캘린더의 일정도 지운다
      const eventId = r.eventId
      db.events = db.events.filter((e) => e.id !== eventId)
      publish('calendar.changed', { calendarId: CAL.leave, eventId })
    }
    if (wasApproved) publish('attendance.changed', { userId: r.userId })
    publish('leave.changed', { requestId: r.id, status: 'cancelled' })
    return requestDTO(r, c.me)
  })

  // ───────── 관리자 (데모 계정은 구성원이라 화면에 탭이 없다. 권한 확인까지 서버와 같게 둔다) ─────────
  route('GET', '/attendance/report', (c) => {
    requireAdmin(c.me)
    return monthlyReport(parseMonth(c.query.month))
  })

  route('GET', '/leave/grants', (c) => {
    requireAdmin(c.me)
    const year = parseYear(c.query.year)
    return {
      year,
      defaultDays: DEFAULT_LEAVE_DAYS,
      rows: activeUsers().map((u) => {
        const g = grants().find((x) => x.userId === u.id && x.year === year)
        const bal = leaveBalance(u.id, year)
        return { userId: u.id, name: u.name, department: u.department, days: bal.granted, explicit: !!g, note: g?.note ?? null, used: bal.used, pending: bal.pending, remaining: bal.remaining }
      }),
    }
  })

  route('PUT', '/leave/grants', (c) => {
    requireAdmin(c.me)
    const b = c.body
    const year = parseYear(b.year)
    if (typeof b.days !== 'number' || b.days < 0 || b.days > 366 || !Number.isInteger(b.days * 2)) throw badRequest('0.5일 단위로 입력하세요')
    need(findUser(b.userId), '사용자를 찾을 수 없습니다')
    const g = grants().find((x) => x.userId === b.userId && x.year === year)
    if (g) {
      g.days = b.days
      g.note = b.note ?? null
    } else grants().push({ userId: b.userId, year, days: b.days, note: b.note ?? null })
    publish('leave.changed', { grant: true })
    return { userId: b.userId, ...leaveBalance(b.userId, year) }
  })
}
