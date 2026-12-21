import fsp from 'node:fs/promises'
import path from 'node:path'
import { q, db, parseJSON, vecDims, ensureVecTable } from '../db'
import { enqueue, registerJob } from '../lib/jobs'
import { chunkText, now } from '../lib/util'
import { settings } from './settings'
import { EmbedInput, EmbeddingUnavailable, capabilities, docText, embedMany } from './embedding'
import { abs, derivedDir, getFile, onFileDeleted, onFileRegistered, FileRow } from './storage'
import { extractFrames, extractWav, imageToJpeg, isSilent, probe, splitWav } from './ffmpeg'
import { extractText } from './extract'
import { ocrText } from './ocr'
import { transcribe, Segment } from './transcribe'
import { captionImage } from './llm'
import { config } from '../config'
import { sendToUser } from '../lib/realtime'

export type SourceType = 'message' | 'file' | 'meeting' | 'task' | 'event'

interface ChunkSpec {
  modality: 'text' | 'image' | 'audio'
  content: string
  startMs?: number
  endMs?: number
  meta?: Record<string, unknown>
  input?: EmbedInput // 없으면 content 텍스트를 임베딩
}
interface Doc {
  title: string
  scopeType: 'channel' | 'user' | 'all' | 'meeting' | 'project' | 'admin'
  scopeId: string | null
  authorId: string | null
  createdAt: number
  chunks: ChunkSpec[]
}

export function queueIndex(sourceType: SourceType, sourceId: string, delayMs = 0) {
  // 영상/음성 파일은 무거우므로 별도 큐(동시 1개)에서 처리해 메시지 색인이 밀리지 않게 한다
  let type = 'index'
  if (sourceType === 'file') {
    const f = q.get<{ kind: string }>('SELECT kind FROM files WHERE id=?', [sourceId])
    if (f && (f.kind === 'video' || f.kind === 'audio')) type = 'index.media'
  }
  return enqueue(type, { sourceType, sourceId }, { dedupeKey: `index:${sourceType}:${sourceId}`, delayMs })
}

export function removeFromIndex(sourceType: SourceType, sourceId: string) {
  const item = q.get<{ id: number }>('SELECT id FROM index_items WHERE source_type=? AND source_id=?', [sourceType, sourceId])
  if (!item) return
  q.tx(() => {
    deleteChunks(item.id)
    q.run('DELETE FROM index_items WHERE id=?', [item.id])
  })
}

function deleteChunks(itemId: number) {
  const ids = q.all<{ id: number }>('SELECT id FROM chunks WHERE item_id=?', [itemId])
  if (vecDims()) {
    const del = db.prepare('DELETE FROM chunks_vec WHERE rowid=?')
    for (const c of ids) del.run(BigInt(c.id))
  }
  q.run('DELETE FROM chunks WHERE item_id=?', [itemId])
}

