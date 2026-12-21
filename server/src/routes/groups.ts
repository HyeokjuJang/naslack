import type { FastifyInstance } from 'fastify'
import { EMOJI } from '../lib/emoji'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { config } from '../config'
import { insert, q, update } from '../db'
import { audit, isAdmin, requireUser } from '../lib/auth'
import { badRequest, forbidden, newId, notFound, now } from '../lib/util'
import { broadcast } from '../lib/realtime'

interface GroupRow {
  id: string
  handle: string
  name: string
  description: string | null
  created_by: string | null
  created_at: number
}

const groupDTO = (g: GroupRow) => ({
  id: g.id,
  handle: g.handle,
  name: g.name,
  description: g.description,
  createdBy: g.created_by,
  createdAt: g.created_at,
  memberIds: q.all<{ user_id: string }>('SELECT user_id FROM user_group_members WHERE group_id=?', [g.id]).map((r) => r.user_id),
})

const handleSchema = z
  .string()
  .trim()
  .transform((s) => s.replace(/^@/, '').toLowerCase())
  .pipe(z.string().regex(/^[a-z0-9가-힣][a-z0-9가-힣._-]{0,30}$/, '그룹 아이디는 한글·영문 소문자·숫자·._- 1~31자입니다'))

const RESERVED = new Set(['channel', 'here', 'everyone', '전체'])

// ───────── 커스텀 이모지 ─────────
const EMOJI_DIR = path.join(config.dataDir, 'emoji')
const EMOJI_EXT: Record<string, string> = { 'image/png': '.png', 'image/gif': '.gif', 'image/jpeg': '.jpg', 'image/webp': '.webp' }
const EMOJI_MAX = 1024 * 1024

