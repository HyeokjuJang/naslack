import { q, parseJSON } from '../db'
import { now, TZ } from '../lib/util'
import { sendToUser } from '../lib/realtime'
import { botDm, getMessage, notifyUser, postMessage } from './chat'
import { unfurlMessage } from './unfurl'

// ───────── 시간대 계산 (서버에 tz 라이브러리가 없어 Intl 로 처리) ─────────
function tzParts(ts: number, tz: string) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' })
  const p = Object.fromEntries(f.formatToParts(new Date(ts)).map((x) => [x.type, x.value]))
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second, wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) }
}
function tzOffset(ts: number, tz: string) {
  const p = tzParts(ts, tz)
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ts / 1000) * 1000
}
/** tz 의 벽시계 시각 → epoch ms */
export function zoned(y: number, m: number, d: number, h: number, mi: number, tz: string) {
  const guess = Date.UTC(y, m - 1, d, h, mi)
  let ts = guess - tzOffset(guess, tz)
  ts = guess - tzOffset(ts, tz)
  return ts
}

const DAYS: Record<string, number> = { 일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6 }

/**
 * "10분 뒤 회의 준비", "내일 오전 9시 보고서", "금요일 3시 배포", "15:30 전화", "in 2 hours" 같은 문장에서
 * 시각을 뽑는다. 시각 부분을 뺀 나머지를 rest 로 돌려준다. 못 찾으면 null.
 */
export function parseWhen(input: string, tz = TZ, base = now()): { at: number; rest: string } | null {
  let s = ` ${input.trim()} `
  const take = (re: RegExp) => {
    const m = re.exec(s)
    if (m) s = s.slice(0, m.index) + ' ' + s.slice(m.index + m[0].length)
    return m
  }
  // 상대 시간
  const rel = take(/\s(\d+(?:\.\d+)?)\s*(초|분|시간|일|주)\s*(?:뒤에?|후에?|있다가)?(?=\s)/) ?? take(/\sin\s+(\d+(?:\.\d+)?)\s*(sec|secs|seconds?|min|mins|minutes?|h|hrs?|hours?|d|days?|w|weeks?)(?=\s)/i)
  if (rel) {
    const n = Number(rel[1])
    const unit = rel[2].toLowerCase()
    const ms = /^(초|s)/.test(unit) ? 1000 : /^(분|m)/.test(unit) ? 60_000 : /^(시간|h)/.test(unit) ? 3600_000 : /^(일|d)/.test(unit) ? 86400_000 : 7 * 86400_000
    return { at: base + Math.round(n * ms), rest: s.replace(/\s+/g, ' ').trim() }
  }

  const today = tzParts(base, tz)
  let dayOffset: number | null = null
  const dayWord = take(/\s(오늘|내일|모레|글피|tomorrow|today)(?=\s)/i)
  if (dayWord) dayOffset = { 오늘: 0, today: 0, 내일: 1, tomorrow: 1, 모레: 2, 글피: 3 }[dayWord[1].toLowerCase() as '오늘'] ?? 0
  const week = take(/\s(다음\s*주|담주|이번\s*주)\s*([일월화수목금토])요일(?=\s)/) ?? take(/\s([일월화수목금토])요일(?=\s)/)
  let weekly = false
  if (week) {
    const target = DAYS[week[2] ?? week[1]]
    const monIdx = (d: number) => (d + 6) % 7 // 월=0 … 일=6
    if (week[2] && /다음|담/.test(week[1])) dayOffset = (7 - monIdx(today.wd)) + monIdx(target) // 다음 주 월요일 + 요일
    else if (week[2]) dayOffset = monIdx(target) - monIdx(today.wd) // 이번 주
    else {
      dayOffset = (target - today.wd + 7) % 7
      weekly = true // "금요일 9시" 가 이미 지났으면 다음 주
    }
  }
  const dateM = take(/\s(\d{1,2})[/.월]\s*(\d{1,2})일?(?=\s)/)

  let hour: number | null = null
  let minute = 0
  const hm = take(/\s(오전|오후|아침|저녁|밤|새벽|am|pm)?\s*(\d{1,2}):(\d{2})\s*(am|pm)?(?=\s)/i) ?? take(/\s(오전|오후|아침|저녁|밤|새벽)?\s*(\d{1,2})시\s*(?:(\d{1,2})분|(반))?(?:에)?(?=\s)/)
  if (hm) {
    hour = Number(hm[2])
    minute = hm[3] === undefined ? (hm[4] === '반' ? 30 : 0) : /^\d+$/.test(hm[3]) ? Number(hm[3]) : 0
    const ap = (hm[1] ?? (typeof hm[4] === 'string' && /am|pm/i.test(hm[4]) ? hm[4] : '')).toLowerCase()
    if (/오후|저녁|밤|pm/.test(ap) && hour < 12) hour += 12
    if (/오전|새벽|아침|am/.test(ap) && hour === 12) hour = 0
    // "3시" 처럼 오전/오후가 없고 1~6 이면 오후로 본다 (업무 시간 기준)
    if (!ap && hour >= 1 && hour <= 6 && !/:/.test(hm[0])) hour += 12
  }
  if (hour === null && dayOffset === null && !dateM) return null
  if (hour === null) hour = 9 // 날짜만 있으면 오전 9시

  let at: number
  if (dateM) {
    const mo = Number(dateM[1])
    const da = Number(dateM[2])
    at = zoned(today.y, mo, da, hour, minute, tz)
    if (at <= base) at = zoned(today.y + 1, mo, da, hour, minute, tz)
  } else {
    const d = new Date(Date.UTC(today.y, today.m - 1, today.d + (dayOffset ?? 0)))
    at = zoned(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, minute, tz)
    if (dayOffset === null && at <= base) at += 86400_000 // 오늘 그 시각이 지났으면 내일
    if (weekly && at <= base) at += 7 * 86400_000
  }
  if (at <= base) return null
  return { at, rest: s.replace(/\s+/g, ' ').trim() }
}

