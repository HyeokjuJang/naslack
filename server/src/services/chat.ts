import { q, insert, parseJSON } from '../db'
import { emojifyText } from '../lib/emoji'
import { isQuietNow, pushNotification } from './push'
import { newId, now, notFound, pickColor } from '../lib/util'
import { sendToChannel, sendToUser, isOnline } from '../lib/realtime'
import { SYSTEM_USER_ID } from '../lib/auth'
import { bus } from '../lib/events'
import { queueIndex, removeFromIndex } from './indexer'
import { fileDTO, getFile } from './storage'

export interface MessageRow {
  id: string
  channel_id: string
  user_id: string
  parent_id: string | null
  text: string
  kind: string
  meta: string | null
  created_at: number
  edited_at: number | null
  deleted: number
  reply_count: number
  last_reply_at: number | null
  reply_users: string | null
  also_channel: number
  pinned: number
}

export function messageDTO(m: MessageRow) {
  const reactions = q.all<{ emoji: string; user_id: string }>('SELECT emoji, user_id FROM reactions WHERE message_id=? ORDER BY created_at', [m.id])
  const grouped: Record<string, string[]> = {}
  for (const r of reactions) (grouped[r.emoji] ??= []).push(r.user_id)
  const meta = parseJSON<Record<string, any>>(m.meta, {})
  const files = (meta.files ?? [])
    .map((id: string) => getFile(id))
    .filter((f: any) => f && !f.trashed_at)
    .map(fileDTO)
  return {
    id: m.id,
    channelId: m.channel_id,
    userId: m.user_id,
    parentId: m.parent_id,
    text: m.deleted ? '' : m.text,
    kind: m.kind,
    meta: { ...meta, files: undefined },
    files: m.deleted ? [] : files,
    createdAt: m.created_at,
    editedAt: m.edited_at,
    deleted: !!m.deleted,
    replyCount: m.reply_count,
    lastReplyAt: m.last_reply_at,
    replyUsers: parseJSON<string[]>(m.reply_users, []),
    alsoChannel: !!m.also_channel,
    pinned: !!m.pinned,
    reactions: Object.entries(grouped).map(([emoji, users]) => ({ emoji, users })),
  }
}

export function getMessage(id: string) {
  return q.get<MessageRow>('SELECT * FROM messages WHERE id=?', [id])
}

/**
 * 알림 하나: 알림함에 저장 + 열려 있는 화면에 실시간 전송 + 설치형 웹앱 푸시.
 * channelId 를 주면 그 대화를 화면에서 보고 있는 사람에게는 푸시를 보내지 않는다.
 */
export function notifyUser(userId: string, n: { kind: string; title: string; body?: string; link?: string; channelId?: string }) {
  const id = newId('n_')
  const { channelId, ...rest } = n
  insert('notifications', { id, user_id: userId, kind: n.kind, title: n.title, body: n.body ?? null, link: n.link ?? null, created_at: now() })
  // quiet: 방해 금지·일시 중지 중이면 화면의 브라우저 알림도 띄우지 않는다 (알림함에는 남는다)
  sendToUser(userId, 'notification', { id, ...rest, createdAt: now(), quiet: isQuietNow(userId) })
  void pushNotification(userId, { id, ...n, channelId }).catch((e) => console.error('[push]', e?.message ?? e))
}

export interface PostOpts {
  channelId: string
  userId: string
  text: string
  parentId?: string | null
  fileIds?: string[]
  kind?: 'user' | 'system' | 'bot'
  meta?: Record<string, unknown>
  alsoChannel?: boolean
  createdAt?: number
  slackTs?: string
  silent?: boolean // 가져오기 등: 실시간 전송/알림 생략
}

