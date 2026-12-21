/**
 * 캘린더 (server/src/routes/calendar.ts 와 같은 경로 · 응답 모양)
 * 맡은 경로: /calendars*, /events*, /calendar/google*, /calendar/feed-url*
 *
 * 서버와 다른 점
 *  - 날짜 · 반복은 회사 시간대가 아니라 기기 시간대로 계산한다 (화면이 기기 시간대로 그리므로 보이는 것과 맞는다).
 *  - 반복 규칙은 rrule 라이브러리 없이 매일 · 매주(BYDAY) · 매월 · 매년, INTERVAL · UNTIL · COUNT 만 펼친다.
 *  - ICS 구독 · Google 연결은 서버가 있어야 해서 "데모에서는 쓸 수 없습니다" 로 답한다.
 */
import type { Meeting, User } from '../../lib/types'
import type { Attendee, CalendarInfo, CalEvent } from '../../pages/calendar/types'
import { db, findUser, need } from '../db'
import { publish } from '../rt'
import { route } from '../router'
import { DAY, HOUR, badRequest, demoUnavailable, forbidden, newId, notFound, now, pickColor } from '../util'
import { type DbEvent, addDaysStr, dayStart, ymd } from '../seed/calendar'

type Access = 'full' | 'busy' | 'none'

const READONLY_KINDS = new Set(['ics', 'leave'])
const isAdmin = (u: User) => u.role === 'owner' || u.role === 'admin'
const events = () => db.events as DbEvent[]
const getCalendar = (id: string) => db.calendars.find((c) => c.id === id)
const getEvent = (id: string) => events().find((e) => e.id === id)

// ───────── 권한 ─────────
function canWriteCalendar(user: User, cal: CalendarInfo) {
  if (READONLY_KINDS.has(cal.kind)) return false
  if (cal.ownerId) return cal.ownerId === user.id
  return isAdmin(user) // 회사 일정
}
function canManageCalendar(user: User, cal: CalendarInfo) {
  if (cal.ownerId) return cal.ownerId === user.id
  return isAdmin(user)
}
function assertWritable(user: User, cal: CalendarInfo) {
  if (canWriteCalendar(user, cal)) return
  if (cal.kind === 'ics') throw forbidden('구독한 외부 캘린더의 일정은 수정할 수 없습니다')
  if (cal.kind === 'leave') throw forbidden('휴가/부재 일정은 근태 메뉴에서 관리합니다')
  if (!cal.ownerId) throw forbidden('회사 일정은 관리자만 수정할 수 있습니다')
  throw forbidden('이 캘린더의 일정을 수정할 권한이 없습니다')
}
function accessFor(user: User, e: DbEvent, cal: CalendarInfo): Access {
  if (cal.ownerId === user.id || e.ownerId === user.id) return 'full'
  if (!cal.ownerId) return 'full' // 회사 공용 캘린더
  if (e.attendees.some((a) => a.userId === user.id)) return 'full'
  const vis = e.visibility ?? cal.visibility
  if (vis === 'public') return 'full'
  if (vis === 'busy') return 'busy'
  return 'none'
}

function defaultCalendar(userId: string): CalendarInfo {
  let c = db.calendars.filter((x) => x.ownerId === userId && x.kind === 'personal').sort((a, b) => a.createdAt - b.createdAt)[0]
  if (!c) {
    c = {
      id: newId('cal_'),
      name: '내 캘린더',
      color: pickColor(userId + 'cal'),
      kind: 'personal',
      visibility: 'public',
      ownerId: userId,
      mine: true,
      company: false,
      writable: true,
      manageable: true,
      isDefault: true,
      icsUrl: null,
      googleCalendarId: null,
      lastSyncedAt: null,
      lastError: null,
      createdAt: now(),
    }
    db.calendars.push(c)
  }
  return c
}

// ───────── 날짜 ─────────
const isDateStr = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s)

function allDayRange(startAt: number, endAt: number) {
  const s = ymd(startAt)
  let e = addDaysStr(ymd(Math.max(startAt, endAt - 1)), 1)
  if (e <= s) e = addDaysStr(s, 1)
  return { startDate: s, endDate: e }
}
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY)

/** ms / 'YYYY-MM-DD' / ISO → epoch ms. 종일이면 그 날짜의 자정 */
function parseTime(v: unknown, allDay: boolean): number {
  let t: number
  if (typeof v === 'number') t = v
  else if (typeof v !== 'string' || !v) throw badRequest('날짜/시간 형식이 올바르지 않습니다')
  else if (/^\d{9,}$/.test(v)) t = Number(v)
  else if (isDateStr(v)) return dayStart(v)
  else t = Date.parse(v)
  if (!Number.isFinite(t)) throw badRequest('날짜/시간 형식이 올바르지 않습니다')
  return allDay ? dayStart(ymd(t)) : t
}

