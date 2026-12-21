// 중계 Worker 시험: fetch 처리기를 Node 에서 그대로 부르고, 외부 fetch(APNs/FCM/OAuth)와 KV 는 가짜로 바꾼다.
//   npm test   (node --test, Node 22.18+ 의 타입 제거 실행)
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import nodeCrypto from 'node:crypto'
import worker, { type RelayEnv, resetCaches } from '../src/index.ts'
import { fcmUnregistered } from '../src/fcm.ts'

// ───────── 시험용 키 (이 파일 안에서만 만든다) ─────────
const lic = nodeCrypto.generateKeyPairSync('ed25519')
const LICENSE_PUBLIC_KEY = lic.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')
const other = nodeCrypto.generateKeyPairSync('ed25519')

function license(payload: Record<string, unknown>, key = lic.privateKey) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = nodeCrypto.sign(null, Buffer.from(`NASLACK1.${body}`), key)
  return `NASLACK1.${body}.${sig.toString('base64url')}`
}
const base = { licensee: '시험', issuedAt: 1, updatesUntil: null, seats: null }
const COMMERCIAL = license({ ...base, id: 'lic_com', kind: 'commercial' })
const OWNER = license({ ...base, id: 'lic_owner', kind: 'owner' })
const PERSONAL = license({ ...base, id: 'lic_per', kind: 'personal' })
const REVOKED_LIC = license({ ...base, id: 'lic_rev', kind: 'commercial' })
const FORGED = license({ ...base, id: 'lic_com', kind: 'commercial' }, other.privateKey)

const ec = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
const APNS_KEY_P8 = ec.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const rsa = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const SA = {
  type: 'service_account',
  project_id: 'naslack-test',
  client_email: 'relay@naslack-test.iam.gserviceaccount.com',
  private_key: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  token_uri: 'https://oauth2.googleapis.com/token',
}

const DAY = 86400_000
const APNS_TOKEN = 'a'.repeat(64)
const CT = Buffer.from('x'.repeat(60)).toString('base64url')

// ───────── 가짜 KV · fetch ─────────
let kv: Map<string, string>
let kvReads = 0
let calls: { url: string; method: string; headers: Record<string, string>; body: string }[]
let responder: (url: string, init: { headers: Record<string, string>; body: string }) => Response
const realFetch = globalThis.fetch
const realNow = Date.now
let clock = 0

function env(over: Partial<RelayEnv> = {}): RelayEnv {
  return {
    ENTITLEMENTS: {
      get: async (k: string) => {
        kvReads++
        return kv.get(k) ?? null
      },
    } as unknown as KVNamespace,
    LICENSE_PUBLIC_KEY,
    REVOKED: 'lic_rev, lic_other',
    APNS_TOPIC: 'dev.spade6.naslack',
    APNS_KEY_P8,
    APNS_KEY_ID: 'KEYID12345',
    APNS_TEAM_ID: 'TEAM123456',
    FCM_SERVICE_ACCOUNT: JSON.stringify(SA),
    ...over,
  }
}

const defaultResponder = (url: string) => {
  if (url.includes('oauth2.googleapis.com/token') || url.endsWith('/oauth/token')) return Response.json({ access_token: 'ya29.test', expires_in: 3599 })
  return new Response(url.includes('fcm') ? '{"name":"projects/x/messages/1"}' : null, { status: 200 })
}

beforeEach(() => {
  resetCaches()
  kv = new Map([['push:lic_com', JSON.stringify({ until: realNow() + 30 * DAY, seats: 30 })]])
  kvReads = 0
  calls = []
  responder = defaultResponder
  clock = realNow()
  Date.now = () => clock
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    const body = String(init?.body ?? '')
    calls.push({ url, method: init?.method ?? 'GET', headers, body })
    return responder(url, { headers, body })
  }) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = realFetch
  Date.now = realNow
})

const send = (lic: string | null, messages: unknown[], e = env()) =>
  worker.fetch(
    new Request('https://relay.test/v1/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(lic ? { authorization: `Bearer ${lic}` } : {}) },
      body: JSON.stringify({ messages }),
    }),
    e,
    {} as ExecutionContext,
  )
