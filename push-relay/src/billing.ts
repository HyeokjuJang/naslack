/**
 * 공식 앱 푸시 구독 (앱 안 결제 → 활성화 코드).
 *
 *   앱에서 App Store / Google Play 구독 → 앱이 POST /v1/iap/claim 으로 거래를 보낸다
 *   → 이 Worker 가 애플·구글 서버에 직접 물어 확인 → 구독마다 코드 NSP-XXXX-XXXX-XXXX-XXXX 하나를 돌려준다
 *   → 관리자가 NASlack 서버 (관리 → 앱 알림) 에 코드를 넣으면 서버가 Bearer <코드> 로 /v1/send 를 부른다.
 *
 * 앱이 보낸 값은 믿지 않는다: 거래 id / 구매 토큰만 받아 애플·구글 API 에서 상태를 다시 읽는다.
 * 같은 구독은 언제 다시 확인해도 같은 코드가 나온다 (앱의 "구매 복원" = 코드 찾기).
 * 갱신·해지·환불은 만료 시각이 지나면 다시 물어서 (30분에 한 번) 알고, 스토어 알림 웹훅은 "다시 물어봐" 신호로만 쓴다.
 *
 * 저장: D1 (migrations/0001_billing.sql). subs · google_tokens · usage(월별 발송 수).
 */
import { importEs256, signJwt } from './jwt.ts'
import { forgetAccessToken, googleAccessToken } from './oauth.ts'
import type { RelayEnv } from './types.ts'

// ───────── 요금제 ─────────

export type Plan = 'team' | 'business'

/**
 * 월 발송 한도 (메시지 = 기기 하나에 알림 하나). 사람마다 폰·태블릿 1~2대, 하루 알림 50개 정도를 잡았다.
 *   team     $3.99/월 · $29.99/년  — 50,000건 ≈ 10명
 *   business $9.99/월 · $89.99/년  — 150,000건 ≈ 50명
 */
export const PLANS: Record<Plan, { limit: number }> = {
  team: { limit: 50_000 },
  business: { limit: 150_000 },
}

/** 스토어 상품 id → 요금제. 애플: dev.spade6.naslack.push.team.monthly …, 구글: push_team / push_business (기본 요금제 monthly·yearly) */
export function planOf(productId: string): Plan | null {
  if (/business/i.test(productId)) return 'business'
  if (/team/i.test(productId)) return 'team'
  return null
}

/** 스토어 갱신이 늦게 반영되는 동안 계속 보낸다 */
export const GRACE_MS = 3 * 86400_000
/** 만료 시각이 지난 구독을 스토어에 다시 묻는 간격 */
const RECHECK_MS = 30 * 60_000
const SUB_CACHE_MS = 5 * 60_000

// ───────── 코드 ─────────

const ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ' // Crockford base32 (I L O U 없음)

/** NSP-XXXX-XXXX-XXXX-XXXX (80비트 무작위) */
export function newCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  let s = ''
  for (let i = 0; i < 16; i++) s += ALPHA[bytes[i] & 31]
  return `NSP-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}`
}

/** 손으로 옮겨 적은 코드도 받는다: 소문자, 공백, 하이픈 빠짐, O→0, I/L→1 */
export function normalizeCode(raw: string): string | null {
  const t = raw.toUpperCase().replace(/[\s-]/g, '')
  if (!t.startsWith('NSP')) return null
  const body = t.slice(3).replace(/O/g, '0').replace(/[IL]/g, '1')
  if (!/^[0-9A-HJKMNP-TV-Z]{16}$/.test(body)) return null
  return `NSP-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}-${body.slice(12, 16)}`
}

// ───────── 저장소 (D1) ─────────

export type SubState = 'active' | 'expired' | 'revoked' | 'pending'
export type Store = 'apple' | 'google' | 'manual'

export interface Sub {
  code: string
  store: Store
  /** apple: originalTransactionId, google: 처음 구매 토큰, manual: 코드와 같음 */
  ref: string
  /** apple: Production | Sandbox */
  env: string | null
  product: string
  plan: Plan
  expires_at: number
  state: SubState
  /** google: 지금 쓰는 구매 토큰 (요금제를 바꾸면 새 토큰이 나온다) */
  token: string | null
  checked_at: number
  created_at: number
}

