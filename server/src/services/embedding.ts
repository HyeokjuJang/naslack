import { settings, updateSettings } from './settings'
import { ensureVecTable } from '../db'
import { now } from '../lib/util'

/**
 * EmbeddingGemma 2 (Ollama) 클라이언트.
 * 텍스트 / 이미지 / 오디오를 하나의 벡터 공간에 매핑한다. (비디오는 키프레임 + 오디오로 분해해서 넣는다)
 * POST /api/embed  { model, input: [ "text" | {text?, image?: b64, audio?: b64} ], dimensions }
 */
export type EmbedInput = string | { text?: string; image?: string; audio?: string }

export class EmbeddingUnavailable extends Error {}

function normalize(v: number[]): Float32Array {
  let n = 0
  for (const x of v) n += x * x
  n = Math.sqrt(n) || 1
  const out = new Float32Array(v.length)
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n
  return out
}

async function callEmbed(input: EmbedInput[], timeoutMs = 120_000): Promise<Float32Array[]> {
  const ai = settings().ai
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${ai.ollamaUrl.replace(/\/$/, '')}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: ai.model, input, dimensions: ai.dims, truncate: true, keep_alive: '30m' }),
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const body = await res.text()
      throw new Error(`Ollama embed ${res.status}: ${body.slice(0, 300)}`)
    }
    const json = (await res.json()) as { embeddings: number[][] }
    // Matryoshka 절단 후에는 재정규화가 필요하다
    return json.embeddings.map((e) => normalize(e.slice(0, ai.dims)))
  } catch (e: any) {
    if (e?.name === 'AbortError') throw new EmbeddingUnavailable('Ollama 응답 시간 초과')
    if (e?.cause?.code === 'ECONNREFUSED' || /fetch failed/.test(e?.message)) throw new EmbeddingUnavailable(`Ollama(${ai.ollamaUrl})에 연결할 수 없습니다`)
    throw e
  } finally {
    clearTimeout(t)
  }
}

export function docText(text: string, title?: string) {
  return settings().ai.docPrefix.replace('{title}', title?.trim() || 'none') + text
}
export function queryText(text: string) {
  return settings().ai.queryPrefix + text
}

/** 배치 임베딩 (텍스트는 batch 16개씩) */
export async function embedMany(inputs: EmbedInput[]): Promise<Float32Array[]> {
  const out: Float32Array[] = []
  const batch = 16
  for (let i = 0; i < inputs.length; i += batch) {
    const part = inputs.slice(i, i + batch)
    // 미디어는 하나씩 보내는 편이 메모리/타임아웃 면에서 안전하다
    if (part.some((p) => typeof p !== 'string')) {
      for (const p of part) out.push(...(await callEmbed([p])))
    } else out.push(...(await callEmbed(part)))
  }
  return out
}

export async function embedQuery(q: string): Promise<Float32Array> {
  return (await callEmbed([queryText(q)], 30_000))[0]
}
/** 여러 검색어를 한 번에 (16개씩) */
export async function embedQueries(texts: string[]): Promise<Float32Array[]> {
  const out: Float32Array[] = []
  for (let i = 0; i < texts.length; i += 16) out.push(...(await callEmbed(texts.slice(i, i + 16).map(queryText), 60_000)))
  return out
}
export async function embedImageQuery(b64: string, text?: string): Promise<Float32Array> {
  return (await callEmbed([text ? { text: queryText(text), image: b64 } : { image: b64 }], 60_000))[0]
}

// 1x1 PNG / 0.25초 무음 WAV (기능 확인용)
const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
function silentWav(ms = 250, rate = 16000) {
  const n = Math.round((rate * ms) / 1000)
  const buf = Buffer.alloc(44 + n * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + n * 2, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(n * 2, 40)
  return buf.toString('base64')
}

/** 모델이 어떤 모달리티를 지원하는지 실제 호출로 확인하고 설정에 저장한다 */
export async function probeCapabilities() {
  const caps = { text: false, image: false, audio: false, checkedAt: now(), error: '' as string | undefined, dims: undefined as number | undefined }
  try {
    const [v] = await callEmbed(['ping'], 180_000)
    caps.text = true
    caps.dims = v.length
    if (v.length !== settings().ai.dims) {
      // 모델이 요청 차원을 지원하지 않으면 실제 차원으로 맞춘다
      updateSettings({ ai: { dims: v.length } })
    }
    ensureVecTable(v.length)
  } catch (e: any) {
    caps.error = e?.message ?? String(e)
    updateSettings({ ai: { capabilities: caps } })
    return caps
  }
  try {
    await callEmbed([{ image: TINY_PNG }], 120_000)
    caps.image = true
  } catch (e: any) {
    caps.error = `image: ${e?.message}`
  }
  try {
    await callEmbed([{ audio: silentWav() }], 120_000)
    caps.audio = true
  } catch (e: any) {
    caps.error = [caps.error, `audio: ${e?.message}`].filter(Boolean).join(' / ')
  }
  updateSettings({ ai: { capabilities: caps } })
  return caps
}

export function capabilities() {
  return settings().ai.capabilities ?? { text: false, image: false, audio: false, checkedAt: 0 }
}

export async function ollamaStatus() {
  const ai = settings().ai
  try {
    const res = await fetch(`${ai.ollamaUrl.replace(/\/$/, '')}/api/tags`, { signal: AbortSignal.timeout(3000) })
    const json = (await res.json()) as { models: { name: string; size: number }[] }
    const names = json.models.map((m) => m.name)
    const base = ai.model.split(':')[0]
    return { reachable: true, models: names, modelInstalled: names.some((n) => n === ai.model || n.split(':')[0] === base) }
  } catch {
    return { reachable: false, models: [], modelInstalled: false }
  }
}

/** ollama pull 을 서버에서 실행 (진행률 콜백) */
export async function pullModel(onProgress: (status: string, pct?: number) => void) {
  const ai = settings().ai
  const res = await fetch(`${ai.ollamaUrl.replace(/\/$/, '')}/api/pull`, {
    method: 'POST',
    body: JSON.stringify({ model: ai.model, stream: true }),
  })
  if (!res.ok || !res.body) throw new Error(`pull 실패: ${res.status}`)
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      try {
        const j = JSON.parse(line)
        if (j.error) throw new Error(j.error)
        onProgress(j.status, j.total ? j.completed / j.total : undefined)
      } catch (e: any) {
        if (e.message && !e.message.startsWith('Unexpected')) throw e
      }
    }
  }
}
