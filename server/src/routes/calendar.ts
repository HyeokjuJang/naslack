import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { q, insert, update } from '../db'
import { AuthUser, isAdmin, requireUser, SESSION_COOKIE } from '../lib/auth'
import { badRequest, forbidden, HttpError, newId, notFound, now, pickColor, randomToken, sha256 } from '../lib/util'
import { broadcast, sendToUsers } from '../lib/realtime'
import { enqueue, registerJob } from '../lib/jobs'
import { notifyUser } from '../services/chat'
import { queueIndex, removeFromIndex } from '../services/indexer'
import { createMeeting } from '../services/meetings'
import { settings } from '../services/settings'
import {
  CalendarRow,
  DIRTY,
  EventRow,
  IcsItem,
  addDays,
  allDayRange,
  baseUrl,
  buildIcs,
  calTz,
  connectGoogle,
  deleteRemoteGoogleEvent,
  describeRule,
  disconnectGoogle,
  expandOccurrences,
  formatRecurrence,
  getCalendar,
  getEventRow,
  getGoogleToken,
  googleAuthUrl,
  googleConfigured,
  isDateStr,
  localDate,
  midnight,
  normalizeIcsUrl,
  normalizeRule,
  occurrenceEnd,
  parseRecurrence,
  purgeCalendar,
  pushGoogleEvent,
  syncCalendar,
} from '../services/calendarSync'

/*
 * 캘린더 / 일정 API (/api 기준)
 *  - 일정 id: 반복 일정의 각 발생은 `${eventId}:${startMs}` 형태의 id 를 갖는다
 *  - 종일 일정: start/end 는 'YYYY-MM-DD' (end 는 배타적), 시간 일정은 ISO 문자열 + startAt/endAt(ms)
 */

type Access = 'full' | 'busy' | 'none'
type Attendee = { userId: string; status: string }

const READONLY_KINDS = new Set(['ics', 'leave'])
const DAY = 86400_000

// ───────── 권한 ─────────
/** 일정 추가/수정 가능 여부 */
function canWriteCalendar(user: AuthUser, cal: CalendarRow) {
  if (READONLY_KINDS.has(cal.kind)) return false
  if (cal.owner_id) return cal.owner_id === user.id
  return isAdmin(user) // 회사 일정
}
/** 캘린더 자체(이름/색/공개범위) 관리 가능 여부 */
function canManageCalendar(user: AuthUser, cal: CalendarRow) {
  if (cal.owner_id) return cal.owner_id === user.id
  return isAdmin(user)
}
function assertWritable(user: AuthUser, cal: CalendarRow) {
  if (canWriteCalendar(user, cal)) return
  if (cal.kind === 'ics') throw forbidden('구독한 외부 캘린더의 일정은 수정할 수 없습니다')
  if (cal.kind === 'leave') throw forbidden('휴가/부재 일정은 근태 메뉴에서 관리합니다')
  if (!cal.owner_id) throw forbidden('회사 일정은 관리자만 수정할 수 있습니다')
  throw forbidden('이 캘린더의 일정을 수정할 권한이 없습니다')
}

function accessFor(user: AuthUser, e: EventRow, cal: CalendarRow, attendees: Attendee[]): Access {
  if (cal.owner_id === user.id || e.owner_id === user.id) return 'full'
  if (!cal.owner_id) return 'full' // 회사 공용 캘린더
  if (attendees.some((a) => a.userId === user.id)) return 'full'
  const vis = e.visibility ?? cal.visibility
  if (vis === 'public') return 'full'
  if (vis === 'busy') return 'busy'
  return 'none'
}

function defaultCalendar(userId: string): CalendarRow {
  let c = q.get<CalendarRow>("SELECT * FROM calendars WHERE owner_id=? AND kind='personal' ORDER BY created_at LIMIT 1", [userId])
  if (!c) {
    const id = newId('cal_')
    insert('calendars', { id, owner_id: userId, name: '내 캘린더', color: pickColor(userId + 'cal'), kind: 'personal', visibility: 'public', created_at: now() })
    c = getCalendar(id)!
  }
  return c
}

// ───────── DTO ─────────
function calendarDTO(c: CalendarRow, user: AuthUser, defaultId: string) {
  const mine = c.owner_id === user.id
  return {
    id: c.id,
    name: c.name,
    color: c.color,
    kind: c.kind,
    visibility: c.visibility,
    ownerId: c.owner_id,
    mine,
    company: !c.owner_id,
    writable: canWriteCalendar(user, c),
    manageable: canManageCalendar(user, c),
    isDefault: c.id === defaultId,
    icsUrl: mine ? c.ics_url : null,
    googleCalendarId: mine ? c.google_calendar_id : null,
    lastSyncedAt: c.last_synced_at,
    lastError: mine || isAdmin(user) ? c.last_error : null,
    createdAt: c.created_at,
  }
}

function attendeesOf(ids: string[]) {
  const map = new Map<string, Attendee[]>()
  if (!ids.length) return map
  const rows = q.all<{ event_id: string; user_id: string; status: string }>(
    'SELECT event_id, user_id, status FROM event_attendees WHERE event_id IN (SELECT value FROM json_each(?))',
    [JSON.stringify(ids)],
  )
  for (const r of rows) {
    if (!map.has(r.event_id)) map.set(r.event_id, [])
    map.get(r.event_id)!.push({ userId: r.user_id, status: r.status })
  }
  return map
}

