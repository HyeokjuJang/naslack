import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import { ZodError } from 'zod'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'naslack-artifacts-'))
process.env.NASLACK_DATA = temp
process.env.NASLACK_STORAGE = path.join(temp, 'storage')
const { default: artifacts } = await import('../src/routes/artifacts')
const { default: agents } = await import('../src/routes/agentConnections')
const { createUser } = await import('../src/routes/auth')
const { createSession } = await import('../src/lib/auth')
const { createChannel } = await import('../src/services/chat')
const { q, db } = await import('../src/db')
const app = Fastify()
await app.register(cookie)
await app.register(artifacts)
await app.register(agents)
app.setErrorHandler((e: any, _req, reply) =>
  reply.status(e instanceof ZodError ? 400 : (e.status ?? 500)).send({ error: e.message }),
)
const owner = createUser({ handle: 'owner', name: 'Owner' })
const reader = createUser({ handle: 'reader', name: 'Reader' })
const outsider = createUser({ handle: 'outsider', name: 'Outsider' })
const first = createChannel({ kind: 'private', name: 'first', createdBy: owner })
const second = createChannel({ kind: 'private', name: 'second', createdBy: owner, members: [reader] })
const login = (id: string) => ({ nsid: createSession(id, 'test').token })
const cookies = login(owner),
  other = login(reader),
  outside = login(outsider)
try {
  const body = { title: '회의 문서', blocks: [{ id: 'one', kind: 'markdown', text: '# 회의' }], resolved: false }
  const created = await app.inject({
    method: 'POST',
    url: '/artifacts',
    cookies,
    payload: { ...body, channels: [first, second] },
  })
  assert.equal(created.statusCode, 200, created.body)
  const doc = created.json()
  const url = '/artifacts/' + doc.id
  assert.equal((await app.inject({ url: '/artifacts?channel=' + first, cookies })).json()[0].id, doc.id)
  assert.deepEqual((await app.inject({ url, cookies: other })).json().channels, [second])
  assert.equal((await app.inject({ url, cookies: outside })).statusCode, 404)
  const comment = await app.inject({
    method: 'POST',
    url: url + '/comments',
    cookies: other,
    payload: { block: 'one', text: '확인' },
  })
  assert.equal(comment.statusCode, 200)
  const thread = url + '/comments/' + comment.json().comments[0].id
  for (const resolved of [true, false]) {
    const changed = await app.inject({ method: 'PATCH', url: thread, cookies, payload: { resolved } })
    assert.equal(changed.json().comments[0].resolved, Number(resolved))
  }
  async function token(scopes: string[]) {
    const r = await app.inject({
      method: 'POST',
      url: '/agent-connections',
      cookies: other,
      payload: { name: 'cli', channels: [second], scopes },
    })
    assert.equal(r.statusCode, 200, r.body)
    const setup = await app.inject({ method: 'POST', url: '/agent/setup', payload: { code: r.json().setupCode } })
    assert.equal(setup.statusCode, 200, setup.body)
    return { authorization: 'Bearer ' + setup.json().token }
  }
  const agent = '/agent/' + second + '/artifacts/' + doc.id
  assert.equal((await app.inject({ url: agent, headers: await token(['read', 'edit']) })).statusCode, 403)
  const headers = await token(['artifactRead', 'artifactEdit'])
  assert.equal((await app.inject({ url: agent, headers })).json().blocks[0].text, '# 회의')
  const payload = { ...body, title: '수정 완료', version: 1, resolved: true }
  assert.equal(
    (await app.inject({ method: 'PUT', url: agent, headers, payload: { ...payload, channels: [second] } })).statusCode,
    403,
  )
  assert.equal((await app.inject({ method: 'PUT', url: agent, headers, payload })).statusCode, 200)
  assert.equal((await app.inject({ method: 'PUT', url, cookies, payload })).statusCode, 409)
  assert.equal((await app.inject({ url, cookies })).json().resolved, true)
  q.run('DELETE FROM channel_members WHERE channel_id=? AND user_id=?', [second, reader])
  assert.equal((await app.inject({ url: agent, headers })).statusCode, 403)
  assert.equal((await app.inject({ url, cookies: other })).statusCode, 404)
  assert.equal(
    (await app.inject({ method: 'PUT', url, cookies, payload: { ...payload, version: 2, channels: [first] } })).statusCode,
    200,
  )
  assert.deepEqual((await app.inject({ url: '/artifacts?channel=' + second, cookies })).json(), [])
  console.log('Artifact sharing, comments, resolution, scoped agent edits and version conflicts passed.')
} finally {
  await app.close()
  db.close()
  fs.rmSync(temp, { recursive: true, force: true })
}