// ───────── 리마인더 / 예약 전송 실행 ─────────
export interface ReminderRow {
  id: string
  user_id: string
  text: string
  message_id: string | null
  remind_at: number
  created_at: number
  fired_at: number | null
  done_at: number | null
}

export function reminderDTO(r: ReminderRow) {
  const m = r.message_id ? getMessage(r.message_id) : undefined
  return {
    id: r.id,
    text: r.text,
    messageId: r.message_id,
    message: m && !m.deleted ? { id: m.id, channelId: m.channel_id, userId: m.user_id, text: m.text.slice(0, 300), parentId: m.parent_id } : null,
    remindAt: r.remind_at,
    createdAt: r.created_at,
    firedAt: r.fired_at,
    doneAt: r.done_at,
  }
}

function fireReminders() {
  const due = q.all<ReminderRow>('SELECT * FROM reminders WHERE fired_at IS NULL AND done_at IS NULL AND remind_at<=? LIMIT 100', [now()])
  for (const r of due) {
    q.run('UPDATE reminders SET fired_at=? WHERE id=?', [now(), r.id])
    const m = r.message_id ? getMessage(r.message_id) : undefined
    const link = m ? `/c/${m.channel_id}${m.parent_id ? `?thread=${m.parent_id}` : `?m=${m.id}`}` : '/c/later'
    const body = r.text || (m ? m.text.replace(/<[@#!][^>]*>/g, '').slice(0, 140) : '')
    try {
      botDm(r.user_id, `⏰ 리마인더: ${r.text || (m ? '저장한 메시지를 확인하세요' : '')}`, { reminderId: r.id, ...(m ? { link } : {}) })
    } catch {
      /* 봇 DM 실패해도 알림은 보낸다 */
    }
    notifyUser(r.user_id, { kind: 'reminder', title: '⏰ 리마인더', body, link })
    sendToUser(r.user_id, 'reminders.changed', {})
  }
}

export interface ScheduledRow {
  id: string
  user_id: string
  channel_id: string
  parent_id: string | null
  text: string
  file_ids: string | null
  send_at: number
  created_at: number
  sent_at: number | null
  sent_message_id: string | null
  error: string | null
}

/** 예약 메시지 하나를 지금 보낸다. 권한이 사라졌으면 error 를 남긴다 */
export function sendScheduled(row: ScheduledRow) {
  const mem = q.get<{ archived: number; kind: string; member: number | null; role: string; active: number; posting: string; chRole: string | null }>(
    `SELECT c.archived, c.kind, (SELECT 1 FROM channel_members m WHERE m.channel_id=c.id AND m.user_id=?) member, u.role, u.active, c.posting,
            (SELECT role FROM channel_members m WHERE m.channel_id=c.id AND m.user_id=u.id) chRole
       FROM channels c, users u WHERE c.id=? AND u.id=?`,
    [row.user_id, row.channel_id, row.user_id],
  )
  let error: string | null = null
  if (!mem) error = '채널이 없습니다'
  else if (!mem.active) error = '계정이 정지되었습니다'
  else if (mem.archived) error = '보관된 채널입니다'
  else if (!mem.member && !(mem.kind === 'public' && mem.role !== 'guest')) error = '채널에 접근할 수 없습니다'
  else if (
    mem.posting !== 'everyone' &&
    mem.chRole !== 'admin' &&
    mem.role !== 'owner' &&
    mem.role !== 'admin' &&
    !(mem.posting === 'admins_threads' && row.parent_id)
  )
    error = '관리자만 글을 올릴 수 있는 채널이 되었습니다'
  if (error) {
    q.run('UPDATE scheduled_messages SET error=? WHERE id=?', [error, row.id])
    notifyUser(row.user_id, { kind: 'scheduled', title: '예약 메시지를 보내지 못했습니다', body: error, link: '/c/scheduled' })
    sendToUser(row.user_id, 'scheduled.changed', {})
    return null
  }
  if (!mem!.member) q.run('INSERT OR IGNORE INTO channel_members(channel_id,user_id,joined_at) VALUES(?,?,?)', [row.channel_id, row.user_id, now()])
  const parent = row.parent_id ? getMessage(row.parent_id) : undefined
  const m = postMessage({
    channelId: row.channel_id,
    userId: row.user_id,
    text: row.text,
    parentId: parent && !parent.deleted ? row.parent_id : null,
    fileIds: parseJSON<string[]>(row.file_ids, []),
  })
  q.run('UPDATE scheduled_messages SET sent_at=?, sent_message_id=?, error=NULL WHERE id=?', [now(), m.id, row.id])
  void unfurlMessage(m.id)
  sendToUser(row.user_id, 'scheduled.changed', {})
  return m
}

function sendDueScheduled() {
  const due = q.all<ScheduledRow>('SELECT * FROM scheduled_messages WHERE sent_at IS NULL AND error IS NULL AND send_at<=? ORDER BY send_at LIMIT 50', [now()])
  for (const r of due) {
    try {
      sendScheduled(r)
    } catch (e: any) {
      q.run('UPDATE scheduled_messages SET error=? WHERE id=?', [String(e?.message ?? e).slice(0, 200), r.id])
    }
  }
}

export function startReminderTicker() {
  const tick = () => {
    try {
      fireReminders()
      sendDueScheduled()
    } catch (e) {
      console.error('[reminders]', e)
    }
  }
  tick()
  return setInterval(tick, 10_000)
}