/** 사용자 그룹 (@그룹 멘션) + 커스텀 이모지 */
export default async function groupRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser)

  app.get('/groups', async () => q.all<GroupRow>('SELECT * FROM user_groups ORDER BY handle').map(groupDTO))

  const canEdit = (g: GroupRow, user: { id: string; role: string }) => g.created_by === user.id || isAdmin(user as any)
  const getGroup = (id: string) => {
    const g = q.get<GroupRow>('SELECT * FROM user_groups WHERE id=?', [id])
    if (!g) throw notFound('그룹을 찾을 수 없습니다')
    return g
  }
  const setMembers = (groupId: string, ids: string[]) => {
    const valid = ids.filter((id) => q.get("SELECT 1 FROM users WHERE id=? AND role NOT IN ('bot','visitor')", [id]))
    q.tx(() => {
      q.run('DELETE FROM user_group_members WHERE group_id=?', [groupId])
      for (const u of new Set(valid)) q.run('INSERT INTO user_group_members(group_id,user_id) VALUES(?,?)', [groupId, u])
    })
  }
  const checkHandle = (handle: string, exceptId?: string) => {
    if (RESERVED.has(handle)) throw badRequest('쓸 수 없는 이름입니다')
    if (q.get('SELECT 1 FROM users WHERE handle=?', [handle])) throw badRequest('사람 아이디와 겹칩니다')
    const ex = q.get<{ id: string }>('SELECT id FROM user_groups WHERE handle=?', [handle])
    if (ex && ex.id !== exceptId) throw badRequest('이미 있는 그룹 아이디입니다')
  }

  app.post('/groups', async (req) => {
    if (req.user.role === 'guest') throw forbidden()
    const b = z
      .object({ handle: handleSchema, name: z.string().trim().min(1).max(60), description: z.string().max(300).nullable().optional(), memberIds: z.array(z.string()).default([]) })
      .parse(req.body)
    checkHandle(b.handle)
    const id = newId('g_')
    insert('user_groups', { id, handle: b.handle, name: b.name, description: b.description ?? null, created_by: req.user.id, created_at: now() })
    setMembers(id, b.memberIds)
    audit(req.user.id, 'group.create', id, { handle: b.handle })
    broadcast('groups.changed', {})
    return groupDTO(getGroup(id))
  })

  app.patch('/groups/:id', async (req) => {
    const g = getGroup((req.params as { id: string }).id)
    const b = z
      .object({ handle: handleSchema.optional(), name: z.string().trim().min(1).max(60).optional(), description: z.string().max(300).nullable().optional(), memberIds: z.array(z.string()).optional() })
      .parse(req.body)
    if (!canEdit(g, req.user)) throw forbidden('그룹을 만든 사람이나 관리자만 고칠 수 있습니다')
    if (b.handle && b.handle !== g.handle) checkHandle(b.handle, g.id)
    update('user_groups', { id: g.id }, { handle: b.handle, name: b.name, description: b.description })
    if (b.memberIds) setMembers(g.id, b.memberIds)
    broadcast('groups.changed', {})
    return groupDTO(getGroup(g.id))
  })

  // 스스로 들어가기 / 나오기
  app.post('/groups/:id/join', async (req) => {
    const g = getGroup((req.params as { id: string }).id)
    if (req.user.role === 'guest') throw forbidden()
    q.run('INSERT OR IGNORE INTO user_group_members(group_id,user_id) VALUES(?,?)', [g.id, req.user.id])
    broadcast('groups.changed', {})
    return groupDTO(g)
  })
  app.post('/groups/:id/leave', async (req) => {
    const g = getGroup((req.params as { id: string }).id)
    q.run('DELETE FROM user_group_members WHERE group_id=? AND user_id=?', [g.id, req.user.id])
    broadcast('groups.changed', {})
    return groupDTO(g)
  })

  app.delete('/groups/:id', async (req) => {
    const g = getGroup((req.params as { id: string }).id)
    if (!canEdit(g, req.user)) throw forbidden()
    q.tx(() => {
      q.run('DELETE FROM user_group_members WHERE group_id=?', [g.id])
      q.run('DELETE FROM user_groups WHERE id=?', [g.id])
    })
    audit(req.user.id, 'group.delete', g.id, { handle: g.handle })
    broadcast('groups.changed', {})
    return { ok: true }
  })

  // ───────── 표준 이모지 이름 (입력창 :이름 자동 완성용) ─────────
  app.get('/emoji/standard', async (_req, reply) => {
    reply.header('cache-control', 'private, max-age=86400')
    return EMOJI
  })

  // ───────── 커스텀 이모지 ─────────
  app.get('/emoji', async () =>
    q.all<{ name: string; file: string; created_by: string | null; created_at: number }>('SELECT * FROM custom_emoji ORDER BY name').map((e) => ({
      name: e.name,
      url: `/api/emoji/${encodeURIComponent(e.name)}/image?v=${e.created_at}`,
      createdBy: e.created_by,
      createdAt: e.created_at,
    })),
  )

  app.get('/emoji/:name/image', async (req, reply) => {
    const e = q.get<{ file: string }>('SELECT file FROM custom_emoji WHERE name=?', [(req.params as { name: string }).name])
    if (!e) throw notFound()
    reply.header('cache-control', 'private, max-age=86400')
    return reply.sendFile(e.file, EMOJI_DIR, { cacheControl: false })
  })

  app.post('/emoji', async (req) => {
    if (req.user.role === 'guest') throw forbidden()
    const part = await req.file({ limits: { fileSize: EMOJI_MAX } })
    if (!part) throw badRequest('이미지가 필요합니다')
    const name = String((part.fields as any)?.name?.value ?? '')
      .trim()
      .replace(/^:|:$/g, '')
      .toLowerCase()
    if (!/^[a-z0-9가-힣_+-]{1,32}$/.test(name)) {
      part.file.resume()
      throw badRequest('이름은 한글·영문 소문자·숫자·_+- 1~32자입니다')
    }
    const ext = EMOJI_EXT[part.mimetype]
    if (!ext) {
      part.file.resume()
      throw badRequest('PNG, GIF, JPG, WEBP 이미지만 올릴 수 있습니다')
    }
    if (q.get('SELECT 1 FROM custom_emoji WHERE name=?', [name])) {
      part.file.resume()
      throw badRequest('이미 있는 이름입니다')
    }
    const buf = await part.toBuffer()
    if (part.file.truncated) throw badRequest('1MB 이하 이미지만 올릴 수 있습니다')
    await fsp.mkdir(EMOJI_DIR, { recursive: true })
    const file = `${newId('e_')}${ext}`
    await fsp.writeFile(path.join(EMOJI_DIR, file), buf)
    insert('custom_emoji', { name, file, created_by: req.user.id, created_at: now() })
    audit(req.user.id, 'emoji.create', name)
    broadcast('emoji.changed', {})
    return { name }
  })

  app.delete('/emoji/:name', async (req) => {
    const name = (req.params as { name: string }).name
    const e = q.get<{ file: string; created_by: string | null }>('SELECT file, created_by FROM custom_emoji WHERE name=?', [name])
    if (!e) throw notFound()
    if (e.created_by !== req.user.id && !isAdmin(req.user)) throw forbidden('올린 사람이나 관리자만 지울 수 있습니다')
    q.run('DELETE FROM custom_emoji WHERE name=?', [name])
    fs.rm(path.join(EMOJI_DIR, e.file), { force: true }, () => {})
    audit(req.user.id, 'emoji.delete', name)
    broadcast('emoji.changed', {})
    return { ok: true }
  })
}
