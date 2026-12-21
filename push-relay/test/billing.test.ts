// 앱 안 결제 → 활성화 코드 → 월 한도 시험. D1 은 node:sqlite 로 흉내 내고 (진짜 SQL 을 돌린다), 애플·구글 API 는 가짜 fetch.
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import nodeCrypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import worker, { type RelayEnv, resetCaches } from '../src/index.ts'
import { PLANS, newCode, normalizeCode, planOf } from '../src/billing.ts'

function fakeD1() {
  const d = new DatabaseSync(':memory:')
  d.exec(fs.readFileSync(new URL('../migrations/0001_billing.sql', import.meta.url), 'utf8'))
  const stmt = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => stmt(sql, a),
    first: async () => (d.prepare(sql).get(...(args as never[])) as unknown) ?? null,
    run: async () => (d.prepare(sql).run(...(args as never[])), { success: true }),
    all: async () => ({ results: d.prepare(sql).all(...(args as never[])) }),
  })
  return { db: { prepare: (sql: string) => stmt(sql) } as unknown as D1Database, raw: d }
}

const ec = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
const P8 = ec.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const rsa = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const SA = JSON.stringify({ project_id: 'p', client_email: 'play@p.iam.gserviceaccount.com', private_key: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() })
const DAY = 86400_000
const CT = Buffer.from('x'.repeat(60)).toString('base64url')
const jws = (o: unknown) => `eyJhbGciOiJFUzI1NiJ9.${Buffer.from(JSON.stringify(o)).toString('base64url')}.sig`

let d1: ReturnType<typeof fakeD1>
let calls: { url: string; method: string; headers: Record<string, string>; body: string }[]
let responder: (url: string, method: string) => Response
const realFetch = globalThis.fetch
const realNow = Date.now
let clock = 0

function env(over: Partial<RelayEnv> = {}): RelayEnv {
  return {
    ENTITLEMENTS: { get: async () => null } as unknown as KVNamespace,
    LICENSE_PUBLIC_KEY: Buffer.alloc(32).toString('base64'),
    APNS_TOPIC: 'dev.spade6.naslack',
    FCM_SERVICE_ACCOUNT: SA,
    BILLING: d1.db,
    APPLE_IAP_KEY_P8: P8,
    APPLE_IAP_KEY_ID: 'IAPKEY1234',
    APPLE_IAP_ISSUER_ID: 'issuer-uuid',
    ...over,
  }
}

/** 애플 구독 상태 응답 */
let apple: { env: 'production' | 'sandbox'; status: number; productId: string; expires: number; revoked?: boolean } | null
/** 구글 구독 상태 (토큰별) */
let google: Map<string, { state: string; productId: string; expires: number; linked?: string; ack?: string }>

