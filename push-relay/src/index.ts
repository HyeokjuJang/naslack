/**
 * NASlack 앱 푸시 중계 서버 (Cloudflare Worker)  — 규약: push-relay/README.md "규약 (v1)"
 *
 *   POST /v1/send     { messages: [{ provider, token, env, ct, badge, collapse, priority }] }  (최대 100개)
 *   GET  /v1/status   이 라이선스·코드의 앱 푸시 상태
 *   POST /v1/iap/claim          앱 안 결제 → 활성화 코드 (billing.ts)
 *   POST /v1/iap/apple/notify   App Store Server Notifications V2 (다시 확인 신호)
 *   POST /v1/iap/google/notify  Google Play RTDN (Pub/Sub push, 다시 확인 신호)
 *
 * /v1/send, /v1/status 는 Authorization: Bearer <활성화 코드 NSP-…> 또는 <라이선스 NASLACK1…> 가 있어야 한다.
 * 코드: 구독 확인 (만료 뒤 3일 유예) → 월 한도 (요금제별) → 속도 제한.
 * 라이선스: 서명 → kind (commercial/owner) → 이용권 (KV push:<id>, 만료 뒤 7일 유예, owner 는 통과) → 속도 제한.
 *
 * 메시지 내용은 고객 서버가 기기 키로 암호화한 ct 로만 지나간다. 토큰·암호문·요청 내용은 저장하거나 로그에 남기지 않는다.
 */
import { type License, verifyLicense } from '../../shared/license.ts'
import { resetApnsCache, sendApns } from './apns.ts'
import { PLANS, type Sub, addUsage, claimApple, claimGoogle, jwsPayload, nextMonthStart, normalizeCode, refreshByRef, resetBillingCache, subActive, subForCode, usageOf } from './billing.ts'
import { resetFcmCache, sendFcm } from './fcm.ts'
import type { RelayEnv, RelayMessage, SendResult } from './types.ts'

export type { RelayEnv } from './types.ts'

const MAX_MESSAGES = 100
const MAX_CT = 3000
const GRACE_MS = 7 * 86400_000
const ENTITLEMENT_CACHE_MS = 5 * 60_000
/** 한 요청 안에서 동시에 여는 외부 연결 수 (Workers 는 6개까지 동시에 연다) */
const CONCURRENCY = 6
/** RATE_LIMITER 바인딩이 없을 때(테스트·로컬)의 대신 쓰는 제한: 라이선스별 분당 요청 수 */
const FALLBACK_LIMIT = 600

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } })

// ───────── 이용권 ─────────

interface Entitlement {
  until: number
  seats: number | null
}

/** isolate 메모리 캐시 (KV 읽기를 줄인다). 없는 이용권(null)도 캐시한다 */
const entCache = new Map<string, { value: Entitlement | null; at: number }>()

async function entitlement(env: RelayEnv, licenseId: string, nowMs: number): Promise<Entitlement | null> {
  const c = entCache.get(licenseId)
  if (c && nowMs - c.at < ENTITLEMENT_CACHE_MS) return c.value
  let value: Entitlement | null = null
  const raw = await env.ENTITLEMENTS.get(`push:${licenseId}`)
  if (raw) {
    try {
      const v = JSON.parse(raw) as Partial<Entitlement>
      if (typeof v.until === 'number') value = { until: v.until, seats: typeof v.seats === 'number' ? v.seats : null }
    } catch {
      // 깨진 값 → 이용권 없음
    }
  }
  entCache.set(licenseId, { value, at: nowMs })
  if (entCache.size > 5000) entCache.delete(entCache.keys().next().value!)
  return value
}

type PushStatus =
  | { active: true; until: number | null; seats: number | null; grace?: boolean }
  | { active: false; reason: 'not_commercial' | 'no_entitlement'; until?: number; seats?: number | null }

