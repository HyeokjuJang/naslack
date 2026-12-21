import https from 'node:https'
import webpush from 'web-push'
import { config } from '../config'
import { getSetting, parseJSON, q, setSetting } from '../db'
import { userAttention } from '../lib/realtime'
import { newId, now } from '../lib/util'
import { settings } from './settings'
import { appDeviceDTO, appDevicesOf, sendToAppDevices } from './appPush'

/**
 * 설치형 웹앱 푸시 (Web Push + VAPID).
 *  - 애플/구글/모질라/마이크로소프트 푸시 서비스로 바로 보낸다. 계정·키 등록은 필요 없고,
 *    서버마다 처음 실행할 때 자기 VAPID 키를 만든다 (사무실마다 독립).
 *  - 내용은 기기까지 암호화된다 (RFC 8291). 푸시 서비스는 내용을 볼 수 없다.
 */

// ───────── VAPID 키 ─────────

interface Vapid {
  publicKey: string
  privateKey: string
}
let vapidCache: Vapid | null = null
export function vapid(): Vapid {
  if (vapidCache) return vapidCache
  let v = getSetting<Vapid | null>('push.vapid', null)
  if (!v?.publicKey || !v?.privateKey) {
    v = webpush.generateVAPIDKeys()
    setSetting('push.vapid', v)
  }
  vapidCache = v
  return v
}

/** VAPID subject: 문제가 생기면 푸시 서비스가 연락할 주소. 애플은 mailto: 나 https: 만 받는다 */
function subject(): string {
  if (config.publicUrl.startsWith('https://')) return config.publicUrl.replace(/\/+$/, '')
  const owner = q.get<{ email: string | null }>("SELECT email FROM users WHERE role='owner' AND email IS NOT NULL ORDER BY created_at LIMIT 1")
  if (owner?.email && /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(owner.email)) return `mailto:${owner.email}`
  return 'mailto:push@naslack.app'
}

// ───────── 구독 ─────────

/** 실제 푸시 서비스 주소만 받는다 (임의 주소면 NAS 가 사내망 아무 곳에나 요청을 보내게 된다) */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/]
const localTest = () => process.env.NASLACK_PUSH_ALLOW_LOCAL === '1'
let testAgent: https.Agent | null = null

export function validEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint)
    // 테스트 전용: 가짜 푸시 서비스 (자체 서명 HTTPS)
    if (localTest() && u.protocol === 'https:' && u.hostname === '127.0.0.1') return true
    return u.protocol === 'https:' && PUSH_HOSTS.some((re) => re.test(u.hostname))
  } catch {
    return false
  }
}

export interface PushSubRow {
  id: string
  user_id: string
  endpoint: string
  p256dh: string
  auth: string
  label: string | null
  created_at: number
  last_success_at: number | null
  last_error: string | null
  fail_count: number
}

export function saveSubscription(userId: string, sub: { endpoint: string; keys: { p256dh: string; auth: string } }, label: string | null) {
  const existing = q.get<PushSubRow>('SELECT * FROM push_subscriptions WHERE endpoint=?', [sub.endpoint])
  if (existing) {
    // 같은 기기에서 다른 사람으로 로그인하면 그 사람 것으로 바꾼다
    q.run('UPDATE push_subscriptions SET user_id=?, p256dh=?, auth=?, label=?, fail_count=0, last_error=NULL WHERE id=?', [userId, sub.keys.p256dh, sub.keys.auth, label, existing.id])
    return existing.id
  }
  const id = newId('ps_')
  q.run('INSERT INTO push_subscriptions(id,user_id,endpoint,p256dh,auth,label,created_at) VALUES(?,?,?,?,?,?,?)', [id, userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth, label, now()])
  return id
}

export function deviceDTO(r: PushSubRow) {
  let service = '알 수 없음'
  try {
    const h = new URL(r.endpoint).hostname
    service = /apple/.test(h) ? 'Apple' : /google/.test(h) ? 'Google' : /mozilla/.test(h) ? 'Mozilla' : /windows/.test(h) ? 'Microsoft' : h
  } catch {
    // 무시
  }
  return { id: r.id, label: r.label, service, createdAt: r.created_at, lastSuccessAt: r.last_success_at, lastError: r.last_error, failing: r.fail_count > 0 }
}