export function postMessage(o: PostOpts) {
  const ch = q.get<{ id: string; kind: string; name: string | null }>('SELECT id, kind, name FROM channels WHERE id=?', [o.channelId])
  if (!ch) throw notFound('채널 없음')
  const id = newId('m_')
  const ts = o.createdAt ?? now()
  const meta = { ...(o.meta ?? {}), ...(o.fileIds?.length ? { files: o.fileIds } : {}) }
  q.tx(() => {
    insert('messages', {
      id,
      channel_id: o.channelId,
      user_id: o.userId,
      parent_id: o.parentId ?? null,
      text: o.kind === 'system' ? o.text : emojifyText(o.text),
      kind: o.kind ?? 'user',
      meta: Object.keys(meta).length ? meta : null,
      created_at: ts,
      also_channel: o.alsoChannel ? 1 : 0,
      slack_ts: o.slackTs ?? null,
    })
    if (o.fileIds?.length) {
      for (const fid of o.fileIds) q.run('UPDATE files SET message_id=? WHERE id=? AND message_id IS NULL', [id, fid])
    }
    if (o.parentId) {
      const p = getMessage(o.parentId)
      if (p) {
        const users = parseJSON<string[]>(p.reply_users, [])
        if (!users.includes(o.userId)) users.push(o.userId)
        q.run('UPDATE messages SET reply_count=reply_count+1, last_reply_at=?, reply_users=? WHERE id=?', [ts, JSON.stringify(users.slice(-5)), p.id])
      }
    }
    q.run('UPDATE channels SET last_message_at=max(coalesce(last_message_at,0), ?) WHERE id=?', [ts, o.channelId])
    // 보낸 사람은 자동으로 읽음 처리
    q.run('UPDATE channel_members SET last_read_at=max(last_read_at, ?) WHERE channel_id=? AND user_id=?', [ts, o.channelId, o.userId])
  })
  const row = getMessage(id)!
  queueIndex('message', id, o.silent ? 0 : 1000)
  if (o.silent) return row

  const dto = messageDTO(row)
  sendToChannel(o.channelId, 'message.new', dto)
  bus.emit('message.posted', { messageId: id, channelId: o.channelId, userId: o.userId, parentId: o.parentId ?? null, kind: o.kind ?? 'user', text: o.text })
  if (o.parentId) {
    const parent = getMessage(o.parentId)
    if (parent) sendToChannel(o.channelId, 'message.updated', messageDTO(parent))
  }

  // 알림: 멘션, DM, 스레드 참여자
  const author = (o.meta?.botName as string | undefined) ?? q.get<{ name: string }>('SELECT name FROM users WHERE id=?', [o.userId])?.name ?? ''
  const targets = new Set<string>()
  for (const m of o.text.matchAll(/<@([a-z0-9_]+)>/g)) targets.add(m[1])
  // 사용자 그룹 멘션 <!subteam^ID>: 이 채널을 읽을 수 있는 그룹 멤버에게 알린다
  for (const m of o.text.matchAll(/<!subteam\^([a-z0-9_]+)>/g)) {
    const rows =
      ch.kind === 'public'
        ? q.all<{ user_id: string }>("SELECT g.user_id FROM user_group_members g JOIN users u ON u.id=g.user_id WHERE g.group_id=? AND u.role<>'guest' AND u.active=1", [m[1]])
        : q.all<{ user_id: string }>('SELECT g.user_id FROM user_group_members g JOIN channel_members c ON c.user_id=g.user_id AND c.channel_id=? WHERE g.group_id=?', [o.channelId, m[1]])
    for (const r of rows) targets.add(r.user_id)
  }
  if (/<!(channel|here)>/.test(o.text)) {
    for (const r of q.all<{ user_id: string }>('SELECT user_id FROM channel_members WHERE channel_id=?', [o.channelId])) {
      if (o.text.includes('<!here>') && !isOnline(r.user_id)) continue
      targets.add(r.user_id)
    }
  }
  if (ch.kind === 'dm' || ch.kind === 'group') {
    for (const r of q.all<{ user_id: string; muted: number }>('SELECT user_id, muted FROM channel_members WHERE channel_id=?', [o.channelId]))
      if (!r.muted) targets.add(r.user_id)
  }
  if (o.parentId) {
    const parent = getMessage(o.parentId)
    if (parent) {
      targets.add(parent.user_id)
      for (const u of parseJSON<string[]>(parent.reply_users, [])) targets.add(u)
    }
  }
  // 채널별 알림 수준: all = 모든 새 메시지, mentions = 멘션·스레드만 (채널 기본), none/음소거 = 알리지 않음
  const isDmLike = ch.kind === 'dm' || ch.kind === 'group'
  const levels = q.all<{ user_id: string; muted: number; notify_level: string | null }>(
    'SELECT user_id, muted, notify_level FROM channel_members WHERE channel_id=?',
    [o.channelId],
  )
  for (const r of levels) {
    if (!isDmLike && r.notify_level === 'all' && !r.muted && (!o.parentId || o.alsoChannel)) targets.add(r.user_id)
  }
  for (const r of levels) {
    if (r.notify_level === 'none' || (!isDmLike && r.muted)) targets.delete(r.user_id)
  }
  targets.delete(o.userId)
  targets.delete(SYSTEM_USER_ID)
  const where = ch.kind === 'dm' || ch.kind === 'group' ? 'DM' : `#${ch.name}`
  for (const uid of targets) {
    notifyUser(uid, {
      kind: o.parentId ? 'thread' : ch.kind === 'dm' || ch.kind === 'group' ? 'dm' : 'mention',
      title: `${author} · ${where}`,
      body:
        o.text
          .replace(/<@([a-z0-9_]+)>/g, (_, id) => '@' + (q.get<{ name: string }>('SELECT name FROM users WHERE id=?', [id])?.name ?? '…'))
          .replace(/<!subteam\^([a-z0-9_]+)[^>]*>/g, (_, id) => '@' + (q.get<{ handle: string }>('SELECT handle FROM user_groups WHERE id=?', [id])?.handle ?? '그룹'))
          .replace(/<!(channel|here|everyone)>/g, '@$1')
          .replace(/<#[a-z0-9_]+\|([^>]+)>/g, '#$1')
          .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2')
          .replace(/<(https?:[^>]+)>/g, '$1')
          .slice(0, 140) || (o.fileIds?.length ? '파일을 보냈습니다' : ''),
      link: `/c/${o.channelId}${o.parentId ? `?thread=${o.parentId}` : `?m=${id}`}`,
      channelId: o.channelId,
    })
  }
  return row
}

export function editMessage(id: string, text: string) {
  q.run('UPDATE messages SET text=?, edited_at=? WHERE id=?', [emojifyText(text), now(), id])
  const m = getMessage(id)!
  sendToChannel(m.channel_id, 'message.updated', messageDTO(m))
  queueIndex('message', id)
  return m
}

export function deleteMessage(id: string) {
  const m = getMessage(id)
  if (!m) return
  q.run("UPDATE messages SET deleted=1, text='', edited_at=? WHERE id=?", [now(), id])
  // 이 글과 함께 채널에 올린 파일은 휴지통으로 (보관 기간 안에는 되살릴 수 있다). 내 드라이브 등 다른 곳의 파일을 붙인 것은 연결만 끊는다
  q.run("UPDATE files SET trashed_at=? WHERE message_id=? AND space='channel' AND space_id=? AND is_dir=0 AND trashed_at IS NULL", [now(), id, m.channel_id])
  q.run("UPDATE files SET message_id=NULL WHERE message_id=? AND NOT (space='channel' AND space_id=?)", [id, m.channel_id])
  if (m.parent_id) q.run('UPDATE messages SET reply_count=max(0, reply_count-1) WHERE id=?', [m.parent_id])
  removeFromIndex('message', id)
  sendToChannel(m.channel_id, 'message.updated', messageDTO(getMessage(id)!))
  if (m.parent_id) {
    const p = getMessage(m.parent_id)
    if (p) sendToChannel(m.channel_id, 'message.updated', messageDTO(p))
  }
}

export function toggleReaction(messageId: string, userId: string, emoji: string) {
  const m = getMessage(messageId)
  if (!m) throw notFound()
  const exists = q.get('SELECT 1 FROM reactions WHERE message_id=? AND user_id=? AND emoji=?', [messageId, userId, emoji])
  if (exists) q.run('DELETE FROM reactions WHERE message_id=? AND user_id=? AND emoji=?', [messageId, userId, emoji])
  else {
    q.run('INSERT INTO reactions(message_id,user_id,emoji,created_at) VALUES(?,?,?,?)', [messageId, userId, emoji, now()])
    bus.emit('reaction.added', { messageId, channelId: m.channel_id, userId, emoji })
  }
  sendToChannel(m.channel_id, 'message.updated', messageDTO(m))
}

// ───────── 채널 ─────────
export function addMember(channelId: string, userId: string, role = 'member') {
  const added = q.run('INSERT OR IGNORE INTO channel_members(channel_id,user_id,role,joined_at) VALUES(?,?,?,?)', [channelId, userId, role, now()]).changes
  if (added) bus.emit('member.joined', { channelId, userId })
  sendToUser(userId, 'channel.joined', { channelId })
  sendToChannel(channelId, 'channel.members', { channelId })
}

export function createChannel(o: { name: string; kind: 'public' | 'private'; createdBy: string; topic?: string; description?: string; members?: string[]; slackId?: string; createdAt?: number }) {
  const id = newId('c_')
  insert('channels', {
    id,
    name: o.name,
    kind: o.kind,
    topic: o.topic ?? null,
    description: o.description ?? null,
    created_by: o.createdBy,
    created_at: o.createdAt ?? now(),
    slack_id: o.slackId ?? null,
  })
  addMember(id, o.createdBy, 'admin')
  for (const u of o.members ?? []) if (u !== o.createdBy) addMember(id, u)
  return id
}

export function getOrCreateDm(userIds: string[]): string {
  const ids = [...new Set(userIds)].sort()
  const key = ids.join(',')
  const existing = q.get<{ id: string }>('SELECT id FROM channels WHERE dm_key=?', [key])
  if (existing) return existing.id
  const id = newId('d_')
  insert('channels', { id, kind: ids.length > 2 ? 'group' : 'dm', dm_key: key, created_at: now(), created_by: ids[0] })
  for (const u of ids) q.run('INSERT OR IGNORE INTO channel_members(channel_id,user_id,joined_at) VALUES(?,?,?)', [id, u, now()])
  return id
}

/** 시스템 봇이 사용자에게 DM 전송 */
export function botDm(userId: string, text: string, meta?: Record<string, unknown>) {
  const ch = getOrCreateDm([SYSTEM_USER_ID, userId])
  return postMessage({ channelId: ch, userId: SYSTEM_USER_ID, text, kind: 'bot', meta })
}

export function ensureSystemUser() {
  if (!q.get('SELECT 1 FROM users WHERE id=?', [SYSTEM_USER_ID])) {
    insert('users', {
      id: SYSTEM_USER_ID,
      handle: 'naslack-bot',
      name: 'NASlack 봇',
      role: 'bot',
      avatar_color: '#334155',
      created_at: now(),
    })
  }
}

export function defaultChannels(ownerId: string) {
  if (!q.get("SELECT 1 FROM channels WHERE name='general'")) {
    createChannel({ name: 'general', kind: 'public', createdBy: ownerId, topic: '전사 공지와 대화' })
    createChannel({ name: 'random', kind: 'public', createdBy: ownerId, topic: '자유 잡담' })
  }
}

export function joinDefaultChannels(userId: string) {
  for (const c of q.all<{ id: string }>("SELECT id FROM channels WHERE name IN ('general','random') AND kind='public'")) addMember(c.id, userId)
}

export const userColor = pickColor
