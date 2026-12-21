import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { q } from '../db'
import { requireUser, type AuthUser } from '../lib/auth'
import { HttpError, forbidden, newId, notFound, now } from '../lib/util'
import { assertCanPost, getChannel, isMember } from './channels'

const mediaUrl = z.url({ protocol: /^https?$/ })
const block = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    kind: z.enum(['markdown', 'code', 'image', 'video', 'audio', 'link']),
    text: z.string().max(50000),
    url: mediaUrl.max(4000).optional(),
  })
  .refine((b) => ['markdown', 'code'].includes(b.kind) || !!b.url, '미디어 주소가 필요합니다')
const content = z.object({
  title: z.string().trim().min(1).max(200),
  blocks: z
    .array(block)
    .max(1000)
    .refine((bs) => new Set(bs.map((b) => b.id)).size === bs.length, '블록 ID가 중복됩니다'),
  resolved: z.boolean().default(false),
})
const channels = z
  .array(z.string().min(1))
  .max(100)
  .transform((ids) => [...new Set(ids)])
const revision = z.number().int().positive()
const pathId = (params: unknown) => (params as { id: string }).id

function assignments(id: string) {
  return q.all<{ channel: string }>('SELECT channel FROM artifact_channels WHERE artifact=?', [id]).map((r) => r.channel)
}

function sharedChannels(user: AuthUser, id: string, channel?: string) {
  return q
    .all<{ id: string }>(
      `SELECT c.id FROM artifact_channels a JOIN channels c ON c.id=a.channel
    JOIN channel_members m ON m.channel_id=c.id WHERE a.artifact=? AND m.user_id=? AND c.archived=0
    AND c.kind IN ('public','private') AND (? IS NULL OR c.id=?)`,
      [id, user.id, channel ?? null, channel ?? null],
    )
    .map((r) => r.id)
}

function canWrite(user: AuthUser, ids: string[]) {
  return ids.some((id) => {
    const ch = getChannel(id)
    if (!ch || ch.archived || !['public', 'private'].includes(ch.kind) || !isMember(id, user.id)) return false
    try {
      assertCanPost(user, ch)
      return true
    } catch (error) {
      if (error instanceof HttpError && error.status === 403) return false
      throw error
    }
  })
}

/** 채널에 올리지 않은 문서는 만든 사람만 본다 */
const personal = (owner: string, user: AuthUser, id: string) => owner === user.id && !assignments(id).length

/** channel: 채널 ID, 'none' 이면 채널에 올리지 않은 내 문서만, 없으면 둘 다 */
export function listArtifacts(user: AuthUser, channel?: string) {
  type Row = { id: string; title: string; version: number; resolved: number; updated: number; personal: number }
  const shared =
    channel === 'none'
      ? []
      : q.all<Row>(
          `SELECT DISTINCT d.id,d.title,d.version,d.resolved,d.updated,0 AS personal FROM artifacts d
    JOIN artifact_channels a ON a.artifact=d.id JOIN channels c ON c.id=a.channel
    JOIN channel_members m ON m.channel_id=c.id AND m.user_id=?
    WHERE c.archived=0 AND (? IS NULL OR c.id=?)`,
          [user.id, channel ?? null, channel ?? null],
        )
  const mine =
    channel && channel !== 'none'
      ? []
      : q.all<Row>(
          `SELECT d.id,d.title,d.version,d.resolved,d.updated,1 AS personal FROM artifacts d
    WHERE d.owner=? AND NOT EXISTS (SELECT 1 FROM artifact_channels a WHERE a.artifact=d.id)`,
          [user.id],
        )
  return [...shared, ...mine].sort((a, b) => b.updated - a.updated || a.id.localeCompare(b.id))
}

