import { spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { config } from '../config'
import { settings } from './settings'

export interface RunResult {
  code: number
  stdout: Buffer
  stderr: string
}

export function run(cmd: string, args: string[], opts: { input?: Buffer | string; timeoutMs?: number; onStdout?: (s: string) => void; cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], cwd: opts.cwd, env: opts.env })
    const out: Buffer[] = []
    let err = ''
    let timer: NodeJS.Timeout | undefined
    if (opts.timeoutMs) timer = setTimeout(() => p.kill('SIGKILL'), opts.timeoutMs)
    p.stdout.on('data', (d: Buffer) => {
      out.push(d)
      opts.onStdout?.(d.toString())
    })
    p.stderr.on('data', (d: Buffer) => {
      err += d.toString()
      if (err.length > 200_000) err = err.slice(-100_000)
    })
    p.on('error', reject)
    p.on('close', (code) => {
      if (timer) clearTimeout(timer)
      resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err })
    })
    if (opts.input !== undefined) p.stdin.end(opts.input)
    else p.stdin.end()
  })
}

export async function runOk(cmd: string, args: string[], opts: Parameters<typeof run>[2] = {}) {
  const r = await run(cmd, args, opts)
  if (r.code !== 0) throw new Error(`${cmd} 실패 (code ${r.code}): ${r.stderr.slice(-1500)}`)
  return r
}

export interface ProbeInfo {
  duration: number // 초
  width?: number
  height?: number
  hasVideo: boolean
  hasAudio: boolean
  videoCodec?: string
  audioCodec?: string
  rotation?: number
  container?: string
}