function resolveTimes(s: unknown, e: unknown, allDay: boolean) {
  const startAt = parseTime(s, allDay)
  let endAt = e === undefined || e === null ? (allDay ? 0 : startAt + HOUR) : parseTime(e, allDay)
  if (allDay && endAt <= startAt) endAt = dayStart(addDaysStr(ymd(startAt), 1))
  if (!allDay && endAt < startAt) throw badRequest('종료 시간이 시작 시간보다 빠릅니다')
  if (endAt - startAt > 366 * DAY) throw badRequest('일정 기간은 1년을 넘을 수 없습니다')
  return { startAt, endAt }
}

function splitId(id: string) {
  const i = id.indexOf(':')
  if (i < 0) return { baseId: id, occ: null as number | null }
  const occ = Number(id.slice(i + 1))
  return { baseId: id.slice(0, i), occ: Number.isFinite(occ) ? occ : null }
}

// ───────── 반복 규칙 ─────────
type Freq = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY'
interface Rule {
  freq: Freq
  interval: number
  /** 0 = 일요일 */
  byday: number[] | null
  /** 이 시각까지 (포함) */
  until: number | null
  count: number | null
}
const FREQS: Freq[] = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
const pad = (n: number, w = 2) => String(n).padStart(w, '0')
const fmtUtc = (ts: number) => {
  const d = new Date(ts)
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
}

/** 'YYYYMMDD' 또는 'YYYYMMDDTHHMMSS(Z)' → epoch ms */
function parseStamp(s: string): number | null {
  const m = s.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/)
  if (!m) return null
  const [, y, mo, d, h, mi, se, z] = m
  if (h === undefined) return new Date(+y, +mo - 1, +d).getTime()
  return z ? Date.UTC(+y, +mo - 1, +d, +h, +mi, +se) : new Date(+y, +mo - 1, +d, +h, +mi, +se).getTime()
}

function readRule(rule: string | null): Rule | null {
  if (!rule) return null
  const f: Record<string, string> = {}
  for (const p of rule.toUpperCase().replace(/^RRULE:/, '').split(';')) {
    const i = p.indexOf('=')
    if (i > 0) f[p.slice(0, i)] = p.slice(i + 1)
  }
  if (!FREQS.includes(f.FREQ as Freq)) return null
  const byday = f.BYDAY
    ? f.BYDAY.split(',')
        .map((d) => WEEKDAYS.indexOf(d.replace(/^[+-]?\d+/, '')))
        .filter((i) => i >= 0)
    : null
  let until: number | null = null
  if (f.UNTIL) {
    const t = parseStamp(f.UNTIL)
    // 날짜만 있으면 그날 끝까지
    if (t !== null) until = /T/.test(f.UNTIL) ? t : t + DAY - 1
  }
  const count = f.COUNT && Number(f.COUNT) > 0 ? Number(f.COUNT) : null
  return { freq: f.FREQ as Freq, interval: Math.max(1, Number(f.INTERVAL) || 1), byday: byday?.length ? byday : null, until, count }
}

/** 사용자가 넣은 RRULE 을 확인하고 정리한다 (서버의 normalizeRule) */
function normalizeRule(input: string, allDay: boolean): string {
  const line = input
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /^(RRULE:)?FREQ=/i.test(l))
  if (!line) throw badRequest('반복 규칙이 올바르지 않습니다')
  const body = line.replace(/^RRULE:/i, '').toUpperCase()
  const freq = body.match(/^FREQ=([A-Z]+)/)?.[1] ?? ''
  if (!FREQS.includes(freq as Freq)) throw badRequest(['SECONDLY', 'MINUTELY', 'HOURLY'].includes(freq) ? '반복은 매일/매주/매월/매년만 지원합니다' : '반복 규칙이 올바르지 않습니다')
  return body
    .split(';')
    .filter((f) => f && !/^(DTSTART|TZID)/.test(f))
    .map((f) => {
      if (!f.startsWith('UNTIL=')) return f
      const v = f.slice(6)
      const m = v.match(/^(\d{4})(\d{2})(\d{2})(T\d{6}Z?)?$/)
      if (!m) throw badRequest('반복 종료일이 올바르지 않습니다')
      const date = m[4] ? ymd(parseStamp(v)!) : `${m[1]}-${m[2]}-${m[3]}`
      if (allDay) return `UNTIL=${date.replace(/-/g, '')}`
      if (m[4]?.endsWith('Z')) return `UNTIL=${v}`
      return `UNTIL=${fmtUtc(dayStart(addDaysStr(date, 1)) - 1000)}`
    })
    .join(';')
}

