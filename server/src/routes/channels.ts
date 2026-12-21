import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { q, update } from '../db'
import { AuthUser, isAdmin, requireUser } from '../lib/auth'
import { badRequest, forbidden, notFound, now } from '../lib/util'
import { broadcast, sendToChannel, sendToUser } from '../lib/realtime'
import {
  addMember,
  createChannel,
  deleteMessage,
  editMessage,
  getMessage,
  getOrCreateDm,
  messageDTO,
  MessageRow,
  postMessage,
  toggleReaction,
} from '../services/chat'
import { getFile, canRead } from '../services/storage'
import { unfurlMessage } from '../services/unfurl'

export interface ChannelRow {
  id: string
  name: string | null
  kind: 'public' | 'private' | 'dm' | 'group'
  topic: string | null
  description: string | null
  created_by: string | null
  created_at: number
  archived: number
  posting?: 'everyone' | 'admins' | 'admins_threads'
  retention_days?: number | null
  dm_key: string | null
  last_message_at: number | null
}

export function getChannel(id: string) {
  return q.get<ChannelRow>('SELECT * FROM channels WHERE id=?', [id])
}
export function isMember(channelId: string, userId: string) {
  return !!q.get('SELECT 1 FROM channel_members WHERE channel_id=? AND user_id=?', [channelId, userId])
}

/** 읽기 권한 (공개 채널은 멤버가 아니어도 열람 가능) */
export function assertChannelRead(user: AuthUser, id: string) {
  const ch = getChannel(id)
  if (!ch) throw notFound('채널을 찾을 수 없습니다')
  if (ch.kind === 'public' && user.role !== 'guest') return ch
  if (!isMember(id, user.id)) throw forbidden('이 채널에 접근할 수 없습니다')
  return ch
}
/** 채널 관리자: 채널을 만든 사람·채널 관리자 역할·워크스페이스 관리자 */
export function isChannelAdmin(user: AuthUser, channelId: string) {
  if (isAdmin(user)) return true
  return q.get<{ role: string }>('SELECT role FROM channel_members WHERE channel_id=? AND user_id=?', [channelId, user.id])?.role === 'admin'
}

/** 게시 권한 (관리자만 글쓰기 채널). 스레드 답글이면 parentId 를 준다 */
export function assertCanPost(user: AuthUser, ch: Pick<ChannelRow, 'id' | 'posting'>, parentId?: string | null) {
  const posting = ch.posting ?? 'everyone'
  if (posting === 'everyone' || isChannelAdmin(user, ch.id)) return
  if (posting === 'admins_threads' && parentId) return
  throw forbidden(posting === 'admins_threads' ? '이 채널은 관리자만 글을 올릴 수 있습니다. 스레드 답글은 쓸 수 있습니다' : '이 채널은 관리자만 글을 올릴 수 있습니다')
}

export function assertChannelWrite(user: AuthUser, id: string) {
  const ch = assertChannelRead(user, id)
  if (ch.archived) throw badRequest('보관된 채널입니다')
  if (!isMember(id, user.id)) {
    if (ch.kind === 'public') addMember(id, user.id)
    else throw forbidden()
  }
  return ch
}

function channelDTO(c: ChannelRow, userId: string) {
  const mem = q.get<{ last_read_at: number; muted: number; starred: number; role: string; section_id: string | null; notify_level: string | null }>(
    'SELECT last_read_at, muted, starred, role, section_id, notify_level FROM channel_members WHERE channel_id=? AND user_id=?',
    [c.id, userId],
  )
  const members = q.all<{ user_id: string }>('SELECT user_id FROM channel_members WHERE channel_id=?', [c.id]).map((r) => r.user_id)
  let unread = 0
  let mentions = 0
  if (mem) {
    unread = q.get<{ n: number }>(
      'SELECT count(*) n FROM messages WHERE channel_id=? AND parent_id IS NULL AND deleted=0 AND created_at>? AND user_id<>?',
      [c.id, mem.last_read_at, userId],
    )!.n
    mentions = q.get<{ n: number }>(
      "SELECT count(*) n FROM messages WHERE channel_id=? AND deleted=0 AND created_at>? AND user_id<>? AND (text LIKE ? OR text LIKE '%<!channel>%')",
      [c.id, mem.last_read_at, userId, `%<@${userId}>%`],
    )!.n
  }
  return {
    id: c.id,
    name: c.name,
    kind: c.kind,
    topic: c.topic,
    description: c.description,
    createdBy: c.created_by,
    createdAt: c.created_at,
    archived: !!c.archived,
    lastMessageAt: c.last_message_at,
    isMember: !!mem,
    muted: !!mem?.muted,
    starred: !!mem?.starred,
    role: mem?.role,
    sectionId: mem?.section_id ?? null,
    notifyLevel: (mem?.notify_level ?? null) as 'all' | 'mentions' | 'none' | null,
    lastReadAt: mem?.last_read_at ?? 0,
    unread,
    mentions: c.kind === 'dm' || c.kind === 'group' ? unread : mentions,
    memberIds: members,
    memberCount: members.length,
    posting: c.posting ?? 'everyone',
    retentionDays: c.retention_days ?? null,
    isChannelAdmin: mem?.role === 'admin',
  }
}

