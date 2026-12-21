import { q, parseJSON, vecDims } from '../db'
import { AuthUser, isAdmin } from '../lib/auth'
import { capabilities, embedImageQuery, embedQueries, embedQuery } from './embedding'
import { canRead, getFile } from './storage'
import { chat } from './llm'
import { llmEnabled, settings } from './settings'

export interface SearchOptions {
  q: string
  types?: string[] // message|file|meeting|task|event
  modality?: string // text|image|audio
  fileKind?: string // image|video|audio|pdf|doc|text
  channelId?: string
  authorId?: string
  from?: number
  to?: number
  limit?: number
  imageB64?: string
  /** in:@이름 (내부용) */
  dmWith?: string
}

type Modality = 'text' | 'image' | 'audio'
const MODALITIES: Modality[] = ['text', 'image', 'audio']

/** 사용자가 볼 수 있는 범위(scope) 계산 */
function scopes(user: AuthUser) {
  const channels = q
    .all<{ id: string }>(
      `SELECT id FROM channels WHERE (kind='public' AND ?<>'guest')
         OR id IN (SELECT channel_id FROM channel_members WHERE user_id=?)`,
      [user.role, user.id],
    )
    .map((r) => r.id)
  const chSet = new Set(channels)
  const meetingSet = new Set(
    q
      .all<{ id: string; channel_id: string | null; host_id: string; p: number }>(
        `SELECT m.id, m.channel_id, m.host_id,
                EXISTS(SELECT 1 FROM meeting_participants mp WHERE mp.meeting_id=m.id AND mp.user_id=?) AS p
           FROM meetings m`,
        [user.id],
      )
      .filter((m) => m.host_id === user.id || m.p || (m.channel_id ? chSet.has(m.channel_id) : false))
      .map((m) => m.id),
  )
  const projects = new Set(
    q
      .all<{ id: string }>(
        `SELECT id FROM projects WHERE (private=0 AND ?<>'guest') OR id IN (SELECT project_id FROM project_members WHERE user_id=?)`,
        [user.role, user.id],
      )
      .map((r) => r.id),
  )
  return { channels: chSet, meetings: meetingSet, projects }
}

function allowed(user: AuthUser, sc: ReturnType<typeof scopes>, item: { scope_type: string; scope_id: string | null; source_type: string; source_id: string }) {
  switch (item.scope_type) {
    case 'all':
      return user.role !== 'guest'
    case 'channel':
      return sc.channels.has(item.scope_id!)
    case 'meeting':
      return sc.meetings.has(item.scope_id!)
    case 'project':
      return sc.projects.has(item.scope_id!)
    case 'admin':
      return isAdmin(user)
    case 'user':
      if (item.scope_id === user.id) return true
      if (item.source_type === 'file') {
        const f = getFile(item.source_id)
        return !!f && canRead(user, f)
      }
      return false
  }
  return false
}

// 영어 기능어는 거의 모든 영문에 들어 있어서 키워드로 쓰면 아무 글이나 걸린다 (의미 검색이 대신 처리)
const STOPWORDS = new Set(
  'the and for are was were who whom what when where why how this that these those with from have has had you your our ours not but all any can did does its his her him she they them then than into about there their which will would could should been being also just only some such very more most other each over under out off own same too yes'.split(
    ' ',
  ),
)
const isStopword = (t: string) => STOPWORDS.has(t.toLowerCase())
// 한국어 질문에 흔히 붙는 말: 키워드 일치율을 따질 때는 빼고 본다 ('공기청정기 이름' → '공기청정기')
const KO_QUESTION = /^(언제|어디|누구|누가|뭐|무엇|무슨|어떻게|어떤|얼마|몇)/
const KO_FILLER = new Set(['이름', '방법', '관련', '자료', '내용', '거', '것', '좀', '있어', '있나', '있나요', '알려줘', '찾아줘', '해줘', '뭐야', '정보',
  // 찾는 종류를 밝히는 말: '강아지 사진'에서 '사진'만 맞은 글('사진 공유')이 키워드 가산점을 받지 않게
  '사진', '이미지', '그림', '파일', '문서', '녹음', '음성', '영상', '동영상'])
