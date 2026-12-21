import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { settings, sttEnabled, updateSettings } from './settings'
import { getSetting, setSetting } from '../db'
import { extractWav, probe, run, toOpus } from './ffmpeg'
import { config } from '../config'

export interface Segment {
  start: number // 초
  end: number
  text: string
}

/**
 * 음성 → 텍스트(타임스탬프 포함).
 *  - whisper-cpp: 맥미니 로컬 (brew install whisper-cpp + ggml 모델 파일)
 *  - openai: OpenAI 호환 /audio/transcriptions (verbose_json)
 */
export async function transcribe(file: string, onProgress?: (p: number) => void): Promise<Segment[] | null> {
  if (!sttEnabled()) return null
  const s = settings().stt
  await fsp.mkdir(path.join(config.dataDir, 'tmp'), { recursive: true })
  const work = await fsp.mkdtemp(path.join(config.dataDir, 'tmp', 'stt-'))
  try {
    if (s.provider === 'whisper-cpp') return await oneAtATime(() => whisperCpp(file, work))
    return await openaiStt(file, work, onProgress)
  } finally {
    await fsp.rm(work, { recursive: true, force: true })
  }
}

/**
 * whisper 는 한 번에 하나만 돌린다. 파일 색인(index.media)과 회의 녹음 처리(meeting.process)가
 * 각자 돌면 모델이 두 번 올라가 메모리를 두 배로 쓰고(16GB 맥에서 부담), GPU 를 나눠 써서 둘 다 느려진다.
 */
let whisperQueue: Promise<unknown> = Promise.resolve()
function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const job = whisperQueue.then(fn)
  whisperQueue = job.catch(() => {})
  return job
}

async function whisperCpp(file: string, work: string): Promise<Segment[]> {
  const s = settings().stt
  const wav = path.join(work, 'in.wav')
  await extractWav(file, wav)
  const outBase = path.join(work, 'out')
  const args = ['-m', s.whisperModel, '-f', wav, '-oj', '-of', outBase, '-np']
  if (s.language && s.language !== 'auto') args.push('-l', s.language)
  else args.push('-l', 'auto')
  const r = await run(s.whisperBin || 'whisper-cli', args, { timeoutMs: 6 * 3600_000 })
  if (r.code !== 0) throw new Error(`whisper 실패: ${r.stderr.slice(-800)}`)
  const j = JSON.parse(await fsp.readFile(outBase + '.json', 'utf8'))
  return (j.transcription ?? [])
    .map((t: any) => ({ start: (t.offsets?.from ?? 0) / 1000, end: (t.offsets?.to ?? 0) / 1000, text: String(t.text ?? '').trim() }))
    .filter((t: Segment) => t.text && !/^\[.*\]$/.test(t.text))
}

async function openaiStt(file: string, work: string, onProgress?: (p: number) => void): Promise<Segment[]> {
  const s = settings().stt
  const info = await probe(file)
  const pieceSec = 600 // 10분 단위로 잘라 업로드 (25MB 제한 회피)
  const out: Segment[] = []
  const pieces = Math.max(1, Math.ceil(info.duration / pieceSec))
  for (let i = 0; i < pieces; i++) {
    const start = i * pieceSec
    const piece = path.join(work, `p${i}.ogg`)
    await toOpus(file, piece, start, pieceSec)
    const form = new FormData()
    form.append('file', new Blob([await fsp.readFile(piece)], { type: 'audio/ogg' }), `p${i}.ogg`)
    form.append('model', s.apiModel)
    form.append('response_format', 'verbose_json')
    form.append('timestamp_granularities[]', 'segment')
    if (s.language && s.language !== 'auto') form.append('language', s.language)
    const res = await fetch(`${s.apiBaseUrl.replace(/\/$/, '')}/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${s.apiKey}` },
      body: form,
    })
    if (!res.ok) throw new Error(`STT API ${res.status}: ${(await res.text()).slice(0, 400)}`)
    const j: any = await res.json()
    if (Array.isArray(j.segments) && j.segments.length) {
      for (const seg of j.segments) out.push({ start: start + seg.start, end: start + seg.end, text: String(seg.text).trim() })
    } else if (j.text) {
      out.push({ start, end: Math.min(info.duration, start + pieceSec), text: String(j.text).trim() })
    }
    fs.rmSync(piece, { force: true })
    onProgress?.((i + 1) / pieces)
  }
  return out.filter((x) => x.text)
}

