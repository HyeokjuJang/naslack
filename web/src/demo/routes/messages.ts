/**
 * 채널 · DM · 메시지 · 스레드 · 반응 · 고정 · 저장 · 투표 · 전달 · 읽음
 * (server/src/routes/channels.ts, messaging.ts, productivity.ts 의 투표 부분과 같은 응답 모양 · 오류 문구)
 */
import type { User } from '../../lib/types'
import {
  addMember,
  assertCanPost,
  assertChannelRead,
  assertChannelWrite,
  channelDTO,
  createChannel,
  deleteMessage,
  editMessage,
  getOrCreateDm,
  isChannelAdmin,
  messageDTO,
  postMessage,
  toggleReaction,
} from '../chat'
import { db, findFile, findMessage, findUser, need } from '../db'
import { publish } from '../rt'
import { tr } from '../../lib/i18n'
import { route } from '../router'
import type { DbMessage } from '../types'
import { badRequest, forbidden, notFound, now } from '../util'

const isAdmin = (u: User) => u.role === 'owner' || u.role === 'admin'
const slug = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '-')
const num = (v: string | undefined) => (v === undefined || v === '' ? undefined : Number(v))

/** 채널에 보이는 글 (최상위 + "채널에도 보내기" 답글), 시간순 */
const channelRows = (channelId: string) => db.messages.filter((m) => m.channelId === channelId && (!m.parentId || m.alsoChannel)).sort((a, b) => a.createdAt - b.createdAt)

const pollOf = (m: DbMessage) => {
  if (!m.meta?.poll) throw badRequest('투표가 아닙니다')
  return m.meta.poll as { question: string; options: string[]; multi: boolean; anonymous: boolean; closed?: boolean; counts: number[]; voterCount: number; voters?: string[][] }
}
/** 표를 다시 세어 meta.poll 에 반영하고 message.updated 를 보낸다 */
function refreshPoll(m: DbMessage) {
  const poll = pollOf(m)
  const votes = db.pollVotes[m.id] ?? []
  const n = poll.options.length
  poll.counts = Array.from({ length: n }, (_, i) => votes.filter((v) => v.option === i).length)
  poll.voterCount = new Set(votes.map((v) => v.userId)).size
  poll.voters = poll.anonymous ? undefined : Array.from({ length: n }, (_, i) => votes.filter((v) => v.option === i).map((v) => v.userId))
  publish('message.updated', messageDTO(m))
}
const myVotes = (messageId: string, userId: string) => (db.pollVotes[messageId] ?? []).filter((v) => v.userId === userId).map((v) => v.option)

