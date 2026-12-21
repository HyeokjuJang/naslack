/**
 * 검색 (server/src/routes/search.ts 와 services/search.ts 의 응답 모양 · 검색 조건)
 * 서버는 임베딩으로 찾지만 데모는 기기 안의 예시 데이터에서 단어가 얼마나 맞는지로 순위를 매긴다.
 * 메시지 · 파일(이름, 설명, 문서 내용, 받아쓰기) · 회의 · 작업 · 일정을 함께 찾고, in: from: has: before: after: on: 조건도 서버와 같이 푼다.
 */
import type { FileItem, SearchResult } from '../../lib/types'
import { plainText } from '../chat'
import { db, findChannel, findFile, findUser } from '../db'
import { tr } from '../../lib/i18n'
import { route } from '../router'
import { DAY, badRequest } from '../util'
import { canRead } from './drive'

interface Opts {
  q: string
  types?: string[]
  modality?: string
  fileKind?: string
  channelId?: string
  authorId?: string
  from?: number
  to?: number
  limit?: number
}

/** 색인 한 조각: 서버의 chunks + index_items 한 줄에 해당한다 */
interface Chunk {
  type: SearchResult['type']
  id: string
  title: string
  scopeType: string
  scopeId: string | null
  authorId: string | null
  createdAt: number
  modality: 'text' | 'image' | 'audio'
  content: string
  startMs: number | null
  endMs: number | null
  meta: Record<string, any>
}