const status = (lic: string, e = env()) => worker.fetch(new Request('https://relay.test/v1/status', { headers: { authorization: `Bearer ${lic}` } }), e, {} as ExecutionContext)

const apnsMsg = (over: Record<string, unknown> = {}) => ({ provider: 'apns', token: APNS_TOKEN, env: 'production', ct: CT, badge: 3, collapse: 'n_abc', priority: 'high', ...over })
const fcmMsg = (over: Record<string, unknown> = {}) => ({ provider: 'fcm', token: 'fcm-token:abc_123', ct: CT, collapse: 'n_abc', priority: 'high', ...over })

const decodeJwt = (jwt: string) => {
  const [h, c] = jwt.split('.')
  return { header: JSON.parse(Buffer.from(h, 'base64url').toString()), claims: JSON.parse(Buffer.from(c, 'base64url').toString()) }
}

// ───────── 라이선스 · 이용권 ─────────
describe('인증과 이용권', () => {
  it('라이선스가 없거나 서명이 틀리거나 취소됐으면 401', async () => {
    assert.equal((await send(null, [])).status, 401)
    assert.equal((await send('NASLACK1.abc.def', [])).status, 401)
    assert.equal((await send(FORGED, [])).status, 401)
    assert.equal((await send(REVOKED_LIC, [])).status, 401)
    assert.equal((await status(FORGED)).status, 401)
    assert.equal(calls.length, 0)
  })

  it('개인 라이선스는 403', async () => {
    const r = await send(PERSONAL, [apnsMsg()])
    assert.equal(r.status, 403)
    const s = (await (await status(PERSONAL)).json()) as any
    assert.deepEqual(s, { license: { id: 'lic_per', kind: 'personal' }, push: { active: false, reason: 'not_commercial' } })
  })

  it('이용권이 없으면 402, 만료 7일 넘으면 402', async () => {
    kv.clear()
    assert.equal((await send(COMMERCIAL, [apnsMsg()])).status, 402)
    resetCaches()
    kv.set('push:lic_com', JSON.stringify({ until: clock - 8 * DAY, seats: 5 }))
    assert.equal((await send(COMMERCIAL, [apnsMsg()])).status, 402)
    const s = (await (await status(COMMERCIAL)).json()) as any
    assert.equal(s.push.active, false)
    assert.equal(s.push.reason, 'no_entitlement')
    assert.equal(calls.length, 0)
  })

  it('만료 뒤 7일 유예 안이면 보낸다', async () => {
    const until = clock - 3 * DAY
    kv.set('push:lic_com', JSON.stringify({ until, seats: null }))
    const r = await send(COMMERCIAL, [apnsMsg()])
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), { results: [{ status: 'ok' }] })
    const s = (await (await status(COMMERCIAL)).json()) as any
    assert.deepEqual(s.push, { active: true, until, seats: null, grace: true })
  })

  it('유효한 이용권: status 에 until/seats', async () => {
    const s = (await (await status(COMMERCIAL)).json()) as any
    assert.deepEqual(s.license, { id: 'lic_com', kind: 'commercial' })
    assert.equal(s.push.active, true)
    assert.equal(s.push.seats, 30)
    assert.equal(typeof s.push.until, 'number')
  })

  it('owner 는 이용권 없이 통과', async () => {
    kv.clear()
    const r = await send(OWNER, [apnsMsg()])
    assert.equal(r.status, 200)
    const s = (await (await status(OWNER)).json()) as any
    assert.deepEqual(s.push, { active: true, until: null, seats: null })
  })

  it('이용권 조회는 5분 캐시', async () => {
    await send(COMMERCIAL, [apnsMsg()])
    await send(COMMERCIAL, [apnsMsg()])
    assert.equal(kvReads, 1)
    clock += 5 * 60_000 + 1
    await send(COMMERCIAL, [apnsMsg()])
    assert.equal(kvReads, 2)
  })

  it('100개 넘으면 413, 깨진 본문은 400', async () => {
    const r = await send(COMMERCIAL, Array.from({ length: 101 }, () => apnsMsg()))
    assert.equal(r.status, 413)
    const bad = await worker.fetch(
      new Request('https://relay.test/v1/send', { method: 'POST', headers: { authorization: `Bearer ${COMMERCIAL}` }, body: 'nope' }),
      env(),
      {} as ExecutionContext,
    )
    assert.equal(bad.status, 400)
    assert.equal(calls.length, 0)
  })

  it('속도 제한 바인딩이 막으면 429 + retry-after', async () => {
    const keys: string[] = []
    const e = env({ RATE_LIMITER: { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) } as RateLimit })
    const r = await send(COMMERCIAL, [apnsMsg()], e)
    assert.equal(r.status, 429)
    assert.equal(r.headers.get('retry-after'), '60')
    assert.deepEqual(keys, ['lic_com'])
  })

  it('잘못된 메서드·경로', async () => {
    assert.equal((await worker.fetch(new Request('https://relay.test/v1/send'), env(), {} as ExecutionContext)).status, 405)
    assert.equal((await worker.fetch(new Request('https://relay.test/nope'), env(), {} as ExecutionContext)).status, 404)
  })
})

