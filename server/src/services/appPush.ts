import crypto from 'node:crypto'
import { config } from '../config'
import { getSetting, q, setSetting } from '../db'
import { newId, now } from '../lib/util'
import { settings } from './settings'
import { type License, licenseText, parseLicense, parseLicenseWith } from './updater'

/**
 * 네이티브 앱 푸시 (상업용 라이선스 + 앱 푸시 이용권). 규약: push-relay/README.md "규약 (v1)"
 *
 *   이 서버 ──(기기 키로 암호화한 ct)──▶ 중계 서버 naslack-push (Cloudflare Worker) ──▶ APNs / FCM ──▶ 앱
 *
 * 알림 내용은 기기마다 앱이 만든 32바이트 키로 AES-256-GCM 암호화해서 보낸다. 중계 서버·APNs·FCM 은 내용을 볼 수 없다.
 * 라이선스가 없거나 상업용이 아니면 앱 기기로는 보내지 않는다 (웹 푸시는 그대로).
 */

export interface AppDeviceRow {
  id: string
  user_id: string
  provider: 'apns' | 'fcm'
  token: string
  key: string
  platform: 'ios' | 'android'
  env: 'production' | 'sandbox'
  app_version: string | null
  label: string | null
  origin: string | null
  created_at: number
  last_success_at: number | null
  fail_count: number
  last_error: string | null
}

export interface AppDeviceInput {
  provider: 'apns' | 'fcm'
  token: string
  key: string
  platform: 'ios' | 'android'
  env: 'production' | 'sandbox'
  appVersion?: string | null
  label?: string | null
}

/** 알림 내용 (웹 푸시의 PushPayload 와 같은 모양) */
export interface AppPayload {
  title: string
  body: string
  url: string
  tag: string
  badge: number
  kind: string
}

const AAD = Buffer.from('naslack-push-v1', 'ascii')
/** base64url 뒤 ct 최대 길이 (APNs·FCM 4KB 한도 안) */
export const MAX_CT = 3000
const MAX_BATCH = 100
const PAUSE_MS = 3600_000
const STATUS_TTL = 10 * 60_000

// ───────── 입력 확인 ─────────

export const APNS_TOKEN_RE = /^[0-9a-fA-F]{64,200}$/
export const FCM_TOKEN_RE = /^[A-Za-z0-9_:.\-]{20,4096}$/

/** 기기 키: base64url (패딩 있어도 받음) 로 정확히 32바이트. 정규화한 값(패딩 없음)을, 아니면 null */
export function normalizeDeviceKey(k: string): string | null {
  const s = k.trim().replace(/=+$/, '')
  if (!/^[A-Za-z0-9_-]{43}$/.test(s)) return null
  const raw = Buffer.from(s, 'base64url')
  return raw.length === 32 ? raw.toString('base64url') : null
}

export function validToken(provider: 'apns' | 'fcm', token: string) {
  return provider === 'apns' ? APNS_TOKEN_RE.test(token) : FCM_TOKEN_RE.test(token)
}

// ───────── 기기 ─────────

/** 같은 token 이 이미 있으면 그 행을 이 사용자·키로 바꾼다 (같은 폰에서 다른 사람으로 로그인) */
export function saveAppDevice(userId: string, d: AppDeviceInput, origin: string | null): string {
  const existing = q.get<{ id: string }>('SELECT id FROM push_devices WHERE token=?', [d.token])
  if (existing) {
    q.run(
      'UPDATE push_devices SET user_id=?, provider=?, key=?, platform=?, env=?, app_version=?, label=?, origin=?, fail_count=0, last_error=NULL WHERE id=?',
      [userId, d.provider, d.key, d.platform, d.env, d.appVersion ?? null, d.label ?? null, origin, existing.id],
    )
    return existing.id
  }
  const id = newId('pd_')
  q.run('INSERT INTO push_devices(id,user_id,provider,token,key,platform,env,app_version,label,origin,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', [
    id,
    userId,
    d.provider,
    d.token,
    d.key,
    d.platform,
    d.env,
    d.appVersion ?? null,
    d.label ?? null,
    origin,
    now(),
  ])
  return id
}

export function deleteAppDevice(userId: string, id: string) {
  return q.run('DELETE FROM push_devices WHERE id=? AND user_id=?', [id, userId]).changes > 0
}

export const appDevicesOf = (userId: string) => q.all<AppDeviceRow>('SELECT * FROM push_devices WHERE user_id=? ORDER BY created_at DESC', [userId])