const isQueryFiller = (t: string) => KO_QUESTION.test(t) || KO_FILLER.has(t)
const splitWords = (text: string) =>
  text
    .split(/[\s,.;:!?()[\]{}"'`]+/)
    .map((t) => t.trim())
    .filter(Boolean)

function ftsQuery(text: string) {
  const tokens = splitWords(text).filter((t) => [...t].length >= 3 && !isStopword(t))
  if (!tokens.length) return null
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
}

const WORD_CHAR = /[\p{L}\p{N}]/u
/**
 * 질의 단어가 본문에 얼마나 들어 있는지 (0~1).
 * 단어 첫머리에서 맞으면 1, 단어 중간에서 맞으면 0.5 ('집에서' 가 '한우집에서' 안에 든 경우).
 */
function coverageWords(query: string) {
  const all = splitWords(query).filter((t) => !isStopword(t))
  const core = all.filter((t) => !isQueryFiller(t))
  return core.length ? core : all
}

/** 키워드가 다 맞았다는 것만으로 보여 줄 만큼 구체적인 질의인가: '새'·'꽃' 처럼 한 글자뿐이면 아니다 */
export function specificEnough(query: string) {
  return coverageWords(query).join('').length >= 2
}

export function keywordCoverage(query: string, content: string) {
  const words = coverageWords(query)
  if (!words.length || !content) return 0
  const body = content.toLowerCase()
  let got = 0
  for (const w of words) {
    const t = w.toLowerCase()
    let best = 0
    for (let at = body.indexOf(t); at >= 0; at = body.indexOf(t, at + 1)) {
      if (at === 0 || !WORD_CHAR.test(body[at - 1])) {
        best = 1
        break
      }
      best = 0.5
    }
    got += best
  }
  return got / words.length
}

/**
 * 슬랙식 검색 조건: in:#채널 from:@사람 before:2026-01-31 after:2026-01-01 on:2026-01-15 has:file|image|video|audio
 * 조건은 질의에서 빼고 필터로 바꾼다. 모르는 채널·사람이면 결과가 없도록 표시해 둔다.
 */
export function parseModifiers(raw: string) {
  const out: Partial<SearchOptions> & { unknown?: string } = {}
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
      const name = val.replace(/^#/, '').toLowerCase()
      if (val.startsWith('@')) {
        // DM: in:@이름 → 나와 그 사람의 DM 은 아래 search() 에서 사용자 기준으로 찾는다
        out.dmWith = val.slice(1).toLowerCase()
      } else {
        const ch = q.get<{ id: string }>("SELECT id FROM channels WHERE lower(name)=? AND kind IN ('public','private')", [name])
        if (ch) out.channelId = ch.id
        else out.unknown = `채널 #${name}`
      }
    } else if (key === 'from') {
      const h = val.replace(/^@/, '').toLowerCase()
      const u = q.get<{ id: string }>('SELECT id FROM users WHERE lower(handle)=? OR lower(name)=? OR lower(email)=?', [h, h, h])
      if (u) out.authorId = u.id
      else out.unknown = `사람 @${h}`
    } else if (key === 'before') {
      const t = day(val)
      if (t) out.to = t
    } else if (key === 'after') {
      const t = day(val)
      if (t) out.from = t + 86400_000
    } else if (key === 'on' || key === 'during') {
      const t = day(val)
      if (t) {
        out.from = t
        out.to = t + 86400_000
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

// 모달리티마다 '이 질의와 보통 얼마나 비슷한가' 를 재기 위한 무작위 표본 (몇 분마다 새로 뽑는다)
const SAMPLE = 256
const SAMPLE_TTL = 10 * 60_000
const samples = new Map<Modality, { at: number; ids: number[] }>()
function sampleIds(m: Modality) {
  const cur = samples.get(m)
  if (cur && Date.now() - cur.at < SAMPLE_TTL) return cur.ids
  const ids = q.all<{ id: number }>('SELECT id FROM chunks WHERE modality=? AND embedded=1 ORDER BY random() LIMIT ?', [m, SAMPLE]).map((r) => r.id)
  samples.set(m, { at: Date.now(), ids })
  return ids
}

/** 주어진 청크들과 질의 벡터의 코사인 유사도 */
function vecSims(qv: Float32Array, ids: number[]) {
  const out = new Map<number, { s: number; m: Modality }>()
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500)
    if (!part.length) continue
    const rows = q.all<{ rowid: number; modality: Modality; d: number }>(
      `SELECT rowid, modality, vec_distance_cosine(embedding, ?) AS d FROM chunks_vec WHERE rowid IN (${part.map(() => '?').join(',')})`,
      [qv, ...part],
    )
    for (const r of rows) out.set(r.rowid, { s: 1 - r.d, m: r.modality })
  }
  return out
}

const median = (xs: number[]) => {
  const a = [...xs].sort((x, y) => x - y)
  return a.length ? (a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : 0
}

/**
 * 모달리티별 기준선: 이 질의와 그 모달리티의 '보통' 청크가 얼마나 비슷한지 (표본 중앙값).
 * 음성·사진 임베딩은 아무 글과도 비슷하게 나오는 경향이 있어서, 절대 유사도 대신 기준선보다 얼마나 튀는지로 판단한다.
 * 표본이 너무 적은 모달리티는 글 기준선에서 예전 보정값을 뺀 값을 쓴다.
 */
// 표본이 수십 개뿐이면 같은 사진 여러 장(채널과 내 드라이브에 같은 사진 등)이 중앙값을 끌어올려
// 정작 그 사진들이 기준선을 못 넘는다 (사진 12개 중 6개가 권총 사진일 때 '총'으로 하나도 안 나왔다).
// 그때까지는 조각별 기준선(chunkBaselines)을 쓴다.
const MIN_SAMPLE = 64
function baselines(qv: Float32Array, offsets: Record<Modality, number>) {
  const base: Partial<Record<Modality, number>> = {}
  const all: number[] = []
  const few = new Set<Modality>() // 표본이 적어 질의 쪽 기준선을 믿을 수 없는 모달리티
  for (const m of MODALITIES) {
    const sims = [...vecSims(qv, sampleIds(m)).values()].map((x) => x.s)
    all.push(...sims)
    if (sims.length >= MIN_SAMPLE) base[m] = median(sims)
    else few.add(m)
  }
  const text = base.text ?? median(all)
  for (const m of MODALITIES) if (base[m] === undefined) base[m] = text - (offsets[m] ?? 0)
  return { base: base as Record<Modality, number>, few }
}

/**
 * 색인이 아직 작을 때(설치 직후)의 기준선: '이 질의가 보통 얼마나 비슷한가' 대신
 * '이 조각이 상관없는 검색어들과 보통 얼마나 비슷한가' 를 잰다.
 * 조각이 몇 개 없으면 질의 쪽 중앙값에 정답 조각 자체가 섞여 기준선이 너무 높아지고,
 * 사진은 글 기준선에서 어림하는데 글→사진 유사도는 검색어마다 크게 달라 '자동차' 로 자동차 사진을 못 찾았다.
 */
const REF_QUERIES = [
  '회의 일정', '견적서', '점심 메뉴', '서버 점검', '휴가 신청', 'contract draft', '프로젝트 일정표', '고객 미팅',
  '회계 마감', '신입 사원', '프린터', '배포', 'build error', '주차 등록', '매출 보고서', '출장',
  '와이파이 비밀번호', '택배', '교육 안내', '버그 리포트', '회식 장소', '재고 현황', '급여 명세서', '워크숍',
]
let refVecs: { key: string; vecs: Promise<Float32Array[]> } | undefined
const chunkBase = new Map<number, number>() // chunkId → 기준선 (같은 모델이면 조각 벡터는 바뀌지 않는다)
async function chunkBaselines(ids: number[]) {
  const ai = settings().ai
  const key = `${ai.model}|${vecDims()}|${ai.queryPrefix}`
  if (refVecs?.key !== key) {
    refVecs = { key, vecs: embedQueries(REF_QUERIES) }
    chunkBase.clear()
    refVecs.vecs.catch(() => (refVecs = undefined))
  }
  const vecs = await refVecs.vecs
  const need = ids.filter((id) => !chunkBase.has(id))
  if (need.length) {
    const per = new Map<number, number[]>()
    for (const v of vecs) for (const [id, x] of vecSims(v, need)) per.set(id, [...(per.get(id) ?? []), x.s])
    for (const [id, xs] of per) chunkBase.set(id, median(xs))
  }
  return chunkBase
}

const CHUNK_SQL = `SELECT c.id, c.item_id, c.modality, c.content, c.start_ms, c.end_ms, c.meta,
       i.source_type, i.source_id, i.scope_type, i.scope_id, i.title, i.author_id, i.created_at
  FROM chunks c JOIN index_items i ON i.id=c.item_id`

function chunkRowsById(ids: number[]) {
  const out: any[] = []
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500)
    if (part.length) out.push(...q.all(`${CHUNK_SQL} WHERE c.id IN (${part.map(() => '?').join(',')})`, part))
  }
  return out
}

/**
 * 휴지통에 넣은 파일과 지운 글은 색인에 남아 있어도 결과에서 뺀다.
 * (파일은 휴지통에서 되살릴 수 있어서 색인을 지우지 않는다. 영구 삭제하면 색인도 지워진다)
 */
function dropGone<T extends { source_type: string; source_id: string }>(rows: T[]): T[] {
  const gone = new Set<string>()
  const check = (type: string, sql: string) => {
    const ids = [...new Set(rows.filter((r) => r.source_type === type).map((r) => r.source_id))]
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500)
      for (const r of q.all<{ id: string }>(`${sql} AND id IN (${part.map(() => '?').join(',')})`, part)) gone.add(`${type}:${r.id}`)
    }
  }
  // 예전 버전에서 글만 지우고 남은 채널 첨부 파일도 지운 것으로 본다
  check('file', "SELECT id FROM files f WHERE (trashed_at IS NOT NULL OR (space='channel' AND EXISTS(SELECT 1 FROM messages m WHERE m.id=f.message_id AND m.deleted=1 AND m.channel_id=f.space_id)))")
  check('message', 'SELECT id FROM messages WHERE deleted=1')
  return gone.size ? rows.filter((r) => !gone.has(`${r.source_type}:${r.source_id}`)) : rows
}