// ───────── APNs ─────────
describe('APNs', () => {
  it('요청 주소·헤더·본문이 규약대로', async () => {
    const r = await send(COMMERCIAL, [apnsMsg(), apnsMsg({ env: 'sandbox', priority: 'normal', badge: undefined, collapse: undefined })])
    assert.deepEqual(await r.json(), { results: [{ status: 'ok' }, { status: 'ok' }] })
    assert.equal(calls.length, 2)
    const prod = calls.find((c) => c.url.startsWith('https://api.push.apple.com/'))!
    const sb = calls.find((c) => c.url.startsWith('https://api.sandbox.push.apple.com/'))!
    assert.equal(prod.url, `https://api.push.apple.com/3/device/${APNS_TOKEN}`)
    assert.equal(prod.method, 'POST')
    assert.equal(prod.headers['apns-topic'], 'dev.spade6.naslack')
    assert.equal(prod.headers['apns-push-type'], 'alert')
    assert.equal(prod.headers['apns-priority'], '10')
    assert.equal(prod.headers['apns-collapse-id'], 'n_abc')
    assert.deepEqual(JSON.parse(prod.body), {
      aps: { alert: { title: 'NASlack', body: '새 알림이 있습니다' }, 'mutable-content': 1, badge: 3, sound: 'default' },
      ct: CT,
    })
    assert.equal(sb.headers['apns-priority'], '5')
    assert.equal(sb.headers['apns-collapse-id'], undefined)
    assert.equal(JSON.parse(sb.body).aps.badge, undefined)

    // JWT: ES256, kid/iss, 서명이 공개키로 맞는다
    const m = /^bearer (.+)$/.exec(prod.headers.authorization)!
    const jwt = m[1]
    const { header, claims } = decodeJwt(jwt)
    assert.deepEqual(header, { alg: 'ES256', typ: 'JWT', kid: 'KEYID12345' })
    assert.equal(claims.iss, 'TEAM123456')
    assert.equal(claims.iat, Math.floor(clock / 1000))
    const [h, c, s] = jwt.split('.')
    assert.ok(nodeCrypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')))
  })

  it('JWT 는 50분 캐시', async () => {
    await send(COMMERCIAL, [apnsMsg()])
    clock += 49 * 60_000
    await send(COMMERCIAL, [apnsMsg()])
    clock += 2 * 60_000
    await send(COMMERCIAL, [apnsMsg()])
    const auths = calls.map((c) => c.headers.authorization)
    assert.equal(auths[0], auths[1])
    assert.notEqual(auths[1], auths[2])
  })

  it('410, 400 BadDeviceToken/Unregistered → unregistered, 나머지는 error', async () => {
    const tokens = ['1', '2', '3', '4', '5'].map((d) => d.repeat(64))
    responder = (url) => {
      const t = url.split('/').pop()!
      if (t === tokens[0]) return Response.json({ reason: 'Unregistered', timestamp: 1 }, { status: 410 })
      if (t === tokens[1]) return Response.json({ reason: 'BadDeviceToken' }, { status: 400 })
      if (t === tokens[2]) return Response.json({ reason: 'Unregistered' }, { status: 400 })
      if (t === tokens[3]) return Response.json({ reason: 'BadTopic' }, { status: 400 })
      return new Response('', { status: 503 })
    }
    const r = (await (await send(COMMERCIAL, tokens.map((token) => apnsMsg({ token })))).json()) as any
    assert.deepEqual(r.results, [
      { status: 'unregistered' },
      { status: 'unregistered' },
      { status: 'unregistered' },
      { status: 'error', error: 'apns 400 BadTopic' },
      { status: 'error', error: 'apns 503' },
    ])
    // 오류 문자열에 토큰이 들어가지 않는다
    assert.ok(!JSON.stringify(r).includes(tokens[3]))
  })

  it('ExpiredProviderToken 이면 JWT 를 새로 만들어 한 번 더', async () => {
    let n = 0
    responder = () => (n++ === 0 ? Response.json({ reason: 'ExpiredProviderToken' }, { status: 403 }) : new Response(null, { status: 200 }))
    const r = (await (await send(COMMERCIAL, [apnsMsg()])).json()) as any
    assert.deepEqual(r.results, [{ status: 'ok' }])
    assert.equal(calls.length, 2)
  })

  it('잘못된 메시지는 그 칸만 error, 키가 없으면 apns_not_configured', async () => {
    const r = (await (await send(COMMERCIAL, [apnsMsg({ token: 'zz' }), { provider: 'x' }, apnsMsg({ ct: 'a'.repeat(3001) }), apnsMsg()], env({ APNS_KEY_P8: undefined }))).json()) as any
    assert.deepEqual(r.results, [
      { status: 'error', error: 'invalid token' },
      { status: 'error', error: 'invalid provider' },
      { status: 'error', error: 'ct too large' },
      { status: 'error', error: 'apns_not_configured' },
    ])
    assert.equal(calls.length, 0)
  })

  it('TEST_UPSTREAM 이 있으면 그쪽으로', async () => {
    await send(COMMERCIAL, [apnsMsg(), apnsMsg({ env: 'sandbox' })], env({ TEST_UPSTREAM: 'http://127.0.0.1:9/' }))
    assert.deepEqual(calls.map((c) => c.url).sort(), [`http://127.0.0.1:9/apns/production/3/device/${APNS_TOKEN}`, `http://127.0.0.1:9/apns/sandbox/3/device/${APNS_TOKEN}`])
  })
})

// ───────── FCM ─────────
describe('FCM', () => {
  it('OAuth(RS256) → 데이터 전용 메시지', async () => {
    const r = await send(COMMERCIAL, [fcmMsg(), fcmMsg({ priority: 'normal', collapse: undefined })])
    assert.deepEqual(await r.json(), { results: [{ status: 'ok' }, { status: 'ok' }] })
    const oauth = calls.filter((c) => c.url === 'https://oauth2.googleapis.com/token')
    assert.equal(oauth.length, 1, '동시에 보내도 접근 토큰은 한 번만 받는다')
    assert.equal(oauth[0].headers['content-type'], 'application/x-www-form-urlencoded')
    const form = new URLSearchParams(oauth[0].body)
    assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer')
    const assertion = form.get('assertion')!
    const { header, claims } = decodeJwt(assertion)
    assert.equal(header.alg, 'RS256')
    assert.equal(claims.iss, SA.client_email)
    assert.equal(claims.aud, 'https://oauth2.googleapis.com/token')
    assert.equal(claims.scope, 'https://www.googleapis.com/auth/firebase.messaging')
    assert.equal(claims.exp - claims.iat, 3600)
    const [h, c, s] = assertion.split('.')
    assert.ok(nodeCrypto.verify('sha256', Buffer.from(`${h}.${c}`), rsa.publicKey, Buffer.from(s, 'base64url')))

    const sends = calls.filter((c) => c.url.startsWith('https://fcm.googleapis.com/'))
    assert.equal(sends.length, 2)
    assert.equal(sends[0].url, 'https://fcm.googleapis.com/v1/projects/naslack-test/messages:send')
    assert.equal(sends[0].headers.authorization, 'Bearer ya29.test')
    const bodies = sends.map((x) => JSON.parse(x.body))
    assert.deepEqual(
      bodies.find((b) => b.message.android.priority === 'HIGH'),
      { message: { token: 'fcm-token:abc_123', data: { ct: CT, v: '1' }, android: { priority: 'HIGH', ttl: '86400s', collapse_key: 'n_abc' } } },
    )
    assert.deepEqual(
      bodies.find((b) => b.message.android.priority === 'NORMAL'),
      { message: { token: 'fcm-token:abc_123', data: { ct: CT, v: '1' }, android: { priority: 'NORMAL', ttl: '86400s' } } },
    )
    // 데이터 전용: notification 블록이 없다
    assert.ok(bodies.every((b) => !('notification' in b.message)))
  })

  it('접근 토큰은 50분 캐시', async () => {
    await send(COMMERCIAL, [fcmMsg()])
    clock += 49 * 60_000
    await send(COMMERCIAL, [fcmMsg()])
    assert.equal(calls.filter((c) => c.url.includes('oauth2')).length, 1)
    clock += 2 * 60_000
    await send(COMMERCIAL, [fcmMsg()])
    assert.equal(calls.filter((c) => c.url.includes('oauth2')).length, 2)
  })

  it('404 / UNREGISTERED / 토큰 INVALID_ARGUMENT → unregistered', async () => {
    responder = (url, init) => {
      if (url.includes('oauth2')) return Response.json({ access_token: 'ya29.test' })
      const t = JSON.parse(init.body).message.token
      if (t === 't404') return Response.json({ error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.' } }, { status: 404 })
      if (t === 'tunreg')
        return Response.json(
          { error: { code: 404, status: 'NOT_FOUND', details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] } },
          { status: 404 },
        )
      if (t === 'tinvalid')
        return Response.json(
          { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'The registration token is not a valid FCM registration token', details: [{ errorCode: 'INVALID_ARGUMENT' }] } },
          { status: 400 },
        )
      if (t === 'tpayload')
        return Response.json({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Invalid JSON payload received.', details: [{ fieldViolations: [{ field: 'message.data' }] }] } }, { status: 400 })
      return Response.json({ error: { code: 500, status: 'INTERNAL' } }, { status: 500 })
    }
    const r = (await (await send(COMMERCIAL, ['t404', 'tunreg', 'tinvalid', 'tpayload', 'tboom'].map((token) => fcmMsg({ token })))).json()) as any
    assert.deepEqual(r.results, [
      { status: 'unregistered' },
      { status: 'unregistered' },
      { status: 'unregistered' },
      { status: 'error', error: 'fcm 400 INVALID_ARGUMENT' },
      { status: 'error', error: 'fcm 500 INTERNAL' },
    ])
  })

  it('fcmUnregistered: field violation message.token', () => {
    assert.equal(fcmUnregistered(400, { error: { status: 'INVALID_ARGUMENT', details: [{ fieldViolations: [{ field: 'message.token' }] }] } }), true)
    assert.equal(fcmUnregistered(500, {}), false)
  })

  it('TEST_UPSTREAM 이 있으면 OAuth·FCM 모두 그쪽으로 (aud 는 그대로)', async () => {
    await send(COMMERCIAL, [fcmMsg()], env({ TEST_UPSTREAM: 'http://127.0.0.1:9' }))
    assert.deepEqual(
      calls.map((c) => c.url),
      ['http://127.0.0.1:9/oauth/token', 'http://127.0.0.1:9/fcm/v1/projects/naslack-test/messages:send'],
    )
  })
})
