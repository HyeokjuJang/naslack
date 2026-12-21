/**
 * 캘린더 공용 로직: 시간대/반복 규칙 계산, iCalendar(ICS) 생성·가져오기, Google Calendar 양방향 동기화.
 *
 * 저장 규칙
 *  - 시간 일정: start_at/end_at = epoch ms (UTC 절대시각)
 *  - 종일 일정: start_at = 시작일 00:00 (회사 시간대), end_at = 마지막 날 다음날 00:00 (배타적 끝)
 *  - 반복: events.rrule = 'FREQ=WEEKLY;BYDAY=MO' (+ 선택적으로 줄바꿈 뒤 'EXDATE:20261105T000000Z,...')
 *    반복 전개는 회사 시간대의 "벽시계 시간"(floating) 기준으로 계산해 DST/요일이 어긋나지 않게 한다.
 */
import * as rruleNs from 'rrule'
import ical from 'node-ical'
import { config } from '../config'
import { q, insert, update, parseJSON } from '../db'
import { NoRetryError } from '../lib/jobs'
import { sendToUser } from '../lib/realtime'
import { badRequest, HttpError, newId, now, TZ } from '../lib/util'
import { queueIndex, removeFromIndex } from './indexer'
import { settings } from './settings'

// rrule 은 CJS(UMD) 번들이라 Node ESM 에서는 default 아래에 실제 export 가 있다.
const rr: typeof rruleNs = (rruleNs as any).default?.RRule ? (rruleNs as any).default : rruleNs
const { RRule } = rr

export type Visibility = 'private' | 'busy' | 'public'
export type CalendarKind = 'personal' | 'team' | 'ics' | 'google' | 'leave'

export interface CalendarRow {
  id: string
  owner_id: string | null
  name: string
  color: string
  kind: CalendarKind
  visibility: Visibility
  ics_url: string | null
  google_calendar_id: string | null
  sync_state: string | null
  last_synced_at: number | null
  last_error: string | null
  created_at: number
}

export interface EventRow {
  id: string
  calendar_id: string
  owner_id: string | null
  title: string
  description: string | null
  location: string | null
  start_at: number
  end_at: number
  all_day: number
  rrule: string | null
  visibility: Visibility | null
  meeting_id: string | null
  source: string
  external_id: string | null
  external_etag: string | null
  created_at: number
  updated_at: number | null
  deleted: number
}

export const getCalendar = (id: string) => q.get<CalendarRow>('SELECT * FROM calendars WHERE id=?', [id])
export const getEventRow = (id: string) => q.get<EventRow>('SELECT * FROM events WHERE id=?', [id])

/** 로컬에서 바뀌어 Google 로 아직 반영되지 않은 일정 표시 */
export const DIRTY = 'local:dirty'

// ───────── 시간대 ─────────
export const calTz = () => settings().workspace.timezone || TZ