function eventDTO(e: EventRow, cal: CalendarRow, user: AuthUser, o: { occStart?: number | null; access: Access; attendees: Attendee[]; overlayUserId?: string | null }) {
  const tz = calTz()
  const recurring = !!e.rrule
  const start = recurring && o.occStart != null ? o.occStart : e.start_at
  const end = recurring && o.occStart != null ? occurrenceEnd(e, o.occStart, tz) : e.end_at
  const allDay = !!e.all_day
  const range = allDay ? allDayRange(start, end, tz) : null
  const common = {
    id: recurring ? `${e.id}:${start}` : e.id,
    eventId: e.id,
    calendarId: cal.id,
    calendarKind: cal.kind,
    color: cal.color,
    startAt: start,
    endAt: end,
    allDay,
    start: range ? range.startDate : new Date(start).toISOString(),
    end: range ? range.endDate : new Date(Math.max(start, end)).toISOString(),
    recurring,
    occurrenceStart: recurring ? start : null,
    ownerId: e.owner_id,
    overlayUserId: o.overlayUserId ?? null,
    source: e.source,
  }
  if (o.access === 'busy') {
    return {
      ...common,
      calendarName: '비공개',
      title: '바쁨',
      busy: true,
      description: null,
      location: null,
      rrule: null,
      recurrenceText: null,
      seriesStartAt: null,
      seriesEndAt: null,
      seriesStart: null,
      seriesEnd: null,
      visibility: null,
      effectiveVisibility: 'busy',
      meetingId: null,
      meetingUrl: null,
      attendees: [] as Attendee[],
      myStatus: null,
      canEdit: false,
      canRespond: false,
      invited: false,
      createdAt: null,
      updatedAt: null,
    }
  }
  const mine = o.attendees.find((a) => a.userId === user.id)
  return {
    ...common,
    calendarName: cal.name,
    title: e.title,
    busy: false,
    description: e.description,
    location: e.location,
    rrule: parseRecurrence(e.rrule, tz)?.rule ?? null,
    recurrenceText: describeRule(e.rrule),
    seriesStartAt: e.start_at,
    seriesEndAt: e.end_at,
    seriesStart: allDay ? allDayRange(e.start_at, e.end_at, tz).startDate : new Date(e.start_at).toISOString(),
    seriesEnd: allDay ? allDayRange(e.start_at, e.end_at, tz).endDate : new Date(Math.max(e.start_at, e.end_at)).toISOString(),
    visibility: e.visibility,
    effectiveVisibility: e.visibility ?? cal.visibility,
    meetingId: e.meeting_id,
    meetingUrl: e.meeting_id ? `/meet/${e.meeting_id}` : null,
    attendees: o.attendees,
    myStatus: mine?.status ?? null,
    canEdit: canWriteCalendar(user, cal),
    canRespond: !!mine,
    invited: !!mine && e.owner_id !== user.id,
    createdAt: e.created_at,
    updatedAt: e.updated_at,
  }
}

function singleDTO(e: EventRow, user: AuthUser, occStart?: number | null) {
  const cal = getCalendar(e.calendar_id)
  if (!cal) throw notFound('캘린더를 찾을 수 없습니다')
  const att = attendeesOf([e.id]).get(e.id) ?? []
  const access = accessFor(user, e, cal, att)
  if (access === 'none') throw forbidden('이 일정을 볼 수 있는 권한이 없습니다')
  const overlay = cal.owner_id && cal.owner_id !== user.id && !att.some((a) => a.userId === user.id) ? cal.owner_id : null
  return eventDTO(e, cal, user, { occStart: e.rrule ? (occStart ?? e.start_at) : null, access, attendees: att, overlayUserId: overlay })
}

// ───────── 입력 처리 ─────────
const timeInput = z.union([z.number(), z.string().min(1)])

/** ms / 'YYYY-MM-DD' / ISO → epoch ms. 종일이면 그 날짜의 회사 시간대 자정 */
function parseTime(v: number | string, allDay: boolean, tz: string): number {
  let t: number
  if (typeof v === 'number') t = v
  else if (/^\d{9,}$/.test(v)) t = Number(v)
  else if (isDateStr(v)) return midnight(v, tz)
  else t = Date.parse(v)
  if (!Number.isFinite(t)) throw badRequest('날짜/시간 형식이 올바르지 않습니다')
  return allDay ? midnight(localDate(t, tz), tz) : t
}

function resolveTimes(s: number | string, e: number | string | null | undefined, allDay: boolean, tz: string) {
  const startAt = parseTime(s, allDay, tz)
  let endAt = e === undefined || e === null ? (allDay ? 0 : startAt + 3600_000) : parseTime(e, allDay, tz)
  if (allDay && endAt <= startAt) endAt = midnight(addDays(localDate(startAt, tz), 1), tz)
  if (!allDay && endAt < startAt) throw badRequest('종료 시간이 시작 시간보다 빠릅니다')
  if (endAt - startAt > 366 * DAY) throw badRequest('일정 기간은 1년을 넘을 수 없습니다')
  return { startAt, endAt }
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY)

function splitId(id: string) {
  const i = id.indexOf(':')
  if (i < 0) return { baseId: id, occ: null as number | null }
  const occ = Number(id.slice(i + 1))
  return { baseId: id.slice(0, i), occ: Number.isFinite(occ) ? occ : null }
}

function cleanAttendees(ids: string[] | undefined, ownerId: string | null) {
  if (!ids?.length) return []
  const uniq = [...new Set(ids)].filter((id) => id !== ownerId)
  if (!uniq.length) return []
  return q
    .all<{ id: string }>("SELECT id FROM users WHERE id IN (SELECT value FROM json_each(?)) AND active=1 AND role<>'bot'", [JSON.stringify(uniq)])
    .map((r) => r.id)
}

