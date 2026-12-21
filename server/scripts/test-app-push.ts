// 앱 푸시 (push_devices + 중계 서버 발송) 시험. 가짜 중계 서버를 띄워 요청을 받고 ct 를 기기 키로 풀어 본다.
//   cd server && npx tsx scripts/test-app-push.ts
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import { ZodError } from 'zod'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'naslack-app-push-'))
process.env.NASLACK_DATA = temp
process.env.NASLACK_STORAGE = path.join(temp, 'storage')

// 시험용 라이선스 키 (이 프로세스 안에서만 만든다)
const licKeys = crypto.generateKeyPairSync('ed25519')
process.env.NASLACK_PUSH_ALLOW_LOCAL = '1'
process.env.NASLACK_TEST_LICENSE_PUBLIC_KEY = licKeys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')
const sign = (payload: object) => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `NASLACK1.${body}.${crypto.sign(null, Buffer.from(`NASLACK1.${body}`), licKeys.privateKey).toString('base64url')}`
}
const COMMERCIAL = sign({ id: 'lic_t', licensee: 't', kind: 'commercial', issuedAt: 1, updatesUntil: null })
const PERSONAL = sign({ id: 'lic_p', licensee: 'p', kind: 'personal', issuedAt: 1, updatesUntil: null })

const { default: pushRoutes } = await import('../src/routes/push')
const { createUser } = await import('../src/routes/auth')
const { createSession } = await import('../src/lib/auth')
const { q, db, setSetting } = await import('../src/db')
const { updateSettings } = await import('../src/services/settings')
const { pushNotification, setPrefs, getPrefs, sendTestPush } = await import('../src/services/push')
const { decryptForDevice, encryptForDevice, buildPlaintext, resetAppPushState, MAX_CT } = await import('../src/services/appPush')

// ───────── 가짜 중계 서버 ─────────
type Sent = { auth: string; messages: any[] }
const sent: Sent[] = []
let reply: (msgs: any[]) => { status: number; body: unknown; headers?: Record<string, string> } = (msgs) => ({ status: 200, body: { results: msgs.map(() => ({ status: 'ok' })) } })
let statusReply: { status: number; body: unknown } = { status: 200, body: { license: { id: 'lic_t', kind: 'commercial' }, push: { active: true, until: 1798675200000, seats: 30 } } }
let statusCalls = 0
const relay = http.createServer((req, res) => {
  let data = ''
  req.on('data', (c) => (data += c))
  req.on('end', () => {
    if (req.url === '/v1/status') {
      statusCalls++
      res.writeHead(statusReply.status, { 'content-type': 'application/json' }).end(JSON.stringify(statusReply.body))
      return
    }
    const j = JSON.parse(data)
    sent.push({ auth: String(req.headers.authorization), messages: j.messages })
    const r = reply(j.messages)
    res.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers ?? {}) }).end(JSON.stringify(r.body))
  })
})
await new Promise<void>((ok) => relay.listen(0, '127.0.0.1', ok))
const relayPort = (relay.address() as any).port
updateSettings({ push: { relayUrl: `http://127.0.0.1:${relayPort}` }, workspace: { name: '시험회사' } })

const app = Fastify()
await app.register(cookie)
app.setErrorHandler((e: any, _req, reply) => reply.status(e instanceof ZodError ? 400 : (e.status ?? 500)).send({ error: e.message }))
await app.register(pushRoutes)

const alice = createUser({ handle: 'alice', name: 'Alice' })
const bob = createUser({ handle: 'bob', name: 'Bob' })
const ca = { nsid: createSession(alice, 'test').token }
const cb = { nsid: createSession(bob, 'test').token }
const newKey = () => crypto.randomBytes(32).toString('base64url')
const apnsToken = () => crypto.randomBytes(32).toString('hex')
const fcmToken = () => `${crypto.randomBytes(8).toString('base64url')}:APA91b${crypto.randomBytes(60).toString('base64url')}`
const register = (cookies: Record<string, string>, payload: object) => app.inject({ method: 'POST', url: '/push/app-devices', cookies, payload, headers: { host: 'nas.example:8443' } })