const dtfCache = new Map<string, Intl.DateTimeFormat>()
function parts(ts: number, tz: string) {
  let f = dtfCache.get(tz)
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
    dtfCache.set(tz, f)
  }
  const o: Record<string, number> = {}
  for (const p of f.formatToParts(new Date(ts))) if (p.type !== 'literal') o[p.type] = Number(p.value)
  return o as { year: number; month: number; day: number; hour: number; minute: number; second: number }
}
/** tz 의 UTC 오프셋 (ms, 로컬 - UTC) */
export function tzOffset(ts: number, tz: string) {
  const p = parts(ts, tz)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - Math.floor(ts / 1000) * 1000
}
const pad = (n: number, w = 2) => String(n).padStart(w, '0')
/** 'YYYY-MM-DD' (tz 기준) */
export function localDate(ts: number, tz = calTz()) {
  const p = parts(ts, tz)
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`
}
/** 'YYYY-MM-DD' 의 tz 자정 (epoch ms) */
export function midnight(date: string, tz = calTz()) {
  const [y, m, d] = date.split('-').map(Number)
  const guess = Date.UTC(y, m - 1, d)
  let ts = guess - tzOffset(guess, tz)
  ts = guess - tzOffset(ts, tz)
  return ts
}
export function addDays(date: string, n: number) {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d) + n * 86400_000).toISOString().slice(0, 10)
}
export const isDateStr = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s)
/** 실제 시각 → 벽시계 시간을 UTC 필드로 갖는 가짜 시각 */
const toFloating = (ts: number, tz: string) => ts + tzOffset(ts, tz)
/** 벽시계(가짜 UTC) → 실제 시각 */
function fromFloating(f: number, tz: string) {
  let ts = f - tzOffset(f, tz)
  ts = f - tzOffset(ts, tz)
  return ts
}

/** 종일 일정의 배타적 끝 날짜 (end_at 이 자정이 아니어도 안전하게) */
export function allDayRange(startAt: number, endAt: number, tz = calTz()) {
  const s = localDate(startAt, tz)
  let e = addDays(localDate(Math.max(startAt, endAt - 1), tz), 1)
  if (e <= s) e = addDays(s, 1)
  return { startDate: s, endDate: e }
}

// ───────── 반복 규칙 ─────────
export interface Recurrence {
  rule: string
  exdates: number[]
}
const ALLOWED_FREQ = new Set([RRule.YEARLY, RRule.MONTHLY, RRule.WEEKLY, RRule.DAILY])

/** 'YYYYMMDD' 또는 'YYYYMMDDTHHMMSS(Z)' → epoch ms (Z 없으면 tz 로컬) */
function parseIcsStamp(s: string, tz: string): number | null {
  const m = s.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/)
  if (!m) return null
  const [, y, mo, d, h, mi, se, z] = m
  if (h === undefined) return midnight(`${y}-${mo}-${d}`, tz)
  const f = Date.UTC(+y, +mo - 1, +d, +h, +mi, +se)
  return z ? f : fromFloating(f, tz)
}

export function parseRecurrence(s: string | null | undefined, tz = calTz()): Recurrence | null {
  if (!s) return null
  let rule = ''
  const exdates: number[] = []
  for (const raw of s.split(/\r?\n/)) {
    const l = raw.trim()
    if (!l) continue
    if (/^EXDATE/i.test(l)) {
      for (const x of l.slice(l.indexOf(':') + 1).split(',')) {
        const t = parseIcsStamp(x, tz)
        if (t !== null) exdates.push(t)
      }
    } else if (/^RRULE:/i.test(l) || /^FREQ=/i.test(l)) rule = l.replace(/^RRULE:/i, '')
  }
  return rule ? { rule, exdates } : null
}

export function formatRecurrence(r: Recurrence | null): string | null {
  if (!r) return null
  const ex = [...new Set(r.exdates)].sort((a, b) => a - b)
  return ex.length ? `${r.rule}\nEXDATE:${ex.map(fmtUtc).join(',')}` : r.rule
}

/**
 * 사용자 입력 RRULE 검증/정규화.
 *  - DTSTART 등은 제거하고 FREQ 는 일/주/월/년만 허용
 *  - UNTIL: 종일 일정이면 날짜(YYYYMMDD), 시간 일정이면 그 날의 끝(로컬)을 UTC 로 (RFC 5545)
 */
export function normalizeRule(input: string, allDay: boolean, tz = calTz()): string {
  const line = input
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /^(RRULE:)?FREQ=/i.test(l))
  if (!line) throw badRequest('반복 규칙이 올바르지 않습니다')
  const body = line.replace(/^RRULE:/i, '').toUpperCase()
  let opts: any
  try {
    opts = RRule.parseString(body)
  } catch {
    throw badRequest('반복 규칙이 올바르지 않습니다')
  }
  if (opts.freq === undefined || !ALLOWED_FREQ.has(opts.freq)) throw badRequest('반복은 매일/매주/매월/매년만 지원합니다')
  const fields = body.split(';').filter((f) => f && !/^(DTSTART|TZID)/.test(f))
  return fields
    .map((f) => {
      if (!f.startsWith('UNTIL=')) return f
      const v = f.slice(6)
      const m = v.match(/^(\d{4})(\d{2})(\d{2})(T\d{6}Z?)?$/)
      if (!m) throw badRequest('반복 종료일이 올바르지 않습니다')
      // 시각이 붙어 있으면 그 시각의 로컬 날짜, 아니면 그 날짜
      const date = m[4] ? localDate(parseIcsStamp(v, tz)!, tz) : `${m[1]}-${m[2]}-${m[3]}`
      if (allDay) return `UNTIL=${ymd(date)}`
      if (m[4]?.endsWith('Z')) return `UNTIL=${v}`
      return `UNTIL=${fmtUtc(midnight(addDays(date, 1), tz) - 1000)}`
    })
    .join(';')
}

/** 반복 일정을 [rangeStart, rangeEnd) 와 겹치는 발생 시작 시각 목록으로 전개 */
export function expandOccurrences(e: Pick<EventRow, 'start_at' | 'end_at' | 'all_day' | 'rrule'>, rangeStart: number, rangeEnd: number, tz = calTz(), limit = 1000): number[] {
  const rec = parseRecurrence(e.rrule, tz)
  const dur = Math.max(0, e.end_at - e.start_at)
  if (!rec) return e.start_at < rangeEnd && (e.end_at > rangeStart || (dur === 0 && e.start_at >= rangeStart)) ? [e.start_at] : []
  let opts: any
  try {
    opts = RRule.parseString(rec.rule)
  } catch {
    return []
  }
  if (opts.freq === undefined) return []
  // UNTIL 이 UTC(Z) 면 벽시계로, 날짜만이면 이미 벽시계 자정
  if (opts.until && /UNTIL=\d{8}T\d{6}Z/i.test(rec.rule)) opts.until = new Date(toFloating(opts.until.getTime(), tz))
  const rule = new RRule({ ...opts, dtstart: new Date(toFloating(e.start_at, tz)) })
  const from = new Date(toFloating(rangeStart - dur, tz) - 86400_000)
  const to = new Date(toFloating(rangeEnd, tz) + 86400_000)
  const ex = new Set(rec.exdates)
  const out: number[] = []
  rule.between(from, to, true, (_d: Date, i: number) => i < limit).forEach((d: Date) => {
    const s = fromFloating(d.getTime(), tz)
    if (ex.has(s)) return
    const end = occurrenceEnd(e, s, tz)
    if (s < rangeEnd && (end > rangeStart || (end === s && s >= rangeStart))) out.push(s)
  })
  return out
}

/** 발생 시작 시각에 대응하는 끝 시각 (종일은 날짜 수 유지) */
export function occurrenceEnd(e: Pick<EventRow, 'start_at' | 'end_at' | 'all_day'>, occStart: number, tz = calTz()) {
  if (!e.all_day) return occStart + (e.end_at - e.start_at)
  const { startDate, endDate } = allDayRange(e.start_at, e.end_at, tz)
  const days = Math.max(1, Math.round((Date.UTC(+endDate.slice(0, 4), +endDate.slice(5, 7) - 1, +endDate.slice(8, 10)) - Date.UTC(+startDate.slice(0, 4), +startDate.slice(5, 7) - 1, +startDate.slice(8, 10))) / 86400_000))
  return midnight(addDays(localDate(occStart, tz), days), tz)
}

/** 사람이 읽는 반복 설명 */
export function describeRule(rule: string | null | undefined): string | null {
  const rec = parseRecurrence(rule)
  if (!rec) return null
  const r = rec.rule.toUpperCase()
  const by = r.match(/BYDAY=([^;]+)/)?.[1]
  const interval = Number(r.match(/INTERVAL=(\d+)/)?.[1] ?? 1)
  const n = interval > 1 ? `${interval}` : ''
  let s = '반복'
  if (r.includes('FREQ=DAILY')) s = n ? `${n}일마다` : '매일'
  else if (r.includes('FREQ=WEEKLY')) {
    if (by === 'MO,TU,WE,TH,FR') s = '평일마다'
    else if (by) {
      const names: Record<string, string> = { MO: '월', TU: '화', WE: '수', TH: '목', FR: '금', SA: '토', SU: '일' }
      s = `${n ? `${n}주마다` : '매주'} ${by.split(',').map((d) => names[d.replace(/^[+-]?\d+/, '')] ?? d).join('·')}요일`
    } else s = n ? `${n}주마다` : '매주'
  } else if (r.includes('FREQ=MONTHLY')) s = n ? `${n}개월마다` : '매월'
  else if (r.includes('FREQ=YEARLY')) s = n ? `${n}년마다` : '매년'
  const until = r.match(/UNTIL=(\d{4})(\d{2})(\d{2})/)
  const count = r.match(/COUNT=(\d+)/)
  if (until) s += ` (${until[1]}.${until[2]}.${until[3]}까지)`
  else if (count) s += ` (${count[1]}회)`
  return s
}

// ───────── iCalendar 생성 ─────────
export function fmtUtc(ts: number) {
  return new Date(ts).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
}
function fmtLocal(ts: number, tz: string) {
  const p = parts(ts, tz)
  return `${p.year}${pad(p.month)}${pad(p.day)}T${pad(p.hour % 24)}${pad(p.minute)}${pad(p.second)}`
}
const ymd = (date: string) => date.replace(/-/g, '')
export function icsEscape(s: string) {
  return s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n')
}
/** 75 옥텟 줄 접기 (UTF-8 멀티바이트 문자를 자르지 않음) */
function fold(line: string) {
  if (Buffer.byteLength(line) <= 75) return line
  const out: string[] = []
  let cur = ''
  let bytes = 0
  let limit = 75
  for (const ch of line) {
    const b = Buffer.byteLength(ch)
    if (bytes + b > limit) {
      out.push(cur)
      cur = ''
      bytes = 0
      limit = 74 // 이어지는 줄은 앞에 공백 1바이트
    }
    cur += ch
    bytes += b
  }
  out.push(cur)
  return out.join('\r\n ')
}
function fmtOffset(ms: number) {
  const sign = ms < 0 ? '-' : '+'
  const m = Math.round(Math.abs(ms) / 60000)
  return `${sign}${pad(Math.floor(m / 60))}${pad(m % 60)}`
}

/** 회사 시간대 VTIMEZONE (DST 가 있으면 올해 전환 시점으로 연간 규칙 생성) */
function vtimezone(tz: string): string[] {
  const year = new Date().getUTCFullYear()
  const jan = tzOffset(Date.UTC(year, 0, 1), tz)
  const jul = tzOffset(Date.UTC(year, 6, 1), tz)
  const lines = ['BEGIN:VTIMEZONE', `TZID:${tz}`]
  if (jan === jul) {
    lines.push('BEGIN:STANDARD', 'DTSTART:19700101T000000', `TZOFFSETFROM:${fmtOffset(jan)}`, `TZOFFSETTO:${fmtOffset(jan)}`, 'END:STANDARD')
  } else {
    // 하루 단위로 훑고 시간 단위로 좁혀 전환 시점을 찾는다
    let prevOff = tzOffset(Date.UTC(year, 0, 1), tz)
    for (let t = Date.UTC(year, 0, 1) + 86400_000; t < Date.UTC(year + 1, 0, 1); t += 86400_000) {
      const off = tzOffset(t, tz)
      if (off === prevOff) continue
      let lo = t - 86400_000
      let hi = t
      while (hi - lo > 60_000) {
        const mid = Math.floor((lo + hi) / 2 / 60_000) * 60_000
        if (tzOffset(mid, tz) === prevOff) lo = mid
        else hi = mid
      }
      const localBefore = new Date(hi + prevOff) // 전환 직전 벽시계
      const month = localBefore.getUTCMonth() + 1
      const day = localBefore.getUTCDate()
      const dow = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][localBefore.getUTCDay()]
      const daysInMonth = new Date(Date.UTC(localBefore.getUTCFullYear(), month, 0)).getUTCDate()
      const nth = day + 7 > daysInMonth ? -1 : Math.ceil(day / 7)
      const comp = off > prevOff ? 'DAYLIGHT' : 'STANDARD'
      lines.push(
        `BEGIN:${comp}`,
        `DTSTART:${fmtUtc(hi + prevOff).replace('Z', '')}`,
        `TZOFFSETFROM:${fmtOffset(prevOff)}`,
        `TZOFFSETTO:${fmtOffset(off)}`,
        `RRULE:FREQ=YEARLY;BYMONTH=${month};BYDAY=${nth}${dow}`,
        `END:${comp}`,
      )
      prevOff = off
    }
  }
  lines.push('END:VTIMEZONE')
  return lines
}

export interface IcsItem {
  uid: string
  title: string
  description?: string | null
  location?: string | null
  startAt: number
  endAt: number
  allDay: boolean
  rrule?: string | null
  createdAt?: number | null
  updatedAt?: number | null
  url?: string | null
  transparent?: boolean
  private?: boolean
}

export function buildIcs(calName: string, items: IcsItem[], tz = calTz()): string {
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//NASlack//Calendar//KO',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${icsEscape(calName)}`,
    `X-WR-TIMEZONE:${tz}`,
    'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
    'X-PUBLISHED-TTL:PT15M',
  ]
  const needTz = items.some((i) => i.rrule && !i.allDay)
  if (needTz) lines.push(...vtimezone(tz))
  const stamp = fmtUtc(now())
  for (const it of items) {
    const rec = parseRecurrence(it.rrule, tz)
    lines.push('BEGIN:VEVENT', `UID:${it.uid}`, `DTSTAMP:${stamp}`)
    if (it.createdAt) lines.push(`CREATED:${fmtUtc(it.createdAt)}`)
    if (it.updatedAt) lines.push(`LAST-MODIFIED:${fmtUtc(it.updatedAt)}`)
    if (it.allDay) {
      const { startDate, endDate } = allDayRange(it.startAt, it.endAt, tz)
      lines.push(`DTSTART;VALUE=DATE:${ymd(startDate)}`, `DTEND;VALUE=DATE:${ymd(endDate)}`)
    } else if (rec) {
      lines.push(`DTSTART;TZID=${tz}:${fmtLocal(it.startAt, tz)}`, `DTEND;TZID=${tz}:${fmtLocal(it.endAt, tz)}`)
    } else {
      lines.push(`DTSTART:${fmtUtc(it.startAt)}`, `DTEND:${fmtUtc(Math.max(it.endAt, it.startAt))}`)
    }
    if (rec) {
      lines.push(`RRULE:${rec.rule}`)
      if (rec.exdates.length) {
        lines.push(
          it.allDay
            ? `EXDATE;VALUE=DATE:${rec.exdates.map((t) => ymd(localDate(t, tz))).join(',')}`
            : `EXDATE;TZID=${tz}:${rec.exdates.map((t) => fmtLocal(t, tz)).join(',')}`,
        )
      }
    }
    lines.push(`SUMMARY:${icsEscape(it.title)}`)
    if (it.description) lines.push(`DESCRIPTION:${icsEscape(it.description)}`)
    if (it.location) lines.push(`LOCATION:${icsEscape(it.location)}`)
    if (it.url) lines.push(`URL:${it.url}`)
    if (it.private) lines.push('CLASS:PRIVATE')
    lines.push('STATUS:CONFIRMED', `TRANSP:${it.transparent ? 'TRANSPARENT' : 'OPAQUE'}`, 'END:VEVENT')
  }
  lines.push('END:VCALENDAR')
  return lines.map(fold).join('\r\n') + '\r\n'
}

