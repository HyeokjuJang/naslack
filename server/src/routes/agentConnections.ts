import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { q } from '../db'
import { AGENT_IDLE_TIMEOUT, agentScope, ALL_CHANNELS, allowsChannel, authorizeAgent } from '../lib/agent'
import { audit, type AuthUser, requireUser } from '../lib/auth'
import { forbidden, HttpError, newId, notFound, now, randomToken, sha256 } from '../lib/util'
import { editMessage, getMessage, postMessage } from '../services/chat'
import { unfurlMessage } from '../services/unfurl'
import { assertCanPost, assertChannelRead, isMember } from './channels'

import { editArtifact, getArtifact, listArtifacts } from './artifacts'

const SETUP_TTL = 15 * 60_000
const grant = z.object({
  name: z.string().trim().min(1).max(60),
  channels: z.array(z.string().min(1)).max(100),
  scopes: z.array(agentScope).min(1).max(agentScope.options.length),
})
type Grant = z.infer<typeof grant>
type Scope = 'read' | 'post' | 'edit' | 'artifactRead' | 'artifactEdit'
const channelScopes = new Set<string>(['read', 'post', 'edit', 'artifactRead', 'artifactEdit', 'canvas:read', 'canvas:write'])

/** 채널·권한 조합 확인. '*' 는 단독으로만 쓴다 */
function checkGrant(user: AuthUser, b: Pick<Grant, 'channels' | 'scopes'>) {
  if (b.channels.includes(ALL_CHANNELS) && b.channels.length > 1) throw new HttpError(400, '모든 채널을 고르면 다른 채널은 고를 수 없습니다')
  if (b.scopes.some(s => channelScopes.has(s)) && !b.channels.length) throw new HttpError(400, '채널 권한에는 채널을 하나 이상 골라야 합니다')
  for (const id of b.channels) if (id !== ALL_CHANNELS) currentChannel(user, id)
}

function currentChannel(user: AuthUser, id: string) {
  const ch = assertChannelRead(user, id)
  if (ch.archived || !['public', 'private'].includes(ch.kind) || !isMember(id, user.id)) throw forbidden()
  return ch
}

function check(req: FastifyRequest, action: Scope) {
  const { user, channels, scopes } = authorizeAgent(req)
  const { channel } = req.params as { channel: string }
  if (!allowsChannel(channels, channel) || !scopes.includes(action)) throw forbidden()
  return { user, ch: currentChannel(user, channel) }
}