try {
  // ───────── 등록 · 입력 확인 ─────────
  const k1 = newKey()
  const t1 = apnsToken()
  const base = { provider: 'apns', token: t1, key: k1, platform: 'ios', env: 'sandbox', appVersion: '1.0.0', label: 'Alice iPhone' }
  for (const bad of [
    { ...base, provider: 'gcm' },
    { ...base, token: 'zz' + 'a'.repeat(62) },
    { ...base, key: crypto.randomBytes(16).toString('base64url') },
    { ...base, key: crypto.randomBytes(33).toString('base64url') },
    { ...base, env: 'dev' },
    { ...base, platform: 'web' },
    { ...base, provider: 'fcm', token: 'short' },
  ]) {
    const r = await register(ca, bad)
    assert.equal(r.statusCode, 400, `${JSON.stringify(bad)} → ${r.body}`)
  }
  // 패딩 있는 base64url 키도 받는다
  const r1 = await register(ca, { ...base, key: k1 + '=' })
  assert.equal(r1.statusCode, 200, r1.body)
  const id1 = r1.json().id
  const row = q.get<any>('SELECT * FROM push_devices WHERE id=?', [id1])
  assert.equal(row.key, k1)
  assert.equal(row.origin, 'http://nas.example:8443')
  assert.equal(row.env, 'sandbox')

  // 같은 토큰을 bob 이 등록하면 bob 것으로 옮겨진다 (id 유지, 키 교체)
  const k1b = newKey()
  const r1b = await register(cb, { ...base, key: k1b, label: 'Bob iPhone' })
  assert.equal(r1b.json().id, id1)
  assert.equal(q.get<any>('SELECT user_id, key FROM push_devices WHERE id=?', [id1]).user_id, bob)
  assert.equal(q.get<any>('SELECT key FROM push_devices WHERE id=?', [id1]).key, k1b)
  // alice 는 bob 의 기기를 지울 수 없다
  await app.inject({ method: 'DELETE', url: `/push/app-devices/${id1}`, cookies: ca })
  assert.ok(q.get('SELECT 1 FROM push_devices WHERE id=?', [id1]))
  await app.inject({ method: 'DELETE', url: `/push/app-devices/${id1}`, cookies: cb })
  assert.ok(!q.get('SELECT 1 FROM push_devices WHERE id=?', [id1]))

  // alice: iPhone + Android
  const ka = newKey()
  const kf = newKey()
  const ia = (await register(ca, { ...base, key: ka })).json().id
  const tf = fcmToken()
  const ifcm = (await register(ca, { provider: 'fcm', token: tf, key: kf, platform: 'android', env: 'production', label: 'Alice Pixel' })).json().id

  // ───────── 설정 화면: 라이선스 없음 ─────────
  let cfg = (await app.inject({ url: '/push/config', cookies: ca })).json()
  assert.equal(cfg.appDevices.length, 2)
  assert.deepEqual(Object.keys(cfg.appDevices[0]).sort(), ['appVersion', 'createdAt', 'env', 'failing', 'id', 'label', 'lastError', 'lastSuccessAt', 'platform', 'provider', 'service'])
  assert.deepEqual(cfg.appPush, { available: false, reason: 'no_license' })

  // 라이선스 없으면 앱 기기로는 안 보낸다
  await pushNotification(alice, { id: 'n_1', kind: 'dm', title: 'Bob', body: '안녕', link: '/c/ch1' })
  assert.equal(sent.length, 0)

  // personal → not_commercial, 보내지 않음
  setSetting('update.license', PERSONAL)
  resetAppPushState()
  cfg = (await app.inject({ url: '/push/config', cookies: ca })).json()
  assert.deepEqual(cfg.appPush, { available: false, reason: 'not_commercial' })
  await pushNotification(alice, { id: 'n_1', kind: 'dm', title: 'Bob', body: '안녕', link: '/c/ch1' })
  assert.equal(sent.length, 0)

  // ───────── 상업용 라이선스 ─────────
  setSetting('update.license', COMMERCIAL)
  resetAppPushState()
  cfg = (await app.inject({ url: '/push/config', cookies: ca })).json()
  assert.deepEqual(cfg.appPush, { available: true, until: 1798675200000 })
  await app.inject({ url: '/push/config', cookies: ca })
  assert.equal(statusCalls, 1, '상태는 캐시한다')

  q.run("INSERT INTO notifications(id,user_id,kind,title,created_at) VALUES('n_x',?,'dm','x',1)", [alice])
  assert.equal(await pushNotification(alice, { id: 'n_1', kind: 'dm', title: 'Bob', body: '안녕하세요', link: '/c/ch1' }), 'sent')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].auth, `Bearer ${COMMERCIAL}`)
  const msgs = sent[0].messages
  assert.equal(msgs.length, 2)
  const ma = msgs.find((m) => m.provider === 'apns')
  const mf = msgs.find((m) => m.provider === 'fcm')
  assert.deepEqual(Object.keys(ma).sort(), ['badge', 'collapse', 'ct', 'env', 'priority', 'provider', 'token'])
  assert.equal(ma.env, 'sandbox')
  assert.equal(ma.priority, 'high')
  assert.equal(ma.badge, 1)
  assert.equal(ma.collapse, 'n_1')
  assert.equal(mf.token, tf)
  const pa = JSON.parse(decryptForDevice(ka, ma.ct))
  assert.deepEqual(pa, { v: 1, d: ia, o: 'http://nas.example:8443', title: 'Bob', body: '안녕하세요', url: '/c/ch1', tag: 'n_1', kind: 'dm', ws: '시험회사', badge: 1 })
  assert.equal(JSON.parse(decryptForDevice(kf, mf.ct)).d, ifcm)
  // 다른 기기 키로는 풀리지 않는다
  assert.throws(() => decryptForDevice(kf, ma.ct))
  assert.ok(q.get<any>('SELECT last_success_at FROM push_devices WHERE id=?', [ia]).last_success_at)

  // 내용 숨기기 (preview 끔)
  setPrefs(alice, { ...getPrefs(alice), preview: false })
  await pushNotification(alice, { id: 'n_2', kind: 'mention', title: 'Bob 님이 멘션', body: '비밀', link: '/c/ch1' })
  const hidden = JSON.parse(decryptForDevice(ka, sent[1].messages.find((m) => m.provider === 'apns').ct))
  assert.equal(hidden.title, '시험회사')
  assert.equal(hidden.body, '새 알림이 있습니다')
  setPrefs(alice, { ...getPrefs(alice), preview: true })

  // 업무 알림은 normal
  await pushNotification(alice, { id: 'n_3', kind: 'task', title: '작업', body: 'x' })
  assert.equal(sent[2].messages[0].priority, 'normal')

  // 긴 본문은 ct 3000자 안으로 잘린다
  await pushNotification(alice, { id: 'n_4', kind: 'dm', title: 'Bob', body: '가나다라마바사'.repeat(2000), link: '/c/ch1' })
  for (const m of sent[3].messages) {
    assert.ok(m.ct.length <= MAX_CT, `ct ${m.ct.length}`)
    const p = JSON.parse(decryptForDevice(m.provider === 'apns' ? ka : kf, m.ct))
    assert.ok(p.body.endsWith('…') && p.body.length > 500, `body ${p.body.length}`)
  }
  // 이모지·영문 섞인 긴 제목/본문도 한도 안
  const pt = buildPlaintext({ id: 'pd_x', origin: 'https://a' }, { title: '😀'.repeat(5000), body: 'a"\\😀'.repeat(5000), url: '/', tag: 't', kind: 'dm', badge: 0 }, 'ws')
  assert.ok(encryptForDevice(ka, pt).length <= MAX_CT)
  JSON.parse(pt)

  // ───────── 결과 처리 ─────────
  // unregistered → 삭제, error → fail_count
  reply = (ms) => ({ status: 200, body: { results: ms.map((m: any) => (m.provider === 'fcm' ? { status: 'unregistered' } : { status: 'error', error: 'apns 503' })) } })
  await pushNotification(alice, { id: 'n_5', kind: 'dm', title: 'Bob', body: 'x' })
  assert.ok(!q.get('SELECT 1 FROM push_devices WHERE id=?', [ifcm]), 'unregistered 기기는 지운다')
  const fa = q.get<any>('SELECT fail_count, last_error FROM push_devices WHERE id=?', [ia])
  assert.equal(fa.fail_count, 1)
  assert.match(fa.last_error, /apns 503/)
  cfg = (await app.inject({ url: '/push/config', cookies: ca })).json()
  assert.equal(cfg.appDevices[0].failing, true)

  // 402 → 1시간 멈춤 (다음 알림은 중계 서버에 묻지 않는다), 상태도 no_entitlement
  reply = () => ({ status: 402, body: { error: '이용권 없음' } })
  const before = sent.length
  await pushNotification(alice, { id: 'n_6', kind: 'dm', title: 'Bob', body: 'x' })
  await pushNotification(alice, { id: 'n_7', kind: 'dm', title: 'Bob', body: 'x' })
  assert.equal(sent.length, before + 1)
  assert.equal(q.get<any>('SELECT fail_count FROM push_devices WHERE id=?', [ia]).fail_count, 1, '402 는 기기 실패로 세지 않는다')
  cfg = (await app.inject({ url: '/push/config', cookies: ca })).json()
  assert.deepEqual(cfg.appPush, { available: false, reason: 'no_entitlement' })
  // 시험 알림은 멈춤이어도 한 번 물어본다
  reply = (ms) => ({ status: 200, body: { results: ms.map(() => ({ status: 'ok' })) } })
  const test = await sendTestPush(alice)
  assert.equal(test.length, 1)
  assert.equal(test[0].ok, true)
  assert.equal((test[0].device as any).platform, 'ios')

  // 429 → retry-after 만큼 멈춤
  resetAppPushState()
  reply = () => ({ status: 429, body: { error: 'slow' }, headers: { 'retry-after': '120' } })
  const b2 = sent.length
  await pushNotification(alice, { id: 'n_8', kind: 'dm', title: 'Bob', body: 'x' })
  await pushNotification(alice, { id: 'n_9', kind: 'dm', title: 'Bob', body: 'x' })
  assert.equal(sent.length, b2 + 1)

  // 100개씩 묶는다
  resetAppPushState()
  reply = (ms) => ({ status: 200, body: { results: ms.map(() => ({ status: 'ok' })) } })
  for (let i = 0; i < 149; i++) await register(cb, { provider: 'fcm', token: fcmToken(), key: newKey(), platform: 'android', env: 'production' })
  await register(cb, { ...base, token: apnsToken(), key: newKey() })
  const b3 = sent.length
  await pushNotification(bob, { id: 'n_10', kind: 'dm', title: 'Alice', body: 'hi' })
  assert.deepEqual(
    sent.slice(b3).map((s) => s.messages.length),
    [100, 50],
  )

  // 관리자 화면의 기기 수에 앱 기기도 들어간다
  const counted = q.get<any>('SELECT count(*) n FROM (SELECT user_id FROM push_subscriptions UNION ALL SELECT user_id FROM push_devices)')
  assert.equal(counted.n, 151)

  console.log('앱 푸시: 등록·검증·이동·삭제, 암호화(AAD)·평문 규약·길이 제한·preview, 결과(ok/unregistered/error), 402/429 멈춤, 100개 묶음 — 통과')
} finally {
  await app.close()
  relay.close()
  db.close()
  fs.rmSync(temp, { recursive: true, force: true })
}