interface Hit {
  score: number
  strong: boolean
  best: any
  sim?: number
}

export async function search(user: AuthUser, input: SearchOptions) {
  const { text, filters } = parseModifiers(input.q)
  const opts: SearchOptions = { ...input, ...filters, types: filters.types ?? input.types, fileKind: filters.fileKind ?? input.fileKind }
  if (filters.dmWith) {
    const other = q.get<{ id: string }>('SELECT id FROM users WHERE lower(handle)=? OR lower(name)=?', [filters.dmWith, filters.dmWith])
    const dm = other
      ? q.get<{ id: string }>(
          `SELECT c.id FROM channels c WHERE c.kind='dm'
             AND EXISTS(SELECT 1 FROM channel_members m WHERE m.channel_id=c.id AND m.user_id=?)
             AND EXISTS(SELECT 1 FROM channel_members m WHERE m.channel_id=c.id AND m.user_id=?)`,
          [user.id, other.id],
        )
      : undefined
    if (dm) opts.channelId = dm.id
    else filters.unknown = `@${filters.dmWith} 님과의 DM`
  }
  const limit = Math.min(opts.limit ?? 30, 100)
  if (filters.unknown) return { results: [], vectorUsed: false, notice: `${filters.unknown}을(를) 찾을 수 없습니다` }
  if (!text.trim() && !opts.imageB64) return { results: browse(user, opts, limit), vectorUsed: false }
  const tune = opts.imageB64 ? settings().ai.search.imageQuery : settings().ai.search
  const kwWeight = settings().ai.search.keywordWeight
  let vectorUsed = false
  let vectorError: string | undefined

  // 1) 벡터 검색: 모달리티마다 따로 KNN (한꺼번에 돌리면 글끼리 유사도가 늘 높아서 사진·음성이 묻힌다)
  const sims = new Map<number, { s: number; m: Modality }>()
  let qv: Float32Array | undefined
  if (capabilities().text && vecDims() && (text || opts.imageB64)) {
    try {
      qv = opts.imageB64 ? await embedImageQuery(opts.imageB64, text || undefined) : await embedQuery(text)
      if (qv.length === vecDims()) {
        const k = Math.min(1000, limit * 25)
        const mods = opts.modality && MODALITIES.includes(opts.modality as Modality) ? [opts.modality as Modality] : MODALITIES
        for (const m of mods) {
          const rows = q.all<{ rowid: number; distance: number }>(
            'SELECT rowid, distance FROM chunks_vec WHERE embedding MATCH ? AND k = ? AND modality = ? ORDER BY distance',
            [qv, k, m],
          )
          for (const r of rows) sims.set(r.rowid, { s: 1 - r.distance, m })
        }
        vectorUsed = true
      } else qv = undefined
    } catch (e: any) {
      qv = undefined
      vectorError = e?.message
    }
  }

  // 2) 키워드 후보 (FTS5 trigram + 2글자 단어는 LIKE. 한 글자 단어는 '공'→'공유'처럼 엉뚱하게 걸려서 쓰지 않는다)
  const ftsRank = new Map<number, number>()
  if (text) {
    const fq = ftsQuery(text)
    let rows: { rowid: number }[] = []
    if (fq) {
      try {
        rows = q.all('SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT 300', [fq])
      } catch {
        rows = []
      }
    }
    // 2글자 단어는 한글·숫자가 들어간 것만 (영어 2글자는 of/is/on 같은 기능어라 엉뚱하게 걸린다)
    let likes = text.split(/\s+/).filter((t) => [...t].length === 2 && /[^\x00-\x7f]|\d/.test(t))
    // 벡터 검색을 못 쓸 때는 한 글자 질의라도 키워드로 찾아 준다
    if (!fq && !likes.length && !vectorUsed) likes = [text]
    likes = likes.slice(0, 3)
    if (likes.length) {
      const more = q.all<{ rowid: number }>(
        `SELECT id AS rowid FROM chunks WHERE ${likes.map(() => 'content LIKE ?').join(' OR ')} ORDER BY id DESC LIMIT 300`,
        likes.map((t) => `%${t}%`),
      )
      const seen = new Set(rows.map((r) => r.rowid))
      rows = rows.concat(more.filter((r) => !seen.has(r.rowid)))
    }
    rows.forEach((r, i) => ftsRank.set(r.rowid, i + 1))
  }
  const ids = new Set([...sims.keys(), ...ftsRank.keys()])
  if (!ids.size) return { results: [], vectorUsed, vectorError }

  // 3) 청크 → 아이템, 필터, 권한
  const sc = scopes(user)
  const pass = (r: any) => {
    if (opts.types?.length && !opts.types.includes(r.source_type)) return false
    if (opts.modality && r.modality !== opts.modality) return false
    if (opts.channelId && !(r.scope_type === 'channel' && r.scope_id === opts.channelId)) return false
    if (opts.authorId && r.author_id !== opts.authorId) return false
    if (opts.from && r.created_at < opts.from) return false
    if (opts.to && r.created_at > opts.to) return false
    return allowed(user, sc, r)
  }
  // 글이 많은 사진의 그림 청크는 글 질의에서 뺀다 (읽어 낸 글 청크로 찾는다). 사진으로 찾을 때는 쓴다
  const textHeavy = (r: any) => !opts.imageB64 && r.modality === 'image' && /"textHeavy":true/.test(r.meta ?? '')
  const visible = dropGone(chunkRowsById([...ids]).filter((r) => pass(r) && !textHeavy(r)))

  // 글에 붙은 파일: 사진만 올리며 '사진 공유' 처럼 쓴 글이 사진보다 앞에 나오지 않도록 글과 첨부를 한 결과로 합친다
  const foldFiles = !opts.types?.length || opts.types.includes('file')
  const attach = new Map<string, string[]>() // messageId → fileIds
  if (foldFiles) {
    const msgIds = [...new Set(visible.filter((r) => r.source_type === 'message').map((r) => r.source_id as string))]
    for (let i = 0; i < msgIds.length; i += 500) {
      const part = msgIds.slice(i, i + 500)
      for (const f of q.all<{ id: string; message_id: string }>(
        `SELECT id, message_id FROM files WHERE trashed_at IS NULL AND message_id IN (${part.map(() => '?').join(',')})`,
        part,
      )) {
        attach.set(f.message_id, [...(attach.get(f.message_id) ?? []), f.id])
      }
    }
    // 첨부 파일 청크가 후보에 없으면 불러와서 점수를 매긴다
    const have = new Set(visible.filter((r) => r.source_type === 'file').map((r) => r.source_id))
    const missing = [...attach.values()].flat().filter((id) => !have.has(id))
    for (let i = 0; i < missing.length; i += 500) {
      const part = missing.slice(i, i + 500)
      const rows = q.all(`${CHUNK_SQL} WHERE i.source_type='file' AND i.source_id IN (${part.map(() => '?').join(',')})`, part).filter((r) => pass(r) && !textHeavy(r))
      visible.push(...dropGone(rows))
    }
  }

  // 키워드로만 걸렸거나 첨부라서 불러온 청크도 벡터 유사도를 잰다
  if (qv) {
    const need = visible.map((r) => r.id as number).filter((id) => !sims.has(id))
    for (const [id, v] of vecSims(qv, need)) sims.set(id, v)
  }

  // 4) 점수: (모달리티 기준선보다 얼마나 튀는가 − 모달리티별 여유) + 키워드 보너스. 0 이상이면 관련 있음
  const bl = qv ? baselines(qv, tune.offsets) : undefined
  const base = bl?.base
  // 표본이 적은 모달리티는 조각마다 기준선을 쓴다 (사진으로 찾을 때는 참고 검색어가 글이라 맞지 않아 그대로 둔다)
  let perChunk: Map<number, number> | undefined
  if (bl?.few.size && !opts.imageB64) {
    try {
      perChunk = await chunkBaselines(visible.filter((r) => bl.few.has(r.modality) && sims.has(r.id)).map((r) => r.id as number))
    } catch {
      perChunk = undefined
    }
  }
  const byItem = new Map<number, Hit>()
  const specific = !!text && specificEnough(text)
  for (const r of visible) {
    const cov = text ? keywordCoverage(text, r.content ?? '') : 0
    const v = sims.get(r.id)
    let score: number
    const b = v && bl?.few.has(v.m) ? perChunk?.get(r.id) : undefined
    if (base && v) score = v.s - (b ?? base[v.m]) - (tune.margin[v.m] ?? tune.margin.text) + kwWeight * cov
    else if (vectorUsed) score = kwWeight * (cov - 1) // 아직 임베딩 안 된 청크: 키워드가 다 맞을 때만 보인다
    else score = cov - (ftsRank.get(r.id) ?? 999) * 1e-4 // 키워드 검색만 가능할 때
    // 질의 단어가 모두 단어 첫머리에서 맞으면 관련도가 낮아도 보여 준다 (코드명·고유명사 검색)
    const strong = !vectorUsed ? cov > 0 : cov >= 0.999 && specific
    const cur = byItem.get(r.item_id)
    if (!cur || score > cur.score) byItem.set(r.item_id, { score, strong: strong || !!cur?.strong, best: r, sim: v?.s })
    else if (strong) cur.strong = true
  }

  // 5) 글 + 첨부 합치기: 첨부 파일 결과가 글 점수(조금 깎아서)를 이어받고, 글 결과는 뺀다
  if (attach.size) {
    const fileItem = new Map<string, Hit>()
    for (const h of byItem.values()) if (h.best.source_type === 'file') fileItem.set(h.best.source_id, h)
    for (const [itemId, h] of byItem) {
      if (h.best.source_type !== 'message') continue
      const files = (attach.get(h.best.source_id) ?? []).map((id) => fileItem.get(id)).filter((x): x is Hit => !!x)
      if (!files.length) continue
      for (const f of files) {
        const s = h.score - settings().ai.search.captionPenalty
        if (s > f.score) f.score = s
        f.strong = f.strong || h.strong
      }
      byItem.delete(itemId)
    }
  }

  // 6) 관련 없는 결과 제거: 키워드가 다 맞았거나, 점수가 0 이상이면서 1등과 window 이내인 것만
  const items = [...byItem.values()]
  const top = Math.max(...items.map((x) => x.score))
  let ranked = items.filter((x) => x.strong || (x.score >= 0 && x.score >= top - tune.window)).sort((a, b) => b.score - a.score)
  if (opts.fileKind) ranked = ranked.filter((x) => x.best.source_type !== 'file' || getFile(x.best.source_id)?.kind === opts.fileKind)
  ranked = ranked.slice(0, limit)

  const results = ranked.map((x) => hydrate(x.best, x.score, x.sim, text)).filter(Boolean)
  return { results, vectorUsed, vectorError }
}