export function registerMessages() {
  // ───────── 채널 ─────────
  route('GET', '/channels', (c) =>
    db.channels
      .filter((ch) => ch.members[c.me.id] && !ch.archived)
      .sort((a, b) => a.kind.localeCompare(b.kind) || (a.name ?? '').localeCompare(b.name ?? ''))
      .map((ch) => channelDTO(ch)),
  )

  route('GET', '/channels/browse', () =>
    db.channels
      .filter((ch) => ch.kind === 'public')
      .sort((a, b) => Number(a.archived) - Number(b.archived) || (a.name ?? '').localeCompare(b.name ?? ''))
      .map((ch) => channelDTO(ch)),
  )

  route('POST', '/channels', (c) => {
    const name = slug(String(c.body.name ?? ''))
    if (!name || name.length > 80) throw badRequest('채널 이름은 1~80자입니다')
    const kind = c.body.kind === 'private' ? 'private' : 'public'
    if (db.channels.some((ch) => ch.name === name && (ch.kind === 'public' || ch.kind === 'private'))) throw badRequest('이미 있는 채널 이름입니다')
    const ch = createChannel({ name, kind, createdBy: c.me.id, topic: c.body.topic, description: c.body.description, members: c.body.members })
    postMessage({ channelId: ch.id, userId: c.me.id, text: tr('채널을 만들었습니다.'), kind: 'system' })
    return channelDTO(ch)
  })

  route('GET', '/channels/:id', (c) => channelDTO(assertChannelRead(c.me, c.params.id)))

  route('PATCH', '/channels/:id', (c) => {
    const ch = assertChannelRead(c.me, c.params.id)
    if (!ch.members[c.me.id] && !isAdmin(c.me)) throw forbidden()
    const b = c.body
    const dmLike = ch.kind === 'dm' || ch.kind === 'group'
    if ((b.kind || b.posting || b.retentionDays !== undefined) && !isChannelAdmin(c.me, ch)) throw forbidden('채널 관리자만 바꿀 수 있습니다')
    if (b.kind && dmLike) throw badRequest('DM 은 공개 범위를 바꿀 수 없습니다')
    if (b.kind === 'public' && ch.kind === 'private' && !isAdmin(c.me)) throw forbidden('비공개 채널을 공개로 바꾸는 것은 관리자만 할 수 있습니다')
    if (b.retentionDays !== undefined && !isAdmin(c.me)) throw forbidden('보관 기간은 관리자만 바꿀 수 있습니다')
    const before = { kind: ch.kind, posting: ch.posting }
    if (b.name && !dmLike) ch.name = slug(String(b.name))
    if (b.topic !== undefined) ch.topic = b.topic
    if (b.description !== undefined) ch.description = b.description
    if (b.archived !== undefined) ch.archived = !!b.archived
    if (b.kind && b.kind !== ch.kind) ch.kind = b.kind
    if (b.posting && !dmLike) ch.posting = b.posting
    if (b.retentionDays !== undefined) ch.retentionDays = b.retentionDays
    const sys = (text: string) => postMessage({ channelId: ch.id, userId: c.me.id, text, kind: 'system' })
    if (b.topic !== undefined) sys(tr('채널 주제를 "{topic}"(으)로 변경했습니다.', { topic: b.topic ?? '' }))
    if (b.kind && b.kind !== before.kind) sys(b.kind === 'private' ? tr('이 채널을 비공개로 바꿨습니다.') : tr('이 채널을 공개로 바꿨습니다.'))
    if (b.posting && b.posting !== before.posting && !dmLike)
      sys(tr(b.posting === 'everyone' ? '이제 누구나 글을 올릴 수 있습니다.' : b.posting === 'admins' ? '이제 채널 관리자만 글을 올릴 수 있습니다.' : '이제 채널 관리자만 글을 올리고, 답글은 누구나 쓸 수 있습니다.'))
    publish('channel.updated', { id: ch.id })
    return channelDTO(ch)
  })

  // 멤버 설정 (알림 끄기 / 즐겨찾기 / 사이드바 섹션 / 알림 수준)
  route('PATCH', '/channels/:id/me', (c) => {
    const b = c.body
    if (b.sectionId && !db.sections.some((s) => s.id === b.sectionId)) throw badRequest('없는 섹션입니다')
    const mem = db.channels.find((ch) => ch.id === c.params.id)?.members[c.me.id]
    if (mem) {
      if (b.muted !== undefined) mem.muted = !!b.muted
      if (b.starred !== undefined) mem.starred = !!b.starred
      if (b.sectionId !== undefined) mem.sectionId = b.sectionId
      if (b.notifyLevel !== undefined) mem.notifyLevel = b.notifyLevel
    }
    return { ok: true }
  })

  route('POST', '/channels/:id/join', (c) => {
    const ch = assertChannelRead(c.me, c.params.id)
    if (ch.kind !== 'public') throw forbidden()
    if (!ch.members[c.me.id]) {
      addMember(ch, c.me.id)
      postMessage({ channelId: ch.id, userId: c.me.id, text: tr('채널에 참여했습니다.'), kind: 'system' })
    }
    return channelDTO(ch)
  })

  route('POST', '/channels/:id/leave', (c) => {
    const ch = need(db.channels.find((x) => x.id === c.params.id), '채널을 찾을 수 없습니다')
    delete ch.members[c.me.id]
    postMessage({ channelId: ch.id, userId: c.me.id, text: tr('채널에서 나갔습니다.'), kind: 'system' })
    publish('channel.left', { channelId: ch.id })
    return { ok: true }
  })

  route('POST', '/channels/:id/members', (c) => {
    const ch = assertChannelRead(c.me, c.params.id)
    if (!ch.members[c.me.id]) throw forbidden()
    if (ch.kind === 'dm') throw badRequest('1:1 DM에는 멤버를 추가할 수 없습니다')
    const ids: string[] = Array.isArray(c.body.userIds) ? c.body.userIds : []
    if (!ids.length) throw badRequest('추가할 사람을 고르세요')
    for (const u of ids) {
      if (!ch.members[u] && findUser(u)) {
        addMember(ch, u)
        postMessage({ channelId: ch.id, userId: c.me.id, text: tr('<@{u}> 님을 초대했습니다.', { u }), kind: 'system' })
      }
    }
    return channelDTO(ch)
  })

  route('DELETE', '/channels/:id/members/:userId', (c) => {
    const ch = need(db.channels.find((x) => x.id === c.params.id), '채널을 찾을 수 없습니다')
    if (!isChannelAdmin(c.me, ch)) throw forbidden()
    delete ch.members[c.params.userId]
    if (c.params.userId === c.me.id) publish('channel.left', { channelId: ch.id })
    publish('channel.members', { channelId: ch.id })
    return { ok: true }
  })

  route('POST', '/channels/:id/read', (c) => {
    const mem = db.channels.find((ch) => ch.id === c.params.id)?.members[c.me.id]
    if (mem) mem.lastReadAt = Math.max(mem.lastReadAt, typeof c.body?.ts === 'number' ? c.body.ts : now())
    publish('channel.read', { channelId: c.params.id })
    return { ok: true }
  })

  // 안 읽음으로 표시
  route('POST', '/channels/:id/unread', (c) => {
    const ch = assertChannelRead(c.me, c.params.id)
    const m = findMessage(String(c.body.messageId ?? ''))
    if (!m || m.channelId !== ch.id) throw badRequest('이 채널의 메시지가 아닙니다')
    const ts = m.parentId && !m.alsoChannel ? (findMessage(m.parentId)?.createdAt ?? m.createdAt) : m.createdAt
    const mem = ch.members[c.me.id]
    if (mem) mem.lastReadAt = ts - 1
    publish('channel.unread', { channelId: ch.id, messageId: m.id })
    return { ok: true }
  })

  route('POST', '/dms', (c) => {
    const ids: string[] = Array.isArray(c.body.userIds) ? c.body.userIds : []
    if (!ids.length || ids.length > 8) throw badRequest('대화할 사람을 1~8명 고르세요')
    const before = db.channels.length
    const ch = getOrCreateDm([c.me.id, ...ids])
    if (db.channels.length > before) publish('channel.joined', { channelId: ch.id })
    return channelDTO(ch)
  })

  // ───────── 메시지 ─────────
  route('GET', '/channels/:id/messages', (c) => {
    assertChannelRead(c.me, c.params.id)
    const limit = Math.min(200, num(c.query.limit) ?? 50)
    const rows = channelRows(c.params.id)
    if (c.query.around) {
      const m = findMessage(c.query.around)
      const ts = m?.parentId ? (findMessage(m.parentId)?.createdAt ?? m.createdAt) : (m?.createdAt ?? now())
      const half = Math.ceil(limit / 2)
      const rest = Math.floor(limit / 2)
      const older = rows.filter((r) => r.createdAt <= ts).slice(-half)
      const newer = rows.filter((r) => r.createdAt > ts).slice(0, rest)
      return { messages: [...older, ...newer].map(messageDTO), hasMore: older.length >= half, hasNewer: newer.length >= rest }
    }
    const after = num(c.query.after)
    if (after) {
      const out = rows.filter((r) => r.createdAt > after).slice(0, limit)
      return { messages: out.map(messageDTO), hasMore: false, hasNewer: out.length >= limit }
    }
    const before = num(c.query.before) ?? Number.MAX_SAFE_INTEGER
    const out = rows.filter((r) => r.createdAt < before).slice(-limit)
    return { messages: out.map(messageDTO), hasMore: out.length >= limit, hasNewer: false }
  })

  route('GET', '/messages/:id', (c) => {
    const m = need(findMessage(c.params.id))
    assertChannelRead(c.me, m.channelId)
    return messageDTO(m)
  })

  route('GET', '/messages/:id/thread', (c) => {
    const m = need(findMessage(c.params.id))
    assertChannelRead(c.me, m.channelId)
    const replies = db.messages.filter((r) => r.parentId === m.id).sort((a, b) => a.createdAt - b.createdAt)
    return { parent: messageDTO(m), replies: replies.map(messageDTO) }
  })

  route('POST', '/channels/:id/messages', (c) => {
    const ch = assertChannelWrite(c.me, c.params.id)
    const text = String(c.body.text ?? '')
    if (text.length > 40000) throw badRequest('메시지가 너무 깁니다')
    const fileIds: string[] = Array.isArray(c.body.fileIds) ? c.body.fileIds : []
    if (!text.trim() && !fileIds.length) throw badRequest('빈 메시지')
    for (const fid of fileIds) if (!findFile(fid)) throw forbidden('첨부할 수 없는 파일입니다')
    let parentId: string | null = c.body.parentId ?? null
    if (parentId) {
      const p = findMessage(parentId)
      if (!p || p.channelId !== ch.id) throw badRequest('잘못된 스레드')
      if (p.parentId) parentId = p.parentId
    }
    assertCanPost(c.me, ch, parentId)
    // "채널에도 보내기" 는 최상위 글과 같다
    if (parentId && c.body.alsoChannel) assertCanPost(c.me, ch, null)
    return messageDTO(postMessage({ channelId: ch.id, userId: c.me.id, text, parentId, fileIds, alsoChannel: !!c.body.alsoChannel }))
  })

  route('PATCH', '/messages/:id', (c) => {
    const m = findMessage(c.params.id)
    if (!m || m.deleted) throw notFound()
    if (m.userId !== c.me.id) throw forbidden('본인 메시지만 수정할 수 있습니다')
    const text = String(c.body.text ?? '')
    if (!text || text.length > 40000) throw badRequest('빈 메시지')
    return messageDTO(editMessage(m.id, text))
  })

  route('DELETE', '/messages/:id', (c) => {
    const m = need(findMessage(c.params.id))
    if (m.userId !== c.me.id && !isAdmin(c.me)) throw forbidden()
    deleteMessage(m.id)
    return { ok: true }
  })

  route('POST', '/messages/:id/reactions', (c) => {
    const m = need(findMessage(c.params.id))
    assertChannelWrite(c.me, m.channelId)
    const emoji = String(c.body.emoji ?? '')
    if (!emoji || emoji.length > 32) throw badRequest('이모지를 고르세요')
    toggleReaction(m.id, c.me.id, emoji)
    return { ok: true }
  })

  route('POST', '/messages/:id/pin', (c) => {
    const m = need(findMessage(c.params.id))
    assertChannelWrite(c.me, m.channelId)
    m.pinned = !m.pinned
    publish('message.updated', messageDTO(m))
    return { ok: true }
  })

  route('GET', '/channels/:id/pins', (c) => {
    assertChannelRead(c.me, c.params.id)
    return db.messages
      .filter((m) => m.channelId === c.params.id && m.pinned && !m.deleted)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(messageDTO)
  })

  route('GET', '/channels/:id/files', (c) => {
    assertChannelRead(c.me, c.params.id)
    return db.files
      .filter((f) => f.space === 'channel' && f.spaceId === c.params.id && !f.isDir && !f.trashedAt)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 200)
      .map((f) => ({ id: f.id, name: f.name, kind: f.kind, size: f.size, createdAt: f.createdAt, ownerId: f.ownerId, messageId: f.messageId }))
  })

  // 링크 미리보기 지우기 (작성자/관리자)
  route('DELETE', '/messages/:id/unfurls', (c) => {
    const m = need(findMessage(c.params.id))
    if (m.userId !== c.me.id && !isAdmin(c.me)) throw forbidden()
    delete m.meta.unfurls
    publish('message.updated', messageDTO(m))
    return { ok: true }
  })

  // 저장한 메시지
  route('POST', '/messages/:id/save', (c) => {
    const id = c.params.id
    if (db.saved.some((s) => s.messageId === id)) db.saved = db.saved.filter((s) => s.messageId !== id)
    else db.saved.push({ messageId: id, at: now() })
    return { ok: true }
  })
  route('GET', '/saved', () =>
    [...db.saved]
      .sort((a, b) => b.at - a.at)
      .map((s) => findMessage(s.messageId))
      .filter((m): m is DbMessage => !!m && !m.deleted)
      .map(messageDTO),
  )

  // 내 스레드 (참여한 스레드 최신순)
  route('GET', '/threads', (c) =>
    db.messages
      .filter((m) => !m.parentId && m.replyCount > 0 && !m.deleted && (m.userId === c.me.id || m.replyUsers.includes(c.me.id)))
      .sort((a, b) => (b.lastReplyAt ?? 0) - (a.lastReplyAt ?? 0))
      .slice(0, 50)
      .map(messageDTO),
  )

  // ───────── 메시지 전달 ─────────
  route('POST', '/messages/:id/forward', (c) => {
    const src = findMessage(c.params.id)
    if (!src || src.deleted) throw notFound()
    const srcCh = assertChannelRead(c.me, src.channelId)
    const text = String(c.body.text ?? '')
    assertCanPost(c.me, assertChannelWrite(c.me, String(c.body.channelId ?? '')))
    const files = src.fileIds
      .map((fid) => findFile(fid))
      .filter((f) => f && !f.trashedAt)
      .map((f) => ({ id: f!.id, name: f!.name, kind: f!.kind }))
    // 전달한 메시지가 이미 전달된 것이면 원본을 가리킨다
    const forward = src.meta?.forward ?? {
      messageId: src.id,
      channelId: src.channelId,
      channelName: srcCh.kind === 'public' || srcCh.kind === 'private' ? srcCh.name : null,
      channelKind: srcCh.kind,
      userId: src.userId,
      text: src.text,
      createdAt: src.createdAt,
      files,
    }
    return messageDTO(postMessage({ channelId: c.body.channelId, userId: c.me.id, text, meta: { forward } }))
  })

  // ───────── 투표 ─────────
  route('POST', '/polls', (c) => {
    const b = c.body
    const question = String(b.question ?? '').trim()
    const options = (Array.isArray(b.options) ? b.options : []).map((o: unknown) => String(o).trim()).filter(Boolean) as string[]
    if (!question) throw badRequest('질문을 적어 주세요')
    if (options.length < 2 || options.length > 10) throw badRequest('보기는 2~10개여야 합니다')
    const anonymous = !!b.anonymous
    const parentId: string | null = b.parentId ?? null
    assertCanPost(c.me, assertChannelWrite(c.me, String(b.channelId ?? '')), parentId)
    const m = postMessage({
      channelId: b.channelId,
      userId: c.me.id,
      parentId,
      text: `📊 *${question}*`,
      meta: { poll: { question, options, multi: !!b.multi, anonymous, counts: options.map(() => 0), voterCount: 0, voters: anonymous ? undefined : options.map(() => []) } },
    })
    return messageDTO(m)
  })

  route('POST', '/messages/:id/vote', (c) => {
    const m = findMessage(c.params.id)
    if (!m || m.deleted) throw notFound()
    assertChannelWrite(c.me, m.channelId)
    const poll = pollOf(m)
    if (poll.closed) throw badRequest('마감된 투표입니다')
    const option = Number(c.body.option)
    if (!Number.isInteger(option) || option < 0 || option >= poll.options.length) throw badRequest('없는 보기입니다')
    let votes = db.pollVotes[m.id] ?? []
    const had = votes.some((v) => v.userId === c.me.id && v.option === option)
    if (!poll.multi) votes = votes.filter((v) => v.userId !== c.me.id)
    if (had) votes = votes.filter((v) => !(v.userId === c.me.id && v.option === option))
    else votes.push({ userId: c.me.id, option, at: now() })
    db.pollVotes[m.id] = votes
    refreshPoll(m)
    return { mine: myVotes(m.id, c.me.id) }
  })

  route('GET', '/messages/:id/vote', (c) => {
    const m = need(findMessage(c.params.id))
    assertChannelRead(c.me, m.channelId)
    return { mine: myVotes(m.id, c.me.id) }
  })

  route('POST', '/messages/:id/poll/close', (c) => {
    const m = need(findMessage(c.params.id))
    if (m.userId !== c.me.id && !isAdmin(c.me)) throw forbidden('투표를 만든 사람만 마감할 수 있습니다')
    const poll = pollOf(m)
    poll.closed = !poll.closed
    refreshPoll(m)
    return { ok: true }
  })
}