/** 외부에 노출할 절대 URL 기준 (요청이 있으면 그 host) */
export function baseUrl(req?: { protocol: string; host: string }) {
  if (config.publicUrl) return config.publicUrl.replace(/\/+$/, '')
  if (req) return `${req.protocol}://${req.host}`
  return `http://${config.lanIp}:${config.port}`
}

// ───────── 외부 일정 반영 (ICS / Google 공통) ─────────
interface ExtItem {
  externalId: string
  etag?: string | null
  /** Google: 반복 일정 발생이면 원본(마스터) 일정 id */
  master?: string | null
  title: string
  description: string | null
  location: string | null
  startAt: number
  endAt: number
  allDay: boolean
}

function upsertExternal(
  cal: CalendarRow,
  items: ExtItem[],
  source: 'ics' | 'google',
  opts: { windowStart?: number; windowEnd?: number; keep?: (row: EventRow) => boolean } = {},
) {
  const stats = { added: 0, updated: 0, removed: 0 }
  const toIndex: string[] = []
  const toUnindex: string[] = []
  q.tx(() => {
    const existing = new Map(
      q.all<EventRow>('SELECT * FROM events WHERE calendar_id=? AND external_id IS NOT NULL', [cal.id]).map((r) => [r.external_id!, r]),
    )
    const seen = new Set<string>()
    for (const it of items) {
      if (seen.has(it.externalId)) continue
      seen.add(it.externalId)
      const row = existing.get(it.externalId)
      const patch = {
        title: it.title.slice(0, 500) || '(제목 없음)',
        description: it.description || null,
        location: it.location || null,
        start_at: it.startAt,
        end_at: Math.max(it.endAt, it.startAt),
        all_day: it.allDay ? 1 : 0,
      }
      if (!row) {
        const id = newId('ev_')
        insert('events', {
          id,
          calendar_id: cal.id,
          owner_id: cal.owner_id,
          ...patch,
          source,
          external_id: it.externalId,
          external_etag: it.etag ?? null,
          created_at: now(),
          updated_at: now(),
        })
        stats.added++
        toIndex.push(id)
        continue
      }
      // 로컬 변경이 아직 Google 에 반영되지 않았거나(dirty) 로컬 삭제 대기 중이면 덮어쓰지 않는다
      if (row.deleted || row.external_etag === DIRTY) continue
      if (it.etag && row.external_etag === it.etag) continue
      const changed =
        row.title !== patch.title ||
        (row.description ?? null) !== patch.description ||
        (row.location ?? null) !== patch.location ||
        row.start_at !== patch.start_at ||
        row.end_at !== patch.end_at ||
        row.all_day !== patch.all_day
      if (changed) {
        update('events', { id: row.id }, { ...patch, external_etag: it.etag ?? null, updated_at: now() })
        stats.updated++
        toIndex.push(row.id)
      } else if (it.etag && row.external_etag !== it.etag) {
        update('events', { id: row.id }, { external_etag: it.etag })
      }
    }
    // 사라진 일정 삭제
    for (const row of existing.values()) {
      if (seen.has(row.external_id!)) continue
      if (row.external_etag === DIRTY || row.deleted) continue
      if (opts.windowStart !== undefined && !(row.end_at > opts.windowStart && row.start_at < (opts.windowEnd ?? Infinity))) continue
      if (opts.keep?.(row)) continue
      q.run('DELETE FROM events WHERE id=?', [row.id])
      q.run('DELETE FROM event_attendees WHERE event_id=?', [row.id])
      stats.removed++
      toUnindex.push(row.id)
    }
  })
  for (const id of toIndex) queueIndex('event', id, 2000)
  for (const id of toUnindex) removeFromIndex('event', id)
  return stats
}