async function pushStatus(env: RelayEnv, lic: License, nowMs: number): Promise<PushStatus> {
  if (lic.kind === 'owner') return { active: true, until: null, seats: null }
  if (lic.kind !== 'commercial') return { active: false, reason: 'not_commercial' }
  const e = await entitlement(env, lic.id, nowMs)
  if (!e) return { active: false, reason: 'no_entitlement' }
  if (nowMs > e.until + GRACE_MS) return { active: false, reason: 'no_entitlement', until: e.until, seats: e.seats }
  return nowMs > e.until ? { active: true, until: e.until, seats: e.seats, grace: true } : { active: true, until: e.until, seats: e.seats }
}

// ───────── 속도 제한 ─────────

const fallbackWindows = new Map<string, { start: number; n: number }>()

async function allowed(env: RelayEnv, licenseId: string, nowMs: number): Promise<boolean> {
  if (env.RATE_LIMITER) return (await env.RATE_LIMITER.limit({ key: licenseId })).success
  // 바인딩이 없으면 isolate 메모리 안에서만 센다 (isolate 마다 따로라 정확하지 않다. 테스트·로컬용)
  const w = fallbackWindows.get(licenseId)
  if (!w || nowMs - w.start >= 60_000) {
    fallbackWindows.set(licenseId, { start: nowMs, n: 1 })
    return true
  }
  w.n++
  return w.n <= FALLBACK_LIMIT
}

/** 코드 발급: IP 별 분당 10번 */
const claimWindows = new Map<string, { start: number; n: number }>()
async function claimAllowed(env: RelayEnv, ip: string, nowMs: number): Promise<boolean> {
  if (env.CLAIM_LIMITER) return (await env.CLAIM_LIMITER.limit({ key: `claim:${ip}` })).success
  const w = claimWindows.get(ip)
  if (!w || nowMs - w.start >= 60_000) {
    claimWindows.set(ip, { start: nowMs, n: 1 })
    return true
  }
  return ++w.n <= 10
}

// ───────── 활성화 코드 (앱 안 결제) ─────────

function codeStatus(sub: Sub, used: number, nowMs: number) {
  const limit = PLANS[sub.plan].limit
  const base = { plan: sub.plan, store: sub.store, until: sub.expires_at, limit, used: Math.min(used, limit), resetAt: nextMonthStart(nowMs) }
  if (!subActive(sub, nowMs)) return { active: false as const, reason: 'no_entitlement' as const, ...base }
  if (used >= limit) return { active: false as const, reason: 'quota' as const, ...base }
  return { active: true as const, ...(nowMs > sub.expires_at ? { grace: true } : {}), ...base }
}

async function codeRoute(env: RelayEnv, req: Request, route: 'send' | 'status', code: string, nowMs: number): Promise<Response> {
  if (!env.BILLING) return json({ error: '이 중계 서버는 활성화 코드를 받지 않습니다' }, 401)
  const sub = await subForCode(env, code, nowMs)
  if (!sub) return json({ error: '활성화 코드가 올바르지 않습니다' }, 401)
  const used = await usageOf(env, code, nowMs)
  const push = codeStatus(sub, used, nowMs)
  if (route === 'status') return json({ license: null, code: { plan: sub.plan, store: sub.store }, push })
  if (!push.active) {
    return push.reason === 'quota'
      ? json({ error: '이번 달 앱 알림 한도를 다 썼습니다', reason: 'quota', resetAt: push.resetAt, limit: push.limit }, 402)
      : json({ error: '구독이 없거나 만료되었습니다', reason: push.reason, until: sub.expires_at }, 402)
  }
  if (!(await allowed(env, code, nowMs))) return json({ error: '요청이 너무 많습니다' }, 429, { 'retry-after': '60' })
  const body = await readMessages(req)
  if (body instanceof Response) return body
  // 한도 직전의 한 묶음은 넘쳐도 보낸다 (최대 100건)
  const total = await addUsage(env, code, body.length, nowMs)
  if (total - body.length >= push.limit) return json({ error: '이번 달 앱 알림 한도를 다 썼습니다', reason: 'quota', resetAt: push.resetAt, limit: push.limit }, 402)
  const results = await pool(body, CONCURRENCY, (m) => sendOne(env, m, nowMs))
  return json({ results })
}