/** 검색어 없이 조건만 있을 때 (예: from:@lee in:#dev): 최근 것부터 */
function browse(user: AuthUser, opts: SearchOptions, limit: number) {
  const where: string[] = []
  const args: unknown[] = []
  if (opts.types?.length) {
    where.push(`i.source_type IN (${opts.types.map(() => '?').join(',')})`)
    args.push(...opts.types)
  }
  if (opts.channelId) {
    where.push("i.scope_type='channel' AND i.scope_id=?")
    args.push(opts.channelId)
  }
  if (opts.authorId) {
    where.push('i.author_id=?')
    args.push(opts.authorId)
  }
  if (opts.from) {
    where.push('i.created_at>=?')
    args.push(opts.from)
  }
  if (opts.to) {
    where.push('i.created_at<=?')
    args.push(opts.to)
  }
  if (!where.length) return []
  const rows = q.all(
    `${CHUNK_SQL} WHERE c.id IN (SELECT min(c2.id) FROM chunks c2 JOIN index_items i ON i.id=c2.item_id WHERE ${where.join(' AND ')} GROUP BY c2.item_id)
     ORDER BY i.created_at DESC LIMIT 500`,
    args,
  )
  const sc = scopes(user)
  let out = dropGone(rows).filter((r) => allowed(user, sc, r))
  if (opts.fileKind) out = out.filter((r) => r.source_type !== 'file' || getFile(r.source_id)?.kind === opts.fileKind)
  return out
    .slice(0, limit)
    .map((r) => hydrate(r, 0))
    .filter(Boolean)
}