// ───────── ICS 구독 ─────────
const MAX_ICS_BYTES = 30 * 1024 * 1024

export function normalizeIcsUrl(url: string) {
  const u = url.trim().replace(/^webcal:\/\//i, 'https://')
  let parsed: URL
  try {
    parsed = new URL(u)
  } catch {
    throw badRequest('올바른 URL 이 아닙니다')
  }
  if (!/^https?:$/.test(parsed.protocol)) throw badRequest('http(s) 또는 webcal 주소만 구독할 수 있습니다')
  return parsed.toString()
}

async function fetchIcs(url: string): Promise<string> {
  const res = await fetch(normalizeIcsUrl(url), {
    headers: { 'user-agent': 'NASlack-Calendar/1.0', accept: 'text/calendar, text/plain, */*' },
    signal: AbortSignal.timeout(30_000),
    redirect: 'follow',
  }).catch((e: any) => {
    throw new Error(`캘린더 주소에 연결할 수 없습니다 (${e?.cause?.code ?? e?.name ?? e?.message ?? e})`)
  })
  if (!res.ok) throw new Error(`캘린더를 가져오지 못했습니다 (HTTP ${res.status})`)
  const len = Number(res.headers.get('content-length') ?? 0)
  if (len > MAX_ICS_BYTES) throw new Error('캘린더 파일이 너무 큽니다')
  const text = await res.text()
  if (text.length > MAX_ICS_BYTES) throw new Error('캘린더 파일이 너무 큽니다')
  if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error('iCalendar(ICS) 형식이 아닙니다')
  return text
}

const paramVal = (v: unknown): string => {
  if (v == null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'object' && v && 'val' in (v as any)) return String((v as any).val ?? '')
  return String(v)
}
/** node-ical 의 종일 날짜는 서버 로컬 자정 Date */
const serverLocalDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

function icalTimes(start: Date, end: Date | undefined, fullDay: boolean, tz: string) {
  if (fullDay) {
    const sd = serverLocalDate(start)
    let ed = end ? serverLocalDate(end) : addDays(sd, 1)
    if (ed <= sd) ed = addDays(sd, 1)
    return { startAt: midnight(sd, tz), endAt: midnight(ed, tz), allDay: true }
  }
  const s = start.getTime()
  const e = end ? end.getTime() : s
  return { startAt: s, endAt: Math.max(s, e), allDay: false }
}

export function parseIcsItems(text: string, tz = calTz()): ExtItem[] {
  const data = ical.sync.parseICS(text)
  const from = new Date(now() - 180 * 86400_000)
  const to = new Date(now() + 400 * 86400_000)
  const oldest = now() - 400 * 86400_000
  const items: ExtItem[] = []
  for (const [key, comp] of Object.entries(data)) {
    const ev = comp as any
    if (!ev || ev.type !== 'VEVENT' || !ev.start) continue
    if (String(ev.status ?? '').toUpperCase() === 'CANCELLED') continue
    const uid = String(ev.uid ?? key)
    const base = { title: paramVal(ev.summary).trim(), description: paramVal(ev.description).trim() || null, location: paramVal(ev.location).trim() || null }
    if (ev.rrule) {
      let instances: any[] = []
      try {
        instances = ical.expandRecurringEvent(ev, { from, to, includeOverrides: true, excludeExdates: true })
      } catch {
        instances = []
      }
      for (const inst of instances.slice(0, 2000)) {
        if (String(inst.event?.status ?? '').toUpperCase() === 'CANCELLED') continue
        const key2 = inst.event?.recurrenceid ? new Date(inst.event.recurrenceid).toISOString() : new Date(inst.start).toISOString()
        items.push({
          externalId: `${uid}#${key2}`,
          title: paramVal(inst.summary ?? ev.summary).trim(),
          description: paramVal(inst.event?.description ?? ev.description).trim() || null,
          location: paramVal(inst.event?.location ?? ev.location).trim() || null,
          ...icalTimes(inst.start, inst.end, !!inst.isFullDay, tz),
        })
      }
      continue
    }
    const fullDay = ev.datetype === 'date' || !!ev.start.dateOnly
    const t = icalTimes(ev.start, ev.end, fullDay, tz)
    if (t.endAt < oldest) continue
    const rid = ev.recurrenceid ? `#${new Date(ev.recurrenceid).toISOString()}` : ''
    items.push({ externalId: `${uid}${rid}`, ...base, ...t })
  }
  return items
}

async function syncIcs(cal: CalendarRow) {
  if (!cal.ics_url) throw new NoRetryError('구독 URL 이 없습니다')
  const text = await fetchIcs(cal.ics_url)
  const items = parseIcsItems(text)
  return upsertExternal(cal, items, 'ics')
}

// ───────── 동시 실행 방지 (캘린더 단위) ─────────
const locks = new Map<string, Promise<unknown>>()
function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(fn)
  const tail = run.catch(() => {})
  locks.set(key, tail)
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key)
  })
  return run
}