const eventBody = z.object({
  title: z.string().trim().min(1, '제목을 입력하세요').max(300),
  description: z.string().max(20000).nullable().optional(),
  location: z.string().max(500).nullable().optional(),
  startAt: timeInput,
  endAt: timeInput.nullable().optional(),
  allDay: z.boolean().optional(),
  rrule: z.string().max(1000).nullable().optional(),
  visibility: z.enum(['private', 'busy', 'public']).nullable().optional(),
  calendarId: z.string().optional(),
  attendeeIds: z.array(z.string()).max(300).optional(),
  addMeeting: z.boolean().optional(),
})
const patchBody = eventBody.partial().extend({ occurrenceStart: z.number().optional() })

const colorRe = /^#[0-9a-fA-F]{6}$/
const visEnum = z.enum(['private', 'busy', 'public'])

// ───────── 알림 / 실시간 ─────────
function fmtWhen(startAt: number, endAt: number, allDay: boolean) {
  const tz = calTz()
  const d = new Intl.DateTimeFormat('ko-KR', { timeZone: tz, month: 'long', day: 'numeric', weekday: 'short' })
  const t = new Intl.DateTimeFormat('ko-KR', { timeZone: tz, hour: 'numeric', minute: '2-digit' })
  if (allDay) {
    const { startDate, endDate } = allDayRange(startAt, endAt, tz)
    const last = addDays(endDate, -1)
    const s = d.format(midnight(startDate, tz))
    return startDate === last ? `${s} 종일` : `${s} ~ ${d.format(midnight(last, tz))}`
  }
  if (localDate(startAt, tz) === localDate(endAt, tz)) return `${d.format(startAt)} ${t.format(startAt)} ~ ${t.format(endAt)}`
  return `${d.format(startAt)} ${t.format(startAt)} ~ ${d.format(endAt)} ${t.format(endAt)}`
}

const userName = (id: string | null | undefined) => (id ? (q.get<{ name: string }>('SELECT name FROM users WHERE id=?', [id])?.name ?? '알 수 없음') : '알 수 없음')

function notifyMany(userIds: string[], exclude: string, n: { title: string; body?: string; eventId: string }) {
  for (const u of new Set(userIds)) {
    if (u === exclude) continue
    notifyUser(u, { kind: 'calendar', title: n.title, body: n.body, link: `/calendar?event=${encodeURIComponent(n.eventId)}` })
  }
}

function emitChange(e: Pick<EventRow, 'id' | 'owner_id'>, cal: CalendarRow, extraUsers: string[] = []) {
  const data = { eventId: e.id, calendarId: cal.id }
  if (!cal.owner_id) return broadcast('calendar.changed', data)
  const att = q.all<{ user_id: string }>('SELECT user_id FROM event_attendees WHERE event_id=?', [e.id]).map((r) => r.user_id)
  sendToUsers([cal.owner_id, ...(e.owner_id ? [e.owner_id] : []), ...att, ...extraUsers], 'calendar.changed', data)
}

function enqueuePush(eventId: string) {
  enqueue('calendar.push', { eventId }, { dedupeKey: `calendar.push:${eventId}` })
}

/** 연결된 화상회의 일정 갱신 (예정 상태일 때만) */
function syncMeeting(meetingId: string | null, title: string, startAt: number) {
  if (!meetingId) return
  q.run("UPDATE meetings SET title=?, scheduled_at=? WHERE id=? AND status='scheduled'", [title, startAt, meetingId])
}

// ───────── Google OAuth state (세션에 묶음) ─────────
const oauthStates = new Map<string, { userId: string; session: string; redirectUri: string; exp: number }>()
function sessionKey(req: FastifyRequest) {
  return sha256(req.cookies[SESSION_COOKIE] ?? req.headers.authorization ?? '')
}
const googleRedirectUri = (req: FastifyRequest) => `${baseUrl(req)}/api/calendar/google/callback`