/**
 * 결과에 보여 줄 부분: 질의 단어가 처음 나오는 곳을 가운데로 400자.
 * 긴 문서는 청크 앞부분이 아니라 실제로 맞은 문장이 보여야 왜 걸렸는지 알 수 있다.
 * 그 부분이 몇 쪽·몇 번째 슬라이드·어느 시트인지도 알려 준다.
 */
export function snippet(content: string, query?: string) {
  const body = content ?? ''
  let at = -1
  if (query) {
    const lower = body.toLowerCase()
    for (const w of splitWords(query).filter((t) => [...t].length >= 2 && !isStopword(t))) {
      const i = lower.indexOf(w.toLowerCase())
      if (i >= 0 && (at < 0 || i < at)) at = i
    }
  }
  let start = 0
  if (at > 150) {
    start = at - 120
    const nl = body.lastIndexOf('\n', at)
    if (nl >= start - 60 && nl < at) start = nl + 1
  }
  const text = (start > 0 ? '…' : '') + body.slice(start, start + 400)
  const before = body.slice(0, Math.max(0, at >= 0 ? at : start) + 1)
  const last = (re: RegExp) => {
    let m: RegExpExecArray | null
    let v: string | undefined
    while ((m = re.exec(before))) v = m[1]
    return v
  }
  const page = last(/\[p\.(\d+)\]/g)
  const slide = last(/\[슬라이드 (\d+)\]/g)
  const sheet = last(/\[시트: ([^\]\n]*)\]/g)
  return { text, page: page ? Number(page) : undefined, slide: slide ? Number(slide) : undefined, sheet }
}