/** 반복 일정의 발생 시작 시각을 앞에서부터 차례로 낸다 (제외일은 거르지 않는다) */
function* starts(e: DbEvent, r: Rule): Generator<number> {
  const d0 = new Date(e.startAt)
  const [y, m, d] = [d0.getFullYear(), d0.getMonth(), d0.getDate()]
  const mk = (yy: number, mm: number, dd: number) => new Date(yy, mm, dd, d0.getHours(), d0.getMinutes(), d0.getSeconds(), d0.getMilliseconds())
  let n = 0
  const ok = (t: number) => (r.until === null || t <= r.until) && (r.count === null || n < r.count)

  if (r.freq === 'WEEKLY' && r.byday) {
    // 주는 월요일에 시작한다 (WKST 기본값)
    const monday = d - ((d0.getDay() + 6) % 7)
    const days = [...new Set(r.byday.map((w) => (w + 6) % 7))].sort((a, b) => a - b)
    for (let w = 0; w < 3000; w++) {
      for (const k of days) {
        const t = mk(y, m, monday + w * 7 * r.interval + k).getTime()
        if (t < e.startAt) continue
        if (!ok(t)) return
        n++
        yield t
      }
    }
    return
  }
  for (let i = 0; i < 20000; i++) {
    let dt: Date
    if (r.freq === 'DAILY') dt = mk(y, m, d + i * r.interval)
    else if (r.freq === 'WEEKLY') dt = mk(y, m, d + 7 * i * r.interval)
    else if (r.freq === 'MONTHLY') {
      dt = mk(y, m + i * r.interval, d)
      if (dt.getDate() !== d) continue // 31일이 없는 달은 건너뛴다
    } else {
      dt = mk(y + i * r.interval, m, d)
      if (dt.getMonth() !== m) continue // 2월 29일
    }
    const t = dt.getTime()
    if (!ok(t)) return
    n++
    yield t
  }
}

/** 발생 시작 시각에 대응하는 끝 시각 (종일은 날짜 수 유지) */
function occurrenceEnd(e: DbEvent, occStart: number) {
  if (!e.allDay) return occStart + (e.endAt - e.startAt)
  const { startDate, endDate } = allDayRange(e.startAt, e.endAt)
  return dayStart(addDaysStr(ymd(occStart), Math.max(1, daysBetween(startDate, endDate))))
}

/** [rangeStart, rangeEnd) 와 겹치는 발생 시작 시각 */
function expandOccurrences(e: DbEvent, rangeStart: number, rangeEnd: number, limit = 500): number[] {
  const r = readRule(e.rrule)
  const dur = Math.max(0, e.endAt - e.startAt)
  if (!r) return e.startAt < rangeEnd && (e.endAt > rangeStart || (dur === 0 && e.startAt >= rangeStart)) ? [e.startAt] : []
  const ex = new Set(e.exdates ?? [])
  const out: number[] = []
  for (const s of starts(e, r)) {
    if (s >= rangeEnd || out.length >= limit) break
    if (ex.has(s)) continue
    const end = occurrenceEnd(e, s)
    if (end > rangeStart || (end === s && s >= rangeStart)) out.push(s)
  }
  return out
}

/** 사람이 읽는 반복 설명 */
function describeRule(rule: string | null): string | null {
  if (!rule) return null
  const r = rule.toUpperCase()
  const by = r.match(/BYDAY=([^;]+)/)?.[1]
  const interval = Number(r.match(/INTERVAL=(\d+)/)?.[1] ?? 1)
  const n = interval > 1 ? `${interval}` : ''
  let s = '반복'
  if (r.includes('FREQ=DAILY')) s = n ? `${n}일마다` : '매일'
  else if (r.includes('FREQ=WEEKLY')) {
    if (by === 'MO,TU,WE,TH,FR') s = '평일마다'
    else if (by) {
      const names: Record<string, string> = { MO: '월', TU: '화', WE: '수', TH: '목', FR: '금', SA: '토', SU: '일' }
      s = `${n ? `${n}주마다` : '매주'} ${by
        .split(',')
        .map((d) => names[d.replace(/^[+-]?\d+/, '')] ?? d)
        .join('·')}요일`
    } else s = n ? `${n}주마다` : '매주'
  } else if (r.includes('FREQ=MONTHLY')) s = n ? `${n}개월마다` : '매월'
  else if (r.includes('FREQ=YEARLY')) s = n ? `${n}년마다` : '매년'
  const until = r.match(/UNTIL=(\d{4})(\d{2})(\d{2})/)
  const count = r.match(/COUNT=(\d+)/)
  if (until) s += ` (${until[1]}.${until[2]}.${until[3]}까지)`
  else if (count) s += ` (${count[1]}회)`
  return s
}