export default async function calendarRoutes(app: FastifyInstance) {
  // ───────── 공개: 개인 ICS 피드 (토큰 인증) ─────────
  app.get('/ics/:file', async (req, reply) => {
    const { file } = req.params as { file: string }
    const token = file.replace(/\.ics$/i, '')
    const u = token ? q.get<{ id: string; name: string }>('SELECT id, name FROM users WHERE ics_token=? AND active=1', [token]) : undefined
    if (!u) return reply.status(404).type('text/plain; charset=utf-8').send('캘린더를 찾을 수 없습니다')
    const since = now() - 365 * DAY
    const rows = q.all<EventRow & { cal_name: string; cal_kind: string; cal_vis: string }>(
      `SELECT e.*, c.name AS cal_name, c.kind AS cal_kind, c.visibility AS cal_vis FROM events e JOIN calendars c ON c.id=e.calendar_id
        WHERE e.deleted=0 AND (e.end_at > @since OR e.rrule IS NOT NULL)
          AND ((c.owner_id=@uid AND c.kind='personal') OR c.owner_id IS NULL
               OR e.id IN (SELECT event_id FROM event_attendees WHERE user_id=@uid AND status<>'declined'))
        ORDER BY e.start_at LIMIT 5000`,
      { uid: u.id, since },
    )
    const base = baseUrl(req)
    const items: IcsItem[] = rows.map((e) => {
      const meet = e.meeting_id ? `${base}/meet/${e.meeting_id}` : null
      const desc = [e.description ?? '', meet ? `화상회의: ${meet}` : ''].filter(Boolean).join('\n\n')
      return {
        uid: `${e.id}@naslack`,
        title: e.cal_kind === 'leave' || e.cal_kind === 'team' ? `[${e.cal_name}] ${e.title}` : e.title,
        description: desc || null,
        location: e.location,
        startAt: e.start_at,
        endAt: e.end_at,
        allDay: !!e.all_day,
        rrule: e.rrule,
        createdAt: e.created_at,
        updatedAt: e.updated_at,
        url: `${base}/calendar?event=${e.id}`,
        transparent: e.cal_kind === 'leave' && e.owner_id !== u.id,
        private: (e.visibility ?? e.cal_vis) === 'private',
      }
    })
    const body = buildIcs(`${settings().workspace.name} · ${u.name}`, items)
    return reply
      .header('content-type', 'text/calendar; charset=utf-8')
      .header('content-disposition', 'inline; filename="naslack.ics"')
      .header('cache-control', 'no-cache, max-age=0')
      .send(body)
  })

  await app.register(async (r) => {
    r.addHook('preHandler', requireUser)

    // ───────── 캘린더 ─────────
    r.get('/calendars', async (req) => {
      const def = defaultCalendar(req.user.id)
      const rows = q.all<CalendarRow>(
        `SELECT * FROM calendars WHERE owner_id=? OR owner_id IS NULL
          ORDER BY owner_id IS NULL, CASE kind WHEN 'personal' THEN 0 WHEN 'google' THEN 1 WHEN 'ics' THEN 2 WHEN 'team' THEN 3 ELSE 4 END, created_at`,
        [req.user.id],
      )
      return rows.map((c) => calendarDTO(c, req.user, def.id))
    })

    r.post('/calendars', async (req) => {
      const b = z.object({ name: z.string().trim().min(1).max(80), color: z.string().regex(colorRe).optional(), visibility: visEnum.default('public') }).parse(req.body)
      const id = newId('cal_')
      insert('calendars', { id, owner_id: req.user.id, name: b.name, color: b.color ?? pickColor(id), kind: 'personal', visibility: b.visibility, created_at: now() })
      return calendarDTO(getCalendar(id)!, req.user, defaultCalendar(req.user.id).id)
    })

    r.patch('/calendars/:id', async (req) => {
      const cal = getCalendar((req.params as any).id)
      if (!cal) throw notFound('캘린더를 찾을 수 없습니다')
      if (!canManageCalendar(req.user, cal)) throw forbidden('이 캘린더를 수정할 권한이 없습니다')
      const b = z
        .object({ name: z.string().trim().min(1).max(80).optional(), color: z.string().regex(colorRe).optional(), visibility: visEnum.optional(), icsUrl: z.string().max(2000).optional() })
        .parse(req.body)
      const patch: Record<string, unknown> = { name: b.name, color: b.color, visibility: b.visibility }
      if (b.icsUrl !== undefined) {
        if (cal.kind !== 'ics') throw badRequest('구독 캘린더만 URL 을 바꿀 수 있습니다')
        patch.ics_url = normalizeIcsUrl(b.icsUrl)
      }
      update('calendars', { id: cal.id }, patch)
      // 공개 범위가 바뀌면 검색 색인 범위도 갱신
      if (b.visibility && b.visibility !== cal.visibility) {
        for (const e of q.all<{ id: string }>('SELECT id FROM events WHERE calendar_id=? AND deleted=0', [cal.id])) queueIndex('event', e.id, 1000)
      }
      if (patch.ics_url && patch.ics_url !== cal.ics_url) enqueue('calendar.sync', { calendarId: cal.id }, { dedupeKey: `calendar.sync:${cal.id}` })
      const next = getCalendar(cal.id)!
      if (!next.owner_id) broadcast('calendar.changed', { calendarId: cal.id })
      return calendarDTO(next, req.user, defaultCalendar(req.user.id).id)
    })

    r.delete('/calendars/:id', async (req) => {
      const cal = getCalendar((req.params as any).id)
      if (!cal) throw notFound('캘린더를 찾을 수 없습니다')
      if (cal.owner_id !== req.user.id) throw forbidden(cal.owner_id ? '이 캘린더를 삭제할 권한이 없습니다' : '회사 캘린더는 삭제할 수 없습니다')
      if (cal.id === defaultCalendar(req.user.id).id) throw badRequest('기본 캘린더는 삭제할 수 없습니다')
      if (cal.kind === 'google') {
        await disconnectGoogle(req.user.id)
        return { ok: true }
      }
      // 참석자에게 알릴 수 있도록 실시간 이벤트만 보낸다 (알림은 생략)
      const att = q.all<{ user_id: string }>(
        'SELECT DISTINCT a.user_id FROM event_attendees a JOIN events e ON e.id=a.event_id WHERE e.calendar_id=? AND e.deleted=0',
        [cal.id],
      )
      purgeCalendar(cal.id)
      sendToUsers([req.user.id, ...att.map((a) => a.user_id)], 'calendar.changed', { calendarId: cal.id })
      return { ok: true }
    })

    // ICS 구독 추가
    r.post('/calendars/subscribe', async (req, reply) => {
      const b = z
        .object({ name: z.string().trim().max(80).optional(), url: z.string().min(1).max(2000), color: z.string().regex(colorRe).optional(), visibility: visEnum.default('private') })
        .parse(req.body)
      const url = normalizeIcsUrl(b.url)
      if (q.get("SELECT 1 FROM calendars WHERE owner_id=? AND kind='ics' AND ics_url=?", [req.user.id, url])) throw badRequest('이미 구독 중인 캘린더입니다')
      const id = newId('cal_')
      insert('calendars', {
        id,
        owner_id: req.user.id,
        name: b.name || new URL(url).hostname,
        color: b.color ?? pickColor(url),
        kind: 'ics',
        visibility: b.visibility,
        ics_url: url,
        created_at: now(),
      })
      try {
        const stats = await syncCalendar(id)
        return { calendar: calendarDTO(getCalendar(id)!, req.user, defaultCalendar(req.user.id).id), stats }
      } catch (e: any) {
        purgeCalendar(id)
        return reply.status(400).send({ error: `구독에 실패했습니다: ${e?.message ?? e}` })
      }
    })

    r.post('/calendars/:id/sync', async (req, reply) => {
      const cal = getCalendar((req.params as any).id)
      if (!cal) throw notFound('캘린더를 찾을 수 없습니다')
      if (!canManageCalendar(req.user, cal)) throw forbidden()
      if (cal.kind !== 'ics' && cal.kind !== 'google') throw badRequest('외부 캘린더만 동기화할 수 있습니다')
      try {
        const stats = await syncCalendar(cal.id)
        return { ok: true, stats, calendar: calendarDTO(getCalendar(cal.id)!, req.user, defaultCalendar(req.user.id).id) }
      } catch (e: any) {
        return reply.status(502).send({ error: `동기화 실패: ${e?.message ?? e}` })
      }
    })

    // ───────── 일정 조회 ─────────
    r.get('/events', async (req) => {
      const p = z
        .object({ start: timeInput, end: timeInput, calendarIds: z.string().optional(), userIds: z.string().optional(), invited: z.string().optional() })
        .parse(req.query)
      const tz = calTz()
      const me = req.user.id
      const start = parseTime(p.start, false, tz)
      const end = parseTime(p.end, false, tz)
      if (end <= start) throw badRequest('조회 기간이 올바르지 않습니다')
      if (end - start > 400 * DAY) throw badRequest('조회 기간은 400일을 넘을 수 없습니다')

      const own = q.all<CalendarRow>('SELECT * FROM calendars WHERE owner_id=? OR owner_id IS NULL', [me])
      const cals = new Map(own.map((c) => [c.id, c]))
      let calIds = own.map((c) => c.id)
      if (p.calendarIds !== undefined) {
        const want = new Set(p.calendarIds.split(',').filter(Boolean))
        calIds = calIds.filter((id) => want.has(id))
      }
      const RANGE = 'e.deleted=0 AND e.start_at < @end AND (e.end_at > @start OR e.rrule IS NOT NULL OR (e.end_at = e.start_at AND e.start_at >= @start))'
      const rows = new Map<string, { e: EventRow; overlay: string | null }>()
      if (calIds.length) {
        for (const e of q.all<EventRow>(`SELECT e.* FROM events e WHERE e.calendar_id IN (SELECT value FROM json_each(@cals)) AND ${RANGE}`, {
          cals: JSON.stringify(calIds),
          start,
          end,
        }))
          rows.set(e.id, { e, overlay: null })
      }
      if (p.invited !== '0') {
        for (const e of q.all<EventRow>(`SELECT e.* FROM events e JOIN event_attendees a ON a.event_id=e.id WHERE a.user_id=@me AND ${RANGE}`, { me, start, end }))
          if (!rows.has(e.id)) rows.set(e.id, { e, overlay: null })
      }
      const others = [...new Set((p.userIds ?? '').split(',').filter((id) => id && id !== me))].slice(0, 30)
      for (const uid of others) {
        const list = q.all<EventRow>(
          `SELECT e.* FROM events e JOIN calendars c ON c.id=e.calendar_id WHERE c.owner_id=@uid AND ${RANGE}
           UNION SELECT e.* FROM events e JOIN event_attendees a ON a.event_id=e.id WHERE a.user_id=@uid AND a.status<>'declined' AND ${RANGE}
           UNION SELECT e.* FROM events e WHERE e.owner_id=@uid AND e.source='leave' AND ${RANGE}`,
          { uid, start, end },
        )
        for (const e of list) if (!rows.has(e.id)) rows.set(e.id, { e, overlay: uid })
      }
      // 동료 캘린더 정보 로드
      const missing = [...new Set([...rows.values()].map((r) => r.e.calendar_id).filter((id) => !cals.has(id)))]
      if (missing.length) {
        for (const c of q.all<CalendarRow>('SELECT * FROM calendars WHERE id IN (SELECT value FROM json_each(?))', [JSON.stringify(missing)])) cals.set(c.id, c)
      }
      const att = attendeesOf([...rows.keys()])
      const out: ReturnType<typeof eventDTO>[] = []
      for (const { e, overlay } of rows.values()) {
        const cal = cals.get(e.calendar_id)
        if (!cal) continue
        const a = att.get(e.id) ?? []
        const access = accessFor(req.user, e, cal, a)
        if (access === 'none') continue
        const ov = overlay && !a.some((x) => x.userId === me) ? overlay : null
        if (e.rrule) {
          for (const s of expandOccurrences(e, start, end, tz, 500)) out.push(eventDTO(e, cal, req.user, { occStart: s, access, attendees: a, overlayUserId: ov }))
        } else out.push(eventDTO(e, cal, req.user, { access, attendees: a, overlayUserId: ov }))
        if (out.length > 5000) break
      }
      out.sort((x, y) => x.startAt - y.startAt)
      return out
    })

    r.get('/events/:id', async (req) => {
      const { baseId, occ } = splitId((req.params as any).id)
      const e = getEventRow(baseId)
      if (!e || e.deleted) throw notFound('일정을 찾을 수 없습니다')
      return singleDTO(e, req.user, occ)
    })

    // ───────── 일정 생성 ─────────
    r.post('/events', async (req) => {
      const b = eventBody.parse(req.body)
      const tz = calTz()
      const me = req.user.id
      const cal = b.calendarId ? getCalendar(b.calendarId) : defaultCalendar(me)
      if (!cal) throw notFound('캘린더를 찾을 수 없습니다')
      assertWritable(req.user, cal)
      const allDay = !!b.allDay
      const { startAt, endAt } = resolveTimes(b.startAt, b.endAt, allDay, tz)
      const rrule = b.rrule ? normalizeRule(b.rrule, allDay, tz) : null
      const attendees = cleanAttendees(b.attendeeIds, me)
      const id = newId('ev_')
      q.tx(() => {
        insert('events', {
          id,
          calendar_id: cal.id,
          owner_id: me,
          title: b.title,
          description: b.description || null,
          location: b.location || null,
          start_at: startAt,
          end_at: endAt,
          all_day: allDay ? 1 : 0,
          rrule,
          visibility: b.visibility ?? null,
          source: 'local',
          external_etag: cal.kind === 'google' ? DIRTY : null,
          created_at: now(),
          updated_at: now(),
        })
        for (const u of attendees) q.run("INSERT OR IGNORE INTO event_attendees(event_id,user_id,status) VALUES(?,?,'needs')", [id, u])
      })
      if (b.addMeeting) {
        const m = createMeeting({ title: b.title, hostId: me, scheduledAt: startAt, eventId: id })
        update('events', { id }, { meeting_id: m.id })
      }
      queueIndex('event', id)
      if (cal.kind === 'google') enqueuePush(id)
      const e = getEventRow(id)!
      if (attendees.length) {
        notifyMany(attendees, me, {
          title: `일정 초대: ${b.title}`,
          body: `${req.user.name}님이 초대했습니다 · ${fmtWhen(startAt, endAt, allDay)}${e.meeting_id ? ' · 화상회의' : ''}`,
          eventId: id,
        })
      }
      emitChange(e, cal)
      return singleDTO(e, req.user)
    })

    // ───────── 일정 수정 ─────────
    r.patch('/events/:id', async (req) => {
      const { baseId, occ } = splitId((req.params as any).id)
      const e = getEventRow(baseId)
      if (!e || e.deleted) throw notFound('일정을 찾을 수 없습니다')
      const cal = getCalendar(e.calendar_id)
      if (!cal) throw notFound('캘린더를 찾을 수 없습니다')
      assertWritable(req.user, cal)
      const b = patchBody.parse(req.body)
      const tz = calTz()
      const me = req.user.id
      const patch: Record<string, unknown> = {}

      let newCal = cal
      if (b.calendarId && b.calendarId !== cal.id) {
        const c = getCalendar(b.calendarId)
        if (!c) throw notFound('캘린더를 찾을 수 없습니다')
        assertWritable(req.user, c)
        newCal = c
        patch.calendar_id = c.id
      }
      if (b.title !== undefined) patch.title = b.title
      if (b.description !== undefined) patch.description = b.description || null
      if (b.location !== undefined) patch.location = b.location || null
      if (b.visibility !== undefined) patch.visibility = b.visibility

      // 시간
      const allDay = b.allDay ?? !!e.all_day
      let startAt = e.start_at
      let endAt = e.end_at
      const occStart = b.occurrenceStart ?? occ
      if (b.startAt !== undefined || b.endAt !== undefined || b.allDay !== undefined) {
        if (e.rrule && occStart != null && b.startAt !== undefined && occStart !== e.start_at) {
          // 반복 일정의 한 발생을 옮기면 시리즈 전체를 같은 만큼 이동
          if (allDay !== !!e.all_day) throw badRequest('반복 일정의 종일 여부는 일정 편집 화면에서 바꿔 주세요')
          const occEnd = occurrenceEnd(e, occStart, tz)
          const r2 = resolveTimes(b.startAt, b.endAt ?? null, allDay, tz)
          if (b.endAt === undefined || b.endAt === null) r2.endAt = r2.startAt + (occEnd - occStart)
          if (allDay) {
            const dayDelta = daysBetween(localDate(occStart, tz), localDate(r2.startAt, tz))
            const sd = addDays(localDate(e.start_at, tz), dayDelta)
            const days = Math.max(1, daysBetween(localDate(r2.startAt, tz), localDate(r2.endAt, tz)))
            startAt = midnight(sd, tz)
            endAt = midnight(addDays(sd, days), tz)
          } else {
            startAt = e.start_at + (r2.startAt - occStart)
            endAt = startAt + (r2.endAt - r2.startAt)
          }
        } else {
          const sIn = b.startAt ?? e.start_at
          const sParsed = parseTime(sIn, allDay, tz)
          const eIn = b.endAt != null ? b.endAt : b.startAt !== undefined ? sParsed + (e.end_at - e.start_at) : e.end_at
          const r2 = resolveTimes(sIn, eIn, allDay, tz)
          startAt = r2.startAt
          endAt = r2.endAt
        }
        patch.start_at = startAt
        patch.end_at = endAt
        patch.all_day = allDay ? 1 : 0
      }
      const timeChanged = startAt !== e.start_at || endAt !== e.end_at || allDay !== !!e.all_day

      // 반복
      const curRec = parseRecurrence(e.rrule, tz)
      if (b.rrule !== undefined) {
        const next = b.rrule ? normalizeRule(b.rrule, allDay, tz) : null
        if (!next) {
          if (e.rrule) patch.rrule = null
        } else if (curRec && curRec.rule === next && !timeChanged) {
          // 변경 없음 (제외일 유지)
        } else patch.rrule = next
      } else if (curRec && timeChanged) {
        // 시작이 바뀌면 제외일은 의미가 없어진다. 종일 전환 시 UNTIL 형식도 다시 맞춘다
        patch.rrule = allDay !== !!e.all_day ? normalizeRule(curRec.rule, allDay, tz) : curRec.rule
      }

      // 화상회의
      let meetingId = e.meeting_id
      const title = (patch.title as string | undefined) ?? e.title
      if (b.addMeeting === true && !meetingId) {
        meetingId = createMeeting({ title, hostId: me, scheduledAt: startAt, eventId: e.id }).id
        patch.meeting_id = meetingId
      } else if (b.addMeeting === false && meetingId) {
        patch.meeting_id = null
        meetingId = null
      } else if (meetingId && (timeChanged || patch.title !== undefined)) syncMeeting(meetingId, title, startAt)

      // Google 동기화 처리
      let remoteDelete: { calendarId: string; externalId: string } | null = null
      if (newCal.id !== cal.id) {
        if (cal.kind === 'google' && e.external_id) remoteDelete = { calendarId: cal.id, externalId: e.external_id }
        patch.external_id = null
        patch.external_etag = newCal.kind === 'google' ? DIRTY : null
        if (e.source === 'google') patch.source = 'local'
      } else if (newCal.kind === 'google') patch.external_etag = DIRTY

      // 참석자
      const before = q.all<{ user_id: string }>('SELECT user_id FROM event_attendees WHERE event_id=?', [e.id]).map((r2) => r2.user_id)
      let added: string[] = []
      let removed: string[] = []
      patch.updated_at = now()
      q.tx(() => {
        update('events', { id: e.id }, patch)
        if (b.attendeeIds !== undefined) {
          const next = cleanAttendees(b.attendeeIds, e.owner_id ?? me)
          added = next.filter((u) => !before.includes(u))
          removed = before.filter((u) => !next.includes(u))
          for (const u of removed) q.run('DELETE FROM event_attendees WHERE event_id=? AND user_id=?', [e.id, u])
          for (const u of added) q.run("INSERT OR IGNORE INTO event_attendees(event_id,user_id,status) VALUES(?,?,'needs')", [e.id, u])
        }
      })
      if (remoteDelete) enqueue('calendar.push', { remoteDelete }, {})
      if (newCal.kind === 'google') enqueuePush(e.id)
      queueIndex('event', e.id)

      const after = getEventRow(e.id)!
      const when = fmtWhen(after.start_at, after.end_at, !!after.all_day)
      if (added.length) notifyMany(added, me, { title: `일정 초대: ${after.title}`, body: `${req.user.name}님이 초대했습니다 · ${when}`, eventId: e.id })
      if (removed.length) notifyMany(removed, me, { title: `일정에서 제외됨: ${after.title}`, body: when, eventId: e.id })
      const significant =
        timeChanged ||
        (b.title !== undefined && b.title !== e.title) ||
        (b.location !== undefined && (b.location || null) !== e.location) ||
        (patch.rrule !== undefined && patch.rrule !== e.rrule) ||
        (!!patch.meeting_id && !e.meeting_id)
      const stay = before.filter((u) => !removed.includes(u))
      if (significant && stay.length) notifyMany(stay, me, { title: `일정 변경: ${after.title}`, body: `${req.user.name}님이 일정을 변경했습니다 · ${when}`, eventId: e.id })
      emitChange(after, newCal, [...removed, ...(newCal.id !== cal.id && cal.owner_id ? [cal.owner_id] : [])])
      if (newCal.id !== cal.id && !cal.owner_id) broadcast('calendar.changed', { eventId: e.id, calendarId: cal.id })
      return singleDTO(after, req.user, after.rrule ? (occStart != null ? occStart + (after.start_at - e.start_at) : null) : null)
    })

    // ───────── 일정 삭제 ─────────
    r.delete('/events/:id', async (req) => {
      const { baseId, occ } = splitId((req.params as any).id)
      const { scope } = z.object({ scope: z.enum(['one', 'all']).default('all') }).parse(req.query)
      const e = getEventRow(baseId)
      if (!e || e.deleted) throw notFound('일정을 찾을 수 없습니다')
      const cal = getCalendar(e.calendar_id)
      if (!cal) throw notFound('캘린더를 찾을 수 없습니다')
      assertWritable(req.user, cal)
      const attendees = q.all<{ user_id: string }>('SELECT user_id FROM event_attendees WHERE event_id=?', [e.id]).map((r2) => r2.user_id)
      if (scope === 'one' && e.rrule && occ != null) {
        // 반복 중 하루만 삭제 → 제외일 추가
        const rec = parseRecurrence(e.rrule)!
        rec.exdates.push(occ)
        update('events', { id: e.id }, { rrule: formatRecurrence(rec), updated_at: now(), external_etag: cal.kind === 'google' ? DIRTY : e.external_etag })
        if (cal.kind === 'google') enqueuePush(e.id)
        notifyMany(attendees, req.user.id, {
          title: `일정 취소: ${e.title}`,
          body: `반복 일정 중 ${fmtWhen(occ, occurrenceEnd(e, occ), !!e.all_day)} 일정이 취소되었습니다`,
          eventId: e.id,
        })
        emitChange(e, cal)
        return { ok: true, scope: 'one' }
      }
      update('events', { id: e.id }, { deleted: 1, updated_at: now() })
      removeFromIndex('event', e.id)
      if (cal.kind === 'google') enqueuePush(e.id) // Google 에서 삭제 후 로컬 행 정리
      notifyMany(attendees, req.user.id, { title: `일정 취소: ${e.title}`, body: `${req.user.name}님이 일정을 취소했습니다 · ${fmtWhen(e.start_at, e.end_at, !!e.all_day)}`, eventId: e.id })
      emitChange(e, cal, attendees)
      return { ok: true, scope: 'all' }
    })

    // ───────── 참석 응답 ─────────
    r.post('/events/:id/respond', async (req) => {
      const { baseId, occ } = splitId((req.params as any).id)
      const b = z.object({ status: z.enum(['accepted', 'declined', 'tentative']) }).parse(req.body)
      const e = getEventRow(baseId)
      if (!e || e.deleted) throw notFound('일정을 찾을 수 없습니다')
      const row = q.get<{ status: string }>('SELECT status FROM event_attendees WHERE event_id=? AND user_id=?', [e.id, req.user.id])
      if (!row) throw forbidden('초대받은 일정이 아닙니다')
      q.run('UPDATE event_attendees SET status=? WHERE event_id=? AND user_id=?', [b.status, e.id, req.user.id])
      const label = { accepted: '참석', declined: '거절', tentative: '미정' }[b.status]
      if (row.status !== b.status && e.owner_id && e.owner_id !== req.user.id) {
        notifyUser(e.owner_id, { kind: 'calendar', title: `${req.user.name}님이 '${e.title}' 일정에 ${label}(으)로 응답했습니다`, body: fmtWhen(e.start_at, e.end_at, !!e.all_day), link: `/calendar?event=${e.id}` })
      }
      const cal = getCalendar(e.calendar_id)
      if (cal) emitChange(e, cal)
      return singleDTO(e, req.user, occ)
    })

    // ───────── 내 캘린더 피드 (ICS) ─────────
    const feedPath = (token: string) => `/api/ics/${token}.ics`
    r.get('/calendar/feed-url', async (req) => {
      let token = q.get<{ ics_token: string | null }>('SELECT ics_token FROM users WHERE id=?', [req.user.id])?.ics_token
      if (!token) {
        token = randomToken(18)
        q.run('UPDATE users SET ics_token=? WHERE id=?', [token, req.user.id])
      }
      return { path: feedPath(token), url: `${baseUrl(req)}${feedPath(token)}` }
    })
    r.post('/calendar/feed-url/rotate', async (req) => {
      const token = randomToken(18)
      q.run('UPDATE users SET ics_token=? WHERE id=?', [token, req.user.id])
      return { path: feedPath(token), url: `${baseUrl(req)}${feedPath(token)}` }
    })

    // ───────── Google Calendar 연동 ─────────
    r.get('/calendar/google/status', async (req) => {
      const t = getGoogleToken(req.user.id)
      const cal = q.get<CalendarRow>("SELECT * FROM calendars WHERE owner_id=? AND kind='google' ORDER BY created_at LIMIT 1", [req.user.id])
      return {
        configured: googleConfigured(),
        connected: !!t && !!cal,
        email: t?.account_email ?? null,
        calendarId: cal?.id ?? null,
        lastSyncedAt: cal?.last_synced_at ?? null,
        lastError: cal?.last_error ?? null,
        redirectUri: googleRedirectUri(req),
      }
    })

    r.get('/calendar/google/start', async (req, reply) => {
      if (!googleConfigured()) {
        return reply.redirect(`/calendar?google_error=${encodeURIComponent('관리자가 Google OAuth 클라이언트를 아직 설정하지 않았습니다')}`)
      }
      for (const [k, v] of oauthStates) if (v.exp < now()) oauthStates.delete(k)
      const state = randomToken(24)
      const redirectUri = googleRedirectUri(req)
      oauthStates.set(state, { userId: req.user.id, session: sessionKey(req), redirectUri, exp: now() + 10 * 60_000 })
      return reply.redirect(googleAuthUrl(state, redirectUri))
    })

    r.get('/calendar/google/callback', async (req, reply) => {
      const p = req.query as { code?: string; state?: string; error?: string }
      const fail = (msg: string) => reply.redirect(`/calendar?google_error=${encodeURIComponent(msg)}`)
      const st = p.state ? oauthStates.get(p.state) : undefined
      if (p.state) oauthStates.delete(p.state)
      if (p.error) return fail(p.error === 'access_denied' ? 'Google 연결을 취소했습니다' : `Google 오류: ${p.error}`)
      if (!st || st.exp < now() || st.userId !== req.user.id || st.session !== sessionKey(req)) return fail('연결 요청이 만료되었거나 올바르지 않습니다. 다시 시도해 주세요')
      if (!p.code) return fail('Google 인증 코드가 없습니다')
      try {
        const cal = await connectGoogle(req.user.id, p.code, st.redirectUri)
        enqueue('calendar.sync', { calendarId: cal.id }, { dedupeKey: `calendar.sync:${cal.id}` })
        return reply.redirect('/calendar?google=connected')
      } catch (e: any) {
        return fail(e instanceof HttpError ? e.message : String(e?.message ?? e))
      }
    })

    r.delete('/calendar/google', async (req) => {
      const n = await disconnectGoogle(req.user.id)
      sendToUsers([req.user.id], 'calendar.changed', {})
      return { ok: true, removed: n }
    })
  })
}

