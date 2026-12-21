/**
 * 아티팩트 (server/src/routes/artifacts.ts 와 같은 경로 · 응답 모양 · 오류 문구)
 * 맡은 경로: /artifacts*
 * 자료: db.ext.artifacts (seed/artifacts.ts 가 처음 값을 넣는다)
 */
import type { User } from '../../lib/types'
import type { Block, Doc } from '../../pages/artifacts/model'
import { assertCanPost } from '../chat'
import { db, findChannel, findUser, need } from '../db'
import { route } from '../router'
import { ApiError } from '../../lib/api'
import { badRequest, forbidden, httpError, newId, notFound, now } from '../util'

export interface DbArtifactComment {
  id: string
  author: string
  block: string | null
  text: string
  created: number
  resolved: number
}
export interface DbArtifact {
  id: string
  owner: string
  title: string
  blocks: Block[]
  version: number
  resolved: boolean
  updated: number
  /** 공유한 채널 (서버의 artifact_channels) */
  channels: string[]
  comments: DbArtifactComment[]
}

const all = (): DbArtifact[] => (db.ext.artifacts ??= [])
const KINDS = ['markdown', 'code', 'image', 'video', 'audio', 'link']

/** 내가 참여 중인 · 보관되지 않은 공개/비공개 채널 중 이 아티팩트가 공유된 곳 */
function sharedChannels(user: User, a: DbArtifact, channel?: string) {
  return a.channels.filter((id) => {
    const ch = findChannel(id)
    return !!ch && !ch.archived && ['public', 'private'].includes(ch.kind) && !!ch.members[user.id] && (!channel || id === channel)
  })
}

/** 채널에 올리지 않은 문서는 만든 사람만 본다 */
const personal = (user: User, a: DbArtifact) => a.owner === user.id && !a.channels.length

/** 글을 쓸 수 있는 채널이 하나라도 있는지 */
function canWrite(user: User, ids: string[]) {
  return ids.some((id) => {
    const ch = findChannel(id)
    if (!ch || ch.archived || !['public', 'private'].includes(ch.kind) || !ch.members[user.id]) return false
    try {
      assertCanPost(user, ch)
      return true
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) return false
      throw e
    }
  })
}

function getArtifact(user: User, id: string): { a: DbArtifact; doc: Doc & { owner: string; updated: number } } {
  const a = all().find((x) => x.id === id)
  const visible = a ? sharedChannels(user, a) : []
  const own = !!a && personal(user, a)
  if (!a || (!visible.length && !own)) throw notFound()
  return {
    a,
    doc: {
      id: a.id,
      owner: a.owner,
      title: a.title,
      blocks: a.blocks,
      version: a.version,
      resolved: a.resolved,
      updated: a.updated,
      channels: visible,
      editable: own || canWrite(user, visible),
      canAssign: a.owner === user.id && visible.length === a.channels.length,
      comments: a.comments.map((c) => ({ ...c, artifact: a.id, authorName: findUser(c.author)?.name ?? null })) as Doc['comments'],
    },
  }
}

/** 제목 · 블록 검사 (서버 zod 스키마와 같은 조건) */
function content(body: any) {
  const title = typeof body?.title === 'string' ? body.title.trim() : ''
  if (!title || title.length > 200) throw badRequest('제목을 1~200자로 입력하세요')
  const blocks: Block[] = Array.isArray(body.blocks) ? body.blocks : []
  if (blocks.length > 1000) throw badRequest('블록은 1000개까지 넣을 수 있습니다')
  for (const b of blocks) {
    if (!b || typeof b.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(b.id) || !KINDS.includes(b.kind) || typeof b.text !== 'string')
      throw badRequest('블록 형식이 올바르지 않습니다')
    if (!['markdown', 'code'].includes(b.kind) && !(typeof b.url === 'string' && /^https?:\/\//.test(b.url))) throw badRequest('미디어 주소가 필요합니다')
  }
  if (new Set(blocks.map((b) => b.id)).size !== blocks.length) throw badRequest('블록 ID가 중복됩니다')
  return { title, blocks: blocks.map((b) => ({ id: b.id, kind: b.kind, text: b.text, ...(b.url ? { url: b.url } : {}) })), resolved: !!body.resolved }
}

function channelList(v: unknown) {
  if (!Array.isArray(v) || v.length > 100 || v.some((id) => typeof id !== 'string' || !id)) throw badRequest('채널 형식이 올바르지 않습니다')
  return [...new Set(v as string[])]
}

function assign(user: User, a: DbArtifact, ids: string[]) {
  for (const id of ids) if (!canWrite(user, [id])) throw forbidden('글을 작성할 수 있는 채널만 할당할 수 있습니다')
  a.channels = ids
}

export function registerArtifacts() {
  route('GET', '/artifacts', (c) => {
    const channel = c.query.channel || undefined
    return all()
      .filter((a) =>
        channel === 'none' ? personal(c.me, a) : sharedChannels(c.me, a, channel).length || (!channel && personal(c.me, a)),
      )
      .sort((x, y) => y.updated - x.updated || x.id.localeCompare(y.id))
      .map((a) => ({ id: a.id, title: a.title, version: a.version, resolved: a.resolved, updated: a.updated, personal: personal(c.me, a) ? 1 : 0 }))
  })
  route('GET', '/artifacts/:id', (c) => getArtifact(c.me, c.params.id).doc)
  route('POST', '/artifacts', (c) => {
    const b = content(c.body)
    const a: DbArtifact = { id: newId('art_'), owner: c.me.id, ...b, version: 1, updated: now(), channels: [], comments: [] }
    assign(c.me, a, channelList(c.body.channels))
    all().push(a)
    return getArtifact(c.me, a.id).doc
  })
  route('PUT', '/artifacts/:id', (c) => {
    const b = content(c.body)
    const channels = c.body.channels === undefined ? undefined : channelList(c.body.channels)
    const { a, doc } = getArtifact(c.me, c.params.id)
    if (!doc.editable || (channels && !doc.canAssign)) throw forbidden()
    if (c.body.version !== a.version) throw httpError(409, '다른 사람이 수정했습니다. 최신 버전을 열어 변경 내용을 확인하세요.')
    if (channels) assign(c.me, a, channels)
    Object.assign(a, b, { version: a.version + 1, updated: now() })
    return getArtifact(c.me, a.id).doc
  })
  route('POST', '/artifacts/:id/comments', (c) => {
    const { a } = getArtifact(c.me, c.params.id)
    const text = typeof c.body.text === 'string' ? c.body.text.trim() : ''
    if (!text || text.length > 10000) throw badRequest('댓글을 입력하세요')
    const block = c.body.block ?? null
    if (block !== null && !a.blocks.some((b) => b.id === block)) throw notFound('블록이 삭제되었습니다')
    a.comments.push({ id: newId('ac_'), author: c.me.id, block, text, created: now(), resolved: 0 })
    return getArtifact(c.me, a.id).doc
  })
  route('PATCH', '/artifacts/:id/comments/:comment', (c) => {
    const { a, doc } = getArtifact(c.me, c.params.id)
    const row = need(a.comments.find((x) => x.id === c.params.comment))
    if (!doc.editable && row.author !== c.me.id) throw forbidden()
    row.resolved = c.body.resolved ? 1 : 0
    return getArtifact(c.me, a.id).doc
  })
}
