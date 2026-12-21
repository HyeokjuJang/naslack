import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'

process.env.NASLACK_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'naslack-agent-'))
process.env.NASLACK_STORAGE = path.join(process.env.NASLACK_DATA, 'storage')
const { default: routes } = await import('../src/routes/agentConnections')
const { agentHooks } = await import('../src/lib/agent')
const areaRoutes = await Promise.all(['calendar', 'goals', 'projects', 'canvas', 'auth'].map(n => import(`../src/routes/${n}`)))
const { createSession } = await import('../src/lib/auth')
const { createUser } = await import('../src/routes/auth')
const { createChannel, postMessage } = await import('../src/services/chat')
const { q, db } = await import('../src/db')
const app = Fastify()
await app.register(cookie)
agentHooks(app)
await app.register(routes)
for (const r of areaRoutes) await app.register(r.default, { prefix: '/api' })
app.setErrorHandler((err: any, _req, reply) => reply.code(err.status ?? err.statusCode ?? 500).send({ error: err.message }))
const member = createUser({ handle: 'tester', name: 'Tester' })
const other = createUser({ handle: 'colleague', name: 'Colleague' })
const channel = createChannel({ kind: 'private', name: 'team', createdBy: other, members: [member] })
const outside = createChannel({ kind: 'public', name: 'outside', createdBy: member })
const session = { nsid: createSession(member, 'test').token }
async function connect(scopes: string[], channels = [channel]) {
  const r = await app.inject({ method: 'POST', url: '/agent-connections', cookies: session, payload: { channels, scopes, name: 'test' } })
  assert.equal(r.statusCode, 200, r.body)
  const setup = await app.inject({ method: 'POST', url: '/agent/setup', payload: { code: r.json().setupCode } })
  assert.equal(setup.statusCode, 200, setup.body)
  return { authorization: 'Bearer ' + setup.json().token }
}
try {
  const realNow = Date.now
  const day = 86400_000
  const issued = realNow()
  let clock = issued
  Date.now = () => clock
  try {
    const headers = await connect(['read'])
    const expiry = () => q.get('SELECT expires FROM agent_connections').expires
    assert.equal(expiry(), issued + 30 * day)
    clock = expiry() - 1
    assert.equal((await app.inject({ url: '/agent/channels', headers })).statusCode, 200)
    assert.equal(expiry(), clock + 30 * day)
    clock += 29 * day
    const url = '/agent/' + channel + '/messages'
    assert.equal((await app.inject({ url, headers })).statusCode, 200)
    const renewed = clock + 30 * day
    assert.equal(expiry(), renewed)
    clock = renewed - 1
    assert.equal((await app.inject({ method: 'POST', url, headers, payload: { text: 'Denied' } })).statusCode, 403)
    assert.equal(expiry(), renewed)
    clock = renewed
    assert.equal((await app.inject({ url, headers })).statusCode, 401)
    assert.equal(expiry(), renewed)
  } finally {
    Date.now = realNow
  }
  const headers = await connect(['read', 'post', 'edit'])
  const url = '/agent/' + channel + '/messages'
  const post = await app.inject({ method: 'POST', url, headers, payload: { text: 'Hello' } })
  assert.equal(post.statusCode, 200, post.body)
  const id = post.json().id
  const edit = (id: string) => app.inject({ method: 'PATCH', url: url + '/' + id, headers, payload: { text: 'Updated' } })
  assert.equal((await edit(id)).statusCode, 200)
  assert.equal((await app.inject({ url, headers })).json()[0].text, 'Updated')
  const reply = await app.inject({ method: 'POST', url, headers, payload: { text: 'Reply', parent: id } })
  assert.equal(reply.statusCode, 200)
  assert.equal((await app.inject({ url: url + '?parent=' + id, headers })).json()[0].text, 'Reply')
  assert.equal((await edit(postMessage({ userId: other, channelId: channel, text: 'Independent' }).id)).statusCode, 403)
  assert.equal((await app.inject({ url: '/agent/' + outside + '/messages', headers })).statusCode, 403)
  assert.equal((await app.inject({ url: '/agent-connections', headers })).statusCode, 403)
  // 일회용 설정 코드: 한 번만, 15분 안에만, 받기 전에는 아무 토큰도 통하지 않는다
  {
    const issue = async () => (await app.inject({ method: 'POST', url: '/agent-connections', cookies: session, payload: { channels: [channel], scopes: ['read'], name: 'code' } })).json()
    const exchange = (code: string) => app.inject({ method: 'POST', url: '/agent/setup', payload: { code } })
    const first = await issue()
    assert.ok(first.setupCode.startsWith('nss_') && !('token' in first))
    const pending = (await app.inject({ url: '/agent-connections', cookies: session })).json().find((c: any) => c.name === 'code')
    assert.equal(pending.pending, true)
    assert.equal((await app.inject({ url: '/agent/channels', headers: { authorization: 'Bearer ' + first.setupCode } })).statusCode, 401)
    const got = await exchange(first.setupCode)
    assert.equal(got.statusCode, 200, got.body)
    assert.equal((await app.inject({ url: '/agent/channels', headers: { authorization: 'Bearer ' + got.json().token } })).statusCode, 200)
    assert.equal((await exchange(first.setupCode)).statusCode, 401)
    assert.equal((await app.inject({ url: '/agent-connections', cookies: session })).json().find((c: any) => c.name === 'code').pending, false)
    const late = await issue()
    const realNow = Date.now
    Date.now = () => realNow() + 16 * 60_000
    try { assert.equal((await exchange(late.setupCode)).statusCode, 401) } finally { Date.now = realNow }
    assert.equal((await exchange('nss_wrong')).statusCode, 401)
  }
  // 권한 수정: 같은 토큰으로 새 채널·권한이 바로 적용된다
  {
    const headers = await connect(['read'])
    const id = q.get("SELECT id FROM agent_connections ORDER BY rowid DESC LIMIT 1").id
    const later = createChannel({ kind: 'private', name: 'later', createdBy: member })
    const write = (h = headers) => app.inject({ method: 'POST', url: '/agent/' + later + '/messages', headers: h, payload: { text: 'Hi' } })
    const patch = (payload: object, cookies: any = session) => app.inject({ method: 'PATCH', url: '/agent-connections/' + id, cookies, payload })
    assert.equal((await write()).statusCode, 403)
    assert.equal((await patch({ name: 'test', channels: [channel, later], scopes: ['read', 'post'] })).statusCode, 200)
    assert.equal((await write()).statusCode, 200)
    // 참여 중인 모든 채널: 나중에 만든 채널도 되고, 참여하지 않은 공개 채널은 안 된다
    assert.equal((await patch({ name: 'test', channels: ['*'], scopes: ['read', 'post', 'canvas:read'] })).statusCode, 200)
    const newest = createChannel({ kind: 'public', name: 'newest', createdBy: member })
    assert.equal((await app.inject({ method: 'POST', url: '/agent/' + newest + '/messages', headers, payload: { text: 'Hi' } })).statusCode, 200)
    assert.ok((await app.inject({ url: '/agent/channels', headers })).json().some((c: any) => c.id === newest))
    const foreign = createChannel({ kind: 'public', name: 'foreign', createdBy: other })
    assert.equal((await app.inject({ url: '/agent/' + foreign + '/messages', headers })).statusCode, 403)
    assert.equal((await app.inject({ url: '/api/channels/' + foreign + '/canvas', headers })).statusCode, 403)
    assert.equal((await app.inject({ url: '/api/channels/' + newest + '/canvas', headers })).statusCode, 200)
    assert.equal((await patch({ name: 'test', channels: ['*', channel], scopes: ['read'] })).statusCode, 400)
    assert.equal((await patch({ name: 'test', channels: [foreign], scopes: ['read'] })).statusCode, 403)
    // 남의 연결은 못 고친다
    const otherSession = { nsid: createSession(other, 'test').token }
    assert.equal((await patch({ name: 'x', channels: [channel], scopes: ['read'] }, otherSession)).statusCode, 404)
    // 연결 토큰으로는 권한을 못 고친다
    assert.equal((await app.inject({ method: 'PATCH', url: '/agent-connections/' + id, headers, payload: { name: 'x', channels: ['*'], scopes: ['read'] } })).statusCode, 403)
  }
  // 캘린더·프로젝트·목표·캔버스
  {
    const all = await connect(['canvas:read', 'canvas:write', 'calendar:read', 'calendar:write', 'projects:read', 'projects:write', 'goals:read', 'goals:write'])
    const call = (method: any, url: string, payload?: object, h = all) => app.inject({ method, url: '/api' + url, headers: h, payload })
    const ok = async (r: Promise<any>) => { const res = await r; assert.equal(res.statusCode, 200, res.body); return res.json() }
    assert.ok((await ok(call('GET', '/users'))).length >= 2)
    const ev = await ok(call('POST', '/events', { title: 'Sync', startAt: '2026-12-03T10:00:00Z', endAt: '2026-12-03T11:00:00Z' }))
    await ok(call('PATCH', '/events/' + ev.id, { title: 'Sync 2' }))
    assert.equal((await ok(call('GET', '/events?start=2026-12-01&end=2026-12-08'))).find((e: any) => e.id === ev.id).title, 'Sync 2')
    assert.equal((await call('DELETE', '/events/' + ev.id)).statusCode, 403)
    const p = await ok(call('POST', '/projects', { name: 'Agent' }))
    const t = await ok(call('POST', '/projects/' + p.id + '/tasks', { title: 'Do it' }))
    await ok(call('PATCH', '/tasks/' + t.id, { status: 'done' }))
    await ok(call('POST', '/tasks/' + t.id + '/comments', { text: 'done' }))
    assert.equal((await ok(call('GET', '/tasks/' + t.id))).comments.length, 1)
    assert.equal((await call('DELETE', '/projects/' + p.id)).statusCode, 403)
    const board = await ok(call('POST', '/goals/boards', { name: 'Work' }))
    const g = await ok(call('POST', '/goals', { title: 'Year', note: '', horizon: 'year', date: '2026-01-01', parentId: null, boardId: board.id }))
    await ok(call('PATCH', '/goals/' + g.id, { done: 1 }))
    const daily = await ok(call('POST', '/goals', { title: 'Run', note: '', horizon: 'day', date: '2026-12-01', parentId: null, repeatRule: 'daily' }))
    await ok(call('PUT', '/goals/' + daily.id + '/occurrence', { date: '2026-12-02', done: 1 }))
    assert.equal((await ok(call('GET', '/goals'))).length, 2)
    await ok(call('GET', '/channels/' + channel + '/goals'))
    assert.equal((await call('GET', '/channels/' + outside + '/goals')).statusCode, 403)
    assert.equal((await call('PUT', '/goals/preferences', { calendarDefault: 1 })).statusCode, 403)
    await ok(call('PUT', '/channels/' + channel + '/canvas', { content: '# Hi', baseVersion: 0 }))
    assert.equal((await ok(call('GET', '/channels/' + channel + '/canvas'))).content, '# Hi')
    assert.equal((await call('GET', '/channels/' + outside + '/canvas')).statusCode, 403)
    const li = await ok(call('POST', '/channels/' + channel + '/list', { title: 'Item' }))
    await ok(call('PATCH', '/list/' + li.id, { status: 'done' }))
    assert.equal((await call('PATCH', '/users/me', { name: 'X' })).statusCode, 403)
    assert.equal((await call('GET', '/calendar/feed-url')).statusCode, 403)
    const readOnly = await connect(['calendar:read', 'goals:read'], [])
    assert.equal((await call('GET', '/goals', undefined, readOnly)).statusCode, 200)
    assert.equal((await call('POST', '/goals', { title: 'No', note: '', horizon: 'day', date: '2026-01-01', parentId: null }, readOnly)).statusCode, 403)
    assert.equal((await call('GET', '/projects', undefined, readOnly)).statusCode, 403)
    assert.equal((await app.inject({ url: '/agent/' + channel + '/messages', headers: readOnly })).statusCode, 403)
    assert.equal((await app.inject({ method: 'POST', url: '/agent-connections', cookies: session, payload: { channels: [], scopes: ['canvas:read'], name: 'x' } })).statusCode, 400)
  }
  const readonly = await connect(['read'])
  assert.equal((await app.inject({ method: 'POST', url, headers: readonly, payload: { text: 'Denied' } })).statusCode, 403)
  q.run("UPDATE channels SET posting='admins' WHERE id=?", [channel])
  assert.equal((await app.inject({ method: 'POST', url, headers, payload: { text: 'Denied' } })).statusCode, 403)
  q.run('DELETE FROM channel_members WHERE channel_id=? AND user_id=?', [channel, member])
  assert.equal((await app.inject({ url, headers })).statusCode, 403)
  const keys = (await app.inject({ url: '/agent-connections', cookies: session })).json()
  for (const key of keys) assert.equal((await app.inject({ method: 'DELETE', url: '/agent-connections/' + key.id, cookies: session })).statusCode, 200)
  assert.equal((await app.inject({ url, headers })).statusCode, 401)
  console.log('Member agent message and authorization checks passed.')
} finally {
  await app.close()
  db.close()
  fs.rmSync(process.env.NASLACK_DATA, { recursive: true, force: true })
}