/**
 * whisper-cli 가 실행되는지. 처음 실행할 때는 Metal 셰이더를 준비하느라 몇 초~수십 초 걸릴 수 있어서
 * (5초로 자르면 설치돼 있어도 '없음' 으로 보였다) 넉넉히 기다리고, 한 번 성공하면 기억해 둔다.
 */
let binOk: string | null = null
async function whisperBinaryOk(timeoutMs = 60_000) {
  const bin = settings().stt.whisperBin || 'whisper-cli'
  if (binOk === bin) return true
  const r = await run(bin, ['--help'], { timeoutMs }).catch(() => null)
  const ok = !!r && (r.code === 0 || String(r.stderr).includes('usage'))
  if (ok) binOk = bin
  return ok
}

export async function whisperAvailable() {
  const s = settings().stt
  const found = findWhisperModel()
  return {
    binary: await whisperBinaryOk(15_000),
    model: !!s.whisperModel && fs.existsSync(s.whisperModel),
    found, // 설치돼 있는 모델 (설정에 안 골라도)
    enabled: sttEnabled(),
    provider: s.provider,
    install: whisperInstall,
  }
}

/** 품질·속도·메모리 균형 순서: 16GB 맥에는 압축(q5_0)된 large-v3-turbo 가 알맞다 */
const MODEL_PREF = [
  'ggml-large-v3-turbo-q5_0.bin',
  'ggml-large-v3-turbo-q8_0.bin',
  'ggml-large-v3-turbo.bin',
  'ggml-large-v3-q5_0.bin',
  'ggml-large-v3.bin',
  'ggml-medium-q5_0.bin',
  'ggml-medium.bin',
]

/** 설치 스크립트가 받아 두는 곳(프로그램 폴더/models)과 데이터 폴더/models 에서 whisper 모델을 찾는다 */
export function findWhisperModel(): string | null {
  for (const dir of [path.join(config.root, 'models'), path.join(config.dataDir, 'models')]) {
    let names: string[] = []
    try {
      names = fs.readdirSync(dir).filter((n) => /^ggml-.+\.bin$/.test(n) && !n.includes('encoder'))
    } catch {
      continue
    }
    const rank = (n: string) => {
      const i = MODEL_PREF.indexOf(n)
      return i < 0 ? MODEL_PREF.length : i
    }
    names.sort((a, b) => rank(a) - rank(b))
    if (names[0]) return path.join(dir, names[0])
  }
  return null
}

/**
 * 서버를 켤 때: 음성 인식이 꺼져 있고 whisper.cpp 와 모델이 설치돼 있으면 알아서 켠다.
 * 한 번 켠 뒤에는 관리자가 끈 설정을 존중해서 다시 켜지 않는다.
 */
export async function autoSetupStt(attempt = 1) {
  if (getSetting<boolean>('stt.autoEnabled', false)) return
  if (settings().stt.provider !== 'none') return
  const model = findWhisperModel()
  if (!model) return
  if (!(await whisperBinaryOk())) {
    // 부팅 직후에는 다른 일로 바빠 첫 실행이 오래 걸릴 수 있다 → 몇 분 뒤 다시
    if (attempt < 3) setTimeout(() => void autoSetupStt(attempt + 1).catch(() => {}), 5 * 60_000).unref()
    else console.warn('[stt] whisper-cli 를 실행하지 못해 음성 인식을 켜지 않았습니다')
    return
  }
  enableWhisper(model)
  setSetting('stt.autoEnabled', true)
  console.log(`[stt] whisper.cpp 를 찾아 음성 인식을 켰습니다: ${model}`)
}