// ───────── DTO ─────────
function calendarDTO(c: CalendarInfo, user: User, defaultId: string): CalendarInfo {
  const mine = c.ownerId === user.id
  return {
    id: c.id,
    name: c.name,
    color: c.color,
    kind: c.kind,
    visibility: c.visibility,
    ownerId: c.ownerId,
    mine,
    company: !c.ownerId,
    writable: canWriteCalendar(user, c),
    manageable: canManageCalendar(user, c),
    isDefault: c.id === defaultId,
    icsUrl: mine ? c.icsUrl : null,
    googleCalendarId: mine ? c.googleCalendarId : null,
    lastSyncedAt: c.lastSyncedAt,
    lastError: mine || isAdmin(user) ? c.lastError : null,
    createdAt: c.createdAt,
  }
}

function eventDTO(e: DbEvent, cal: CalendarInfo, user: User, o: { occStart?: number | null; access: Access; overlayUserId?: string | null }): CalEvent {
  const recurring = !!e.rrule
  const start = recurring && o.occStart != null ? o.occStart : e.startAt
  const end = recurring && o.occStart != null ? occurrenceEnd(e, o.occStart) : e.endAt
  const range = e.allDay ? allDayRange(start, end) : null
  const common = {
    id: recurring ? `${e.id}:${start}` : e.id,
    eventId: e.id,
    calendarId: cal.id,
    calendarKind: cal.kind,
    color: cal.color,
    startAt: start,
    endAt: end,
    allDay: e.allDay,
    start: range ? range.startDate : new Date(start).toISOString(),
    end: range ? range.endDate : new Date(Math.max(start, end)).toISOString(),
    recurring,
    occurrenceStart: recurring ? start : null,
    ownerId: e.ownerId,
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
      attendees: [],
      myStatus: null,
      canEdit: false,
      canRespond: false,
      invited: false,
      createdAt: null,
      updatedAt: null,
    }
  }
  const mine = e.attendees.find((a) => a.userId === user.id)
  const series = e.allDay ? allDayRange(e.startAt, e.endAt) : null
  return {
    ...common,
    calendarName: cal.name,
    title: e.title,
    busy: false,
    description: e.description,
    location: e.location,
    rrule: e.rrule,
    recurrenceText: describeRule(e.rrule),
    seriesStartAt: e.startAt,
    seriesEndAt: e.endAt,
    seriesStart: series ? series.startDate : new Date(e.startAt).toISOString(),
    seriesEnd: series ? series.endDate : new Date(Math.max(e.startAt, e.endAt)).toISOString(),
    visibility: e.visibility,
    effectiveVisibility: e.visibility ?? cal.visibility,
    meetingId: e.meetingId,
    meetingUrl: e.meetingId ? `/meet/${e.meetingId}` : null,
    attendees: e.attendees,
    myStatus: mine?.status ?? null,
    canEdit: canWriteCalendar(user, cal),
    canRespond: !!mine,
    invited: !!mine && e.ownerId !== user.id,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  }
}

function singleDTO(e: DbEvent, user: User, occStart?: number | null) {
  const cal = need(getCalendar(e.calendarId), '캘린더를 찾을 수 없습니다')
  const access = accessFor(user, e, cal)
  if (access === 'none') throw forbidden('이 일정을 볼 수 있는 권한이 없습니다')
  const overlay = cal.ownerId && cal.ownerId !== user.id && !e.attendees.some((a) => a.userId === user.id) ? cal.ownerId : null
  return eventDTO(e, cal, user, { occStart: e.rrule ? (occStart ?? e.startAt) : null, access, overlayUserId: overlay })
}

// ───────── 입력 ─────────
const VIS = ['private', 'busy', 'public']
const colorRe = /^#[0-9a-fA-F]{6}$/