beforeEach(() => {
  resetCaches()
  d1 = fakeD1()
  calls = []
  clock = Date.UTC(2027, 0, 15)
  Date.now = () => clock
  apple = { env: 'production', status: 1, productId: 'dev.spade6.naslack.push.team.monthly', expires: clock + 30 * DAY }
  google = new Map()
  responder = (url) => {
    if (url.includes('oauth2.googleapis.com')) return Response.json({ access_token: 'ya29.play' })
    const am = /api\.storekit(-sandbox)?\.itunes\.apple\.com\/inApps\/v1\/subscriptions\/(\d+)$/.exec(url)
    if (am) {
      const which = am[1] ? 'sandbox' : 'production'
      if (!apple || apple.env !== which) return Response.json({ errorCode: 4040010 }, { status: 404 })
      return Response.json({
        environment: which === 'sandbox' ? 'Sandbox' : 'Production',
        bundleId: 'dev.spade6.naslack',
        data: [{ lastTransactions: [{ originalTransactionId: '2000000100', status: apple.status, signedTransactionInfo: jws({ productId: apple.productId, expiresDate: apple.expires, originalTransactionId: '2000000100', bundleId: 'dev.spade6.naslack', ...(apple.revoked ? { revocationDate: clock } : {}) }) }] }],
      })
    }
    const gm = /subscriptionsv2\/tokens\/([^/]+)$/.exec(url)
    if (gm) {
      const g = google.get(decodeURIComponent(gm[1]))
      if (!g) return Response.json({ error: { code: 404 } }, { status: 404 })
      return Response.json({ subscriptionState: g.state, acknowledgementState: g.ack ?? 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED', linkedPurchaseToken: g.linked, lineItems: [{ productId: g.productId, expiryTime: new Date(g.expires).toISOString() }] })
    }
    if (url.endsWith(':acknowledge')) return new Response('{}')
    if (url.startsWith('https://api.push.apple.com/')) return new Response(null, { status: 200 })
    return new Response('?', { status: 500 })
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    calls.push({ url, method: init?.method ?? 'GET', headers, body: String(init?.body ?? '') })
    return responder(url, init?.method ?? 'GET')
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  Date.now = realNow
})

const post = (path: string, body: unknown, e = env(), headers: Record<string, string> = {}) =>
  worker.fetch(new Request(`https://relay.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }), e, {} as ExecutionContext)
const claim = (body: unknown, e = env()) => post('/v1/iap/claim', body, e)
const send = (code: string, n: number, e = env()) =>
  post('/v1/send', { messages: Array.from({ length: n }, () => ({ provider: 'fcm', token: 'fcm-token:abc', ct: CT })) }, e, { authorization: `Bearer ${code}` })
const status = (code: string, e = env()) => worker.fetch(new Request('https://relay.test/v1/status', { headers: { authorization: `Bearer ${code}` } }), e, {} as ExecutionContext)

describe('코드', () => {
  it('형식과 정규화', () => {
    for (let i = 0; i < 50; i++) {
      const c = newCode()
      assert.match(c, /^NSP-[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/)
      assert.equal(normalizeCode(c.toLowerCase().replace(/-/g, ' ')), c)
    }
    assert.equal(normalizeCode('nsp-0o1l-aaaa-bbbb-cccc'), 'NSP-0011-AAAA-BBBB-CCCC')
    assert.equal(normalizeCode('NSP-AAAA'), null)
    assert.equal(normalizeCode('NASLACK1.x.y'), null)
  })
  it('상품 id → 요금제', () => {
    assert.equal(planOf('dev.spade6.naslack.push.team.yearly'), 'team')
    assert.equal(planOf('push_business'), 'business')
    assert.equal(planOf('something'), null)
  })
})

describe('애플 구매', () => {
  it('거래를 애플에 확인하고 코드를 준다. 다시 물으면 같은 코드', async () => {
    const r = (await (await claim({ store: 'apple', transactionId: '2000000123' })).json()) as any
    assert.match(r.code, /^NSP-/)
    assert.equal(r.push.active, true)
    assert.equal(r.push.plan, 'team')
    assert.equal(r.push.limit, PLANS.team.limit)
    const a = calls.find((c) => c.url.includes('storekit'))!
    assert.equal(a.url, 'https://api.storekit.itunes.apple.com/inApps/v1/subscriptions/2000000123')
    const [h, c, s] = a.headers.authorization.slice(7).split('.')
    const claims = JSON.parse(Buffer.from(c, 'base64url').toString())
    assert.deepEqual([JSON.parse(Buffer.from(h, 'base64url').toString()).kid, claims.iss, claims.aud, claims.bid], ['IAPKEY1234', 'issuer-uuid', 'appstoreconnect-v1', 'dev.spade6.naslack'])
    assert.ok(nodeCrypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')))

    const again = (await (await claim({ store: 'apple', transactionId: 2000000100 })).json()) as any
    assert.equal(again.code, r.code, '구매 복원 = 같은 코드')
  })

  it('샌드박스(TestFlight) 거래도 찾는다', async () => {
    apple!.env = 'sandbox'
    const r = (await (await claim({ store: 'apple', transactionId: '1' })).json()) as any
    assert.equal(r.push.active, true)
    assert.ok(calls.some((c) => c.url.startsWith('https://api.storekit-sandbox')))
  })

  it('없는 거래 404, 다른 상품 400, 잘못된 본문 400', async () => {
    apple = null
    assert.equal((await claim({ store: 'apple', transactionId: '5' })).status, 404)
    // 출시 전: 운영 서버는 401, 샌드박스에는 있음 → 샌드박스로 발급
    apple = { env: 'sandbox', status: 1, productId: 'dev.spade6.naslack.push.team.monthly', expires: clock + DAY }
    const live = responder
    responder = (url, m) => (url.startsWith('https://api.storekit.itunes') ? new Response('', { status: 401 }) : live(url, m))
    assert.equal((await claim({ store: 'apple', transactionId: '6' })).status, 200)
    apple = null
    assert.equal((await claim({ store: 'apple', transactionId: '6' })).status, 502) // 운영 401 + 샌드박스 없음 → 운영 오류를 알린다
    responder = live
    apple = null
    apple = { env: 'production', status: 1, productId: 'dev.spade6.naslack.other', expires: clock + DAY }
    assert.equal((await claim({ store: 'apple', transactionId: '5' })).status, 400)
    assert.equal((await claim({ store: 'apple' })).status, 400)
    assert.equal((await claim({ store: 'apple', transactionId: '../x' })).status, 404)
  })

  it('만료되면 30분에 한 번 애플에 다시 묻고, 갱신됐으면 계속 쓴다', async () => {
    const { code } = (await (await claim({ store: 'apple', transactionId: '7' })).json()) as any
    clock += 31 * DAY // 만료 뒤 하루, 유예 안
    apple!.expires = clock + 30 * DAY // 애플에서는 갱신됨
    const n = calls.length
    assert.equal((await send(code, 1)).status, 200)
    assert.ok(calls.slice(n).some((c) => c.url.includes('storekit')))
    const s = (await (await status(code)).json()) as any
    assert.equal(s.push.active, true)
    assert.equal(s.push.until, apple!.expires)
  })

  it('해지 후 만료 + 유예가 지나면 402, 환불은 바로 402', async () => {
    const { code } = (await (await claim({ store: 'apple', transactionId: '7' })).json()) as any
    apple!.status = 2
    clock += 34 * DAY
    const r = await send(code, 1)
    assert.equal(r.status, 402)
    assert.equal(((await r.json()) as any).reason, 'no_entitlement')

    apple = { env: 'production', status: 5, productId: 'dev.spade6.naslack.push.team.monthly', expires: clock + 20 * DAY, revoked: true }
    const r2 = (await (await claim({ store: 'apple', transactionId: '7' })).json()) as any
    assert.equal(r2.code, code)
    assert.equal(r2.push.active, false)
  })

  it('애플 알림(웹훅)은 신호로만 쓰고 애플에 다시 묻는다', async () => {
    const { code } = (await (await claim({ store: 'apple', transactionId: '7' })).json()) as any
    apple!.status = 5
    apple!.revoked = true
    const r = await post('/v1/iap/apple/notify', { signedPayload: jws({ notificationType: 'REFUND', data: { signedTransactionInfo: jws({ originalTransactionId: '2000000100' }) } }) })
    assert.equal(r.status, 200)
    resetCaches()
    assert.equal((await send(code, 1)).status, 402)
  })
})

describe('구글 구매', () => {
  it('구매 토큰 확인 + 확인(acknowledge) + 코드', async () => {
    google.set('tok-aaaaaaaaaa', { state: 'SUBSCRIPTION_STATE_ACTIVE', productId: 'push_business', expires: clock + 365 * DAY, ack: 'ACKNOWLEDGEMENT_STATE_PENDING' })
    const r = (await (await claim({ store: 'google', purchaseToken: 'tok-aaaaaaaaaa' })).json()) as any
    assert.equal(r.push.plan, 'business')
    assert.equal(r.push.limit, 150_000)
    const g = calls.find((c) => c.url.includes('subscriptionsv2'))!
    assert.equal(g.url, 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/dev.spade6.naslack/purchases/subscriptionsv2/tokens/tok-aaaaaaaaaa')
    assert.equal(g.headers.authorization, 'Bearer ya29.play')
    const ack = calls.find((c) => c.url.endsWith(':acknowledge'))!
    assert.equal(ack.method, 'POST')
    assert.ok(ack.url.includes('/purchases/subscriptions/push_business/tokens/tok-aaaaaaaaaa:acknowledge'))
    const oauth = calls.find((c) => c.url.includes('oauth2'))!
    const assertion = JSON.parse(Buffer.from(new URLSearchParams(oauth.body).get('assertion')!.split('.')[1], 'base64url').toString())
    assert.equal(assertion.scope, 'https://www.googleapis.com/auth/androidpublisher')
  })

  it('요금제를 바꿔 새 토큰이 나와도 같은 코드', async () => {
    google.set('tok-old-000000', { state: 'SUBSCRIPTION_STATE_ACTIVE', productId: 'push_team', expires: clock + 30 * DAY })
    const a = (await (await claim({ store: 'google', purchaseToken: 'tok-old-000000' })).json()) as any
    google.set('tok-new-000000', { state: 'SUBSCRIPTION_STATE_ACTIVE', productId: 'push_business', expires: clock + 30 * DAY, linked: 'tok-old-000000' })
    const b = (await (await claim({ store: 'google', purchaseToken: 'tok-new-000000' })).json()) as any
    assert.equal(b.code, a.code)
    assert.equal(b.push.plan, 'business')
  })

  it('결제 대기 409, 없는 토큰 404', async () => {
    google.set('tok-pending-0', { state: 'SUBSCRIPTION_STATE_PENDING', productId: 'push_team', expires: clock })
    assert.equal((await claim({ store: 'google', purchaseToken: 'tok-pending-0' })).status, 409)
    assert.equal((await claim({ store: 'google', purchaseToken: 'tok-nothing-0' })).status, 404)
  })

  it('RTDN 은 코드가 있는 구독만 갱신하고 새로 만들지 않는다', async () => {
    google.set('tok-stranger-0', { state: 'SUBSCRIPTION_STATE_ACTIVE', productId: 'push_team', expires: clock + DAY })
    const data = Buffer.from(JSON.stringify({ subscriptionNotification: { purchaseToken: 'tok-stranger-0' } })).toString('base64')
    assert.equal((await post('/v1/iap/google/notify', { message: { data } })).status, 200)
    assert.equal((d1.raw.prepare('SELECT count(*) AS n FROM subs').get() as any).n, 0)
  })

  it('NOTIFY_SECRET 이 있으면 key 가 맞아야 한다', async () => {
    assert.equal((await post('/v1/iap/google/notify', {}, env({ NOTIFY_SECRET: 's3' }))).status, 403)
    assert.equal((await post('/v1/iap/google/notify?key=s3', {}, env({ NOTIFY_SECRET: 's3' }))).status, 200)
  })
})

describe('월 한도', () => {
  it('한도까지 보내고, 넘으면 402 quota + 다음 달 1일에 풀린다', async () => {
    const { code } = (await (await claim({ store: 'apple', transactionId: '7' })).json()) as any
    d1.raw.prepare('INSERT INTO usage (code, month, n) VALUES (?, ?, ?)').run(code, '2027-01', PLANS.team.limit - 50)
    assert.equal((await send(code, 100)).status, 200, '한도 직전 묶음은 넘쳐도 보낸다')
    const r = await send(code, 1)
    assert.equal(r.status, 402)
    const j = (await r.json()) as any
    assert.equal(j.reason, 'quota')
    assert.equal(j.resetAt, Date.UTC(2027, 1, 1))
    const s = (await (await status(code)).json()) as any
    assert.deepEqual([s.push.active, s.push.reason, s.push.used], [false, 'quota', PLANS.team.limit])

    clock = Date.UTC(2027, 1, 1, 0, 0, 1)
    resetCaches()
    assert.equal((await send(code, 1)).status, 200)
  })

  it('사용량은 메시지 수로 센다', async () => {
    const { code } = (await (await claim({ store: 'apple', transactionId: '7' })).json()) as any
    await send(code, 3)
    await send(code, 2)
    const s = (await (await status(code)).json()) as any
    assert.equal(s.push.used, 5)
  })

  it('없는 코드 401, 결제 저장소가 없는 중계 서버는 401', async () => {
    assert.equal((await send('NSP-AAAA-BBBB-CCCC-DDDD', 1)).status, 401)
    assert.equal((await send('NSP-AAAA-BBBB-CCCC-DDDD', 1, env({ BILLING: undefined }))).status, 401)
  })
})

describe('코드 발급 속도 제한', () => {
  it('IP 별 분당 10번', async () => {
    apple = null
    for (let i = 0; i < 10; i++) assert.equal((await claim({ store: 'apple', transactionId: '1' })).status, 404)
    assert.equal((await claim({ store: 'apple', transactionId: '1' })).status, 429)
  })
})