// ───────── 사람별 설정 ─────────

export interface NotifyPrefs {
  /** 받을 알림 종류 */
  categories: { messages: boolean; meetings: boolean; work: boolean; system: boolean }
  /** 잠금 화면에 내용 보이기 (끄면 "새 알림이 있습니다" 만) */
  preview: boolean
  /** 컴퓨터에서 쓰고 있으면 폰에는 보내지 않기 */
  skipWhenActive: boolean
  /** 방해 금지 시간 (사람의 시간대 기준, HH:MM) */
  quiet: { enabled: boolean; start: string; end: string; weekends: boolean }
  /** 알림 일시 중지 (이 시각까지). null 이면 꺼짐 */
  snoozeUntil: number | null
}

export const DEFAULT_PREFS: NotifyPrefs = {
  categories: { messages: true, meetings: true, work: true, system: true },
  preview: true,
  skipWhenActive: true,
  quiet: { enabled: false, start: '22:00', end: '08:00', weekends: false },
  snoozeUntil: null,
}

export function getPrefs(userId: string): NotifyPrefs {
  const raw = q.get<{ notify_prefs: string | null }>('SELECT notify_prefs FROM users WHERE id=?', [userId])?.notify_prefs ?? null
  const p = parseJSON<Partial<NotifyPrefs>>(raw, {})
  return {
    categories: { ...DEFAULT_PREFS.categories, ...(p.categories ?? {}) },
    preview: p.preview ?? DEFAULT_PREFS.preview,
    skipWhenActive: p.skipWhenActive ?? DEFAULT_PREFS.skipWhenActive,
    quiet: { ...DEFAULT_PREFS.quiet, ...(p.quiet ?? {}) },
    snoozeUntil: typeof p.snoozeUntil === 'number' && p.snoozeUntil > now() ? p.snoozeUntil : null,
  }
}

/** 방해 금지(시간대) 또는 일시 중지 중인지 — 웹 화면의 브라우저 알림도 같은 기준을 쓴다 */
export function isQuietNow(userId: string): boolean {
  const prefs = getPrefs(userId)
  if (prefs.snoozeUntil) return true
  const tz = q.get<{ timezone: string }>('SELECT timezone FROM users WHERE id=?', [userId])?.timezone ?? 'Asia/Seoul'
  return inQuietHours(prefs, tz)
}

export function setPrefs(userId: string, p: NotifyPrefs) {
  q.run('UPDATE users SET notify_prefs=? WHERE id=?', [JSON.stringify(p), userId])
}

export function categoryOf(kind: string): keyof NotifyPrefs['categories'] {
  if (kind === 'dm' || kind === 'mention' || kind === 'thread') return 'messages'
  if (kind === 'meeting') return 'meetings'
  if (kind === 'storage') return 'system'
  return 'work'
}

/** 지금이 방해 금지 시간인지 (사람의 시간대 기준) */
export function inQuietHours(p: NotifyPrefs, timezone: string, at = new Date()): boolean {
  let parts: Record<string, string>
  try {
    parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', { timeZone: timezone || 'Asia/Seoul', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })
        .formatToParts(at)
        .map((x) => [x.type, x.value]),
    )
  } catch {
    return false
  }
  if (p.quiet.weekends && (parts.weekday === 'Sat' || parts.weekday === 'Sun')) return true
  if (!p.quiet.enabled) return false
  const toMin = (s: string) => {
    const [h, m] = s.split(':').map(Number)
    return (h || 0) * 60 + (m || 0)
  }
  const cur = Number(parts.hour) * 60 + Number(parts.minute)
  const s = toMin(p.quiet.start)
  const e = toMin(p.quiet.end)
  if (s === e) return false
  return s < e ? cur >= s && cur < e : cur >= s || cur < e
}

// ───────── 보내기 ─────────

export interface PushPayload {
  title: string
  body: string
  url: string
  tag: string
  badge: number
  kind: string
}

const unreadCount = (userId: string) => q.get<{ n: number }>('SELECT count(*) n FROM notifications WHERE user_id=? AND read_at IS NULL', [userId])!.n