async function readMessages(req: Request): Promise<unknown[] | Response> {
  let body: { messages?: unknown }
  try {
    body = (await req.json()) as { messages?: unknown }
  } catch {
    return json({ error: 'JSON 이 아닙니다' }, 400)
  }
  if (!body || !Array.isArray(body.messages)) return json({ error: 'messages 가 필요합니다' }, 400)
  if (body.messages.length > MAX_MESSAGES) return json({ error: `한 번에 ${MAX_MESSAGES}개까지 보낼 수 있습니다` }, 413)
  return body.messages as unknown[]
}

async function iapRoute(env: RelayEnv, req: Request, path: string, nowMs: number): Promise<Response> {
  if (req.method !== 'POST') return json({ error: 'method' }, 405)
  if (!env.BILLING) return json({ error: '이 중계 서버는 결제를 받지 않습니다' }, 501)
  const url = new URL(req.url)
  if (path !== '/v1/iap/claim') {
    // 스토어 알림: 내용을 믿지 않고 해당 구독을 스토어에 다시 묻는다. 늘 200 (스토어가 재시도하지 않게)
    if (env.NOTIFY_SECRET && url.searchParams.get('key') !== env.NOTIFY_SECRET) return json({ error: 'forbidden' }, 403)
    try {
      const b = (await req.json()) as any
      if (path === '/v1/iap/apple/notify') {
        const p = jwsPayload<any>(b?.signedPayload)
        const tx = jwsPayload<any>(p?.data?.signedTransactionInfo)
        if (tx?.originalTransactionId) await refreshByRef(env, 'apple', String(tx.originalTransactionId), nowMs)
      } else if (path === '/v1/iap/google/notify') {
        const data = b?.message?.data ? JSON.parse(atob(b.message.data)) : null
        const token = data?.subscriptionNotification?.purchaseToken
        if (typeof token === 'string') await refreshByRef(env, 'google', token, nowMs)
      } else return json({ error: 'not found' }, 404)
    } catch {
      // 깨진 알림은 버린다
    }
    return json({ ok: true })
  }
  const ip = req.headers.get('cf-connecting-ip') ?? 'local'
  if (!(await claimAllowed(env, ip, nowMs))) return json({ error: '요청이 너무 많습니다' }, 429, { 'retry-after': '60' })
  let b: { store?: string; transactionId?: unknown; purchaseToken?: unknown }
  try {
    b = (await req.json()) as typeof b
  } catch {
    return json({ error: 'JSON 이 아닙니다' }, 400)
  }
  let r
  try {
    if (b?.store === 'apple' && (typeof b.transactionId === 'string' || typeof b.transactionId === 'number')) r = await claimApple(env, String(b.transactionId), nowMs)
    else if (b?.store === 'google' && typeof b.purchaseToken === 'string') r = await claimGoogle(env, b.purchaseToken, nowMs)
    else return json({ error: 'store 와 transactionId / purchaseToken 이 필요합니다' }, 400)
  } catch (e) {
    return json({ error: `스토어 확인 실패: ${String((e as Error)?.message ?? e).slice(0, 80)}` }, 502)
  }
  if (!r.ok) return json({ error: r.error }, r.status)
  const used = await usageOf(env, r.sub.code, nowMs)
  return json({ code: r.sub.code, state: r.sub.state, push: codeStatus(r.sub, used, nowMs) })
}

// ───────── 발송 ─────────