export function appDeviceDTO(r: AppDeviceRow) {
  return {
    id: r.id,
    label: r.label,
    platform: r.platform,
    provider: r.provider,
    env: r.env,
    appVersion: r.app_version,
    service: r.platform === 'ios' ? 'iOS 앱' : 'Android 앱',
    createdAt: r.created_at,
    lastSuccessAt: r.last_success_at,
    lastError: r.last_error,
    failing: r.fail_count > 0,
  }
}

// ───────── 암호화 ─────────

/** ct = base64url(nonce12 ‖ ciphertext ‖ tag16), AES-256-GCM, AAD 'naslack-push-v1' */
export function encryptForDevice(keyB64url: string, plaintext: string): string {
  const key = Buffer.from(keyB64url, 'base64url')
  if (key.length !== 32) throw new Error('기기 키가 32바이트가 아닙니다')
  const nonce = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce)
  c.setAAD(AAD)
  const body = Buffer.concat([c.update(plaintext, 'utf8'), c.final()])
  return Buffer.concat([nonce, body, c.getAuthTag()]).toString('base64url')
}

/** 시험·디버그용 (앱이 하는 일과 같다) */
export function decryptForDevice(keyB64url: string, ct: string): string {
  const buf = Buffer.from(ct, 'base64url')
  const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyB64url, 'base64url'), buf.subarray(0, 12))
  d.setAAD(AAD)
  d.setAuthTag(buf.subarray(buf.length - 16))
  return Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString('utf8')
}

/** 암호화 뒤 base64url 길이: 12 + n + 16 바이트 → ceil(4/3) */
const ctLength = (plainBytes: number) => Math.ceil(((12 + plainBytes + 16) * 4) / 3)

/** 평문 JSON. ct 가 MAX_CT 를 넘지 않도록 body 를 (그래도 넘으면 title 도) 줄인다 */
export function buildPlaintext(dev: Pick<AppDeviceRow, 'id' | 'origin'>, p: AppPayload, ws: string): string {
  const make = (title: string, body: string) =>
    JSON.stringify({ v: 1, d: dev.id, o: dev.origin ?? (config.publicUrl.replace(/\/+$/, '') || ''), title, body, url: p.url.slice(0, 500), tag: p.tag, kind: p.kind, ws: ws.slice(0, 100), badge: p.badge })
  const fits = (s: string) => ctLength(Buffer.byteLength(s, 'utf8')) <= MAX_CT
  let title = Array.from(p.title)
  let body = Array.from(p.body)
  if (title.length > 200) title = [...title.slice(0, 199), '…']
  let out = make(title.join(''), body.join(''))
  while (!fits(out)) {
    const over = Buffer.byteLength(out, 'utf8') - (Math.floor((MAX_CT * 3) / 4) - 28)
    // 한 글자가 JSON 에서 최대 6바이트(\uXXXX)라 넉넉히 줄인다
    const cut = Math.max(1, Math.ceil(Math.max(over, 1) / 3))
    if (body.length > 1) body = [...body.slice(0, Math.max(0, body.length - 1 - cut)), '…']
    else if (title.length > 1) title = [...title.slice(0, Math.max(0, title.length - 1 - cut)), '…']
    else break
    out = make(title.join(''), body.join(''))
  }
  return out
}

// ───────── 중계 서버 ─────────

export const relayUrl = () => (settings().push.relayUrl || config.pushRelayUrl).replace(/\/+$/, '')

/** 라이선스 (이 서버에서 서명 확인). 테스트 전용: NASLACK_PUSH_ALLOW_LOCAL=1 이면 NASLACK_TEST_LICENSE_PUBLIC_KEY 로 서명한 것도 받는다 */
function localLicense(text: string): License | null {
  const lic = parseLicense(text)
  if (lic) return lic
  const testKey = process.env.NASLACK_PUSH_ALLOW_LOCAL === '1' ? process.env.NASLACK_TEST_LICENSE_PUBLIC_KEY : undefined
  return testKey ? parseLicenseWith(text, testKey) : null
}

// ───────── 활성화 코드 (공식 앱 알림 구독: 앱 안 결제로 받는 NSP-XXXX-XXXX-XXXX-XXXX) ─────────

export const pushCodeText = () => getSetting<string>('push.code', '')

/** 손으로 옮겨 적은 코드도 받는다 (push-relay/src/billing.ts normalizeCode 와 같은 규칙) */
export function normalizePushCode(raw: string): string | null {
  const t = raw.toUpperCase().replace(/[\s-]/g, '')
  if (!t.startsWith('NSP')) return null
  const body = t.slice(3).replace(/O/g, '0').replace(/[IL]/g, '1')
  if (!/^[0-9A-HJKMNP-TV-Z]{16}$/.test(body)) return null
  return `NSP-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}-${body.slice(12, 16)}`
}