function cleanAttendees(ids: unknown, ownerId: string | null): string[] {
  if (!Array.isArray(ids) || !ids.length) return []
  return [...new Set(ids as string[])].filter((id) => id !== ownerId && !!findUser(id)?.active)
}

/** 일정에 화상회의를 붙인다 (서버의 createMeeting: 예정 상태의 회의를 하나 만든다) */
function createMeeting(title: string, hostId: string, scheduledAt: number, eventId: string) {
  const m: Meeting & { eventId: string } = {
    id: newId('mt_'),
    title,
    channelId: null,
    messageId: null,
    hostId,
    recordMode: 'none',
    status: 'scheduled',
    scheduledAt,
    startedAt: null,
    endedAt: null,
    eventId,
    transcript: [],
    minutes: null,
    processLog: null,
    recordingFileId: null,
    audioFileId: null,
    participants: [],
    error: null,
    createdAt: now(),
    keepForever: false,
    mediaPurgedAt: null,
    purgeAt: { video: null, audio: null, all: null },
  }
  db.meetings.push(m)
  return m
}
function syncMeeting(meetingId: string | null, title: string, startAt: number) {
  const m = meetingId ? db.meetings.find((x) => x.id === meetingId) : undefined
  if (!m || m.status !== 'scheduled') return
  m.title = title
  m.scheduledAt = startAt
}

const emitChange = (e: DbEvent, calendarId = e.calendarId) => publish('calendar.changed', { eventId: e.id, calendarId })

/** 내 ICS 피드 주소 (데모에서는 받아 볼 서버가 없어 모양만 같다) */
const feedToken = () => {
  const st = (db.ext.calendar ??= {}) as { icsToken?: string }
  return (st.icsToken ??= newId('demo'))
}
const feed = (token: string) => ({ path: `/api/ics/${token}.ics`, url: `https://demo.invalid/api/ics/${token}.ics` })