async function sendTo(r: PushSubRow, payload: PushPayload, urgency: 'high' | 'normal'): Promise<{ ok: boolean; status?: number; error?: string }> {
  const v = vapid()
  try {
    const res = await webpush.sendNotification({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }, JSON.stringify(payload), {
      TTL: 24 * 3600,
      urgency,
      vapidDetails: { subject: subject(), publicKey: v.publicKey, privateKey: v.privateKey },
      timeout: 15_000,
      ...(localTest() && new URL(r.endpoint).hostname === '127.0.0.1' ? { agent: (testAgent ??= new https.Agent({ rejectUnauthorized: false })) } : {}),
    })
    q.run('UPDATE push_subscriptions SET last_success_at=?, fail_count=0, last_error=NULL WHERE id=?', [now(), r.id])
    return { ok: true, status: res.statusCode }
  } catch (e: any) {
    const status = e?.statusCode as number | undefined
    const msg = `${status ?? ''} ${String(e?.body || e?.message || e)}`.trim().slice(0, 300)
    // 404/410: 사용자가 알림을 끄거나 앱을 지움 → 구독 삭제
    if (status === 404 || status === 410) q.run('DELETE FROM push_subscriptions WHERE id=?', [r.id])
    else {
      q.run('UPDATE push_subscriptions SET fail_count=fail_count+1, last_error=? WHERE id=?', [msg, r.id])
      q.run('DELETE FROM push_subscriptions WHERE id=? AND fail_count>=30', [r.id])
    }
    return { ok: false, status, error: msg }
  }
}

export interface NotifyInput {
  id: string
  kind: string
  title: string
  body?: string
  link?: string
  channelId?: string
}

/** 알림 하나를 그 사람의 기기들로 (설정·방해 금지·지금 보고 있는지 확인 후) */
export async function pushNotification(userId: string, n: NotifyInput): Promise<'sent' | 'skipped'> {
  if (!settings().push.enabled) return 'skipped'
  const subs = q.all<PushSubRow>('SELECT * FROM push_subscriptions WHERE user_id=?', [userId])
  const apps = appDevicesOf(userId)
  if (!subs.length && !apps.length) return 'skipped'
  const prefs = getPrefs(userId)
  const cat = categoryOf(n.kind)
  if (!prefs.categories[cat]) return 'skipped'
  if (isQuietNow(userId)) return 'skipped'
  const att = userAttention(userId)
  // 그 대화를 화면에서 보고 있으면 보내지 않는다. 다른 화면에서 쓰는 중이면 설정에 따라
  if (n.channelId && att.viewing.has(n.channelId)) return 'skipped'
  if (att.active && prefs.skipWhenActive) return 'skipped'
  const ws = settings().workspace.name
  const payload: PushPayload = {
    title: prefs.preview ? n.title : ws,
    body: prefs.preview ? (n.body ?? '') : '새 알림이 있습니다',
    url: n.link || '/',
    tag: n.id,
    badge: unreadCount(userId),
    kind: n.kind,
  }
  const urgency = cat === 'messages' || cat === 'meetings' ? 'high' : 'normal'
  // 앱 기기는 모아서 중계 서버로 (내용은 기기 키로 암호화). preview 가 꺼져 있으면 위와 같이 "새 알림이 있습니다"
  await Promise.all([...subs.map((s) => sendTo(s, payload, urgency)), sendToAppDevices(apps, payload, urgency)])
  return 'sent'
}

/** 설정 화면의 "시험 알림": 설정·방해 금지를 무시하고 내 모든 기기로 (웹 푸시 + 앱) */
export async function sendTestPush(userId: string) {
  const subs = q.all<PushSubRow>('SELECT * FROM push_subscriptions WHERE user_id=?', [userId])
  const payload: PushPayload = {
    title: `${settings().workspace.name} 알림 시험`,
    body: '이 알림이 보이면 이 기기에서 푸시 알림을 받을 수 있습니다.',
    url: '/c',
    tag: `test-${now()}`,
    badge: unreadCount(userId),
    kind: 'test',
  }
  const results = []
  for (const s of subs) results.push({ device: deviceDTO(s), ...(await sendTo(s, payload, 'high')) })
  for (const r of await sendToAppDevices(appDevicesOf(userId), payload, 'high', true))
    results.push({ device: appDeviceDTO(r.device), ok: r.ok, status: r.status, error: r.error })
  return results
}