/** 빈 값이면 지운다. 바꾸면 멈춤·상태 캐시를 비워 바로 다시 묻는다 */
export function setPushCode(raw: string): string {
  const t = raw.trim()
  const code = t ? normalizePushCode(t) : ''
  if (code === null) throw new Error('활성화 코드 형식이 아닙니다. NSP-XXXX-XXXX-XXXX-XXXX 형태로 넣어 주세요')
  setSetting('push.code', code)
  resetAppPushState()
  return code
}

export type AppPushReason = 'no_license' | 'not_commercial' | 'no_entitlement' | 'quota' | 'relay_error'
export interface AppPushStatus {
  available: boolean
  reason?: AppPushReason
  until?: number
  /** 활성화 코드로 쓸 때 */
  plan?: 'team' | 'business'
  limit?: number
  used?: number
  resetAt?: number
}

/** 402/403/401 이면 1시간, 429 면 retry-after 만큼 앱 기기 발송을 멈춘다 */
let pausedUntil = 0
let statusCache: { k: string; at: number; ttl: number; v: AppPushStatus } | null = null
const loggedSkip = new Set<string>()

function logOnce(key: string, msg: string) {
  if (loggedSkip.has(key)) return
  loggedSkip.add(key)
  console.log(`[app-push] ${msg}`)
}

/** 보낼 수 있는 상태인지 (이 서버 쪽에서 아는 것만): 활성화 코드가 있거나, 라이선스가 있고 personal 이 아닌지 */
function gate(): { ok: true; text: string } | { ok: false; reason: AppPushReason; message: string } {
  const code = pushCodeText()
  if (code) return { ok: true, text: code }
  const text = licenseText()
  if (!text) return { ok: false, reason: 'no_license', message: '활성화 코드가 없어 공식 앱으로 알림을 보내지 않습니다 (관리 → 앱 알림)' }
  const lic = localLicense(text)
  if (!lic) return { ok: false, reason: 'no_license', message: '라이선스가 올바르지 않아 앱 푸시를 보내지 않습니다' }
  if (lic.kind !== 'commercial' && lic.kind !== 'owner') return { ok: false, reason: 'not_commercial', message: '앱 푸시는 상업용 라이선스에서 제공됩니다' }
  return { ok: true, text }
}

const statusKey = (text: string) => `${relayUrl()}|${text}`
function rememberStatus(text: string, v: AppPushStatus, ttl = STATUS_TTL) {
  statusCache = { k: statusKey(text), at: now(), ttl, v }
}

/** 관리자 화면용: 앱 푸시를 쓸 수 있는지 (중계 서버 /v1/status, 10분 캐시) */
export async function appPushStatus(): Promise<AppPushStatus> {
  const g = gate()
  if (!g.ok) return { available: false, reason: g.reason }
  if (statusCache && statusCache.k === statusKey(g.text) && now() - statusCache.at < statusCache.ttl) return statusCache.v
  let v: AppPushStatus
  try {
    const res = await fetch(`${relayUrl()}/v1/status`, { headers: { authorization: `Bearer ${g.text}` }, signal: AbortSignal.timeout(5000) })
    if (res.status === 401) v = { available: false, reason: 'no_license' }
    else if (!res.ok) throw new Error(`relay ${res.status}`)
    else {
      const j = (await res.json()) as { push?: { active?: boolean; until?: number | null; reason?: string; plan?: string; limit?: number; used?: number; resetAt?: number } }
      const p = j.push ?? {}
      const extra = {
        ...(typeof p.until === 'number' ? { until: p.until } : {}),
        ...(p.plan === 'team' || p.plan === 'business' ? { plan: p.plan as 'team' | 'business' } : {}),
        ...(typeof p.limit === 'number' ? { limit: p.limit } : {}),
        ...(typeof p.used === 'number' ? { used: p.used } : {}),
        ...(typeof p.resetAt === 'number' ? { resetAt: p.resetAt } : {}),
      }
      const reason: AppPushReason = p.reason === 'not_commercial' ? 'not_commercial' : p.reason === 'quota' ? 'quota' : 'no_entitlement'
      v = p.active ? { available: true, ...extra } : { available: false, reason, ...extra }
    }
    rememberStatus(g.text, v)
  } catch {
    // 중계 서버에 닿지 않으면 1분만 기억한다
    v = { available: false, reason: 'relay_error' }
    rememberStatus(g.text, v, 60_000)
  }
  return v
}

export interface AppSendResult {
  device: AppDeviceRow
  ok: boolean
  status?: number
  error?: string
}

function markFailed(d: AppDeviceRow, msg: string) {
  q.run('UPDATE push_devices SET fail_count=fail_count+1, last_error=? WHERE id=?', [msg.slice(0, 300), d.id])
  q.run('DELETE FROM push_devices WHERE id=? AND fail_count>=30', [d.id])
}