export async function probe(file: string): Promise<ProbeInfo> {
  const r = await runOk('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeoutMs: 60_000 })
  const j = JSON.parse(r.stdout.toString())
  const v = j.streams?.find((s: any) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1)
  const a = j.streams?.find((s: any) => s.codec_type === 'audio')
  const rotation = Number(v?.side_data_list?.find((d: any) => d.rotation !== undefined)?.rotation ?? v?.tags?.rotate ?? 0)
  let width = v?.width
  let height = v?.height
  if (Math.abs(rotation) === 90 || Math.abs(rotation) === 270) [width, height] = [height, width]
  return {
    duration: Number(j.format?.duration ?? v?.duration ?? a?.duration ?? 0),
    width,
    height,
    hasVideo: !!v,
    hasAudio: !!a,
    videoCodec: v?.codec_name,
    audioCodec: a?.codec_name,
    rotation,
    container: j.format?.format_name,
  }
}

/** 이미지 → JPEG 버퍼 (최대 변). macOS에서는 sips 로 HEIC/RAW 도 처리 */
export async function imageToJpeg(file: string, maxSize = 896): Promise<Buffer> {
  const tmp = path.join(path.dirname(file), `.tmp-${process.pid}-${Math.random().toString(36).slice(2)}.jpg`)
  if (config.isMac) {
    const out = path.join(require_tmp(), path.basename(tmp))
    const r = await run('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '-Z', String(maxSize), file, '--out', out], { timeoutMs: 60_000 })
    if (r.code === 0 && fs.existsSync(out)) {
      const buf = await fsp.readFile(out)
      await fsp.rm(out, { force: true })
      return buf
    }
  }
  const r = await runOk(
    'ffmpeg',
    ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', `scale='min(${maxSize},iw)':'min(${maxSize},ih)':force_original_aspect_ratio=decrease`, '-q:v', '3', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'],
    { timeoutMs: 60_000 },
  )
  return r.stdout
}

let _tmp = ''
function require_tmp() {
  if (!_tmp) {
    _tmp = path.join(config.dataDir, 'tmp')
    fs.mkdirSync(_tmp, { recursive: true })
  }
  return _tmp
}

export async function videoFrameAt(file: string, sec: number, out: string, width = 640) {
  await runOk('ffmpeg', ['-v', 'error', '-y', '-ss', String(Math.max(0, sec)), '-i', file, '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '4', out], {
    timeoutMs: 60_000,
  })
}

/** 일정 간격 키프레임 추출. 반환: [{ path, sec }] */
export async function extractFrames(file: string, outDir: string, duration: number): Promise<{ path: string; sec: number }[]> {
  const ai = settings().ai
  let interval = Math.max(ai.videoFrameIntervalSec, 1)
  if (duration / interval > ai.maxVideoFrames) interval = duration / ai.maxVideoFrames
  await fsp.mkdir(outDir, { recursive: true })
  await runOk(
    'ffmpeg',
    ['-v', 'error', '-y', '-i', file, '-vf', `fps=1/${interval.toFixed(3)},scale='min(896,iw)':-2`, '-q:v', '4', path.join(outDir, 'f%05d.jpg')],
    { timeoutMs: Math.max(600_000, duration * 1000) },
  )
  const files = (await fsp.readdir(outDir)).filter((f) => f.endsWith('.jpg')).sort()
  // fps 필터 첫 프레임은 interval/2 근처
  return files.map((f, i) => ({ path: path.join(outDir, f), sec: i * interval + interval / 2 }))
}

/** 16kHz 모노 WAV 추출 */
export async function extractWav(file: string, out: string, start?: number, dur?: number) {
  const args = ['-v', 'error', '-y']
  if (start !== undefined) args.push('-ss', String(start))
  args.push('-i', file)
  if (dur !== undefined) args.push('-t', String(dur))
  args.push('-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', out)
  await runOk('ffmpeg', args, { timeoutMs: 3_600_000 })
}

/** 저용량 Opus(ogg) 로 변환 — 외부 STT API 업로드용 */
export async function toOpus(file: string, out: string, start?: number, dur?: number) {
  const args = ['-v', 'error', '-y']
  if (start !== undefined) args.push('-ss', String(start))
  args.push('-i', file)
  if (dur !== undefined) args.push('-t', String(dur))
  args.push('-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '24k', out)
  await runOk('ffmpeg', args, { timeoutMs: 3_600_000 })
}

/** WAV 버퍼를 seconds 단위로 잘라 base64 배열로 */
export function splitWav(buf: Buffer, segSec: number): { b64: string; start: number; end: number }[] {
  // 44바이트 표준 헤더 가정 (extractWav 출력). data 청크 위치를 찾는다.
  let off = 12
  let dataStart = 44
  let dataLen = buf.length - 44
  while (off < buf.length - 8) {
    const id = buf.toString('ascii', off, off + 4)
    const len = buf.readUInt32LE(off + 4)
    if (id === 'data') {
      dataStart = off + 8
      dataLen = Math.min(len, buf.length - dataStart)
      break
    }
    off += 8 + len
  }
  const rate = 16000
  const bytesPerSec = rate * 2
  const seg = Math.floor(segSec * bytesPerSec)
  const out: { b64: string; start: number; end: number }[] = []
  for (let p = 0; p < dataLen; p += seg) {
    const len = Math.min(seg, dataLen - p)
    if (len < bytesPerSec) break // 1초 미만 꼬리는 버림
    const header = Buffer.alloc(44)
    header.write('RIFF', 0)
    header.writeUInt32LE(36 + len, 4)
    header.write('WAVE', 8)
    header.write('fmt ', 12)
    header.writeUInt32LE(16, 16)
    header.writeUInt16LE(1, 20)
    header.writeUInt16LE(1, 22)
    header.writeUInt32LE(rate, 24)
    header.writeUInt32LE(bytesPerSec, 28)
    header.writeUInt16LE(2, 32)
    header.writeUInt16LE(16, 34)
    header.write('data', 36)
    header.writeUInt32LE(len, 40)
    const chunk = Buffer.concat([header, buf.subarray(dataStart + p, dataStart + p + len)])
    out.push({ b64: chunk.toString('base64'), start: p / bytesPerSec, end: (p + len) / bytesPerSec })
  }
  return out
}

/** 오디오 RMS 가 너무 낮은(무음) 구간인지 */
export function isSilent(b64Wav: string): boolean {
  const buf = Buffer.from(b64Wav, 'base64')
  let sum = 0
  let n = 0
  for (let i = 44; i + 1 < buf.length; i += 32) {
    const s = buf.readInt16LE(i)
    sum += s * s
    n++
  }
  return Math.sqrt(sum / Math.max(1, n)) < 120
}

/**
 * HLS 멀티 비트레이트 트랜스코딩 (Apple Silicon 하드웨어 인코더 h264_videotoolbox 우선).
 * outDir/master.m3u8 + v{n}/index.m3u8
 */
export async function transcodeHls(file: string, outDir: string, info: ProbeInfo, onProgress: (p: number) => void) {
  const s = settings().media
  const srcH = Math.min(info.height ?? 720, s.maxHeight)
  const ladder = [
    { h: 1080, vb: 5000, ab: 160 },
    { h: 720, vb: 2800, ab: 128 },
    { h: 480, vb: 1200, ab: 96 },
    { h: 360, vb: 700, ab: 96 },
  ]
  let renditions = ladder.filter((r) => r.h <= srcH + 8)
  if (!renditions.length) renditions = [{ h: Math.max(144, srcH - (srcH % 2)), vb: 600, ab: 96 }]
  renditions = renditions.slice(0, 3)
  await fsp.rm(outDir, { recursive: true, force: true })
  await fsp.mkdir(outDir, { recursive: true })

  const build = (hw: boolean) => {
    const args = ['-v', 'error', '-y', '-progress', 'pipe:1', '-nostats', '-i', file]
    const split = renditions.map((_, i) => `[v${i}]`).join('')
    const scales = renditions.map((r, i) => `[v${i}]scale=-2:${r.h},format=yuv420p[vo${i}]`).join(';')
    args.push('-filter_complex', `[0:v]split=${renditions.length}${split};${scales}`)
    renditions.forEach((r, i) => {
      args.push('-map', `[vo${i}]`)
      if (hw) args.push(`-c:v:${i}`, 'h264_videotoolbox', `-allow_sw:v:${i}`, '1', `-realtime:v:${i}`, '0')
      else args.push(`-c:v:${i}`, 'libx264', `-preset:v:${i}`, 'veryfast')
      args.push(`-b:v:${i}`, `${r.vb}k`, `-maxrate:v:${i}`, `${Math.round(r.vb * 1.4)}k`, `-bufsize:v:${i}`, `${r.vb * 2}k`)
      if (info.hasAudio) args.push('-map', '0:a:0', `-c:a:${i}`, 'aac', `-b:a:${i}`, `${r.ab}k`, `-ac:a:${i}`, '2')
    })
    args.push('-force_key_frames', 'expr:gte(t,n_forced*4)', '-sc_threshold', '0')
    args.push(
      '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod', '-hls_flags', 'independent_segments',
      '-hls_segment_type', 'mpegts', '-hls_segment_filename', path.join(outDir, 'v%v', 's%04d.ts'),
      '-master_pl_name', 'master.m3u8',
      '-var_stream_map', renditions.map((_, i) => (info.hasAudio ? `v:${i},a:${i}` : `v:${i}`)).join(' '),
      path.join(outDir, 'v%v', 'index.m3u8'),
    )
    return args
  }
  const onStdout = (chunk: string) => {
    const m = chunk.match(/out_time_us=(\d+)/g)
    if (m && info.duration > 0) {
      const us = Number(m[m.length - 1].split('=')[1])
      onProgress(Math.min(0.99, us / 1e6 / info.duration))
    }
  }
  const timeoutMs = Math.max(30 * 60_000, info.duration * 1000 * 4)
  let r = await run('ffmpeg', build(s.hwaccel), { onStdout, timeoutMs })
  if (r.code !== 0 && s.hwaccel) {
    // 하드웨어 인코더 실패 시 소프트웨어로 재시도
    await fsp.rm(outDir, { recursive: true, force: true })
    await fsp.mkdir(outDir, { recursive: true })
    r = await run('ffmpeg', build(false), { onStdout, timeoutMs })
  }
  if (r.code !== 0) throw new Error(`HLS 인코딩 실패: ${r.stderr.slice(-1500)}`)
  return renditions.map((r) => r.h)
}

/** 브라우저에서 재생 불가한 오디오 → AAC(m4a) */
export async function transcodeAudio(file: string, out: string) {
  await runOk('ffmpeg', ['-v', 'error', '-y', '-i', file, '-vn', '-c:a', 'aac', '-b:a', '160k', out], { timeoutMs: 3_600_000 })
}

export const BROWSER_AUDIO = new Set(['mp3', 'aac', 'opus', 'vorbis', 'flac', 'pcm_s16le', 'pcm_s24le'])