const fmt = (sec: number) => {
  const s = Math.floor(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

// ───────── 소스별 문서 빌더 ─────────
function userName(id: string | null) {
  if (!id) return ''
  return q.get<{ name: string }>('SELECT name FROM users WHERE id=?', [id])?.name ?? ''
}

async function buildMessage(id: string): Promise<Doc | null> {
  const m = q.get<any>(
    `SELECT m.*, c.name AS channel_name, c.kind AS channel_kind FROM messages m JOIN channels c ON c.id=m.channel_id WHERE m.id=?`,
    [id],
  )
  if (!m || m.deleted || !m.text?.trim()) return null
  const where = m.channel_kind === 'dm' || m.channel_kind === 'group' ? 'DM' : `#${m.channel_name}`
  const author = userName(m.user_id)
  const text = m.text.replace(/<@([a-z0-9_]+)>/g, (_: string, uid: string) => '@' + (userName(uid) || uid))
  return {
    title: `${where} · ${author}`,
    scopeType: 'channel',
    scopeId: m.channel_id,
    authorId: m.user_id,
    createdAt: m.created_at,
    chunks: chunkText(text, 1500, 150, 20).map((t) => ({ modality: 'text', content: t, input: docText(`${author}: ${t}`, where) })),
  }
}

function fileScope(f: FileRow): Pick<Doc, 'scopeType' | 'scopeId'> {
  switch (f.space) {
    case 'user':
      return { scopeType: 'user', scopeId: f.space_id }
    case 'channel':
      return { scopeType: 'channel', scopeId: f.space_id }
    case 'meeting':
      return { scopeType: 'meeting', scopeId: f.space_id }
    case 'import':
      return { scopeType: 'admin', scopeId: null }
    default:
      return { scopeType: 'all', scopeId: null }
  }
}

async function mediaChunks(f: FileRow, file: string, log: (m: string) => void): Promise<ChunkSpec[]> {
  const ai = settings().ai
  const caps = capabilities()
  const chunks: ChunkSpec[] = []
  const info = await probe(file)
  const work = path.join(config.dataDir, 'tmp', `idx-${f.id}`)
  await fsp.mkdir(work, { recursive: true })
  try {
    // 1) 영상 키프레임 → 이미지 임베딩
    if (f.kind === 'video' && info.hasVideo && ai.image && caps.image) {
      const frames = await extractFrames(file, path.join(work, 'frames'), info.duration)
      log(`키프레임 ${frames.length}개`)
      for (const fr of frames) {
        const b64 = (await fsp.readFile(fr.path)).toString('base64')
        const caption = await captionImage(b64)
        chunks.push({
          modality: 'image',
          content: caption ? `[장면 ${fmt(fr.sec)}] ${caption}` : `[영상 장면] ${f.name} @ ${fmt(fr.sec)}`,
          startMs: Math.round(fr.sec * 1000),
          meta: { frame: true },
          input: caption ? { text: docText(caption, f.name), image: b64 } : { image: b64 },
        })
      }
    }
    // 2) 음성 → 전사(STT) + 오디오 임베딩
    if (info.hasAudio) {
      let segments: Segment[] | null = null
      // 회의 녹화 파일은 회의 후처리에서 화자별 전사를 따로 하므로 중복 전사하지 않는다
      if (info.duration <= 4 * 3600 && f.space !== 'meeting') {
        try {
          segments = await transcribe(file)
          if (segments) log(`전사 세그먼트 ${segments.length}개`)
        } catch (e: any) {
          log(`전사 실패: ${e.message}`)
        }
      }
      if (segments?.length) {
        // 약 60초 단위로 묶어 텍스트 청크 생성
        let buf: Segment[] = []
        const flush = () => {
          if (!buf.length) return
          const text = buf.map((s) => s.text).join(' ')
          chunks.push({
            modality: 'text',
            content: text,
            startMs: Math.round(buf[0].start * 1000),
            endMs: Math.round(buf[buf.length - 1].end * 1000),
            meta: { transcript: true },
            input: docText(text, f.name),
          })
          buf = []
        }
        for (const s of segments) {
          buf.push(s)
          if (s.end - buf[0].start >= 60) flush()
        }
        flush()
        // 전체 전사본 저장 (자막/미리보기용)
        await fsp.writeFile(path.join(derivedDir(f.id), 'transcript.json'), JSON.stringify(segments))
      }
      if (ai.audio && caps.audio) {
        const wav = path.join(work, 'audio.wav')
        const maxSec = Math.min(info.duration, 4 * 3600)
        await extractWav(file, wav, 0, maxSec)
        const segs = splitWav(await fsp.readFile(wav), ai.audioSegmentSec)
        let n = 0
        for (const s of segs) {
          if (isSilent(s.b64)) continue
          const tr = segments
            ?.filter((x) => x.end > s.start && x.start < s.end)
            .map((x) => x.text)
            .join(' ')
          chunks.push({
            modality: 'audio',
            content: tr || `[오디오] ${f.name} ${fmt(s.start)}–${fmt(s.end)}`,
            startMs: Math.round(s.start * 1000),
            endMs: Math.round(s.end * 1000),
            input: { audio: s.b64 },
          })
          n++
        }
        log(`오디오 세그먼트 ${n}개`)
      }
    }
  } finally {
    await fsp.rm(work, { recursive: true, force: true })
  }
  return chunks
}

/**
 * 사진 속 글자. 풍경 사진에서 나오는 몇 글자짜리 잡음은 버린다 (글자·숫자 8개 이상일 때만).
 * HEIC 처럼 Vision 이 바로 못 읽는 형식은 Vision 이 알아서 처리한다 (macOS 기본 코덱).
 */
async function imageText(file: string) {
  const raw = await ocrText(file)
  const meaningful = raw.replace(/[^\p{L}\p{N}]/gu, '')
  return meaningful.length >= 8 ? raw : ''
}

/** IMG_2024-03_teamPhoto.final.jpg → "IMG 2024 03 team Photo final" */
function fileNameText(name: string) {
  const stem = name.replace(/\.[^.]+$/, '')
  return (
    stem
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/[_\-.+()[\]]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || name
  )
}

async function buildFile(id: string, log: (m: string) => void): Promise<Doc | null> {
  const f = getFile(id)
  if (!f || f.is_dir || f.trashed_at) return null
  const file = abs(f.path)
  const ai = settings().ai
  const caps = capabilities()
  const owner = userName(f.owner_id)
  // 키워드 검색용으로는 경로·올린 사람까지 저장하되, 벡터는 파일 이름만으로 만든다.
  // (모든 파일의 머리글이 같은 틀이라 통째로 임베딩하면 아무 질의에나 비슷하게 걸린다)
  const header = `파일: ${f.name}\n경로: ${f.path}${owner ? `\n올린 사람: ${owner}` : ''}`
  const chunks: ChunkSpec[] = [{ modality: 'text', content: header, meta: { header: true }, input: docText(fileNameText(f.name), f.name) }]

  if (f.kind === 'image' && ai.image && caps.image) {
    try {
      const jpg = await imageToJpeg(file, 896)
      const b64 = jpg.toString('base64')
      const caption = await captionImage(b64)
      chunks.push({
        modality: 'image',
        content: caption ?? `[이미지] ${f.name}`,
        input: caption ? { text: docText(caption, f.name), image: b64 } : { image: b64 },
      })
    } catch (e: any) {
      log(`이미지 변환 실패: ${e.message}`)
    }
  }
  // 사진 속 글자(영수증·화면 캡처·화이트보드·명함)도 글로 찾을 수 있게
  if (f.kind === 'image') {
    const text = await imageText(file).catch(() => '')
    if (text) {
      log(`사진 속 글자 ${text.length}자`)
      // 글이 많은 사진(문서 캡처·영수증)은 그림 임베딩이 아무 글 질의와도 비슷하게 나온다 → 글 질의에는 읽어 낸 글로만 찾는다
      if (text.replace(/[^\p{L}\p{N}]/gu, '').length >= 30) for (const c of chunks) if (c.modality === 'image') c.meta = { ...(c.meta ?? {}), textHeavy: true }
      for (const t of chunkText(text, 1200, 100, 20)) // 본문에 '[사진 속 글자]' 같은 꼬리표를 넣으면 '사진' 질의가 키워드로 다 걸린다 → 표시는 meta.ocr 로
        chunks.push({ modality: 'text', content: t, meta: { ocr: true }, input: docText(t, f.name) })
    }
  } else if (f.kind === 'video' || f.kind === 'audio') {
    chunks.push(...(await mediaChunks(f, file, log)))
  } else if (['text', 'pdf', 'doc'].includes(f.kind)) {
    const text = await extractText(file, f.kind)
    for (const t of chunkText(text, 1200, 150, ai.maxTextChunks)) chunks.push({ modality: 'text', content: t, input: docText(t, f.name) })
  }
  return { title: f.name, ...fileScope(f), authorId: f.owner_id, createdAt: f.created_at, chunks }
}

async function buildMeeting(id: string): Promise<Doc | null> {
  const m = q.get<any>('SELECT * FROM meetings WHERE id=?', [id])
  if (!m) return null
  const segs = parseJSON<{ start: number; end: number; name: string; text: string }[]>(m.transcript, [])
  const chunks: ChunkSpec[] = []
  const head = `회의: ${m.title}\n일시: ${new Date(m.started_at ?? m.created_at).toLocaleString('ko-KR', { timeZone: settings().workspace.timezone })}`
  chunks.push({ modality: 'text', content: head, meta: { header: true }, input: docText(m.title, m.title) })
  if (m.minutes) {
    for (const t of chunkText(m.minutes, 1200, 100, 40)) chunks.push({ modality: 'text', content: t, meta: { minutes: true }, input: docText(t, m.title) })
  }
  let buf: typeof segs = []
  const flush = () => {
    if (!buf.length) return
    const text = buf.map((s) => `${s.name}: ${s.text}`).join('\n')
    chunks.push({
      modality: 'text',
      content: text,
      startMs: Math.round(buf[0].start * 1000),
      endMs: Math.round(buf[buf.length - 1].end * 1000),
      meta: { transcript: true },
      input: docText(text, m.title),
    })
    buf = []
  }
  for (const s of segs) {
    buf.push(s)
    if (s.end - buf[0].start >= 60 || buf.map((x) => x.text).join('').length > 1200) flush()
  }
  flush()
  return { title: m.title, scopeType: 'meeting', scopeId: m.id, authorId: m.host_id, createdAt: m.started_at ?? m.created_at, chunks }
}

async function buildTask(id: string): Promise<Doc | null> {
  const t = q.get<any>('SELECT t.*, p.key, p.name AS project_name FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=?', [id])
  if (!t) return null
  const comments = q.all<{ text: string; user_id: string }>('SELECT text,user_id FROM task_comments WHERE task_id=? ORDER BY created_at', [id])
  const body = [
    `[${t.key}-${t.number}] ${t.title}`,
    `프로젝트: ${t.project_name} · 상태: ${t.status} · 담당: ${userName(t.assignee_id) || '없음'}${t.due_date ? ` · 마감 ${t.due_date}` : ''}`,
    t.description ?? '',
    ...comments.map((c) => `${userName(c.user_id)}: ${c.text}`),
  ].join('\n')
  return {
    title: `${t.key}-${t.number} ${t.title}`,
    scopeType: 'project',
    scopeId: t.project_id,
    authorId: t.reporter_id,
    createdAt: t.created_at,
    chunks: chunkText(body, 1500, 150, 10).map((c) => ({ modality: 'text', content: c, input: docText(c, t.title) })),
  }
}

async function buildEvent(id: string): Promise<Doc | null> {
  const e = q.get<any>('SELECT e.*, c.visibility AS cal_vis, c.owner_id AS cal_owner FROM events e JOIN calendars c ON c.id=e.calendar_id WHERE e.id=?', [id])
  if (!e || e.deleted) return null
  const vis = e.visibility ?? e.cal_vis
  const when = new Date(e.start_at).toLocaleString('ko-KR', { timeZone: settings().workspace.timezone })
  const body = `일정: ${e.title}\n시간: ${when}${e.location ? `\n장소: ${e.location}` : ''}\n${e.description ?? ''}`
  return {
    title: e.title,
    scopeType: vis === 'public' || !e.cal_owner ? 'all' : 'user',
    scopeId: vis === 'public' || !e.cal_owner ? null : e.cal_owner,
    authorId: e.owner_id,
    createdAt: e.start_at,
    chunks: chunkText(body, 1500, 100, 5).map((c) => ({ modality: 'text', content: c, input: docText(c, e.title) })),
  }
}

// ───────── 색인 실행 ─────────
async function indexSource(sourceType: SourceType, sourceId: string, log: (m: string) => void) {
  const builders: Record<SourceType, (id: string) => Promise<Doc | null>> = {
    message: buildMessage,
    file: (id) => buildFile(id, log),
    meeting: buildMeeting,
    task: buildTask,
    event: buildEvent,
  }
  if (sourceType === 'file') q.run("UPDATE files SET index_status='pending' WHERE id=?", [sourceId])
  let doc: Doc | null
  try {
    doc = await builders[sourceType](sourceId)
  } catch (e) {
    if (sourceType === 'file') q.run("UPDATE files SET index_status='error' WHERE id=?", [sourceId])
    throw e
  }
  if (!doc) {
    removeFromIndex(sourceType, sourceId)
    return
  }

  // 임베딩 (Ollama 가 꺼져 있으면 키워드 검색용 청크만 저장하고 나중에 다시 시도)
  let vectors: (Float32Array | null)[] = doc.chunks.map(() => null)
  let embedded = false
  try {
    const caps = capabilities()
    if (caps.text) {
      const inputs = doc.chunks.map((c) => c.input ?? docText(c.content, doc!.title))
      vectors = await embedMany(inputs)
      embedded = true
    }
  } catch (e) {
    if (!(e instanceof EmbeddingUnavailable)) throw e
    log(`임베딩 보류: ${(e as Error).message}`)
  }

  if (embedded) ensureVecTable(settings().ai.dims)
  q.tx(() => {
    let item = q.get<{ id: number }>('SELECT id FROM index_items WHERE source_type=? AND source_id=?', [sourceType, sourceId])
    if (item) {
      deleteChunks(item.id)
      q.run('UPDATE index_items SET scope_type=?, scope_id=?, title=?, author_id=?, created_at=?, indexed_at=? WHERE id=?', [
        doc!.scopeType,
        doc!.scopeId,
        doc!.title,
        doc!.authorId,
        doc!.createdAt,
        now(),
        item.id,
      ])
    } else {
      const r = q.run(
        'INSERT INTO index_items(source_type,source_id,scope_type,scope_id,title,author_id,created_at,indexed_at) VALUES(?,?,?,?,?,?,?,?)',
        [sourceType, sourceId, doc!.scopeType, doc!.scopeId, doc!.title, doc!.authorId, doc!.createdAt, now()],
      )
      item = { id: Number(r.lastInsertRowid) }
    }
    const insChunk = db.prepare('INSERT INTO chunks(item_id,modality,content,start_ms,end_ms,meta,embedded) VALUES(?,?,?,?,?,?,?)')
    const dims = vecDims()
    const insVec = dims ? db.prepare('INSERT INTO chunks_vec(rowid, modality, embedding) VALUES(?, ?, ?)') : null
    doc!.chunks.forEach((c, i) => {
      const v = vectors[i] && vectors[i]!.length === dims ? vectors[i] : null
      const r = insChunk.run(item!.id, c.modality, c.content, c.startMs ?? null, c.endMs ?? null, c.meta ? JSON.stringify(c.meta) : null, v ? 1 : 0)
      if (v && insVec) insVec.run(BigInt(r.lastInsertRowid), c.modality, v)
    })
  })
  if (sourceType === 'file') {
    q.run('UPDATE files SET index_status=? WHERE id=?', [embedded ? 'done' : 'pending', sourceId])
    const f = getFile(sourceId)
    if (f?.owner_id) sendToUser(f.owner_id, 'file.updated', { id: f.id, indexStatus: embedded ? 'done' : 'pending' })
  }
  log(`${sourceType}:${sourceId} 청크 ${doc.chunks.length}개 (${embedded ? '벡터' : '키워드만'})`)
}

/** 임베딩이 빠진 항목 다시 큐에 넣기 (Ollama 복구 후) */
export function backfillEmbeddings() {
  const rows = q.all<{ source_type: SourceType; source_id: string }>(
    `SELECT DISTINCT i.source_type, i.source_id FROM index_items i JOIN chunks c ON c.item_id=i.id WHERE c.embedded=0 LIMIT 5000`,
  )
  for (const r of rows) queueIndex(r.source_type, r.source_id)
  return rows.length
}

export function reindexAll() {
  let n = 0
  for (const r of q.all<{ id: string }>("SELECT id FROM messages WHERE deleted=0 AND text<>''")) (queueIndex('message', r.id), n++)
  for (const r of q.all<{ id: string }>('SELECT id FROM files WHERE is_dir=0 AND trashed_at IS NULL')) (queueIndex('file', r.id), n++)
  for (const r of q.all<{ id: string }>("SELECT id FROM meetings WHERE status='ended'")) (queueIndex('meeting', r.id), n++)
  for (const r of q.all<{ id: string }>('SELECT id FROM tasks')) (queueIndex('task', r.id), n++)
  for (const r of q.all<{ id: string }>('SELECT id FROM events WHERE deleted=0')) (queueIndex('event', r.id), n++)
  return n
}

export function indexStats() {
  return {
    items: q.get<{ n: number }>('SELECT count(*) n FROM index_items')!.n,
    chunks: q.get<{ n: number }>('SELECT count(*) n FROM chunks')!.n,
    embedded: q.get<{ n: number }>('SELECT count(*) n FROM chunks WHERE embedded=1')!.n,
    byModality: q.all<{ modality: string; n: number }>('SELECT modality, count(*) n FROM chunks GROUP BY modality'),
    queued: q.get<{ n: number }>("SELECT count(*) n FROM jobs WHERE type='index' AND status IN ('queued','running')")!.n,
    dims: vecDims(),
  }
}

export function initIndexer() {
  registerJob('index', (p, ctx) => indexSource(p.sourceType, p.sourceId, ctx.log), { concurrency: 2, maxAttempts: 3 })
  registerJob('index.media', (p, ctx) => indexSource(p.sourceType, p.sourceId, ctx.log), { concurrency: 1, maxAttempts: 2 })
  registerJob('index.backfill', async (_p, ctx) => ctx.log(`재시도 ${backfillEmbeddings()}건`))
  onFileRegistered((f) => queueIndex('file', f.id, 1500))
  onFileDeleted((f) => removeFromIndex('file', f.id))
}