function hydrate(r: any, score: number, relevance?: number, query?: string) {
  const snip = snippet(r.content as string, query)
  const base = {
    type: r.source_type as string,
    id: r.source_id as string,
    title: r.title as string,
    score,
    // 모달리티 보정이 들어간 관련도 (사진·음성과 글을 같은 눈금으로 비교할 수 있게)
    similarity: relevance !== undefined ? Math.min(1, relevance) : undefined,
    createdAt: r.created_at as number,
    authorId: r.author_id as string | null,
    match: {
      modality: r.modality as string,
      text: snip.text,
      startMs: r.start_ms as number | null,
      endMs: r.end_ms as number | null,
      meta: { ...parseJSON(r.meta, {}), page: snip.page, slide: snip.slide, sheet: snip.sheet },
    },
  }
  switch (r.source_type) {
    case 'message': {
      const m = q.get<any>(
        'SELECT m.id, m.text, m.channel_id, m.parent_id, m.user_id, c.name AS channel_name, c.kind AS channel_kind FROM messages m JOIN channels c ON c.id=m.channel_id WHERE m.id=? AND m.deleted=0',
        [r.source_id],
      )
      if (!m) return null
      return { ...base, message: { text: m.text, channelId: m.channel_id, parentId: m.parent_id, channelName: m.channel_name, channelKind: m.channel_kind, userId: m.user_id } }
    }
    case 'file': {
      const f = getFile(r.source_id)
      if (!f || f.trashed_at) return null
      // 글에 올린 파일이면 그 글로 바로 갈 수 있게 (글이 지워졌으면 파일만 보여 준다)
      const post = f.message_id
        ? q.get<{ channel_id: string; parent_id: string | null }>('SELECT channel_id, parent_id FROM messages WHERE id=? AND deleted=0', [f.message_id])
        : undefined
      return {
        ...base,
        file: {
          name: f.name,
          kind: f.kind,
          path: displayPath(f.path),
          size: f.size,
          media: parseJSON(f.media, {}),
          space: f.space,
          spaceId: f.space_id,
          messageId: f.message_id,
          post: post ? { messageId: f.message_id!, channelId: post.channel_id, parentId: post.parent_id } : null,
        },
      }
    }
    case 'meeting': {
      const m = q.get<any>('SELECT id, title, started_at, ended_at, record_mode, status, channel_id FROM meetings WHERE id=?', [r.source_id])
      if (!m) return null
      return { ...base, meeting: { title: m.title, startedAt: m.started_at, endedAt: m.ended_at, recordMode: m.record_mode, status: m.status } }
    }
    case 'task': {
      const t = q.get<any>('SELECT t.id, t.title, t.status, t.number, t.project_id, p.key FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?', [r.source_id])
      if (!t) return null
      return { ...base, task: { title: t.title, status: t.status, key: `${t.key}-${t.number}`, projectId: t.project_id } }
    }
    case 'event': {
      const e = q.get<any>('SELECT id, title, start_at, end_at, all_day, calendar_id FROM events WHERE id=?', [r.source_id])
      if (!e) return null
      return { ...base, event: { title: e.title, startAt: e.start_at, endAt: e.end_at, allDay: !!e.all_day } }
    }
  }
  return base
}