function enableWhisper(model: string) {
  updateSettings({ stt: { provider: 'whisper-cpp', whisperModel: model } })
}

// ───────── 관리 화면에서 설치 (brew install whisper-cpp + 모델 내려받기 + 켜기) ─────────

const DEFAULT_MODEL = 'ggml-large-v3-turbo-q5_0.bin'
export interface WhisperInstall {
  running: boolean
  step: string
  pct?: number
  error?: string
  done?: boolean
}
let whisperInstall: WhisperInstall | null = null

export function installWhisper(onChange: (s: WhisperInstall) => void): WhisperInstall {
  if (whisperInstall?.running) return whisperInstall
  const set = (p: Partial<WhisperInstall>) => {
    whisperInstall = { ...(whisperInstall ?? { running: true, step: '' }), ...p }
    onChange(whisperInstall)
  }
  set({ running: true, step: '확인 중', pct: undefined, error: undefined, done: false })
  void (async () => {
    try {
      if (!(await whisperBinaryOk(15_000))) {
        set({ step: 'whisper.cpp 설치 중 (brew install whisper-cpp)' })
        const env = { HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_INSTALL_CLEANUP: '1' }
        const brew = fs.existsSync('/opt/homebrew/bin/brew') ? '/opt/homebrew/bin/brew' : 'brew'
        let r = await runEnv(brew, ['install', 'whisper-cpp'], env, 20 * 60_000)
        if (r.code !== 0) {
          set({ step: 'Homebrew 목록 갱신 후 다시 설치' })
          await runEnv(brew, ['update'], {}, 10 * 60_000)
          r = await runEnv(brew, ['install', 'whisper-cpp'], env, 20 * 60_000)
        }
        if (r.code !== 0) throw new Error(`brew install whisper-cpp 실패: ${r.stderr.trim().split('\n').slice(-3).join(' ')}`)
        binOk = null
        set({ step: 'whisper.cpp 첫 실행 준비 중' })
        if (!(await whisperBinaryOk(120_000))) throw new Error('whisper-cli 를 설치했지만 실행되지 않습니다')
      }
      let model = findWhisperModel()
      if (!model) {
        const dir = path.join(config.dataDir, 'models')
        await fsp.mkdir(dir, { recursive: true })
        model = path.join(dir, DEFAULT_MODEL)
        await download(`https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${DEFAULT_MODEL}`, model, (pct) =>
          set({ step: `받아쓰기 모델 내려받는 중 (${DEFAULT_MODEL}, 약 550MB)`, pct }),
        )
      }
      enableWhisper(model)
      setSetting('stt.autoEnabled', true)
      set({ running: false, step: '완료: 음성 인식을 켰습니다', pct: 1, done: true })
    } catch (e: any) {
      set({ running: false, error: e?.message ?? String(e) })
    }
  })()
  return whisperInstall!
}

function runEnv(cmd: string, args: string[], env: Record<string, string>, timeoutMs: number) {
  return run(cmd, args, { timeoutMs, env: { ...process.env, ...env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}` } }).catch((e) => ({
    code: -1,
    stdout: Buffer.alloc(0),
    stderr: String(e?.message ?? e),
  }))
}

/** 이어받기 없이 .part 로 받았다가 다 받으면 이름을 바꾼다 */
async function download(url: string, dest: string, onPct: (pct: number) => void) {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok || !res.body) throw new Error(`모델 내려받기 실패: ${res.status}`)
  const total = Number(res.headers.get('content-length') ?? 0)
  const part = `${dest}.part`
  const out = fs.createWriteStream(part)
  let got = 0
  let last = 0
  try {
    for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
      got += chunk.length
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r))
      if (total && Date.now() - last > 1000) {
        last = Date.now()
        onPct(got / total)
      }
    }
    await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())))
  } catch (e) {
    out.destroy()
    await fsp.rm(part, { force: true })
    throw e
  }
  if (total && got !== total) {
    await fsp.rm(part, { force: true })
    throw new Error('모델을 끝까지 받지 못했습니다')
  }
  await fsp.rename(part, dest)
}