// ───────── 검색 조건 (서버의 parseModifiers) ─────────
function parseModifiers(raw: string, meId: string) {
  const out: Partial<Opts> & { unknown?: string } = {}
  const rest: string[] = []
  const day = (v: string) => {
    const t = Date.parse(`${v}T00:00:00+09:00`)
    return Number.isNaN(t) ? undefined : t
  }
  for (const tok of raw.split(/\s+/).filter(Boolean)) {
    const m = /^(in|from|before|after|on|during|has):(.+)$/i.exec(tok)
    if (!m) {
      rest.push(tok)
      continue
    }
    const key = m[1].toLowerCase()
    const val = m[2]
    if (key === 'in') {
      if (val.startsWith('@')) {
        // in:@이름 → 나와 그 사람의 DM
        const h = val.slice(1).toLowerCase()
        const other = db.users.find((u) => u.handle.toLowerCase() === h || u.name.toLowerCase() === h)
        const dm = other && db.channels.find((c) => c.kind === 'dm' && c.members[meId] && c.members[other.id] && Object.keys(c.members).length === 2)
        if (dm) out.channelId = dm.id
        else out.unknown = tr('@{h} 님과의 DM', { h })
      } else {
        const name = val.replace(/^#/, '').toLowerCase()
        const ch = db.channels.find((c) => (c.kind === 'public' || c.kind === 'private') && c.name?.toLowerCase() === name)
        if (ch) out.channelId = ch.id
        else out.unknown = tr('채널 #{name}', { name })
      }
    } else if (key === 'from') {
      const h = val.replace(/^@/, '').toLowerCase()
      const u = db.users.find((x) => x.handle.toLowerCase() === h || x.name.toLowerCase() === h || x.email?.toLowerCase() === h)
      if (u) out.authorId = u.id
      else out.unknown = tr('사람 @{h}', { h })
    } else if (key === 'before') {
      const t = day(val)
      if (t) out.to = t
    } else if (key === 'after') {
      const t = day(val)
      if (t) out.from = t + DAY
    } else if (key === 'on' || key === 'during') {
      const t = day(val)
      if (t) {
        out.from = t
        out.to = t + DAY
      }
    } else if (key === 'has') {
      const v = val.toLowerCase()
      if (v === 'file') out.types = ['file']
      else if (['image', 'video', 'audio', 'pdf', 'doc'].includes(v)) {
        out.types = ['file']
        out.fileKind = v
      } else rest.push(tok)
    }
  }
  return { text: rest.join(' '), filters: out }
}

// ───────── 색인 만들기 (검색할 때마다 지금 데이터에서 만든다) ─────────
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

function buildIndex(meId: string): Chunk[] {
  const me = findUser(meId)!
  const out: Chunk[] = []

  // 메시지: 내가 볼 수 있는 채널의 글
  const readable = new Set(db.channels.filter((c) => c.kind === 'public' || c.members[meId]).map((c) => c.id))
  for (const m of db.messages) {
    if (m.deleted || !readable.has(m.channelId) || m.kind === 'system') continue
    const text = plainText(m.text ?? '').trim()
    if (!text) continue
    const ch = findChannel(m.channelId)
    const where = ch?.kind === 'dm' || ch?.kind === 'group' ? 'DM' : `#${ch?.name ?? ''}`
    out.push({
      type: 'message',
      id: m.id,
      title: `${where} · ${findUser(m.userId)?.name ?? ''}`,
      scopeType: 'channel',
      scopeId: m.channelId,
      authorId: m.userId,
      createdAt: m.createdAt,
      modality: 'text',
      content: text,
      startMs: null,
      endMs: null,
      meta: {},
    })
  }

  // 파일: 이름, 설명(그림이 무엇인지) · 문서 내용, 받아쓰기
  const fileText: Record<string, string> = db.ext.fileText ?? {}
  for (const f of db.files) {
    if (f.isDir || f.trashedAt || !canRead(me, f)) continue
    const base = {
      type: 'file' as const,
      id: f.id,
      title: f.name,
      scopeType: f.space === 'channel' ? 'channel' : f.space,
      scopeId: f.spaceId,
      authorId: f.ownerId,
      createdAt: f.createdAt,
    }
    out.push({ ...base, modality: 'text', content: f.name, startMs: null, endMs: null, meta: { header: true } })
    const about = fileText[f.id]
    if (about) {
      if (f.kind === 'image') out.push({ ...base, modality: 'image', content: about, startMs: null, endMs: null, meta: {} })
      // 쪽 표시([p.2])가 있는 문서는 쪽마다 한 조각으로 나눠, 맞은 쪽 번호가 결과에 보이게 한다
      else for (const part of about.split(/\n(?=\[p\.\d+\])/)) out.push({ ...base, modality: 'text', content: part, startMs: null, endMs: null, meta: {} })
    }
    const segs: any[] = Array.isArray(db.transcripts[f.id]) ? (db.transcripts[f.id] as any) : []
    for (const s of segs) {
      if (!s?.text || String(s.text).startsWith('(')) continue
      out.push({ ...base, modality: 'text', content: String(s.text), startMs: Math.round((num(s.start) ?? 0) * 1000), endMs: Math.round((num(s.end) ?? 0) * 1000), meta: { transcript: true } })
    }
  }

  // 회의: 제목, 회의록, 받아쓰기
  for (const m of db.meetings as any[]) {
    if (!m?.id || !m.title) continue
    const base = {
      type: 'meeting' as const,
      id: String(m.id),
      title: String(m.title),
      scopeType: 'meeting',
      scopeId: String(m.id),
      authorId: m.hostId ?? null,
      createdAt: num(m.startedAt) ?? num(m.scheduledAt) ?? num(m.createdAt) ?? Date.now(),
    }
    out.push({ ...base, modality: 'text', content: tr('회의: {title}', { title: m.title }), startMs: null, endMs: null, meta: { header: true } })
    if (typeof m.minutes === 'string' && m.minutes.trim()) out.push({ ...base, modality: 'text', content: m.minutes, startMs: null, endMs: null, meta: { minutes: true } })
    for (const s of Array.isArray(m.transcript) ? m.transcript : []) {
      if (!s?.text) continue
      out.push({
        ...base,
        modality: 'text',
        content: `${s.name ? `${s.name}: ` : ''}${s.text}`,
        startMs: Math.round((num(s.start) ?? 0) * 1000),
        endMs: Math.round((num(s.end) ?? 0) * 1000),
        meta: { transcript: true },
      })
    }
  }

  // 작업
  for (const t of db.tasks as any[]) {
    if (!t?.id || !t.title) continue
    const p = (db.projects as any[]).find((x) => x.id === t.projectId)
    if (p?.private && Array.isArray(p.memberIds) && !p.memberIds.includes(meId)) continue
    const key = t.key ?? `${p?.key ?? ''}-${t.number ?? ''}`
    out.push({
      type: 'task',
      id: String(t.id),
      title: `${key} ${t.title}`,
      scopeType: 'project',
      scopeId: t.projectId ?? null,
      authorId: t.reporterId ?? t.assigneeId ?? null,
      createdAt: num(t.createdAt) ?? Date.now(),
      modality: 'text',
      content: `[${key}] ${t.title}\n${t.description ?? ''}`.trim(),
      startMs: null,
      endMs: null,
      meta: {},
    })
  }

  // 일정
  for (const e of db.events as any[]) {
    if (!e?.id || !e.title) continue
    const startAt = num(e.startAt) ?? num(e.start_at)
    if (startAt === null) continue
    // 다른 사람 개인 캘린더의 일정은 공개된 것만 (내가 참석자면 보인다). 회사 공용 캘린더는 모두 보인다
    const cal = db.calendars.find((x) => x.id === e.calendarId)
    const mine = cal?.ownerId === db.meId || e.ownerId === db.meId || (Array.isArray(e.attendees) && e.attendees.some((a: any) => a.userId === db.meId))
    if (cal?.ownerId && !mine && (e.visibility ?? cal.visibility) !== 'public') continue
    out.push({
      type: 'event',
      id: String(e.id),
      title: String(e.title),
      scopeType: 'calendar',
      scopeId: e.calendarId ?? null,
      authorId: e.createdBy ?? e.ownerId ?? e.organizerId ?? null,
      createdAt: startAt,
      modality: 'text',
      content: `${tr('일정: {title}', { title: e.title })}${e.location ? `\n${tr('장소: {place}', { place: e.location })}` : ''}\n${e.description ?? ''}`.trim(),
      startMs: null,
      endMs: null,
      meta: {},
    })
  }
  return out
}

// ───────── 순위 ─────────
/** 뜻이 가까운 말 (의미 검색을 흉내 낸다) */
const NEAR: string[][] = [
  ['사진', '이미지', '그림', '컷', '촬영'],
  ['영상', '동영상', '비디오', '녹화'],
  ['음성', '녹음', '오디오'],
  ['회의', '미팅', '리뷰'],
  ['시안', '초안', '디자인'],
  ['휴가', '연차', '반차'],
  ['점심', '식사', '메뉴'],
  ['문서', '자료', '파일'],
  // 영어 데모 (휴대폰 앱의 영어 화면)
  ['photo', 'image', 'picture', 'pic', 'shot', 'shoot'],
  ['video', 'recording', 'clip', 'movie'],
  ['audio', 'voice', 'recording', 'memo'],
  ['meeting', 'review', 'sync', 'call'],
  ['draft', 'mockup', 'design'],
  ['leave', 'vacation', 'time off', 'holiday', 'pto'],
  ['lunch', 'food', 'menu', 'meal'],
  ['document', 'doc', 'file', 'pdf'],
]
const PARTICLES = /(입니다|습니다|에서|으로|에게|까지|부터|이랑|하고|은|는|이|가|을|를|에|의|로|와|과|도|만)$/

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[\s,.!?~"'()[\]{}<>:;/\\|·…]+/)
    .filter(Boolean)

/** 검색어 한 단어가 내용에 얼마나 맞는지: 그대로 1, 조사를 뗀 것 0.9, 뜻이 가까운 말 0.6 */
function wordHit(w: string, lower: string) {
  if (lower.includes(w)) return 1
  // 조사를 뗀다. 영어는 복수형 -s 를 뗀다 (photos → photo)
  const stem = /^[a-z]{4,}s$/.test(w) ? w.slice(0, -1) : w.length >= 3 ? w.replace(PARTICLES, '') : w
  if (stem.length >= 2 && stem !== w && lower.includes(stem)) return 0.9
  for (const group of NEAR) {
    if (group.some((g) => stem.includes(g)) && group.some((g) => lower.includes(g))) return 0.6
  }
  return 0
}

function coverage(qWords: string[], content: string) {
  if (!qWords.length) return 0
  const lower = content.toLowerCase()
  return qWords.reduce((s, w) => s + wordHit(w, lower), 0) / qWords.length
}

/** 결과에 보여 줄 부분 (서버의 snippet): 맞은 곳을 가운데로 400자, 쪽 번호도 찾는다 */
function snippet(content: string, qWords: string[]) {
  const lower = content.toLowerCase()
  let at = -1
  for (const w of qWords.filter((x) => x.length >= 2)) {
    const stem = /^[a-z]{4,}s$/.test(w) ? w.slice(0, -1) : w.replace(PARTICLES, '')
    const i = lower.indexOf(w) >= 0 ? lower.indexOf(w) : stem.length >= 2 ? lower.indexOf(stem) : -1
    if (i >= 0 && (at < 0 || i < at)) at = i
  }
  let start = 0
  if (at > 150) {
    start = at - 120
    const nl = content.lastIndexOf('\n', at)
    if (nl >= start - 60 && nl < at) start = nl + 1
  }
  const before = content.slice(0, Math.max(0, at >= 0 ? at : start) + 1)
  let page: number | undefined
  for (const m of before.matchAll(/\[p\.(\d+)\]/g)) page = Number(m[1])
  const text = ((start > 0 ? '…' : '') + content.slice(start, start + 400)).replace(/\[p\.\d+\]\s*/g, '')
  return { text, page }
}

const displayPath = (p: string) => {
  const [top, second, ...rest] = p.split('/')
  if (top === 'channels' && second) {
    const c = findChannel(second)
    return [c?.name ? `#${c.name}` : 'DM', ...rest].join('/')
  }
  if (top === 'users' && second) return [tr('{name} 드라이브', { name: db.users.find((x) => x.handle === second)?.name ?? second }), ...rest].join('/')
  if (top === 'shared') return [tr('팀 드라이브'), second, ...rest].filter(Boolean).join('/')
  if (top === 'meetings') return [tr('회의 기록'), ...rest].join('/')
  return p
}

function hydrate(c: Chunk, score: number, similarity: number | undefined, qWords: string[]): SearchResult | null {
  const snip = snippet(c.content, qWords)
  const base: SearchResult = {
    type: c.type,
    id: c.id,
    title: c.title,
    score,
    similarity,
    createdAt: c.createdAt,
    authorId: c.authorId,
    match: { modality: c.modality, text: snip.text, startMs: c.startMs, endMs: c.endMs, meta: { ...c.meta, page: snip.page } },
  }
  switch (c.type) {
    case 'message': {
      const m = db.messages.find((x) => x.id === c.id)
      const ch = m && findChannel(m.channelId)
      if (!m || !ch) return null
      return { ...base, message: { text: m.text, channelId: m.channelId, parentId: m.parentId, channelName: ch.name, channelKind: ch.kind, userId: m.userId } }
    }
    case 'file': {
      const f = findFile(c.id)
      if (!f) return null
      return { ...base, file: { name: f.name, kind: f.kind, path: displayPath(f.path), size: f.size, media: f.media, space: f.space, spaceId: f.spaceId, messageId: f.messageId } }
    }
    case 'meeting': {
      const m = (db.meetings as any[]).find((x) => x.id === c.id)
      if (!m) return null
      return { ...base, meeting: { title: m.title, startedAt: m.startedAt ?? null, endedAt: m.endedAt ?? null, recordMode: m.recordMode ?? 'none', status: m.status ?? 'ended' } }
    }
    case 'task': {
      const t = (db.tasks as any[]).find((x) => x.id === c.id)
      if (!t) return null
      const p = (db.projects as any[]).find((x) => x.id === t.projectId)
      return { ...base, task: { title: t.title, status: t.status, key: t.key ?? `${p?.key ?? ''}-${t.number ?? ''}`, projectId: t.projectId } }
    }
    case 'event': {
      const e = (db.events as any[]).find((x) => x.id === c.id)
      if (!e) return null
      const startAt = num(e.startAt) ?? num(e.start_at) ?? c.createdAt
      return { ...base, event: { title: e.title, startAt, endAt: num(e.endAt) ?? num(e.end_at) ?? startAt, allDay: !!(e.allDay ?? e.all_day) } }
    }
  }
  return base
}

/** 조건에 맞는 조각만 남긴다 (서버의 SQL 조건과 같다) */
function applyFilters(chunks: Chunk[], o: Opts) {
  return chunks.filter((r) => {
    if (o.types?.length && !o.types.includes(r.type)) return false
    if (o.modality && r.modality !== o.modality) return false
    if (o.channelId && !(r.scopeType === 'channel' && r.scopeId === o.channelId)) return false
    if (o.authorId && r.authorId !== o.authorId) return false
    if (o.from && r.createdAt < o.from) return false
    if (o.to && r.createdAt > o.to) return false
    if (o.fileKind && r.type === 'file' && findFile(r.id)?.kind !== o.fileKind) return false
    return true
  })
}

/** 서버의 search(): 조건을 풀고, 검색어가 없으면 최근 것부터, 있으면 관련도 순 */
function search(meId: string, input: Opts): { results: SearchResult[]; vectorUsed: boolean; notice?: string } {
  const { text, filters } = parseModifiers(input.q ?? '', meId)
  const opts: Opts = { ...input, ...filters, types: filters.types ?? input.types, fileKind: filters.fileKind ?? input.fileKind }
  if (filters.unknown) return { results: [], vectorUsed: false, notice: tr('{what}을(를) 찾을 수 없습니다', { what: filters.unknown }) }
  const limit = Math.min(opts.limit ?? 30, 100)
  const chunks = applyFilters(buildIndex(meId), opts)

  if (!text.trim()) {
    // 조건만 있을 때: 항목마다 한 줄씩, 최근 것부터
    if (!opts.types?.length && !opts.channelId && !opts.authorId && !opts.from && !opts.to) return { results: [], vectorUsed: false }
    const seen = new Set<string>()
    const rows = chunks.filter((r) => (seen.has(`${r.type}:${r.id}`) ? false : (seen.add(`${r.type}:${r.id}`), true)))
    const results = rows
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      .map((r) => hydrate(r, 0, undefined, []))
      .filter((r): r is SearchResult => !!r)
    return { results, vectorUsed: false }
  }

  const qWords = words(text)
  const best = new Map<string, { c: Chunk; score: number; cov: number }>()
  for (const c of chunks) {
    const cov = coverage(qWords, c.content)
    if (cov <= 0) continue
    // 같은 정도로 맞으면 본문보다 이름 · 제목이 맞은 것을, 그다음 최근 것을 앞에 둔다
    const recency = Math.max(0, 1 - (Date.now() - c.createdAt) / (60 * DAY)) * 0.05
    // 짧은 글에서 맞은 것이 긴 글의 한 구석에서 맞은 것보다 더 관련 있다
    const density = Math.min(1, (text.length * 4) / Math.max(text.length, c.content.length)) * 0.08
    const score = cov + (c.meta.header ? 0.03 : 0) + recency + density
    const key = `${c.type}:${c.id}`
    const cur = best.get(key)
    if (!cur || score > cur.score) best.set(key, { c, score, cov })
  }
  const items = [...best.values()]
  if (!items.length) return { results: [], vectorUsed: true }
  const top = Math.max(...items.map((x) => x.cov))
  const results = items
    .filter((x) => x.cov >= 0.999 || x.cov >= Math.max(0.5, top - 0.34))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => hydrate(x.c, x.score, Math.min(0.97, 0.36 + x.cov * 0.4 + (x.score - x.cov) * 1.3), qWords))
    .filter((r): r is SearchResult => !!r)
  return { results, vectorUsed: true }
}

const list = (s: string | undefined) => (s ? s.split(',').filter(Boolean) : undefined)
const optNum = (s: string | undefined) => (s === undefined || s === '' || Number.isNaN(Number(s)) ? undefined : Number(s))

export function registerSearch() {
  route('GET', '/search', (c) => {
    const q = c.query.q ?? ''
    if (!q.trim()) return { results: [], vectorUsed: false }
    const t0 = performance.now()
    const r = search(c.me.id, {
      q,
      types: list(c.query.types),
      modality: ['text', 'image', 'audio'].includes(c.query.modality) ? c.query.modality : undefined,
      fileKind: c.query.fileKind || undefined,
      channelId: c.query.channelId || undefined,
      authorId: c.query.authorId || undefined,
      from: optNum(c.query.from),
      to: optNum(c.query.to),
      limit: optNum(c.query.limit),
    })
    return { ...r, tookMs: Math.round(performance.now() - t0) + 18 }
  })

  // 이미지로 검색: 올린 그림은 기기 밖으로 나가지 않는다. 데모는 볼 수 있는 사진 · 영상을 비슷한 순서처럼 돌려준다
  route('POST', '/search/image', (c) => {
    const fd = c.body instanceof FormData ? c.body : null
    const image = fd?.get('image')
    if (!(image instanceof Blob)) throw badRequest('이미지가 필요합니다')
    const text = String(fd?.get('q') ?? '').trim()
    const qWords = words(parseModifiers(text, c.me.id).text)
    const fileText: Record<string, string> = db.ext.fileText ?? {}
    const seenSrc = new Set<string>()
    const rows: { f: FileItem; sim: number }[] = []
    // 올린 그림의 크기로 순서를 정해 그림마다 결과가 조금씩 달라 보이게 한다
    let seed = image.size || 1
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff)
    for (const f of db.files) {
      if (f.isDir || f.trashedAt || (f.kind !== 'image' && f.kind !== 'video') || !canRead(c.me, f)) continue
      // 같은 그림이 여러 곳(드라이브 · 채널)에 있으면 하나만
      const src = db.fileSrc[f.id] ?? f.id
      if (seenSrc.has(src)) continue
      seenSrc.add(src)
      const boost = qWords.length ? coverage(qWords, `${f.name}\n${fileText[f.id] ?? ''}`) * 0.2 : 0
      rows.push({ f, sim: 0.5 + rand() * 0.3 + boost })
    }
    const results: SearchResult[] = rows
      .sort((a, b) => b.sim - a.sim)
      .slice(0, 40)
      .map(({ f, sim }) => ({
        type: 'file',
        id: f.id,
        title: f.name,
        score: sim,
        similarity: Math.min(0.97, sim),
        createdAt: f.createdAt,
        authorId: f.ownerId,
        match: {
          modality: 'image',
          text: fileText[f.id] ?? '',
          startMs: f.kind === 'video' ? 2000 : null,
          endMs: f.kind === 'video' ? 4000 : null,
          meta: f.kind === 'video' ? { frame: true } : {},
        },
        file: { name: f.name, kind: f.kind, path: displayPath(f.path), size: f.size, media: f.media, space: f.space, spaceId: f.spaceId, messageId: f.messageId },
      }))
    return { results, vectorUsed: true, tookMs: 140 + Math.round(rand() * 120) }
  })

  // AI 답변: 데모에는 LLM 이 없다. 검색 결과 위쪽을 간추린 글을 '데모' 라고 밝혀서 돌려준다
  route('POST', '/search/answer', (c) => {
    const q = String(c.body?.q ?? '').trim()
    if (!q) throw badRequest('질문을 적어 주세요')
    const sources = search(c.me.id, { q, limit: 10 }).results.slice(0, 5)
    if (!sources.length) return { answer: tr('[데모] 예시 데이터에서 관련 자료를 찾지 못했습니다. 다른 표현으로 물어봐 주세요.'), sources: [] }
    const line = (s: SearchResult, i: number) => {
      const body = (s.type === 'message' ? plainText(s.message?.text ?? '') : s.match.text || s.title).replace(/\s+/g, ' ').trim()
      const who = s.type === 'message' ? `${findUser(s.message?.userId)?.name ?? ''}: ` : s.type === 'file' ? `${s.file?.name ?? s.title} — ` : `${s.title} — `
      return `• ${who}${body.length > 110 ? `${body.slice(0, 110)}…` : body} [${i + 1}]`
    }
    const answer = `${tr('[데모] 실제 서버에서는 연결해 둔 AI 가 아래 자료를 읽고 답을 씁니다. 데모에서는 “{q}” 와(과) 관련도가 높은 자료 {n}건을 간추려 보여 드립니다.', { q, n: sources.length })}\n\n${sources.map(line).join('\n')}`
    return { answer, sources }
  })
}
