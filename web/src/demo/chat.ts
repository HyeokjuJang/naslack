/**
 * 채널 · 메시지 공통 동작 (server/src/services/chat.ts 와 routes/channels.ts 의 DTO 를 그대로 옮긴 것).
 * 다른 영역(회의 · 캘린더 · 봇 등)에서 채널에 글을 올리거나 나에게 알림을 줄 때도 여기 함수를 쓴다.
 */
import type { Channel, FileItem, Message, User } from '../lib/types'
import { tr } from '../lib/i18n'
import { db, findChannel, findFile, findMessage, findUser, save } from './db'
import { publish } from './rt'
import type { DbChannel, DbMember, DbMessage } from './types'
import { badRequest, forbidden, newId, notFound, now } from './util'

const isAdmin = (u: User) => u.role === 'owner' || u.role === 'admin'
const isDmLike = (c: DbChannel) => c.kind === 'dm' || c.kind === 'group'

// ───────── DTO ─────────
/** 화면에 주는 Channel (보는 사람 기준). 안 읽음 · 멘션 수는 서버처럼 메시지에서 센다 */
export function channelDTO(c: DbChannel, userId = db.meId): Channel {
  const mem = c.members[userId] as DbMember | undefined
  const memberIds = Object.keys(c.members)
  let unread = 0
  let mentions = 0
  if (mem) {
    for (const m of db.messages) {
      if (m.channelId !== c.id || m.deleted || m.createdAt <= mem.lastReadAt || m.userId === userId) continue
      if (!m.parentId) unread++
      if (m.text.includes(`<@${userId}>`) || m.text.includes('<!channel>')) mentions++
    }
  }
  return {
    id: c.id,
    name: c.name,
    kind: c.kind,
    topic: c.topic,
    description: c.description,
    createdBy: c.createdBy,
    createdAt: c.createdAt,
    archived: c.archived,
    lastMessageAt: c.lastMessageAt,
    isMember: !!mem,
    muted: !!mem?.muted,
    starred: !!mem?.starred,
    role: mem?.role,
    sectionId: mem?.sectionId ?? null,
    notifyLevel: mem?.notifyLevel ?? null,
    lastReadAt: mem?.lastReadAt ?? 0,
    unread,
    mentions: isDmLike(c) ? unread : mentions,
    memberIds,
    memberCount: memberIds.length,
    posting: c.posting ?? 'everyone',
    retentionDays: c.retentionDays ?? null,
    isChannelAdmin: mem?.role === 'admin',
  }
}

/** 화면에 주는 Message. 첨부는 db.files 에서 찾아 넣는다 (휴지통에 간 파일은 뺀다) */
export function messageDTO(m: DbMessage): Message {
  const { fileIds, ...rest } = m
  const files = fileIds.map((id) => findFile(id)).filter((f): f is FileItem => !!f && !f.trashedAt)
  return { ...rest, text: m.deleted ? '' : m.text, files: m.deleted ? [] : files }
}

// ───────── 권한 (routes/channels.ts) ─────────
export function assertChannelRead(user: User, id: string): DbChannel {
  const ch = findChannel(id)
  if (!ch) throw notFound('채널을 찾을 수 없습니다')
  if (ch.kind === 'public' && user.role !== 'guest') return ch
  if (!ch.members[user.id]) throw forbidden('이 채널에 접근할 수 없습니다')
  return ch
}

export const isChannelAdmin = (user: User, ch: DbChannel) => isAdmin(user) || ch.members[user.id]?.role === 'admin'

export function assertCanPost(user: User, ch: DbChannel, parentId?: string | null) {
  const posting = ch.posting ?? 'everyone'
  if (posting === 'everyone' || isChannelAdmin(user, ch)) return
  if (posting === 'admins_threads' && parentId) return
  throw forbidden(posting === 'admins_threads' ? '이 채널은 관리자만 글을 올릴 수 있습니다. 스레드 답글은 쓸 수 있습니다' : '이 채널은 관리자만 글을 올릴 수 있습니다')
}

/** 쓰기 권한. 공개 채널이면 멤버가 아니어도 들어가면서 쓴다 */
export function assertChannelWrite(user: User, id: string): DbChannel {
  const ch = assertChannelRead(user, id)
  if (ch.archived) throw badRequest('보관된 채널입니다')
  if (!ch.members[user.id]) {
    if (ch.kind === 'public') addMember(ch, user.id)
    else throw forbidden()
  }
  return ch
}