// ───────── 백그라운드 동기화 ─────────
let scheduled = false
export function initCalendar() {
  registerJob(
    'calendar.sync',
    async (p: { calendarId: string }) => {
      await syncCalendar(p.calendarId)
    },
    { concurrency: 2, maxAttempts: 1 },
  )
  registerJob(
    'calendar.push',
    async (p: { eventId?: string; remoteDelete?: { calendarId: string; externalId: string } }) => {
      const calId = p.remoteDelete?.calendarId ?? (p.eventId ? getEventRow(p.eventId)?.calendar_id : undefined)
      try {
        if (p.remoteDelete) await deleteRemoteGoogleEvent(p.remoteDelete.calendarId, p.remoteDelete.externalId)
        if (p.eventId) await pushGoogleEvent(p.eventId)
      } catch (e: any) {
        if (calId) q.run('UPDATE calendars SET last_error=? WHERE id=?', [`Google 반영 실패: ${String(e?.message ?? e).slice(0, 400)}`, calId])
        throw e
      }
    },
    { concurrency: 1, maxAttempts: 4 },
  )
  if (scheduled) return
  scheduled = true
  const schedule = (onlyStale: boolean) => {
    const cutoff = now() - 10 * 60_000
    for (const c of q.all<{ id: string; last_synced_at: number | null }>("SELECT id, last_synced_at FROM calendars WHERE kind IN ('ics','google')")) {
      if (onlyStale && (c.last_synced_at ?? 0) > cutoff) continue
      enqueue('calendar.sync', { calendarId: c.id }, { dedupeKey: `calendar.sync:${c.id}` })
    }
  }
  setTimeout(() => schedule(true), 20_000).unref?.()
  setInterval(() => schedule(false), 15 * 60_000).unref?.()
}