function db(env: RelayEnv): D1Database {
  if (!env.BILLING) throw new Error('billing_not_configured')
  return env.BILLING
}

const subCache = new Map<string, { sub: Sub | null; at: number }>()
export function resetBillingCache() {
  subCache.clear()
  appleJwtCache = null
}

async function subByCode(env: RelayEnv, code: string) {
  return (await db(env).prepare('SELECT * FROM subs WHERE code=?').bind(code).first<Sub>()) ?? null
}
async function subByRef(env: RelayEnv, store: Store, ref: string) {
  return (await db(env).prepare('SELECT * FROM subs WHERE store=? AND ref=?').bind(store, ref).first<Sub>()) ?? null
}
async function codeByGoogleToken(env: RelayEnv, token: string) {
  return (await db(env).prepare('SELECT code FROM google_tokens WHERE token=?').bind(token).first<{ code: string }>())?.code ?? null
}

async function saveSub(env: RelayEnv, s: Sub) {
  await db(env)
    .prepare(
      `INSERT INTO subs (code, store, ref, env, product, plan, expires_at, state, token, checked_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(code) DO UPDATE SET env=excluded.env, product=excluded.product, plan=excluded.plan, expires_at=excluded.expires_at,
         state=excluded.state, token=excluded.token, checked_at=excluded.checked_at`,
    )
    .bind(s.code, s.store, s.ref, s.env, s.product, s.plan, s.expires_at, s.state, s.token, s.checked_at, s.created_at)
    .run()
  if (s.store === 'google' && s.token) await db(env).prepare('INSERT OR IGNORE INTO google_tokens (token, code) VALUES (?,?)').bind(s.token, s.code).run()
  subCache.set(s.code, { sub: s, at: Date.now() })
}

// ───────── 월 사용량 ─────────

export const monthKey = (ms: number) => new Date(ms).toISOString().slice(0, 7)
export function nextMonthStart(ms: number) {
  const d = new Date(ms)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)
}

export async function usageOf(env: RelayEnv, code: string, nowMs: number): Promise<number> {
  const r = await db(env).prepare('SELECT n FROM usage WHERE code=? AND month=?').bind(code, monthKey(nowMs)).first<{ n: number }>()
  return r?.n ?? 0
}

/** n 건을 더하고 더한 뒤의 합을 돌려준다 */
export async function addUsage(env: RelayEnv, code: string, n: number, nowMs: number): Promise<number> {
  const r = await db(env)
    .prepare('INSERT INTO usage (code, month, n) VALUES (?,?,?) ON CONFLICT(code, month) DO UPDATE SET n = n + excluded.n RETURNING n')
    .bind(code, monthKey(nowMs), n)
    .first<{ n: number }>()
  return r?.n ?? n
}

// ───────── 애플 (App Store Server API) ─────────

interface StoreState {
  ref: string
  env: string | null
  product: string
  expiresAt: number
  state: SubState
  token?: string
  linkedToken?: string
}

let appleJwtCache: { jwt: string; at: number; kid: string } | null = null

async function appleJwt(env: RelayEnv, nowMs: number) {
  if (appleJwtCache && appleJwtCache.kid === env.APPLE_IAP_KEY_ID && nowMs - appleJwtCache.at < 50 * 60_000) return appleJwtCache.jwt
  const key = await importEs256(env.APPLE_IAP_KEY_P8!)
  const iat = Math.floor(nowMs / 1000)
  const jwt = await signJwt('ES256', key, { kid: env.APPLE_IAP_KEY_ID }, { iss: env.APPLE_IAP_ISSUER_ID, iat, exp: iat + 3600, aud: 'appstoreconnect-v1', bid: env.APNS_TOPIC })
  appleJwtCache = { jwt, at: nowMs, kid: env.APPLE_IAP_KEY_ID! }
  return jwt
}