// ───────── 알림 ─────────
/**
 * 나에게 알림 하나: 알림함에 넣고 'notification' 이벤트를 보낸다 (서버의 notifyUser).
 * 데모에는 보는 사람이 나뿐이라 대상은 항상 나다.
 */
export function notifyMe(n: { kind: string; title: string; body?: string; link?: string }) {
  const id = newId('n_')
  db.notifications.unshift({ id, kind: n.kind, title: n.title, body: n.body ?? null, link: n.link ?? null, read_at: null, created_at: now() })
  if (db.notifications.length > 100) db.notifications.length = 100
  const snoozed = !!db.push.prefs.snoozeUntil && db.push.prefs.snoozeUntil > now()
  publish('notification', { id, ...n, createdAt: now(), quiet: snoozed })
  save()
}

/** 알림 본문에 쓰는 글: 멘션 · 링크 표기를 사람이 읽는 글로 */
export function plainText(text: string) {
  return text
    .replace(/<@([a-z0-9_]+)>/g, (_, id) => '@' + (findUser(id)?.name ?? '…'))
    .replace(/<!subteam\^([a-z0-9_]+)[^>]*>/g, (_, id) => '@' + (db.groups.find((g) => g.id === id)?.handle ?? '그룹'))
    .replace(/<!(channel|here|everyone)>/g, '@$1')
    .replace(/<#[a-z0-9_]+\|([^>]+)>/g, '#$1')
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<(https?:[^>]+)>/g, '$1')
}

// ───────── 메시지 ─────────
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
}

/**
 * 글을 올린다: 저장 → message.new (스레드면 부모의 message.updated 도) → 내가 받아야 하면 알림.
 * 돌려주는 값은 db 안의 원본이다 (응답으로 줄 때는 messageDTO).
 */
export function postMessage(o: PostOpts): DbMessage {
  const ch = findChannel(o.channelId)
  if (!ch) throw notFound('채널 없음')
  const ts = o.createdAt ?? now()
  const fileIds = (o.fileIds ?? []).filter((id) => findFile(id))
  const row: DbMessage = {
    id: newId('m_'),
    channelId: o.channelId,
    userId: o.userId,
    parentId: o.parentId ?? null,
    text: o.text,
    kind: o.kind ?? 'user',
    meta: { ...(o.meta ?? {}) },
    fileIds,
    createdAt: ts,
    editedAt: null,
    deleted: false,
    replyCount: 0,
    lastReplyAt: null,
    replyUsers: [],
    alsoChannel: !!o.alsoChannel,
    pinned: false,
    reactions: [],
  }
  db.messages.push(row)
  for (const fid of fileIds) {
    const f = findFile(fid)
    if (f && !f.messageId) f.messageId = row.id
  }
  const parent = o.parentId ? findMessage(o.parentId) : undefined
  if (parent) {
    parent.replyCount++
    parent.lastReplyAt = ts
    if (!parent.replyUsers.includes(o.userId)) parent.replyUsers = [...parent.replyUsers, o.userId].slice(-5)
  }
  ch.lastMessageAt = Math.max(ch.lastMessageAt ?? 0, ts)
  // 보낸 사람은 자동으로 읽음 처리
  const sender = ch.members[o.userId]
  if (sender) sender.lastReadAt = Math.max(sender.lastReadAt, ts)

  publish('message.new', messageDTO(row))
  if (parent) publish('message.updated', messageDTO(parent))

  // 알림: 멘션, DM, 스레드 참여자, "모든 새 글" 로 맞춘 채널 (서버와 같은 순서로 판단하되 받는 사람은 나만 본다)
  const meId = db.meId
  const mine = ch.members[meId]
  if (o.userId !== meId && (mine || ch.kind === 'public')) {
    const dm = isDmLike(ch)
    let hit = o.text.includes(`<@${meId}>`)
    for (const m of o.text.matchAll(/<!subteam\^([a-z0-9_]+)/g)) {
      if (db.groups.find((g) => g.id === m[1])?.memberIds.includes(meId) && (ch.kind === 'public' || mine)) hit = true
    }
    if (mine && /<!(channel|here)>/.test(o.text)) hit = true
    if (dm && mine && !mine.muted) hit = true
    if (parent && (parent.userId === meId || parent.replyUsers.includes(meId))) hit = true
    if (!dm && mine?.notifyLevel === 'all' && !mine.muted && (!o.parentId || o.alsoChannel)) hit = true
    if (mine?.notifyLevel === 'none' || (!dm && mine?.muted)) hit = false
    if (hit) {
      const author = (o.meta?.botName as string | undefined) ?? findUser(o.userId)?.name ?? ''
      notifyMe({
        kind: o.parentId ? 'thread' : dm ? 'dm' : 'mention',
        title: `${author} · ${dm ? 'DM' : `#${ch.name}`}`,
        body: plainText(o.text).slice(0, 140) || (fileIds.length ? tr('파일을 보냈습니다') : ''),
        link: `/c/${o.channelId}${o.parentId ? `?thread=${o.parentId}` : `?m=${row.id}`}`,
      })
    }
  }
  save()
  return row
}