/**
 * 앱 기기들로 보낸다 (100개씩 묶어 중계 서버로). 기기별 결과를 돌려준다.
 * @param force 시험 알림: 멈춤(402/403/429) 상태여도 한 번 물어본다
 */
export async function sendToAppDevices(devices: AppDeviceRow[], p: AppPayload, priority: 'high' | 'normal', force = false): Promise<AppSendResult[]> {
  if (!devices.length) return []
  const g = gate()
  if (!g.ok) {
    logOnce(g.reason, g.message)
    return devices.map((device) => ({ device, ok: false, error: g.message }))
  }
  if (!force && now() < pausedUntil) return devices.map((device) => ({ device, ok: false, error: '중계 서버가 잠시 받지 않습니다' }))

  const ws = settings().workspace.name
  const out: AppSendResult[] = []
  for (let i = 0; i < devices.length; i += MAX_BATCH) {
    const batch = devices.slice(i, i + MAX_BATCH)
    const messages = batch.map((d) => ({
      provider: d.provider,
      token: d.token,
      env: d.env,
      ct: encryptForDevice(d.key, buildPlaintext(d, p, ws)),
      badge: p.badge,
      collapse: p.tag.slice(0, 64),
      priority,
    }))
    let res: Response
    try {
      res = await fetch(`${relayUrl()}/v1/send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${g.text}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messages }),
        signal: AbortSignal.timeout(30_000),
      })
    } catch (e: any) {
      const msg = `중계 서버에 연결하지 못했습니다: ${String(e?.message ?? e).slice(0, 120)}`
      for (const d of batch) markFailed(d, msg)
      out.push(...batch.map((device) => ({ device, ok: false, error: msg })))
      continue
    }
    if (res.status === 200) {
      let results: { status: string; error?: string }[] = []
      try {
        results = ((await res.json()) as { results?: typeof results }).results ?? []
      } catch {
        // 아래에서 모두 실패로
      }
      batch.forEach((d, k) => {
        const r = results[k]
        if (r?.status === 'ok') {
          q.run('UPDATE push_devices SET last_success_at=?, fail_count=0, last_error=NULL WHERE id=?', [now(), d.id])
          out.push({ device: d, ok: true, status: 200 })
        } else if (r?.status === 'unregistered') {
          // 앱을 지웠거나 토큰이 바뀜 → 기기 삭제
          q.run('DELETE FROM push_devices WHERE id=?', [d.id])
          out.push({ device: d, ok: false, error: '기기가 더 이상 알림을 받지 않아 지웠습니다' })
        } else {
          const msg = r?.error ? `중계: ${r.error}` : '중계 서버 응답이 올바르지 않습니다'
          markFailed(d, msg)
          out.push({ device: d, ok: false, error: msg })
        }
      })
      continue
    }
    let errMsg = `중계 서버 응답 ${res.status}`
    let errBody: { error?: string; reason?: string; resetAt?: number } = {}
    try {
      errBody = (await res.json()) as typeof errBody
      errMsg = errBody.error ?? errMsg
    } catch {
      // 본문 없음
    }
    if (res.status === 401 || res.status === 402 || res.status === 403) {
      const quota = res.status === 402 && errBody.reason === 'quota'
      // 월 한도: 다음 달 1일까지 (그래도 1시간마다 한 번은 다시 묻는다 — 요금제를 올렸을 수 있다)
      pausedUntil = now() + PAUSE_MS
      statusCache = null
      rememberStatus(g.text, quota
        ? { available: false, reason: 'quota', ...(typeof errBody.resetAt === 'number' ? { resetAt: errBody.resetAt } : {}) }
        : { available: false, reason: res.status === 401 ? 'no_license' : res.status === 403 ? 'not_commercial' : 'no_entitlement' })
      logOnce(`relay-${res.status}`, `${errMsg} (1시간 동안 앱 기기로 보내지 않음)`)
    } else if (res.status === 429) {
      const ra = Number(res.headers.get('retry-after'))
      pausedUntil = now() + (Number.isFinite(ra) && ra > 0 ? Math.min(ra, 3600) : 60) * 1000
    } else {
      for (const d of batch) markFailed(d, errMsg)
    }
    out.push(...batch.map((device) => ({ device, ok: false, status: res.status, error: errMsg })))
    // 멈춤이면 남은 묶음도 보내지 않는다
    if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429) {
      out.push(...devices.slice(i + MAX_BATCH).map((device) => ({ device, ok: false, status: res.status, error: errMsg })))
      break
    }
  }
  return out
}

/** 시험에서 상태를 비울 때 */
export function resetAppPushState() {
  pausedUntil = 0
  statusCache = null
  loggedSkip.clear()
}