function checkMessage(m: unknown): RelayMessage | string {
  if (!m || typeof m !== 'object') return 'invalid'
  const x = m as Record<string, unknown>
  if (x.provider !== 'apns' && x.provider !== 'fcm') return 'invalid provider'
  if (typeof x.token !== 'string' || !x.token || x.token.length > 4096) return 'invalid token'
  if (x.provider === 'apns' && !/^[0-9a-fA-F]{32,200}$/.test(x.token)) return 'invalid token'
  if (x.env !== undefined && x.env !== 'production' && x.env !== 'sandbox') return 'invalid env'
  if (typeof x.ct !== 'string' || !x.ct || !/^[A-Za-z0-9_-]+$/.test(x.ct)) return 'invalid ct'
  if (x.ct.length > MAX_CT) return 'ct too large'
  if (x.badge !== undefined && x.badge !== null && (typeof x.badge !== 'number' || !Number.isInteger(x.badge) || x.badge < 0)) return 'invalid badge'
  if (x.collapse !== undefined && x.collapse !== null && (typeof x.collapse !== 'string' || x.collapse.length > 128)) return 'invalid collapse'
  if (x.priority !== undefined && x.priority !== 'high' && x.priority !== 'normal') return 'invalid priority'
  return {
    provider: x.provider,
    token: x.token,
    env: (x.env as RelayMessage['env']) ?? 'production',
    ct: x.ct,
    badge: typeof x.badge === 'number' ? x.badge : undefined,
    collapse: typeof x.collapse === 'string' && x.collapse ? x.collapse : undefined,
    priority: (x.priority as RelayMessage['priority']) ?? 'high',
  }
}

async function sendOne(env: RelayEnv, raw: unknown, nowMs: number): Promise<SendResult> {
  const m = checkMessage(raw)
  if (typeof m === 'string') return { status: 'error', error: m }
  try {
    return m.provider === 'apns' ? await sendApns(env, m, nowMs) : await sendFcm(env, m, nowMs)
  } catch (e) {
    return { status: 'error', error: String((e as Error)?.message ?? e).slice(0, 160) }
  }
}

async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
  return out
}

/** 테스트에서 isolate 상태(캐시)를 비울 때 */
export function resetCaches() {
  entCache.clear()
  fallbackWindows.clear()
  claimWindows.clear()
  resetBillingCache()
  resetApnsCache()
  resetFcmCache()
}

export default {
  async fetch(req, env): Promise<Response> {
    const url = new URL(req.url)
    const nowMs = Date.now()
    if (url.pathname === '/' || url.pathname === '/health') return json({ ok: true })
    if (url.pathname.startsWith('/v1/iap/')) return iapRoute(env, req, url.pathname, nowMs)
    const route = url.pathname === '/v1/send' ? 'send' : url.pathname === '/v1/status' ? 'status' : null
    if (!route) return json({ error: 'not found' }, 404)
    if ((route === 'send' && req.method !== 'POST') || (route === 'status' && req.method !== 'GET')) return json({ error: 'method' }, 405)

    const bearer = /^Bearer\s+(.+)$/.exec(req.headers.get('authorization')?.trim() ?? '')?.[1] ?? ''
    const code = bearer.startsWith('NASLACK1.') ? null : normalizeCode(bearer)
    if (code) return codeRoute(env, req, route, code, nowMs)

    const lic = await verifyLicense(req, env.LICENSE_PUBLIC_KEY, env.REVOKED)
    if (!lic) return json({ error: '라이선스가 없거나 올바르지 않습니다' }, 401)
    const push = await pushStatus(env, lic, nowMs)

    if (route === 'status') return json({ license: { id: lic.id, kind: lic.kind }, push })

    if (!push.active) {
      return push.reason === 'not_commercial'
        ? json({ error: '앱 푸시는 상업용 라이선스에서 제공됩니다', reason: push.reason }, 403)
        : json({ error: '앱 푸시 이용권이 없거나 만료되었습니다', reason: push.reason }, 402)
    }
    if (!(await allowed(env, lic.id, nowMs))) return json({ error: '요청이 너무 많습니다' }, 429, { 'retry-after': '60' })

    const messages = await readMessages(req)
    if (messages instanceof Response) return messages
    const results = await pool(messages, CONCURRENCY, (m) => sendOne(env, m, nowMs))
    return json({ results })
  },
} satisfies ExportedHandler<RelayEnv>