/** ICS / Google 캘린더 동기화 (작업 큐 + 수동 동기화 공용) */
export function syncCalendar(calendarId: string) {
  return withLock(calendarId, async () => {
    const cal = getCalendar(calendarId)
    if (!cal) return { added: 0, updated: 0, removed: 0 }
    try {
      let stats = { added: 0, updated: 0, removed: 0 }
      if (cal.kind === 'ics') stats = await syncIcs(cal)
      else if (cal.kind === 'google') stats = await syncGoogle(cal)
      else return stats
      update('calendars', { id: cal.id }, { last_synced_at: now(), last_error: null })
      if (cal.owner_id) sendToUser(cal.owner_id, 'calendar.changed', { calendarId: cal.id, sync: stats })
      return stats
    } catch (e: any) {
      const msg = String(e?.message ?? e).slice(0, 500)
      q.run('UPDATE calendars SET last_error=? WHERE id=?', [msg, cal.id])
      if (cal.owner_id) sendToUser(cal.owner_id, 'calendar.changed', { calendarId: cal.id, error: msg })
      throw e
    }
  })
}

// ───────── Google Calendar ─────────
const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token'
const GOOGLE_API = 'https://www.googleapis.com/calendar/v3'
export const GOOGLE_SCOPES = ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.readonly']