export function editMessage(id: string, text: string): DbMessage {
  const m = findMessage(id)
  if (!m) throw notFound()
  m.text = text
  m.editedAt = now()
  publish('message.updated', messageDTO(m))
  save()
  return m
}

export function deleteMessage(id: string) {
  const m = findMessage(id)
  if (!m) return
  m.deleted = true
  m.text = ''
  m.editedAt = now()
  publish('message.updated', messageDTO(m))
  if (m.parentId) {
    const p = findMessage(m.parentId)
    if (p) {
      p.replyCount = Math.max(0, p.replyCount - 1)
      publish('message.updated', messageDTO(p))
    }
  }
  save()
}

export function toggleReaction(messageId: string, userId: string, emoji: string) {
  const m = findMessage(messageId)
  if (!m) throw notFound()
  const r = m.reactions.find((x) => x.emoji === emoji)
  if (r?.users.includes(userId)) {
    r.users = r.users.filter((u) => u !== userId)
    if (!r.users.length) m.reactions = m.reactions.filter((x) => x !== r)
  } else if (r) r.users.push(userId)
  else m.reactions.push({ emoji, users: [userId] })
  publish('message.updated', messageDTO(m))
  save()
}

// ───────── 채널 ─────────
const newMember = (role: DbMember['role'] = 'member'): DbMember => ({ role, joinedAt: now(), lastReadAt: now(), muted: false, starred: false, sectionId: null, notifyLevel: null })

export function addMember(ch: DbChannel, userId: string, role: DbMember['role'] = 'member') {
  if (!ch.members[userId]) ch.members[userId] = newMember(role)
  if (userId === db.meId) publish('channel.joined', { channelId: ch.id })
  publish('channel.members', { channelId: ch.id })
}

export function createChannel(o: { name: string; kind: 'public' | 'private'; createdBy: string; topic?: string; description?: string; members?: string[] }): DbChannel {
  const ch: DbChannel = {
    id: newId('c_'),
    name: o.name,
    kind: o.kind,
    topic: o.topic ?? null,
    description: o.description ?? null,
    createdBy: o.createdBy,
    createdAt: now(),
    archived: false,
    lastMessageAt: null,
    posting: 'everyone',
    retentionDays: null,
    dmKey: null,
    members: {},
  }
  db.channels.push(ch)
  addMember(ch, o.createdBy, 'admin')
  for (const u of o.members ?? []) if (u !== o.createdBy && findUser(u)) addMember(ch, u)
  return ch
}

export function getOrCreateDm(userIds: string[]): DbChannel {
  const ids = [...new Set(userIds)].filter((id) => findUser(id)).sort()
  const key = ids.join(',')
  const existing = db.channels.find((c) => c.dmKey === key)
  if (existing) return existing
  const ch: DbChannel = {
    id: newId('d_'),
    name: null,
    kind: ids.length > 2 ? 'group' : 'dm',
    topic: null,
    description: null,
    createdBy: ids[0],
    createdAt: now(),
    archived: false,
    lastMessageAt: null,
    posting: 'everyone',
    retentionDays: null,
    dmKey: key,
    members: {},
  }
  for (const u of ids) ch.members[u] = newMember()
  db.channels.push(ch)
  return ch
}
