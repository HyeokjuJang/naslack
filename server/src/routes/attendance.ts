import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { q, insert, update } from '../db'
import { AuthUser, isAdmin, requireAdmin, requireUser } from '../lib/auth'
import { badRequest, forbidden, newId, notFound, now } from '../lib/util'
import { broadcast, sendToUsers } from '../lib/realtime'
import { botDm, notifyUser } from '../services/chat'
import { queueIndex, removeFromIndex } from '../services/indexer'
import {
  addDays,
  approversFor,
  businessDays,
  canApprove,
  createLeaveEvent,
  daysWithin,
  DEFAULT_LEAVE_DAYS,
  fmtDays,
  fmtRange,
  getLeaveRequest,
  getLeaveType,
  isManagerOfAnyone,
  isValidDate,
  isWeekend,
  LATE_AFTER_MIN,
  leaveBalance,
  LeaveRequestRow,
  leaveTypes,
  localMinutes,
  monthRange,
  today,
} from '../services/attendance'

interface AttendanceRow {
  user_id: string
  date: string
  check_in: number | null
  check_out: number | null
  mode: 'office' | 'remote' | 'field'
  note: string | null
}

const monthStr = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, '월 형식은 YYYY-MM 입니다')
const dateStr = z.string().refine(isValidDate, '날짜 형식은 YYYY-MM-DD 입니다')
const currentMonth = () => today().slice(0, 7)
const userName = (id: string | null | undefined) => (id ? (q.get<{ name: string }>('SELECT name FROM users WHERE id=?', [id])?.name ?? '') : '')

function recordDTO(r: AttendanceRow, todayStr = today()) {
  const ongoing = !!r.check_in && !r.check_out && r.date === todayStr
  const end = r.check_out ?? (ongoing ? now() : null)
  const hours = r.check_in && end ? Math.max(0, (end - r.check_in) / 3600_000) : 0
  return {
    userId: r.user_id,
    date: r.date,
    checkIn: r.check_in,
    checkOut: r.check_out,
    mode: r.mode,
    note: r.note,
    hours: Math.round(hours * 100) / 100,
    ongoing,
    late: !!r.check_in && localMinutes(r.check_in) > LATE_AFTER_MIN,
    missingCheckout: !!r.check_in && !r.check_out && r.date < todayStr,
  }
}

function requestDTO(r: LeaveRequestRow, viewer: AuthUser) {
  const t = getLeaveType(r.type_id)
  const todayStr = today()
  const own = r.user_id === viewer.id
  const admin = isAdmin(viewer)
  return {
    id: r.id,
    userId: r.user_id,
    typeId: r.type_id,
    typeName: t?.name ?? r.type_id,
    typeColor: t?.color ?? '#64748b',
    deducts: !!t?.deducts,
    startDate: r.start_date,
    endDate: r.end_date,
    half: r.half,
    days: r.days,
    reason: r.reason,
    status: r.status,
    approverId: r.approver_id,
    decidedAt: r.decided_at,
    decisionNote: r.decision_note,
    eventId: r.event_id,
    createdAt: r.created_at,
    canApprove: r.status === 'pending' && canApprove(viewer, r.user_id),
    canCancel: (own || admin) && (r.status === 'pending' || (r.status === 'approved' && (r.start_date > todayStr || admin))),
  }
}

/** 해당 기간 승인된 휴가 (사용자별) */
function approvedLeavesBetween(from: string, to: string, userId?: string) {
  return q.all<LeaveRequestRow & { type_name: string; type_color: string; deducts: number }>(
    `SELECT r.*, t.name AS type_name, t.color AS type_color, t.deducts FROM leave_requests r JOIN leave_types t ON t.id=r.type_id
      WHERE r.status='approved' AND r.start_date<=? AND r.end_date>=? ${userId ? 'AND r.user_id=?' : ''} ORDER BY r.start_date`,
    userId ? [to, from, userId] : [to, from],
  )
}

function activeUsers() {
  return q.all<{ id: string; name: string; handle: string; department: string | null; title: string | null; manager_id: string | null }>(
    "SELECT id, name, handle, department, title, manager_id FROM users WHERE active=1 AND role<>'bot' ORDER BY name",
  )
}