export const googleConfigured = () => {
  const g = settings().google
  return !!(g?.clientId?.trim() && g?.clientSecret?.trim())
}
function googleCreds() {
  if (!googleConfigured()) throw new HttpError(400, '관리자가 Google OAuth 클라이언트(ID/보안 비밀)를 아직 설정하지 않았습니다', 'google_not_configured')
  const g = settings().google
  return { clientId: g.clientId.trim(), clientSecret: g.clientSecret.trim() }
}

export function googleAuthUrl(state: string, redirectUri: string) {
  const { clientId } = googleCreds()
  const p = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  })
  return `${GOOGLE_AUTH}?${p.toString()}`
}

interface TokenResponse {
  access_token: string
  expires_in?: number
  refresh_token?: string
  scope?: string
  token_type?: string
  error?: string
  error_description?: string
}

async function tokenRequest(body: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
    signal: AbortSignal.timeout(20_000),
  })
  const data = (await res.json().catch(() => ({}))) as TokenResponse
  if (!res.ok || !data.access_token) {
    const err: any = new Error(`Google 인증 실패: ${data.error_description ?? data.error ?? `HTTP ${res.status}`}`)
    err.oauthError = data.error
    throw err
  }
  return data
}

interface TokenRow {
  user_id: string
  provider: string
  access_token: string | null
  refresh_token: string | null
  expires_at: number | null
  scope: string | null
  account_email: string | null
}
export const getGoogleToken = (userId: string) => q.get<TokenRow>("SELECT * FROM oauth_tokens WHERE user_id=? AND provider='google'", [userId])

async function accessToken(userId: string, force = false): Promise<string> {
  const t = getGoogleToken(userId)
  if (!t) throw new NoRetryError('Google 계정이 연결되어 있지 않습니다')
  if (!force && t.access_token && (t.expires_at ?? 0) > now() + 60_000) return t.access_token
  if (!t.refresh_token) throw new NoRetryError('Google 연결이 만료되었습니다. 캘린더에서 다시 연결해 주세요')
  const { clientId, clientSecret } = googleCreds()
  try {
    const r = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: clientId, client_secret: clientSecret })
    q.run("UPDATE oauth_tokens SET access_token=?, expires_at=?, scope=COALESCE(?, scope) WHERE user_id=? AND provider='google'", [
      r.access_token,
      now() + (r.expires_in ?? 3600) * 1000,
      r.scope ?? null,
      userId,
    ])
    return r.access_token
  } catch (e: any) {
    if (e?.oauthError === 'invalid_grant') throw new NoRetryError('Google 연결이 만료되었거나 해제되었습니다. 캘린더에서 다시 연결해 주세요')
    throw e
  }
}

class GoogleApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}