/** JWS 의 본문만 읽는다. 애플 API 에서 우리 인증으로 직접 받은 값이라 서명은 따로 확인하지 않는다 */
export function jwsPayload<T = Record<string, unknown>>(jws: string | undefined): T | null {
  if (!jws) return null
  try {
    const part = jws.split('.')[1]
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (part.length % 4)) % 4)), (c) => c.charCodeAt(0))))
  } catch {
    return null
  }
}

function appleBase(env: RelayEnv, which: 'Production' | 'Sandbox') {
  const up = env.TEST_UPSTREAM?.replace(/\/$/, '')
  if (up) return `${up}/apple/${which.toLowerCase()}`
  return which === 'Production' ? 'https://api.storekit.itunes.apple.com' : 'https://api.storekit-sandbox.itunes.apple.com'
}

interface AppleStatuses {
  bundleId?: string
  environment?: string
  data?: { lastTransactions?: { originalTransactionId?: string; status?: number; signedTransactionInfo?: string; signedRenewalInfo?: string }[] }[]
}

/**
 * 거래 id (아무 거래나, 원 거래 id 도 됨) → 그 구독의 지금 상태. 없는 거래면 null.
 * 운영 환경에 먼저 묻고 없으면 샌드박스 (TestFlight·심사). 상태: 1 유효, 2 만료, 3 결제 재시도, 4 유예, 5 환불·취소.
 */
export async function appleLookup(env: RelayEnv, transactionId: string, nowMs: number, prefer?: string | null): Promise<StoreState | null> {
  if (!env.APPLE_IAP_KEY_P8 || !env.APPLE_IAP_KEY_ID || !env.APPLE_IAP_ISSUER_ID) throw new Error('apple_not_configured')
  if (!/^\d{1,30}$/.test(transactionId)) return null
  const order: ('Production' | 'Sandbox')[] = prefer === 'Sandbox' ? ['Sandbox', 'Production'] : ['Production', 'Sandbox']
  // 앱이 아직 출시 전이면 운영 서버는 401 을 준다 (심사·TestFlight 구매는 샌드박스). 두 곳 다 실패할 때만 오류
  let failure: Error | null = null
  for (const which of order) {
    let res: Response | null = null
    for (let attempt = 0; attempt < 2; attempt++) {
      res = await fetch(`${appleBase(env, which)}/inApps/v1/subscriptions/${transactionId}`, { headers: { authorization: `Bearer ${await appleJwt(env, nowMs)}` } })
      if (res.status !== 401) break
      appleJwtCache = null
    }
    if (!res) continue
    if (res.status === 404 || res.status === 400) {
      await res.body?.cancel()
      continue
    }
    if (!res.ok) {
      await res.body?.cancel()
      failure ??= new Error(`apple ${res.status}`)
      continue
    }
    const j = (await res.json()) as AppleStatuses
    if (j.bundleId && j.bundleId !== env.APNS_TOPIC) return null
    let best: StoreState | null = null
    for (const g of j.data ?? []) {
      for (const t of g.lastTransactions ?? []) {
        const tx = jwsPayload<{ productId?: string; expiresDate?: number; revocationDate?: number; originalTransactionId?: string; bundleId?: string }>(t.signedTransactionInfo)
        if (!tx?.productId || (tx.bundleId && tx.bundleId !== env.APNS_TOPIC)) continue
        const renewal = jwsPayload<{ gracePeriodExpiresDate?: number }>(t.signedRenewalInfo)
        let expiresAt = tx.expiresDate ?? 0
        if (t.status === 4 && renewal?.gracePeriodExpiresDate) expiresAt = Math.max(expiresAt, renewal.gracePeriodExpiresDate)
        const state: SubState = tx.revocationDate || t.status === 5 ? 'revoked' : t.status === 1 || t.status === 4 ? 'active' : 'expired'
        const s: StoreState = { ref: String(t.originalTransactionId ?? tx.originalTransactionId), env: j.environment ?? which, product: tx.productId, expiresAt, state }
        if (!best || s.expiresAt > best.expiresAt) best = s
      }
    }
    return best
  }
  if (failure) throw failure
  return null
}