function monthlyReport(month: string) {
  const { start, end } = monthRange(month)
  const todayStr = today()
  const records = q.all<AttendanceRow>('SELECT * FROM attendance WHERE date>=? AND date<=?', [start, end])
  const leaves = approvedLeavesBetween(start, end)
  const lastDay = end < todayStr ? end : todayStr
  const rows = activeUsers().map((u) => {
    const mine = records.filter((r) => r.user_id === u.id)
    const myLeaves = leaves.filter((l) => l.user_id === u.id)
    const amHalf = new Set(myLeaves.filter((l) => l.half === 'am').map((l) => l.start_date))
    let totalHours = 0
    let present = 0
    let late = 0
    let remote = 0
    let field = 0
    let missing = 0
    for (const r of mine) {
      const d = recordDTO(r, todayStr)
      if (!r.check_in) continue
      present++
      if (!d.ongoing) totalHours += d.hours
      if (d.late && !amHalf.has(r.date)) late++
      if (r.mode === 'remote') remote++
      if (r.mode === 'field') field++
      if (d.missingCheckout) missing++
    }
    const leaveDays = myLeaves.reduce((n, l) => n + daysWithin(l, start, end), 0)
    return {
      userId: u.id,
      name: u.name,
      handle: u.handle,
      department: u.department,
      presentDays: present,
      totalHours: Math.round(totalHours * 100) / 100,
      avgHours: present ? Math.round((totalHours / present) * 100) / 100 : 0,
      lateCount: late,
      leaveDays,
      remoteDays: remote,
      fieldDays: field,
      missingCheckout: missing,
    }
  })
  return { month, workdays: businessDays(start, end), workdaysSoFar: lastDay >= start ? businessDays(start, lastDay) : 0, rows }
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export default async function attendanceRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser)

  // ───────── 출퇴근 ─────────
  app.post('/attendance/check-in', async (req) => {
    const b = z.object({ mode: z.enum(['office', 'remote', 'field']).default('office'), note: z.string().max(500).nullable().optional() }).parse(req.body ?? {})
    const date = today()
    const ts = now()
    const cur = q.get<AttendanceRow>('SELECT * FROM attendance WHERE user_id=? AND date=?', [req.user.id, date])
    if (cur?.check_in && !cur.check_out) throw badRequest('이미 출근 처리되었습니다')
    if (cur) {
      // 퇴근 후 다시 출근 → 퇴근 기록을 지우고 근무 재개 (최초 출근 시각 유지)
      update('attendance', { user_id: req.user.id, date }, { check_in: cur.check_in ?? ts, check_out: null, mode: b.mode, note: b.note ?? cur.note })
    } else {
      insert('attendance', { user_id: req.user.id, date, check_in: ts, check_out: null, mode: b.mode, note: b.note ?? null })
    }
    const row = q.get<AttendanceRow>('SELECT * FROM attendance WHERE user_id=? AND date=?', [req.user.id, date])!
    broadcast('attendance.changed', { userId: req.user.id, date })
    return recordDTO(row)
  })

  app.post('/attendance/check-out', async (req) => {
    const b = z.object({ note: z.string().max(500).nullable().optional() }).parse(req.body ?? {})
    const date = today()
    let row = q.get<AttendanceRow>('SELECT * FROM attendance WHERE user_id=? AND date=? AND check_in IS NOT NULL', [req.user.id, date])
    // 자정을 넘긴 야간 근무: 전날 퇴근 기록이 없으면 그 기록을 마감
    if (!row) row = q.get<AttendanceRow>('SELECT * FROM attendance WHERE user_id=? AND date=? AND check_in IS NOT NULL AND check_out IS NULL', [req.user.id, addDays(date, -1)])
    if (!row) throw badRequest('오늘 출근 기록이 없습니다')
    update('attendance', { user_id: req.user.id, date: row.date }, { check_out: now(), note: b.note === undefined ? undefined : b.note })
    const nr = q.get<AttendanceRow>('SELECT * FROM attendance WHERE user_id=? AND date=?', [req.user.id, row.date])!
    broadcast('attendance.changed', { userId: req.user.id, date: row.date })
    return recordDTO(nr)
  })

  app.get('/attendance/me', async (req) => {
    const f = z.object({ month: monthStr.optional(), userId: z.string().optional() }).parse(req.query)
    const userId = f.userId ?? req.user.id
    if (userId !== req.user.id && !canApprove(req.user, userId)) throw forbidden()
    const month = f.month ?? currentMonth()
    const { start, end } = monthRange(month)
    const todayStr = today()
    const records = q
      .all<AttendanceRow>('SELECT * FROM attendance WHERE user_id=? AND date>=? AND date<=? ORDER BY date', [userId, start, end])
      .map((r) => recordDTO(r, todayStr))
    const leaves = approvedLeavesBetween(start, end, userId).map((l) => ({
      id: l.id,
      typeName: l.type_name,
      typeColor: l.type_color,
      startDate: l.start_date,
      endDate: l.end_date,
      half: l.half,
      days: daysWithin(l, start, end),
    }))
    const worked = records.filter((r) => r.checkIn)
    const totalHours = worked.reduce((n, r) => n + r.hours, 0)
    return {
      month,
      userId,
      today: todayStr,
      records,
      leaves,
      totalHours: Math.round(totalHours * 100) / 100,
      presentDays: worked.length,
      lateCount: worked.filter((r) => r.late).length,
      workdays: businessDays(start, end),
    }
  })

  app.get('/attendance/today', async (req) => {
    const date = today()
    const records = new Map(q.all<AttendanceRow>('SELECT * FROM attendance WHERE date=?', [date]).map((r) => [r.user_id, r]))
    // 자정을 넘겨 근무 중인 사람 (전날 출근, 퇴근 전)
    for (const r of q.all<AttendanceRow>('SELECT * FROM attendance WHERE date=? AND check_in IS NOT NULL AND check_out IS NULL', [addDays(date, -1)])) {
      if (!records.has(r.user_id) && Date.now() - r.check_in! < 18 * 3600_000) records.set(r.user_id, r)
    }
    const leaves = approvedLeavesBetween(date, date)
    const users = activeUsers().map((u) => {
      const r = records.get(u.id)
      const l = leaves.find((x) => x.user_id === u.id)
      const leave = l ? { requestId: l.id, typeName: l.type_name, typeColor: l.type_color, half: l.half } : null
      let status: 'office' | 'remote' | 'field' | 'out' | 'leave' | 'none' = 'none'
      if (r?.check_in && !r.check_out) status = r.mode
      else if (r?.check_in && r.check_out) status = 'out'
      else if (leave) status = 'leave'
      return { userId: u.id, status, mode: r?.mode ?? null, checkIn: r?.check_in ?? null, checkOut: r?.check_out ?? null, leave }
    })
    const mine = records.get(req.user.id)
    return { date, now: now(), weekend: isWeekend(date), me: mine ? recordDTO(mine, date) : null, users }
  })

  // ───────── 휴가 ─────────
  app.get('/leave/types', async () =>
    leaveTypes().map((t) => ({ id: t.id, name: t.name, deducts: !!t.deducts, paid: !!t.paid, color: t.color, sort: t.sort })),
  )

  app.get('/leave/balance', async (req) => {
    const f = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional(), userId: z.string().optional() }).parse(req.query)
    const userId = f.userId ?? req.user.id
    if (userId !== req.user.id && !canApprove(req.user, userId)) throw forbidden()
    return { userId, ...leaveBalance(userId, f.year ?? Number(today().slice(0, 4))) }
  })

  app.get('/leave/preview', async (req) => {
    const f = z.object({ startDate: dateStr, endDate: dateStr, half: z.enum(['am', 'pm']).optional() }).parse(req.query)
    return { days: f.half ? (isWeekend(f.startDate) ? 0 : 0.5) : businessDays(f.startDate, f.endDate) }
  })

  app.post('/leave/requests', async (req) => {
    const b = z
      .object({
        typeId: z.string(),
        startDate: dateStr,
        endDate: dateStr,
        half: z.enum(['am', 'pm']).nullable().optional(),
        reason: z.string().max(2000).nullable().optional(),
      })
      .parse(req.body)
    const type = getLeaveType(b.typeId)
    if (!type) throw badRequest('휴가 종류를 찾을 수 없습니다')
    if (b.endDate < b.startDate) throw badRequest('종료일이 시작일보다 빠릅니다')
    const half = b.half ?? null
    if (half && b.startDate !== b.endDate) throw badRequest('반차는 하루만 신청할 수 있습니다')
    if (half && isWeekend(b.startDate)) throw badRequest('주말에는 반차를 신청할 수 없습니다')
    const days = half ? 0.5 : businessDays(b.startDate, b.endDate)
    if (days <= 0) throw badRequest('선택한 기간에 근무일(월~금)이 없습니다')
    if (businessDays(b.startDate, b.endDate) > 120) throw badRequest('기간이 너무 깁니다')

    const overlaps = q
      .all<LeaveRequestRow>(
        "SELECT * FROM leave_requests WHERE user_id=? AND status IN ('pending','approved') AND start_date<=? AND end_date>=?",
        [req.user.id, b.endDate, b.startDate],
      )
      .filter((o) => !(half && o.half && o.start_date === o.end_date && o.start_date === b.startDate && o.half !== half))
    if (overlaps.length) throw badRequest(`이미 신청한 휴가와 기간이 겹칩니다 (${fmtRange(overlaps[0])})`)

    if (type.deducts) {
      const sy = Number(b.startDate.slice(0, 4))
      const ey = Number(b.endDate.slice(0, 4))
      for (let y = sy; y <= ey; y++) {
        const need = half ? 0.5 : businessDays(b.startDate > `${y}-01-01` ? b.startDate : `${y}-01-01`, b.endDate < `${y}-12-31` ? b.endDate : `${y}-12-31`)
        const bal = leaveBalance(req.user.id, y)
        if (need > bal.available)
          throw badRequest(`${y}년 잔여 휴가 일수가 부족합니다 (${type.name} 신청 ${fmtDays(need)}일 / 사용 가능 ${fmtDays(Math.max(0, bal.available))}일)`)
      }
    }

    const id = newId('lr_')
    insert('leave_requests', {
      id,
      user_id: req.user.id,
      type_id: type.id,
      start_date: b.startDate,
      end_date: b.endDate,
      half,
      days,
      reason: b.reason?.trim() || null,
      status: 'pending',
      created_at: now(),
    })
    const r = getLeaveRequest(id)!
    const approvers = approversFor(req.user.id).filter((u) => u !== req.user.id)
    for (const uid of approvers) {
      notifyUser(uid, {
        kind: 'leave',
        title: `${req.user.name}님의 휴가 신청`,
        body: `${type.name} · ${fmtRange(r)} (${fmtDays(days)}일)${r.reason ? ` · ${r.reason.slice(0, 80)}` : ''}`,
        link: '/attendance?tab=approvals',
      })
    }
    sendToUsers([req.user.id, ...approvers], 'leave.changed', { requestId: id, status: 'pending' })
    return requestDTO(r, req.user)
  })

  app.get('/leave/requests', async (req) => {
    const f = z
      .object({
        scope: z.enum(['mine', 'approvals', 'all']).default('mine'),
        status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
        year: z.coerce.number().int().optional(),
        userId: z.string().optional(),
      })
      .parse(req.query)
    const where: string[] = []
    const params: unknown[] = []
    if (f.scope === 'mine') (where.push('r.user_id=?'), params.push(req.user.id))
    else if (f.scope === 'approvals') {
      where.push("r.status='pending'")
      if (!isAdmin(req.user)) (where.push('u.manager_id=?'), params.push(req.user.id))
    } else if (!isAdmin(req.user)) (where.push('(u.manager_id=? OR r.user_id=?)'), params.push(req.user.id, req.user.id))
    if (f.status && f.scope !== 'approvals') (where.push('r.status=?'), params.push(f.status))
    if (f.userId && f.scope !== 'mine') (where.push('r.user_id=?'), params.push(f.userId))
    if (f.year) (where.push('r.start_date<=? AND r.end_date>=?'), params.push(`${f.year}-12-31`, `${f.year}-01-01`))
    const rows = q.all<LeaveRequestRow>(
      `SELECT r.* FROM leave_requests r JOIN users u ON u.id=r.user_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY ${f.scope === 'approvals' ? 'r.start_date, r.created_at' : 'r.start_date DESC, r.created_at DESC'} LIMIT 500`,
      params,
    )
    return rows.map((r) => requestDTO(r, req.user))
  })

  app.get('/leave/approver', async (req) => ({ canApprove: isAdmin(req.user) || isManagerOfAnyone(req.user.id) }))

  const decide = (decision: 'approved' | 'rejected') => async (req: any) => {
    const { id } = req.params as { id: string }
    const b = z.object({ note: z.string().max(1000).nullable().optional() }).parse(req.body ?? {})
    const r = getLeaveRequest(id)
    if (!r) throw notFound('휴가 신청을 찾을 수 없습니다')
    if (!canApprove(req.user, r.user_id)) throw forbidden('승인 권한이 없습니다')
    if (r.status !== 'pending') throw badRequest('이미 처리된 신청입니다')
    const type = getLeaveType(r.type_id)
    const typeName = type?.name ?? '휴가'
    const requester = userName(r.user_id)
    const note = b.note?.trim() || null
    if (decision === 'approved') {
      if (type?.deducts) {
        // 대기 중인 이 신청 자신은 pending 에 포함되어 있으므로 사용분만 비교
        const sy = Number(r.start_date.slice(0, 4))
        const bal = leaveBalance(r.user_id, sy)
        const need = daysWithin(r, `${sy}-01-01`, `${sy}-12-31`)
        if (need > bal.remaining) throw badRequest(`잔여 휴가 일수가 부족합니다 (잔여 ${fmtDays(bal.remaining)}일)`)
      }
      const eventId = q.tx(() => {
        const ev = createLeaveEvent(r, requester, typeName)
        update('leave_requests', { id }, { status: 'approved', approver_id: req.user.id, decided_at: now(), decision_note: note, event_id: ev })
        return ev
      })
      queueIndex('event', eventId, 500)
      botDm(
        r.user_id,
        `✅ 휴가가 승인되었습니다\n${typeName} · ${fmtRange(r)} (${fmtDays(r.days)}일)\n승인자: ${req.user.name}${note ? `\n메모: ${note}` : ''}`,
        { link: '/attendance?tab=leave' },
      )
      broadcast('calendar.changed', { calendarId: 'cal_leave', eventId })
      broadcast('attendance.changed', { userId: r.user_id })
    } else {
      update('leave_requests', { id }, { status: 'rejected', approver_id: req.user.id, decided_at: now(), decision_note: note })
      botDm(
        r.user_id,
        `❌ 휴가 신청이 반려되었습니다\n${typeName} · ${fmtRange(r)} (${fmtDays(r.days)}일)\n처리자: ${req.user.name}${note ? `\n사유: ${note}` : ''}`,
        { link: '/attendance?tab=leave' },
      )
    }
    sendToUsers([r.user_id, ...approversFor(r.user_id)], 'leave.changed', { requestId: id, status: decision })
    return requestDTO(getLeaveRequest(id)!, req.user)
  }
  app.post('/leave/requests/:id/approve', decide('approved'))
  app.post('/leave/requests/:id/reject', decide('rejected'))

  app.post('/leave/requests/:id/cancel', async (req) => {
    const { id } = req.params as { id: string }
    const r = getLeaveRequest(id)
    if (!r) throw notFound('휴가 신청을 찾을 수 없습니다')
    const admin = isAdmin(req.user)
    if (r.user_id !== req.user.id && !admin) throw forbidden()
    if (r.status === 'approved' && !(r.start_date > today() || admin)) throw badRequest('이미 시작된 휴가는 관리자만 취소할 수 있습니다')
    if (r.status !== 'pending' && r.status !== 'approved') throw badRequest('취소할 수 없는 상태입니다')
    const wasApproved = r.status === 'approved'
    q.tx(() => {
      update('leave_requests', { id }, { status: 'cancelled', decided_at: now() })
      if (r.event_id) q.run('UPDATE events SET deleted=1, updated_at=? WHERE id=?', [now(), r.event_id])
    })
    if (r.event_id) {
      removeFromIndex('event', r.event_id)
      broadcast('calendar.changed', { calendarId: 'cal_leave', eventId: r.event_id })
    }
    const typeName = getLeaveType(r.type_id)?.name ?? '휴가'
    if (r.user_id !== req.user.id) botDm(r.user_id, `휴가가 취소되었습니다\n${typeName} · ${fmtRange(r)}\n처리자: ${req.user.name}`)
    if (wasApproved && r.approver_id && r.approver_id !== req.user.id) {
      notifyUser(r.approver_id, {
        kind: 'leave',
        title: `${userName(r.user_id)}님의 휴가가 취소되었습니다`,
        body: `${typeName} · ${fmtRange(r)}`,
        link: '/attendance?tab=approvals',
      })
    }
    if (wasApproved) broadcast('attendance.changed', { userId: r.user_id })
    sendToUsers([r.user_id, ...approversFor(r.user_id)], 'leave.changed', { requestId: id, status: 'cancelled' })
    return requestDTO(getLeaveRequest(id)!, req.user)
  })

  // ───────── 관리자 ─────────
  app.get('/attendance/report', { preHandler: requireAdmin }, async (req) => {
    const f = z.object({ month: monthStr.optional() }).parse(req.query)
    return monthlyReport(f.month ?? currentMonth())
  })

  app.get('/attendance/report.csv', { preHandler: requireAdmin }, async (req, reply) => {
    const f = z.object({ month: monthStr.optional() }).parse(req.query)
    const month = f.month ?? currentMonth()
    const rep = monthlyReport(month)
    const header = ['이름', '아이디', '부서', '출근일수', '총 근무시간', '평균 근무시간', '지각', '휴가일수', '재택', '외근', '퇴근 누락']
    const lines = [header, ...rep.rows.map((r) => [r.name, r.handle, r.department ?? '', r.presentDays, r.totalHours.toFixed(2), r.avgHours.toFixed(2), r.lateCount, r.leaveDays, r.remoteDays, r.fieldDays, r.missingCheckout])]
    const csv = '﻿' + lines.map((l) => l.map(csvCell).join(',')).join('\r\n') + '\r\n'
    const filename = `근태_${month}.csv`
    reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="attendance_${month}.csv"; filename*=UTF-8''${encodeURIComponent(filename)}`)
    return csv
  })

  app.get('/leave/grants', { preHandler: requireAdmin }, async (req) => {
    const f = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() }).parse(req.query)
    const year = f.year ?? Number(today().slice(0, 4))
    const grants = new Map(
      q.all<{ user_id: string; days: number; note: string | null }>('SELECT user_id, days, note FROM leave_grants WHERE year=?', [year]).map((g) => [g.user_id, g]),
    )
    return {
      year,
      defaultDays: DEFAULT_LEAVE_DAYS,
      rows: activeUsers().map((u) => {
        const g = grants.get(u.id)
        const bal = leaveBalance(u.id, year)
        return {
          userId: u.id,
          name: u.name,
          department: u.department,
          days: bal.granted,
          explicit: !!g,
          note: g?.note ?? null,
          used: bal.used,
          pending: bal.pending,
          remaining: bal.remaining,
        }
      }),
    }
  })

  app.put('/leave/grants', { preHandler: requireAdmin }, async (req) => {
    const b = z
      .object({
        userId: z.string(),
        year: z.number().int().min(2000).max(2100),
        days: z.number().min(0).max(366).refine((d) => Number.isInteger(d * 2), '0.5일 단위로 입력하세요'),
        note: z.string().max(500).nullable().optional(),
      })
      .parse(req.body)
    if (!q.get("SELECT 1 FROM users WHERE id=? AND role<>'bot'", [b.userId])) throw notFound('사용자를 찾을 수 없습니다')
    q.run(
      'INSERT INTO leave_grants(user_id,year,days,note) VALUES(?,?,?,?) ON CONFLICT(user_id,year) DO UPDATE SET days=excluded.days, note=excluded.note',
      [b.userId, b.year, b.days, b.note ?? null],
    )
    sendToUsers([b.userId], 'leave.changed', { grant: true })
    return { userId: b.userId, ...leaveBalance(b.userId, b.year) }
  })
}