export function getArtifact(user: AuthUser, id: string, channel?: string) {
  const visible = sharedChannels(user, id, channel)
  const row = q.get<{
    id: string
    owner: string
    title: string
    blocks: string
    version: number
    resolved: number
    updated: number
  }>('SELECT * FROM artifacts WHERE id=?', [id])
  const own = !channel && !!row && personal(row.owner, user, id)
  if (!row || (!visible.length && !own)) throw notFound()
  return {
    ...row,
    blocks: JSON.parse(row.blocks),
    resolved: !!row.resolved,
    channels: visible,
    editable: own || canWrite(user, visible),
    canAssign: !channel && row.owner === user.id && visible.length === assignments(id).length,
    comments: q.all<{
      id: string
      author: string
      block: string | null
      text: string
      created: number
      resolved: number
      authorName: string
    }>(
      `SELECT c.*,u.name AS authorName FROM artifact_comments c LEFT JOIN users u ON u.id=c.author
      WHERE c.artifact=? ORDER BY c.created,c.rowid`,
      [id],
    ),
  }
}

function assign(user: AuthUser, id: string, ids: string[]) {
  for (const channel of ids) if (!canWrite(user, [channel])) throw forbidden('글을 작성할 수 있는 채널만 할당할 수 있습니다')
  q.run('DELETE FROM artifact_channels WHERE artifact=?', [id])
  for (const channel of ids) q.run('INSERT INTO artifact_channels VALUES (?,?)', [id, channel])
}

export function editArtifact(user: AuthUser, id: string, body: unknown, channel?: string) {
  const b = content.extend({ version: revision, resolved: z.boolean(), channels: channels.optional() }).parse(body)
  return q.tx(() => {
    const d = getArtifact(user, id, channel)
    if (!d.editable || (b.channels && !d.canAssign)) throw forbidden()
    if (b.version !== d.version)
      throw new HttpError(409, '다른 사람이 수정했습니다. 최신 버전을 열어 변경 내용을 확인하세요.')
    if (b.channels) assign(user, id, b.channels)
    q.run('UPDATE artifacts SET title=?,blocks=?,resolved=?,version=version+1,updated=? WHERE id=?', [
      b.title,
      JSON.stringify(b.blocks),
      Number(b.resolved),
      now(),
      id,
    ])
    return getArtifact(user, id, channel)
  })
}

export default async function artifactRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser)
  app.get('/artifacts', async (req) =>
    listArtifacts(req.user, z.object({ channel: z.string().optional() }).parse(req.query).channel),
  )
  app.get('/artifacts/:id', async (req) => getArtifact(req.user, pathId(req.params)))
  app.post('/artifacts', async (req) => {
    const b = content.extend({ channels }).parse(req.body)
    return q.tx(() => {
      const id = newId('art_')
      assign(req.user, id, b.channels)
      q.run('INSERT INTO artifacts (id,owner,title,blocks,resolved,updated) VALUES (?,?,?,?,?,?)', [
        id,
        req.user.id,
        b.title,
        JSON.stringify(b.blocks),
        Number(b.resolved),
        now(),
      ])
      return getArtifact(req.user, id)
    })
  })
  app.put('/artifacts/:id', async (req) => editArtifact(req.user, pathId(req.params), req.body))
  app.post('/artifacts/:id/comments', async (req) => {
    const id = pathId(req.params)
    const d = getArtifact(req.user, id)
    const b = z.object({ block: z.string().nullable(), text: z.string().trim().min(1).max(10000) }).parse(req.body)
    if (b.block !== null && !d.blocks.some((item: { id: string }) => item.id === b.block))
      throw notFound('블록이 삭제되었습니다')
    q.run('INSERT INTO artifact_comments (id,artifact,block,author,text,created) VALUES (?,?,?,?,?,?)', [
      newId('ac_'),
      id,
      b.block,
      req.user.id,
      b.text,
      now(),
    ])
    return getArtifact(req.user, id)
  })
  app.patch('/artifacts/:id/comments/:comment', async (req) => {
    const { id, comment } = req.params as { id: string; comment: string }
    const d = getArtifact(req.user, id)
    const row = d.comments.find((c) => c.id === comment)
    if (!row) throw notFound()
    if (!d.editable && row.author !== req.user.id) throw forbidden()
    const { resolved } = z.object({ resolved: z.boolean() }).parse(req.body)
    q.run('UPDATE artifact_comments SET resolved=? WHERE id=? AND artifact=?', [Number(resolved), comment, id])
    return getArtifact(req.user, id)
  })
}