// ───────── 구글 (Play Developer API) ─────────

const PLAY_SCOPE = 'https://www.googleapis.com/auth/androidpublisher'
const playAccount = (env: RelayEnv) => env.PLAY_SERVICE_ACCOUNT || env.FCM_SERVICE_ACCOUNT
const playPackage = (env: RelayEnv) => env.ANDROID_PACKAGE || env.APNS_TOPIC
function playBase(env: RelayEnv) {
  const up = env.TEST_UPSTREAM?.replace(/\/$/, '')
  return `${up ? `${up}/play` : 'https://androidpublisher.googleapis.com'}/androidpublisher/v3/applications/${encodeURIComponent(playPackage(env))}/purchases`
}

async function playFetch(env: RelayEnv, url: string, nowMs: number, init: RequestInit = {}) {
  const sa = playAccount(env)!
  const up = env.TEST_UPSTREAM?.replace(/\/$/, '')
  let res!: Response
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await googleAccessToken(sa, PLAY_SCOPE, nowMs, up)
    res = await fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` } })
    if (res.status !== 401) break
    forgetAccessToken(sa, PLAY_SCOPE)
  }
  return res
}

interface PlaySubV2 {
  subscriptionState?: string
  linkedPurchaseToken?: string
  acknowledgementState?: string
  lineItems?: { productId?: string; expiryTime?: string }[]
}

/** 구매 토큰 → 지금 상태. 없는 토큰이면 null. 아직 확인(acknowledge)하지 않은 구매는 여기서 확인한다 (3일 안에 안 하면 구글이 환불) */
export async function googleLookup(env: RelayEnv, token: string, nowMs: number): Promise<StoreState | null> {
  if (!playAccount(env)) throw new Error('google_not_configured')
  if (!/^[A-Za-z0-9._:-]{10,2000}$/.test(token)) return null
  const res = await playFetch(env, `${playBase(env)}/subscriptionsv2/tokens/${encodeURIComponent(token)}`, nowMs)
  if (res.status === 404 || res.status === 410 || res.status === 400) {
    await res.body?.cancel()
    return null
  }
  if (!res.ok) throw new Error(`google ${res.status}`)
  const j = (await res.json()) as PlaySubV2
  const items = (j.lineItems ?? []).filter((x) => x.productId)
  if (!items.length) return null
  const item = items.reduce((a, b) => (Date.parse(b.expiryTime ?? '') > Date.parse(a.expiryTime ?? '') ? b : a))
  const expiresAt = Date.parse(item.expiryTime ?? '') || 0
  const st = j.subscriptionState ?? ''
  const state: SubState =
    st === 'SUBSCRIPTION_STATE_PENDING'
      ? 'pending'
      : st === 'SUBSCRIPTION_STATE_ACTIVE' || st === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD' || (st === 'SUBSCRIPTION_STATE_CANCELED' && expiresAt > nowMs)
        ? 'active'
        : 'expired'
  if (state === 'active' && j.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING') {
    try {
      const a = await playFetch(env, `${playBase(env)}/subscriptions/${encodeURIComponent(item.productId!)}/tokens/${encodeURIComponent(token)}:acknowledge`, nowMs, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      await a.body?.cancel()
    } catch {
      // 다음 확인 때 다시
    }
  }
  return { ref: token, env: null, product: item.productId!, expiresAt, state, token, linkedToken: j.linkedPurchaseToken }
}

// ───────── 코드 발급 · 확인 ─────────

export type ClaimResult = { ok: true; sub: Sub } | { ok: false; status: number; error: string }

export async function claimApple(env: RelayEnv, transactionId: string, nowMs: number, create = true): Promise<ClaimResult> {
  const st = await appleLookup(env, transactionId, nowMs)
  if (!st) return { ok: false, status: 404, error: '구매를 찾지 못했습니다' }
  return upsert(env, 'apple', st, null, nowMs, create)
}

export async function claimGoogle(env: RelayEnv, token: string, nowMs: number, create = true): Promise<ClaimResult> {
  const st = await googleLookup(env, token, nowMs)
  if (!st) return { ok: false, status: 404, error: '구매를 찾지 못했습니다' }
  if (st.state === 'pending') return { ok: false, status: 409, error: '결제가 아직 끝나지 않았습니다' }
  // 요금제를 바꾸면 새 토큰이 나오고 linkedPurchaseToken 이 앞 토큰을 가리킨다 → 같은 코드를 이어 쓴다
  const code = (await codeByGoogleToken(env, token)) ?? (st.linkedToken ? await codeByGoogleToken(env, st.linkedToken) : null)
  return upsert(env, 'google', st, code, nowMs, create)
}

async function upsert(env: RelayEnv, store: Store, st: StoreState, knownCode: string | null, nowMs: number, create: boolean): Promise<ClaimResult> {
  const plan = planOf(st.product)
  if (!plan) return { ok: false, status: 400, error: '앱 푸시 상품이 아닙니다' }
  const existing = knownCode ? await subByCode(env, knownCode) : store === 'apple' ? await subByRef(env, store, st.ref) : null
  if (!existing && !create) return { ok: false, status: 404, error: '아직 코드가 없는 구독입니다' }
  const sub: Sub = {
    code: existing?.code ?? newCode(),
    store,
    ref: existing?.ref ?? st.ref,
    env: st.env,
    product: st.product,
    plan,
    expires_at: st.expiresAt,
    state: st.state,
    token: st.token ?? null,
    checked_at: nowMs,
    created_at: existing?.created_at ?? nowMs,
  }
  await saveSub(env, sub)
  return { ok: true, sub }
}

/** 스토어에 다시 묻는다. 묻지 못하면 (스토어 장애) checked_at 만 바꾸고 그대로 둔다 */
async function refresh(env: RelayEnv, sub: Sub, nowMs: number): Promise<Sub> {
  try {
    const r = sub.store === 'apple' ? await claimApple(env, sub.ref, nowMs, false) : sub.store === 'google' ? await claimGoogle(env, sub.token ?? sub.ref, nowMs, false) : null
    if (r?.ok) return r.sub
    if (r && r.status === 404) {
      const s = { ...sub, state: 'expired' as const, checked_at: nowMs }
      await saveSub(env, s)
      return s
    }
  } catch {
    // 아래
  }
  const s = { ...sub, checked_at: nowMs }
  await saveSub(env, s)
  return s
}

/** 코드 → 구독 (5분 캐시). 만료 시각이 지났으면 30분에 한 번 스토어에 다시 묻는다 */
export async function subForCode(env: RelayEnv, code: string, nowMs: number): Promise<Sub | null> {
  const c = subCache.get(code)
  let sub = c && nowMs - c.at < SUB_CACHE_MS ? c.sub : await subByCode(env, code)
  if (!c || c.sub !== sub) subCache.set(code, { sub, at: nowMs })
  if (subCache.size > 5000) subCache.delete(subCache.keys().next().value!)
  if (sub && sub.store !== 'manual' && sub.state !== 'revoked' && nowMs > sub.expires_at && nowMs - sub.checked_at > RECHECK_MS) sub = await refresh(env, sub, nowMs)
  return sub
}

/** 스토어가 '유효' 라고 한 구독은 만료 시각 뒤 3일까지 쓴다 (갱신이 늦게 반영되거나 스토어에 묻지 못할 때) */
export const subActive = (s: Sub, nowMs: number) => s.state === 'active' && nowMs <= s.expires_at + GRACE_MS

/** 스토어 알림이 온 구독을 다시 확인한다 (알림 내용은 믿지 않고 신호로만 쓴다) */
export async function refreshByRef(env: RelayEnv, store: 'apple' | 'google', ref: string, nowMs: number) {
  if (store === 'apple') {
    const s = await subByRef(env, 'apple', ref)
    if (s) await refresh(env, s, nowMs)
    return
  }
  // 구글: 새 토큰이면 linkedPurchaseToken 으로 이어진 코드를 찾는다. 코드가 없는 구독은 만들지 않는다 (앱이 claim 할 때 만든다)
  await claimGoogle(env, ref, nowMs, false).catch(() => undefined)
}