export function registerCalendar() {
  // ───────── 캘린더 ─────────
  route('GET', '/calendars', (c) => {
    const def = defaultCalendar(c.me.id)
    const order = { personal: 0, google: 1, ics: 2, team: 3, leave: 4 }
    return db.calendars
      .filter((x) => x.ownerId === c.me.id || !x.ownerId)
      .sort((a, b) => Number(!a.ownerId) - Number(!b.ownerId) || order[a.kind] - order[b.kind] || a.createdAt - b.createdAt)
      .map((x) => calendarDTO(x, c.me, def.id))
  })

  route('POST', '/calendars', (c) => {
    const name = String(c.body.name ?? '').trim()
    if (!name || name.length > 80) throw badRequest('캘린더 이름을 입력하세요')
    if (c.body.color !== undefined && !colorRe.test(c.body.color)) throw badRequest('색 형식이 올바르지 않습니다')
    const visibility = c.body.visibility ?? 'public'
    if (!VIS.includes(visibility)) throw badRequest('공개 범위가 올바르지 않습니다')
    const id = newId('cal_')
    const cal: CalendarInfo = {
      id,
      name,
      color: c.body.color ?? pickColor(id),
      kind: 'personal',
      visibility,
      ownerId: c.me.id,
      mine: true,
      company: false,
      writable: true,
      manageable: true,
      isDefault: false,
      icsUrl: null,
      googleCalendarId: null,
      lastSyncedAt: null,
      lastError: null,
      createdAt: now(),
    }
    db.calendars.push(cal)
    return calendarDTO(cal, c.me, defaultCalendar(c.me.id).id)
  })

  route('PATCH', '/calendars/:id', (c) => {
    const cal = need(getCalendar(c.params.id), '캘린더를 찾을 수 없습니다')
    if (!canManageCalendar(c.me, cal)) throw forbidden('이 캘린더를 수정할 권한이 없습니다')
    const b = c.body
    if (b.name !== undefined && (!String(b.name).trim() || String(b.name).trim().length > 80)) throw badRequest('캘린더 이름을 입력하세요')
    if (b.color !== undefined && !colorRe.test(b.color)) throw badRequest('색 형식이 올바르지 않습니다')
    if (b.visibility !== undefined && !VIS.includes(b.visibility)) throw badRequest('공개 범위가 올바르지 않습니다')
    if (b.icsUrl !== undefined) {
      if (cal.kind !== 'ics') throw badRequest('구독 캘린더만 URL 을 바꿀 수 있습니다')
      throw demoUnavailable()
    }
    if (b.name !== undefined) cal.name = String(b.name).trim()
    if (b.color !== undefined) cal.color = b.color
    if (b.visibility !== undefined) cal.visibility = b.visibility
    if (!cal.ownerId) publish('calendar.changed', { calendarId: cal.id })
    return calendarDTO(cal, c.me, defaultCalendar(c.me.id).id)
  })

  route('DELETE', '/calendars/:id', (c) => {
    const cal = need(getCalendar(c.params.id), '캘린더를 찾을 수 없습니다')
    if (cal.ownerId !== c.me.id) throw forbidden(cal.ownerId ? '이 캘린더를 삭제할 권한이 없습니다' : '회사 캘린더는 삭제할 수 없습니다')
    if (cal.id === defaultCalendar(c.me.id).id) throw badRequest('기본 캘린더는 삭제할 수 없습니다')
    db.events = events().filter((e) => e.calendarId !== cal.id)
    db.calendars = db.calendars.filter((x) => x.id !== cal.id)
    publish('calendar.changed', { calendarId: cal.id })
    return { ok: true }
  })

  // ICS 구독 · 동기화: 바깥 서버에서 일정을 받아 와야 해서 데모에서는 할 수 없다
  route('POST', '/calendars/subscribe', () => {
    throw demoUnavailable()
  })
  route('POST', '/calendars/:id/sync', (c) => {
    const cal = need(getCalendar(c.params.id), '캘린더를 찾을 수 없습니다')
    if (!canManageCalendar(c.me, cal)) throw forbidden()
    if (cal.kind !== 'ics' && cal.kind !== 'google') throw badRequest('외부 캘린더만 동기화할 수 있습니다')
    throw demoUnavailable()
  })

  // ───────── 일정 조회 ─────────
  route('GET', '/events', (c) => {
    const p = c.query
    const me = c.me.id
    if (!p.start || !p.end) throw badRequest('조회 기간이 올바르지 않습니다')
    const start = parseTime(p.start, false)
    const end = parseTime(p.end, false)
    if (end <= start) throw badRequest('조회 기간이 올바르지 않습니다')
    if (end - start > 400 * DAY) throw badRequest('조회 기간은 400일을 넘을 수 없습니다')

    let calIds = db.calendars.filter((x) => x.ownerId === me || !x.ownerId).map((x) => x.id)
    if (p.calendarIds !== undefined) {
      const want = new Set(p.calendarIds.split(',').filter(Boolean))
      calIds = calIds.filter((id) => want.has(id))
    }
    const inRange = (e: DbEvent) => e.startAt < end && (e.endAt > start || !!e.rrule || (e.endAt === e.startAt && e.startAt >= start))
    const rows = new Map<string, { e: DbEvent; overlay: string | null }>()
    const all = events().filter(inRange)
    for (const e of all) if (calIds.includes(e.calendarId)) rows.set(e.id, { e, overlay: null })
    if (p.invited !== '0') {
      for (const e of all) if (!rows.has(e.id) && e.attendees.some((a) => a.userId === me)) rows.set(e.id, { e, overlay: null })
    }
    const others = [...new Set((p.userIds ?? '').split(',').filter((id) => id && id !== me))].slice(0, 30)
    for (const uid of others) {
      for (const e of all) {
        if (rows.has(e.id)) continue
        const theirs =
          getCalendar(e.calendarId)?.ownerId === uid || e.attendees.some((a) => a.userId === uid && a.status !== 'declined') || (e.ownerId === uid && e.source === 'leave')
        if (theirs) rows.set(e.id, { e, overlay: uid })
      }
    }
    const out: CalEvent[] = []
    for (const { e, overlay } of rows.values()) {
      const cal = getCalendar(e.calendarId)
      if (!cal) continue
      const access = accessFor(c.me, e, cal)
      if (access === 'none') continue
      const ov = overlay && !e.attendees.some((x) => x.userId === me) ? overlay : null
      if (e.rrule) for (const s of expandOccurrences(e, start, end)) out.push(eventDTO(e, cal, c.me, { occStart: s, access, overlayUserId: ov }))
      else out.push(eventDTO(e, cal, c.me, { access, overlayUserId: ov }))
      if (out.length > 5000) break
    }
    out.sort((x, y) => x.startAt - y.startAt)
    return out
  })

  route('GET', '/events/:id', (c) => {
    const { baseId, occ } = splitId(c.params.id)
    return singleDTO(need(getEvent(baseId), '일정을 찾을 수 없습니다'), c.me, occ)
  })

  // ───────── 일정 생성 ─────────
  route('POST', '/events', (c) => {
    const b = c.body
    const me = c.me.id
    const title = String(b.title ?? '').trim()
    if (!title) throw badRequest('제목을 입력하세요')
    if (b.startAt === undefined || b.startAt === null) throw badRequest('날짜/시간 형식이 올바르지 않습니다')
    if (b.visibility != null && !VIS.includes(b.visibility)) throw badRequest('공개 범위가 올바르지 않습니다')
    const cal = b.calendarId ? getCalendar(b.calendarId) : defaultCalendar(me)
    if (!cal) throw notFound('캘린더를 찾을 수 없습니다')
    assertWritable(c.me, cal)
    const allDay = !!b.allDay
    const { startAt, endAt } = resolveTimes(b.startAt, b.endAt, allDay)
    const e: DbEvent = {
      id: newId('ev_'),
      calendarId: cal.id,
      ownerId: me,
      title: title.slice(0, 300),
      description: b.description || null,
      location: b.location || null,
      startAt,
      endAt,
      allDay,
      rrule: b.rrule ? normalizeRule(String(b.rrule), allDay) : null,
      exdates: [],
      visibility: b.visibility ?? null,
      source: 'local',
      meetingId: null,
      attendees: cleanAttendees(b.attendeeIds, me).map((userId): Attendee => ({ userId, status: 'needs' })),
      createdAt: now(),
      updatedAt: now(),
    }
    events().push(e)
    if (b.addMeeting) e.meetingId = createMeeting(e.title, me, startAt, e.id).id
    emitChange(e)
    return singleDTO(e, c.me)
  })

  // ───────── 일정 수정 ─────────
  route('PATCH', '/events/:id', (c) => {
    const { baseId, occ } = splitId(c.params.id)
    const e = need(getEvent(baseId), '일정을 찾을 수 없습니다')
    const cal = need(getCalendar(e.calendarId), '캘린더를 찾을 수 없습니다')
    assertWritable(c.me, cal)
    const b = c.body
    const me = c.me.id
    if (b.title !== undefined && !String(b.title).trim()) throw badRequest('제목을 입력하세요')
    if (b.visibility != null && !VIS.includes(b.visibility)) throw badRequest('공개 범위가 올바르지 않습니다')

    let newCal = cal
    if (b.calendarId && b.calendarId !== cal.id) {
      newCal = need(getCalendar(b.calendarId), '캘린더를 찾을 수 없습니다')
      assertWritable(c.me, newCal)
    }

    // 시간
    const allDay: boolean = b.allDay ?? e.allDay
    let startAt = e.startAt
    let endAt = e.endAt
    const occStart: number | null = typeof b.occurrenceStart === 'number' ? b.occurrenceStart : occ
    if (b.startAt !== undefined || b.endAt !== undefined || b.allDay !== undefined) {
      if (e.rrule && occStart != null && b.startAt !== undefined && occStart !== e.startAt) {
        // 반복 일정의 한 발생을 옮기면 시리즈 전체를 같은 만큼 이동
        if (allDay !== e.allDay) throw badRequest('반복 일정의 종일 여부는 일정 편집 화면에서 바꿔 주세요')
        const occEnd = occurrenceEnd(e, occStart)
        const r2 = resolveTimes(b.startAt, b.endAt ?? null, allDay)
        if (b.endAt === undefined || b.endAt === null) r2.endAt = r2.startAt + (occEnd - occStart)
        if (allDay) {
          const sd = addDaysStr(ymd(e.startAt), daysBetween(ymd(occStart), ymd(r2.startAt)))
          const days = Math.max(1, daysBetween(ymd(r2.startAt), ymd(r2.endAt)))
          startAt = dayStart(sd)
          endAt = dayStart(addDaysStr(sd, days))
        } else {
          startAt = e.startAt + (r2.startAt - occStart)
          endAt = startAt + (r2.endAt - r2.startAt)
        }
      } else {
        const sIn = b.startAt ?? e.startAt
        const sParsed = parseTime(sIn, allDay)
        const eIn = b.endAt != null ? b.endAt : b.startAt !== undefined ? sParsed + (e.endAt - e.startAt) : e.endAt
        const r2 = resolveTimes(sIn, eIn, allDay)
        startAt = r2.startAt
        endAt = r2.endAt
      }
    }
    const timeChanged = startAt !== e.startAt || endAt !== e.endAt || allDay !== e.allDay

    // 반복
    let rrule = e.rrule
    let exdates = e.exdates ?? []
    if (b.rrule !== undefined) {
      const next = b.rrule ? normalizeRule(String(b.rrule), allDay) : null
      if (!next) {
        rrule = null
        exdates = []
      } else if (!(e.rrule === next && !timeChanged)) {
        rrule = next
        exdates = []
      }
    } else if (e.rrule && timeChanged) {
      // 시작이 바뀌면 제외일은 의미가 없어진다. 종일 전환 시 UNTIL 형식도 다시 맞춘다
      rrule = allDay !== e.allDay ? normalizeRule(e.rrule, allDay) : e.rrule
      exdates = []
    }

    const before = { startAt: e.startAt, title: e.title }
    if (b.title !== undefined) e.title = String(b.title).trim().slice(0, 300)
    if (b.description !== undefined) e.description = b.description || null
    if (b.location !== undefined) e.location = b.location || null
    if (b.visibility !== undefined) e.visibility = b.visibility
    e.calendarId = newCal.id
    e.startAt = startAt
    e.endAt = endAt
    e.allDay = allDay
    e.rrule = rrule
    e.exdates = exdates

    // 화상회의
    if (b.addMeeting === true && !e.meetingId) e.meetingId = createMeeting(e.title, me, startAt, e.id).id
    else if (b.addMeeting === false && e.meetingId) e.meetingId = null
    else if (e.meetingId && (timeChanged || e.title !== before.title)) syncMeeting(e.meetingId, e.title, startAt)

    // 참석자: 남는 사람의 응답은 그대로 둔다
    if (b.attendeeIds !== undefined) {
      const next = cleanAttendees(b.attendeeIds, e.ownerId ?? me)
      e.attendees = next.map((userId) => e.attendees.find((a) => a.userId === userId) ?? { userId, status: 'needs' })
    }
    e.updatedAt = now()

    emitChange(e)
    if (newCal.id !== cal.id) emitChange(e, cal.id)
    return singleDTO(e, c.me, e.rrule ? (occStart != null ? occStart + (e.startAt - before.startAt) : null) : null)
  })

  // ───────── 일정 삭제 ─────────
  route('DELETE', '/events/:id', (c) => {
    const { baseId, occ } = splitId(c.params.id)
    const scope = c.query.scope ?? 'all'
    if (scope !== 'one' && scope !== 'all') throw badRequest('삭제 범위가 올바르지 않습니다')
    const e = need(getEvent(baseId), '일정을 찾을 수 없습니다')
    const cal = need(getCalendar(e.calendarId), '캘린더를 찾을 수 없습니다')
    assertWritable(c.me, cal)
    if (scope === 'one' && e.rrule && occ != null) {
      // 반복 중 하루만 삭제 → 제외일 추가
      e.exdates = [...new Set([...(e.exdates ?? []), occ])].sort((a, b) => a - b)
      e.updatedAt = now()
      emitChange(e)
      return { ok: true, scope: 'one' }
    }
    db.events = events().filter((x) => x.id !== e.id)
    emitChange(e)
    return { ok: true, scope: 'all' }
  })

  // ───────── 참석 응답 ─────────
  route('POST', '/events/:id/respond', (c) => {
    const { baseId, occ } = splitId(c.params.id)
    const status = c.body.status
    if (!['accepted', 'declined', 'tentative'].includes(status)) throw badRequest('응답이 올바르지 않습니다')
    const e = need(getEvent(baseId), '일정을 찾을 수 없습니다')
    const row = e.attendees.find((a) => a.userId === c.me.id)
    if (!row) throw forbidden('초대받은 일정이 아닙니다')
    row.status = status
    emitChange(e)
    return singleDTO(e, c.me, occ)
  })

  // ───────── 내 캘린더 피드 (ICS) ─────────
  route('GET', '/calendar/feed-url', () => feed(feedToken()))
  route('POST', '/calendar/feed-url/rotate', () => {
    const st = (db.ext.calendar ??= {}) as { icsToken?: string }
    st.icsToken = newId('demo')
    return feed(st.icsToken)
  })

  // ───────── Google Calendar 연동 ─────────
  // configured 를 true 로 주어야 화면이 "데모에서는 쓸 수 없습니다" 안내를 보여 준다 (false 면 관리자 설정 안내가 나온다)
  route('GET', '/calendar/google/status', () => ({
    configured: true,
    connected: false,
    email: null,
    calendarId: null,
    lastSyncedAt: null,
    lastError: null,
    redirectUri: 'https://demo.invalid/api/calendar/google/callback',
  }))
  route('DELETE', '/calendar/google', () => {
    publish('calendar.changed', {})
    return { ok: true, removed: 0 }
  })
}