/** 사람이 읽기 쉬운 경로: channels/<id>/… → #이름/…, users/<handle>/… → <handle>님 드라이브/… */
function displayPath(p: string) {
  const [top, second, ...rest] = p.split('/')
  if (top === 'channels' && second) {
    const c = q.get<{ name: string | null }>('SELECT name FROM channels WHERE id=?', [second])
    return [c?.name ? `#${c.name}` : 'DM', ...rest].join('/')
  }
  if (top === 'users' && second) return [`${second} 드라이브`, ...rest].join('/')
  if (top === 'shared') return ['팀 드라이브', second, ...rest].filter(Boolean).join('/')
  if (top === 'meetings') return ['회의 기록', ...rest].join('/')
  return p
}

/** 검색 결과를 근거로 LLM 이 답변 (RAG) */
export async function answer(user: AuthUser, question: string) {
  if (!llmEnabled()) return { answer: null, sources: [] as any[], reason: 'LLM 미설정' }
  const { results } = await search(user, { q: question, limit: 10 })
  const sources = results.slice(0, 8)
  const context = sources
    .map((s: any, i: number) => `[${i + 1}] (${s.type}) ${s.title}\n${s.match.text ?? ''}`)
    .join('\n\n')
  const text = await chat(
    '너는 사내 업무 도구의 검색 도우미다. 제공된 자료만 근거로 한국어로 간결하게 답하고, 근거가 된 자료 번호를 [1] 형태로 표기해라. 자료에 없으면 모른다고 말해라.',
    [{ role: 'user', content: `질문: ${question}\n\n자료:\n${context}` }],
    1500,
  )
  return { answer: text, sources }
}