export default async function agentConnections(app: FastifyInstance) {
  q.run(`CREATE TABLE IF NOT EXISTS agent_connections (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, hash TEXT UNIQUE NOT NULL,
    channels TEXT NOT NULL, scopes TEXT NOT NULL, expires INTEGER NOT NULL)`)
  // 일회용 설정 코드 (AI 에 붙여넣는 값). 토큰으로 바꾸면 지운다
  const cols = q.all<{ name: string }>('PRAGMA table_info(agent_connections)').map(c => c.name)
  if (!cols.includes('setup_hash')) q.run('ALTER TABLE agent_connections ADD COLUMN setup_hash TEXT')
  app.addHook('onRequest', async (_req, reply) => { reply.header('Cache-Control', 'no-store') })
  app.register(async (r) => {
    r.addHook('preHandler', requireUser)
    r.addHook('preHandler', async (req) => {
      if (!['member','admin','owner'].includes(req.user.role)) throw forbidden()
    })
    r.get('/agent-connections', async (req) => q.all(
      'SELECT id,name,channels,scopes,expires,setup_hash IS NOT NULL AS pending FROM agent_connections WHERE user_id=? AND expires>? ORDER BY expires DESC',
      [req.user.id, now()],
    ).map(k => ({ ...k, pending: !!k.pending, channels: JSON.parse(k.channels), scopes: JSON.parse(k.scopes) })))
    r.post('/agent-connections', async (req) => {
      const b: Grant = grant.parse(req.body)
      checkGrant(req.user, b)
      const id = newId('agent_')
      const setupCode = 'nss_' + randomToken()
      const setupExpires = now() + SETUP_TTL
      q.run('DELETE FROM agent_connections WHERE expires<=?', [now()])
      // 토큰은 설정 코드를 바꿀 때 만든다. 그 전까지는 아무도 모르는 값의 해시를 넣어 둔다
      q.run('INSERT INTO agent_connections (id,user_id,name,hash,channels,scopes,expires,setup_hash) VALUES (?,?,?,?,?,?,?,?)',
        [id, req.user.id, b.name, sha256(randomToken()), JSON.stringify(b.channels), JSON.stringify(b.scopes), setupExpires, sha256(setupCode)])
      audit(req.user.id, 'agent.connect', id, b)
      return { setupCode, setupExpires }
    })
    /** 이미 연결한 랩탑의 이름·채널·권한 바꾸기 (토큰은 그대로) */
    r.patch('/agent-connections/:id', async (req) => {
      const { id } = req.params as { id: string }
      const b: Grant = grant.parse(req.body)
      if (!q.get('SELECT 1 FROM agent_connections WHERE id=? AND user_id=? AND expires>?', [id, req.user.id, now()])) throw notFound()
      checkGrant(req.user, b)
      q.run('UPDATE agent_connections SET name=?, channels=?, scopes=? WHERE id=? AND user_id=?',
        [b.name, JSON.stringify(b.channels), JSON.stringify(b.scopes), id, req.user.id])
      audit(req.user.id, 'agent.update', id, b)
      return { ok: true }
    })
    r.delete('/agent-connections/:id', async (req) => {
      const { id } = req.params as { id: string }
      if (!q.run('DELETE FROM agent_connections WHERE id=? AND user_id=?', [id, req.user.id]).changes) throw notFound()
      audit(req.user.id, 'agent.revoke', id)
      return { ok: true }
    })
  })

  /** 설정 코드 → 연결 토큰 (한 번만). 랩탑의 naslack.py setup 이 부른다 */
  app.post('/agent/setup', async (req) => {
    const { code } = z.object({ code: z.string().startsWith('nss_').max(100) }).parse(req.body)
    const token = 'nsa_' + randomToken()
    const row = q.get<{ id: string; user_id: string }>(
      'UPDATE agent_connections SET hash=?, setup_hash=NULL, expires=? WHERE setup_hash=? AND expires>? RETURNING id,user_id',
      [sha256(token), now() + AGENT_IDLE_TIMEOUT, sha256(code), now()],
    )
    if (!row) throw new HttpError(401, '설정 코드가 만료되었거나 이미 사용되었습니다. NASlack 프로필에서 새로 발급하세요')
    audit(row.user_id, 'agent.setup', row.id)
    return { token }
  })
  app.get('/agent/channels', async (req) => {
    const { user, channels } = authorizeAgent(req)
    return q.all(`SELECT c.id,c.name FROM channels c JOIN channel_members m ON m.channel_id=c.id
      WHERE m.user_id=? AND c.archived=0 AND c.kind IN ('public','private') ORDER BY c.name`, [user.id])
      .filter(c => allowsChannel(channels, c.id))
  })
  app.get('/agent/:channel/artifacts', async req => {
    const { user, ch } = check(req, 'artifactRead')
    return listArtifacts(user,ch.id)
  })
  app.get('/agent/:channel/artifacts/:id', async req => {
    const { user, ch } = check(req, 'artifactRead')
    return getArtifact(user,(req.params as {id:string}).id,ch.id)
  })
  app.put('/agent/:channel/artifacts/:id', async req => {
    const { user, ch } = check(req, 'artifactEdit')
    const doc = editArtifact(user,(req.params as {id:string}).id,req.body,ch.id)
    return {id:doc.id,version:doc.version}
  })
  app.get('/agent/:channel/messages', async (req) => {
    const { ch } = check(req, 'read')
    const b = z.object({ limit: z.coerce.number().int().min(1).max(50).default(10), before: z.string().optional(), parent: z.string().optional() }).parse(req.query)
    const cursor = b.before ? getMessage(b.before) : undefined
    if (b.before && cursor?.channel_id !== ch.id) throw notFound()
    return q.all(`SELECT m.id,m.text,m.created_at AS createdAt,u.handle AS author,m.reply_count AS replies
      FROM messages m LEFT JOIN users u ON u.id=m.user_id WHERE m.channel_id=? AND m.deleted=0
      AND (m.parent_id IS ? OR (? IS NULL AND m.also_channel=1))
      AND (m.created_at,m.id)<(?,?) ORDER BY m.created_at DESC,m.id DESC LIMIT ?`,
      [ch.id, b.parent ?? null, b.parent ?? null, cursor?.created_at ?? Number.MAX_SAFE_INTEGER, cursor?.id ?? '', b.limit]).reverse()
  })
  app.post('/agent/:channel/messages', async (req) => {
    const { user, ch } = check(req, 'post')
    const b = z.object({ text: z.string().trim().min(1).max(40000), parent: z.string().optional() }).parse(req.body)
    const parent = b.parent === undefined ? undefined : getMessage(b.parent)
    if (b.parent !== undefined && (!parent || parent.deleted || parent.channel_id !== ch.id)) throw notFound()
    const parentId = parent?.parent_id ?? parent?.id
    assertCanPost(user, ch, parentId)
    const m = postMessage({ channelId: ch.id, userId: user.id, text: b.text, parentId })
    void unfurlMessage(m.id)
    return { id: m.id }
  })
  app.patch('/agent/:channel/messages/:id', async (req) => {
    const { user, ch } = check(req, 'edit')
    const m = getMessage((req.params as { id: string }).id)
    if (!m || m.deleted || m.channel_id !== ch.id) throw notFound()
    if (m.user_id !== user.id) throw forbidden('본인 메시지만 수정할 수 있습니다')
    const { text } = z.object({ text: z.string().trim().min(1).max(40000) }).parse(req.body)
    editMessage(m.id, text)
    void unfurlMessage(m.id)
    return { id: m.id }
  })
}