export default async function channelRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser)

  app.get('/channels', async (req) => {
    const rows = q.all<ChannelRow>(
      `SELECT c.* FROM channels c JOIN channel_members m ON m.channel_id=c.id WHERE m.user_id=? AND c.archived=0
        ORDER BY c.kind, c.name, c.last_message_at DESC`,
      [req.user.id],
    )
    return rows.map((c) => channelDTO(c, req.user.id))
  })

  app.get('/channels/browse', async (req) => {
    const rows = q.all<ChannelRow>("SELECT * FROM channels WHERE kind='public' ORDER BY archived, name")
    return rows.map((c) => channelDTO(c, req.user.id))
  })

  app.post('/channels', async (req) => {
    if (req.user.role === 'guest') throw forbidden()
    const b = z
      .object({
        name: z
          .string()
          .min(1)
          .max(80)
          .transform((s) => s.trim().toLowerCase().replace(/\s+/g, '-')),
        kind: z.enum(['public', 'private']).default('public'),
        topic: z.string().optional(),
        description: z.string().optional(),
        members: z.array(z.string()).optional(),
      })
      .parse(req.body)
    if (q.get("SELECT 1 FROM channels WHERE name=? AND kind IN ('public','private')", [b.name])) throw badRequest('이미 있는 채널 이름입니다')
    const id = createChannel({ ...b, createdBy: req.user.id })
    postMessage({ channelId: id, userId: req.user.id, text: `채널을 만들었습니다.`, kind: 'system' })
    return channelDTO(getChannel(id)!, req.user.id)
  })

  app.get('/channels/:id', async (req) => {
    const ch = assertChannelRead(req.user, (req.params as any).id)
    return channelDTO(ch, req.user.id)
  })

  app.patch('/channels/:id', async (req) => {
    const { id } = req.params as { id: string }
    const ch = assertChannelRead(req.user, id)
    if (!isMember(id, req.user.id) && !isAdmin(req.user)) throw forbidden()
    const b = z
      .object({
        name: z.string().min(1).optional(),
        topic: z.string().nullable().optional(),
        description: z.string().nullable().optional(),
        archived: z.boolean().optional(),
        kind: z.enum(['public', 'private']).optional(),
        posting: z.enum(['everyone', 'admins', 'admins_threads']).optional(),
        retentionDays: z.number().int().min(0).max(36500).nullable().optional(),
      })
      .parse(req.body)
    const isDmLike = ch.kind === 'dm' || ch.kind === 'group'
    if (b.name && !isDmLike) b.name = b.name.trim().toLowerCase().replace(/\s+/g, '-')
    // 공개 범위·게시 권한·보관 기간은 채널 관리자만. 비공개 → 공개는 워크스페이스 관리자만 (숨겨 둔 대화가 드러나므로)
    if ((b.kind || b.posting || b.retentionDays !== undefined) && !isChannelAdmin(req.user, id)) throw forbidden('채널 관리자만 바꿀 수 있습니다')
    if (b.kind && isDmLike) throw badRequest('DM 은 공개 범위를 바꿀 수 없습니다')
    if (b.kind === 'public' && ch.kind === 'private' && !isAdmin(req.user)) throw forbidden('비공개 채널을 공개로 바꾸는 것은 관리자만 할 수 있습니다')
    if (b.retentionDays !== undefined && !isAdmin(req.user)) throw forbidden('보관 기간은 관리자만 바꿀 수 있습니다')
    update('channels', { id }, {
      name: isDmLike ? undefined : b.name,
      topic: b.topic,
      description: b.description,
      archived: b.archived,
      kind: b.kind && b.kind !== ch.kind ? b.kind : undefined,
      posting: isDmLike ? undefined : b.posting,
      retention_days: b.retentionDays,
    })
    if (b.topic !== undefined) postMessage({ channelId: id, userId: req.user.id, text: `채널 주제를 "${b.topic ?? ''}"(으)로 변경했습니다.`, kind: 'system' })
    if (b.kind && b.kind !== ch.kind)
      postMessage({ channelId: id, userId: req.user.id, text: b.kind === 'private' ? '이 채널을 비공개로 바꿨습니다.' : '이 채널을 공개로 바꿨습니다.', kind: 'system' })
    if (b.posting && b.posting !== (ch.posting ?? 'everyone') && !isDmLike)
      postMessage({
        channelId: id,
        userId: req.user.id,
        text: b.posting === 'everyone' ? '이제 누구나 글을 올릴 수 있습니다.' : b.posting === 'admins' ? '이제 채널 관리자만 글을 올릴 수 있습니다.' : '이제 채널 관리자만 글을 올리고, 답글은 누구나 쓸 수 있습니다.',
        kind: 'system',
      })
    if (b.kind || b.archived !== undefined) broadcast('channel.updated', { id })
    const dto = channelDTO(getChannel(id)!, req.user.id)
    sendToChannel(id, 'channel.updated', { id })
    return dto
  })

  // 멤버 설정 (알림 끄기 / 즐겨찾기 / 사이드바 섹션 / 알림 수준)
  app.patch('/channels/:id/me', async (req) => {
    const { id } = req.params as { id: string }
    const b = z
      .object({
        muted: z.boolean().optional(),
        starred: z.boolean().optional(),
        sectionId: z.string().nullable().optional(),
        notifyLevel: z.enum(['all', 'mentions', 'none']).nullable().optional(),
      })
      .parse(req.body)
    if (b.sectionId && !q.get('SELECT 1 FROM sidebar_sections WHERE id=? AND user_id=?', [b.sectionId, req.user.id])) throw badRequest('없는 섹션입니다')
    update(
      'channel_members',
      { channel_id: id, user_id: req.user.id },
      { muted: b.muted, starred: b.starred, section_id: b.sectionId, notify_level: b.notifyLevel },
    )
    // null 은 update 헬퍼가 그대로 넣는다 (기본값으로 되돌리기)
    return { ok: true }
  })

  app.post('/channels/:id/join', async (req) => {
    const { id } = req.params as { id: string }
    const ch = assertChannelRead(req.user, id)
    if (ch.kind !== 'public') throw forbidden()
    if (!isMember(id, req.user.id)) {
      addMember(id, req.user.id)
      postMessage({ channelId: id, userId: req.user.id, text: '채널에 참여했습니다.', kind: 'system' })
    }
    return channelDTO(getChannel(id)!, req.user.id)
  })

  app.post('/channels/:id/leave', async (req) => {
    const { id } = req.params as { id: string }
    q.run('DELETE FROM channel_members WHERE channel_id=? AND user_id=?', [id, req.user.id])
    postMessage({ channelId: id, userId: req.user.id, text: '채널에서 나갔습니다.', kind: 'system' })
    sendToUser(req.user.id, 'channel.left', { channelId: id })
    return { ok: true }
  })

  app.post('/channels/:id/members', async (req) => {
    const { id } = req.params as { id: string }
    const ch = assertChannelRead(req.user, id)
    if (!isMember(id, req.user.id)) throw forbidden()
    if (ch.kind === 'dm') throw badRequest('1:1 DM에는 멤버를 추가할 수 없습니다')
    const b = z.object({ userIds: z.array(z.string()).min(1) }).parse(req.body)
    for (const u of b.userIds) {
      if (!isMember(id, u)) {
        addMember(id, u)
        postMessage({ channelId: id, userId: req.user.id, text: `<@${u}> 님을 초대했습니다.`, kind: 'system' })
      }
    }
    return channelDTO(getChannel(id)!, req.user.id)
  })

  app.delete('/channels/:id/members/:userId', async (req) => {
    const { id, userId } = req.params as { id: string; userId: string }
    const me = q.get<{ role: string }>('SELECT role FROM channel_members WHERE channel_id=? AND user_id=?', [id, req.user.id])
    if (me?.role !== 'admin' && !isAdmin(req.user)) throw forbidden()
    q.run('DELETE FROM channel_members WHERE channel_id=? AND user_id=?', [id, userId])
    sendToUser(userId, 'channel.left', { channelId: id })
    return { ok: true }
  })

  app.post('/channels/:id/read', async (req) => {
    const { id } = req.params as { id: string }
    const b = z.object({ ts: z.number().optional() }).parse(req.body ?? {})
    q.run('UPDATE channel_members SET last_read_at=max(last_read_at, ?) WHERE channel_id=? AND user_id=?', [b.ts ?? now(), id, req.user.id])
    sendToUser(req.user.id, 'channel.read', { channelId: id })
    return { ok: true }
  })

  app.post('/dms', async (req) => {
    const b = z.object({ userIds: z.array(z.string()).min(1).max(8) }).parse(req.body)
    const id = getOrCreateDm([req.user.id, ...b.userIds])
    return channelDTO(getChannel(id)!, req.user.id)
  })

  // ───────── 메시지 ─────────
  app.get('/channels/:id/messages', async (req) => {
    const { id } = req.params as { id: string }
    assertChannelRead(req.user, id)
    const qs = z
      .object({ before: z.coerce.number().optional(), after: z.coerce.number().optional(), around: z.string().optional(), limit: z.coerce.number().max(200).default(50) })
      .parse(req.query)
    let rows: MessageRow[]
    const base = 'SELECT * FROM messages WHERE channel_id=? AND (parent_id IS NULL OR also_channel=1)'
    if (qs.around) {
      const m = getMessage(qs.around)
      const ts = m?.parent_id ? getMessage(m.parent_id)?.created_at ?? m.created_at : m?.created_at ?? now()
      const older = q.all<MessageRow>(`${base} AND created_at<=? ORDER BY created_at DESC LIMIT ?`, [id, ts, Math.ceil(qs.limit / 2)])
      const newer = q.all<MessageRow>(`${base} AND created_at>? ORDER BY created_at ASC LIMIT ?`, [id, ts, Math.floor(qs.limit / 2)])
      rows = [...older.reverse(), ...newer]
      return { messages: rows.map(messageDTO), hasMore: older.length >= Math.ceil(qs.limit / 2), hasNewer: newer.length >= Math.floor(qs.limit / 2) }
    }
    if (qs.after) {
      rows = q.all<MessageRow>(`${base} AND created_at>? ORDER BY created_at ASC LIMIT ?`, [id, qs.after, qs.limit])
      return { messages: rows.map(messageDTO), hasMore: false, hasNewer: rows.length >= qs.limit }
    }
    rows = q.all<MessageRow>(`${base} AND created_at<? ORDER BY created_at DESC LIMIT ?`, [id, qs.before ?? Number.MAX_SAFE_INTEGER, qs.limit])
    return { messages: rows.reverse().map(messageDTO), hasMore: rows.length >= qs.limit, hasNewer: false }
  })

  app.get('/messages/:id', async (req) => {
    const m = getMessage((req.params as any).id)
    if (!m) throw notFound()
    assertChannelRead(req.user, m.channel_id)
    return messageDTO(m)
  })

  app.get('/messages/:id/thread', async (req) => {
    const m = getMessage((req.params as any).id)
    if (!m) throw notFound()
    assertChannelRead(req.user, m.channel_id)
    const replies = q.all<MessageRow>('SELECT * FROM messages WHERE parent_id=? ORDER BY created_at', [m.id])
    return { parent: messageDTO(m), replies: replies.map(messageDTO) }
  })

  app.post('/channels/:id/messages', async (req) => {
    const { id } = req.params as { id: string }
    const wch = assertChannelWrite(req.user, id)
    const b = z
      .object({ text: z.string().max(40000).default(''), parentId: z.string().nullable().optional(), fileIds: z.array(z.string()).optional(), alsoChannel: z.boolean().optional() })
      .parse(req.body)
    if (!b.text.trim() && !b.fileIds?.length) throw badRequest('빈 메시지')
    for (const fid of b.fileIds ?? []) {
      const f = getFile(fid)
      if (!f || !canRead(req.user, f)) throw forbidden('첨부할 수 없는 파일입니다')
    }
    if (b.parentId) {
      const p = getMessage(b.parentId)
      if (!p || p.channel_id !== id) throw badRequest('잘못된 스레드')
      if (p.parent_id) b.parentId = p.parent_id
    }
    assertCanPost(req.user, wch, b.parentId)
    // "채널에도 보내기" 는 최상위 글과 같다
    if (b.parentId && b.alsoChannel) assertCanPost(req.user, wch, null)
    const m = postMessage({ channelId: id, userId: req.user.id, text: b.text, parentId: b.parentId, fileIds: b.fileIds, alsoChannel: b.alsoChannel })
    void unfurlMessage(m.id)
    return messageDTO(m)
  })

  app.patch('/messages/:id', async (req) => {
    const m = getMessage((req.params as any).id)
    if (!m || m.deleted) throw notFound()
    if (m.user_id !== req.user.id) throw forbidden('본인 메시지만 수정할 수 있습니다')
    const b = z.object({ text: z.string().min(1).max(40000) }).parse(req.body)
    const edited = editMessage(m.id, b.text)
    void unfurlMessage(m.id)
    return messageDTO(edited)
  })

  app.delete('/messages/:id', async (req) => {
    const m = getMessage((req.params as any).id)
    if (!m) throw notFound()
    if (m.user_id !== req.user.id && !isAdmin(req.user)) throw forbidden()
    deleteMessage(m.id)
    return { ok: true }
  })

  app.post('/messages/:id/reactions', async (req) => {
    const m = getMessage((req.params as any).id)
    if (!m) throw notFound()
    assertChannelWrite(req.user, m.channel_id)
    const b = z.object({ emoji: z.string().min(1).max(32) }).parse(req.body)
    toggleReaction(m.id, req.user.id, b.emoji)
    return { ok: true }
  })

  app.post('/messages/:id/pin', async (req) => {
    const m = getMessage((req.params as any).id)
    if (!m) throw notFound()
    assertChannelWrite(req.user, m.channel_id)
    q.run('UPDATE messages SET pinned=1-pinned WHERE id=?', [m.id])
    sendToChannel(m.channel_id, 'message.updated', messageDTO(getMessage(m.id)!))
    return { ok: true }
  })

  app.get('/channels/:id/pins', async (req) => {
    const { id } = req.params as { id: string }
    assertChannelRead(req.user, id)
    return q.all<MessageRow>('SELECT * FROM messages WHERE channel_id=? AND pinned=1 AND deleted=0 ORDER BY created_at DESC', [id]).map(messageDTO)
  })

  app.get('/channels/:id/files', async (req) => {
    const { id } = req.params as { id: string }
    assertChannelRead(req.user, id)
    return q.all("SELECT id FROM files WHERE space='channel' AND space_id=? AND is_dir=0 AND trashed_at IS NULL ORDER BY created_at DESC LIMIT 200", [id]).map((r: any) => {
      const f = getFile(r.id)!
      return { id: f.id, name: f.name, kind: f.kind, size: f.size, createdAt: f.created_at, ownerId: f.owner_id, messageId: f.message_id }
    })
  })

  // 저장한 메시지
  app.post('/messages/:id/save', async (req) => {
    const id = (req.params as any).id
    if (q.get('SELECT 1 FROM saved_items WHERE user_id=? AND message_id=?', [req.user.id, id]))
      q.run('DELETE FROM saved_items WHERE user_id=? AND message_id=?', [req.user.id, id])
    else q.run('INSERT INTO saved_items(user_id,message_id,created_at) VALUES(?,?,?)', [req.user.id, id, now()])
    return { ok: true }
  })
  app.get('/saved', async (req) =>
    q
      .all<MessageRow>('SELECT m.* FROM saved_items s JOIN messages m ON m.id=s.message_id WHERE s.user_id=? AND m.deleted=0 ORDER BY s.created_at DESC', [req.user.id])
      .map(messageDTO),
  )

  // 내 스레드 (참여한 스레드 최신순)
  app.get('/threads', async (req) => {
    const rows = q.all<MessageRow>(
      `SELECT * FROM messages WHERE parent_id IS NULL AND reply_count>0 AND deleted=0
         AND (user_id=? OR reply_users LIKE ?) ORDER BY last_reply_at DESC LIMIT 50`,
      [req.user.id, `%"${req.user.id}"%`],
    )
    return rows.map(messageDTO)
  })

  // ───────── 알림 ─────────
  app.get('/notifications', async (req) => q.all('SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 100', [req.user.id]))
  app.post('/notifications/read', async (req) => {
    const b = z.object({ ids: z.array(z.string()).optional() }).parse(req.body ?? {})
    if (b.ids?.length) q.run(`UPDATE notifications SET read_at=? WHERE user_id=? AND id IN (${b.ids.map(() => '?').join(',')})`, [now(), req.user.id, ...b.ids])
    else q.run('UPDATE notifications SET read_at=? WHERE user_id=? AND read_at IS NULL', [now(), req.user.id])
    return { ok: true }
  })
}