async function gapi<T = any>(userId: string, method: string, path: string, body?: unknown, retried = false): Promise<T> {
  const token = await accessToken(userId, retried)
  const res = await fetch(`${GOOGLE_API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  })
  if (res.status === 401 && !retried) return gapi<T>(userId, method, path, body, true)
  if (res.status === 204) return undefined as T
  const text = await res.text()
  const data = text ? parseJSON<any>(text, {}) : {}
  if (!res.ok) throw new GoogleApiError(res.status, `Google Calendar API 오류 (${res.status}): ${data?.error?.message ?? res.statusText}`)
  return data as T
}

/** OAuth 코드 교환 → 토큰 저장 → 'google' 캘린더 생성/갱신 */
export async function connectGoogle(userId: string, code: string, redirectUri: string) {
  const { clientId, clientSecret } = googleCreds()
  const r = await tokenRequest({ grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri })
  const prev = getGoogleToken(userId)
  q.run(
    `INSERT INTO oauth_tokens(user_id,provider,access_token,refresh_token,expires_at,scope,account_email) VALUES(?,?,?,?,?,?,?)
     ON CONFLICT(user_id,provider) DO UPDATE SET access_token=excluded.access_token, refresh_token=COALESCE(excluded.refresh_token, oauth_tokens.refresh_token),
       expires_at=excluded.expires_at, scope=excluded.scope`,
    [userId, 'google', r.access_token, r.refresh_token ?? prev?.refresh_token ?? null, now() + (r.expires_in ?? 3600) * 1000, r.scope ?? GOOGLE_SCOPES.join(' '), prev?.account_email ?? null],
  )
  // 기본 캘린더 id = 계정 이메일
  let email: string | null = null
  try {
    const primary = await gapi<{ id: string; summary?: string }>(userId, 'GET', '/calendars/primary')
    email = primary?.id ?? null
  } catch {}
  if (email) q.run("UPDATE oauth_tokens SET account_email=? WHERE user_id=? AND provider='google'", [email, userId])
  let cal = q.get<CalendarRow>("SELECT * FROM calendars WHERE owner_id=? AND kind='google' ORDER BY created_at LIMIT 1", [userId])
  if (!cal) {
    const id = newId('cal_')
    insert('calendars', {
      id,
      owner_id: userId,
      name: email ? `Google (${email})` : 'Google 캘린더',
      color: '#ea4335',
      kind: 'google',
      visibility: 'busy',
      google_calendar_id: 'primary',
      sync_state: JSON.stringify({ email }),
      created_at: now(),
    })
    cal = getCalendar(id)!
  } else {
    update('calendars', { id: cal.id }, { last_error: null, sync_state: JSON.stringify({ email }) })
  }
  return cal
}

export async function disconnectGoogle(userId: string) {
  const t = getGoogleToken(userId)
  if (t?.refresh_token || t?.access_token) {
    // 토큰 폐기 (실패해도 로컬 연결은 해제)
    await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(t.refresh_token ?? t.access_token!)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => {})
  }
  const cals = q.all<CalendarRow>("SELECT * FROM calendars WHERE owner_id=? AND kind='google'", [userId])
  for (const c of cals) purgeCalendar(c.id)
  q.run("DELETE FROM oauth_tokens WHERE user_id=? AND provider='google'", [userId])
  return cals.length
}

/** 캘린더와 그 일정을 모두 삭제 (색인 포함) */
export function purgeCalendar(calendarId: string) {
  const ids = q.all<{ id: string }>('SELECT id FROM events WHERE calendar_id=?', [calendarId]).map((r) => r.id)
  q.tx(() => {
    q.run('DELETE FROM event_attendees WHERE event_id IN (SELECT id FROM events WHERE calendar_id=?)', [calendarId])
    q.run('DELETE FROM events WHERE calendar_id=?', [calendarId])
    q.run('DELETE FROM calendars WHERE id=?', [calendarId])
  })
  for (const id of ids) removeFromIndex('event', id)
}

interface GEvent {
  id: string
  etag?: string
  status?: string
  summary?: string
  description?: string
  location?: string
  start?: { date?: string; dateTime?: string; timeZone?: string }
  end?: { date?: string; dateTime?: string; timeZone?: string }
  recurringEventId?: string
}

function gToItem(g: GEvent, tz: string): ExtItem | null {
  if (!g.start) return null
  const allDay = !!g.start.date
  let startAt: number
  let endAt: number
  if (allDay) {
    startAt = midnight(g.start.date!, tz)
    const ed = g.end?.date && g.end.date > g.start.date! ? g.end.date : addDays(g.start.date!, 1)
    endAt = midnight(ed, tz)
  } else {
    startAt = Date.parse(g.start.dateTime!)
    endAt = g.end?.dateTime ? Date.parse(g.end.dateTime) : startAt
    if (!Number.isFinite(startAt)) return null
    if (!Number.isFinite(endAt)) endAt = startAt
  }
  return { externalId: g.id, etag: g.etag ?? null, master: g.recurringEventId ?? null, title: g.summary ?? '(제목 없음)', description: g.description ?? null, location: g.location ?? null, startAt, endAt, allDay }
}

async function syncGoogle(cal: CalendarRow) {
  if (!cal.owner_id) throw new NoRetryError('소유자가 없는 Google 캘린더입니다')
  if (!googleConfigured()) throw new NoRetryError('관리자 설정에서 Google OAuth 가 설정되어 있지 않아 동기화할 수 없습니다')
  // 1) 아직 반영되지 않은 로컬 변경을 먼저 올린다
  const pending = q.all<{ id: string }>('SELECT id FROM events WHERE calendar_id=? AND (external_etag=? OR deleted=1 OR external_id IS NULL)', [cal.id, DIRTY])
  for (const p of pending) await pushGoogleEventUnlocked(p.id).catch((e) => console.warn('[calendar] google push 실패', p.id, e?.message ?? e))
  // 2) Google → 로컬
  const tz = calTz()
  const windowStart = now() - 30 * 86400_000
  const windowEnd = now() + 180 * 86400_000
  const gid = encodeURIComponent(cal.google_calendar_id || 'primary')
  const items: ExtItem[] = []
  const masters = new Set<string>()
  let pageToken: string | undefined
  let pages = 0
  do {
    const p = new URLSearchParams({
      timeMin: new Date(windowStart).toISOString(),
      timeMax: new Date(windowEnd).toISOString(),
      singleEvents: 'true',
      maxResults: '2500',
      showDeleted: 'false',
    })
    if (pageToken) p.set('pageToken', pageToken)
    const r = await gapi<{ items?: GEvent[]; nextPageToken?: string }>(cal.owner_id, 'GET', `/calendars/${gid}/events?${p.toString()}`)
    for (const g of r.items ?? []) {
      if (g.status === 'cancelled') continue
      if (g.recurringEventId) masters.add(g.recurringEventId)
      const it = gToItem(g, tz)
      if (it) items.push(it)
    }
    pageToken = r.nextPageToken
  } while (pageToken && ++pages < 20)
  // 로컬에서 만든 반복 일정(마스터)은 로컬 시리즈로 유지하고 Google 의 개별 발생은 가져오지 않는다
  const localMasters = new Set(
    q.all<{ external_id: string }>('SELECT external_id FROM events WHERE calendar_id=? AND rrule IS NOT NULL AND external_id IS NOT NULL AND deleted=0', [cal.id]).map((r) => r.external_id),
  )
  const filtered = items.filter((it) => !(it.master && localMasters.has(it.master)))
  return upsertExternal(cal, filtered, 'google', {
    windowStart,
    windowEnd,
    keep: (row) => !!row.rrule && masters.has(row.external_id!),
  })
}

function googleBody(e: EventRow, tz: string) {
  let description = e.description ?? ''
  if (e.meeting_id) {
    const url = `${baseUrl()}/meet/${e.meeting_id}`
    if (!description.includes(url)) description = `${description}${description ? '\n\n' : ''}화상회의: ${url}`
  }
  const rec = parseRecurrence(e.rrule, tz)
  const body: Record<string, unknown> = { summary: e.title, description, location: e.location ?? '' }
  if (e.all_day) {
    const { startDate, endDate } = allDayRange(e.start_at, e.end_at, tz)
    body.start = { date: startDate, dateTime: null }
    body.end = { date: endDate, dateTime: null }
  } else {
    body.start = { dateTime: new Date(e.start_at).toISOString(), timeZone: tz, date: null }
    body.end = { dateTime: new Date(Math.max(e.end_at, e.start_at)).toISOString(), timeZone: tz, date: null }
  }
  if (rec) {
    const lines = [`RRULE:${rec.rule}`]
    if (rec.exdates.length)
      lines.push(
        e.all_day
          ? `EXDATE;VALUE=DATE:${rec.exdates.map((t) => ymd(localDate(t, tz))).join(',')}`
          : `EXDATE;TZID=${tz}:${rec.exdates.map((t) => fmtLocal(t, tz)).join(',')}`,
      )
    body.recurrence = lines
  }
  if (e.visibility === 'private') body.visibility = 'private'
  return body
}

/** 로컬 일정 1건을 Google 로 반영 (생성/수정/삭제) */
export function pushGoogleEvent(eventId: string) {
  const e = getEventRow(eventId)
  if (!e) return Promise.resolve()
  return withLock(e.calendar_id, () => pushGoogleEventUnlocked(eventId))
}

async function pushGoogleEventUnlocked(eventId: string) {
  const e = getEventRow(eventId)
  if (!e) return
  const cal = getCalendar(e.calendar_id)
  if (!cal || cal.kind !== 'google' || !cal.owner_id) return
  if (!googleConfigured()) throw new NoRetryError('Google OAuth 가 설정되어 있지 않습니다')
  const gid = encodeURIComponent(cal.google_calendar_id || 'primary')
  const tz = calTz()
  if (e.deleted) {
    if (e.external_id) {
      try {
        await gapi(cal.owner_id, 'DELETE', `/calendars/${gid}/events/${encodeURIComponent(e.external_id)}`)
      } catch (err) {
        if (!(err instanceof GoogleApiError && (err.status === 404 || err.status === 410))) throw err
      }
    }
    q.run('DELETE FROM event_attendees WHERE event_id=?', [e.id])
    q.run('DELETE FROM events WHERE id=?', [e.id])
    return
  }
  const body = googleBody(e, tz)
  let res: GEvent | undefined
  if (e.external_id) {
    try {
      res = await gapi<GEvent>(cal.owner_id, 'PATCH', `/calendars/${gid}/events/${encodeURIComponent(e.external_id)}`, body)
    } catch (err) {
      if (!(err instanceof GoogleApiError && (err.status === 404 || err.status === 410))) throw err
      res = undefined // Google 쪽에서 지워졌으면 새로 만든다
    }
  }
  if (!res) {
    const { date: _d1, ...start } = body.start as any
    const { date: _d2, ...end } = body.end as any
    const insertBody = e.all_day ? { ...body, start: { date: (body.start as any).date }, end: { date: (body.end as any).date } } : { ...body, start, end }
    res = await gapi<GEvent>(cal.owner_id, 'POST', `/calendars/${gid}/events`, insertBody)
  }
  // 그 사이 다시 수정되었으면 dirty 를 유지 (다음 push 에서 반영)
  const cur = getEventRow(e.id)
  if (!cur) return
  const stillSame = (cur.updated_at ?? 0) === (e.updated_at ?? 0)
  q.run('UPDATE events SET external_id=?, external_etag=? WHERE id=?', [res!.id, stillSame ? (res!.etag ?? null) : DIRTY, e.id])
}

/** 다른 캘린더로 옮겨진 일정의 원격 사본 삭제 */
export async function deleteRemoteGoogleEvent(calendarId: string, externalId: string) {
  const cal = getCalendar(calendarId)
  if (!cal || cal.kind !== 'google' || !cal.owner_id) return
  const gid = encodeURIComponent(cal.google_calendar_id || 'primary')
  await withLock(calendarId, async () => {
    try {
      await gapi(cal.owner_id!, 'DELETE', `/calendars/${gid}/events/${encodeURIComponent(externalId)}`)
    } catch (err) {
      if (!(err instanceof GoogleApiError && (err.status === 404 || err.status === 410))) throw err
    }
  })
}
