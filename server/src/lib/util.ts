import crypto from 'node:crypto'
import { customAlphabet } from 'nanoid'

const alpha = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 16)
export const newId = (prefix = '') => prefix + alpha()
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url')
export const sha256 = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex')
export const now = () => Date.now()

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message)
  }
}
export const badRequest = (m: string) => new HttpError(400, m, 'bad_request')
export const forbidden = (m = '권한이 없습니다') => new HttpError(403, m, 'forbidden')
export const notFound = (m = '찾을 수 없습니다') => new HttpError(404, m, 'not_found')

// ───────── 비밀번호 (scrypt) ─────────
export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16)
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 })
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`
}
export function verifyPassword(pw: string, stored: string | null | undefined): boolean {
  if (!stored) return false
  const [alg, saltB64, hashB64] = stored.split('$')
  if (alg !== 'scrypt') return false
  const expected = Buffer.from(hashB64, 'base64')
  const actual = crypto.scryptSync(pw, Buffer.from(saltB64, 'base64'), expected.length, { N: 16384, r: 8, p: 1 })
  return crypto.timingSafeEqual(expected, actual)
}

// ───────── 날짜 (회사 기준 시간대) ─────────
export const TZ = process.env.TZ_COMPANY ?? 'Asia/Seoul'
export function localDate(ts = Date.now(), tz = TZ): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    new Date(ts),
  )
}

export function sanitizeFileName(name: string): string {
  const cleaned = name
    .normalize('NFC')
    .replace(/[\/\\\0]/g, '_')
    .replace(/^\.+/, '_')
    .trim()
  return cleaned.slice(0, 200) || 'untitled'
}

export const AVATAR_COLORS = ['#ef4444', '#f97316', '#eab308', '#22c55e', '#14b8a6', '#0ea5e9', '#6366f1', '#a855f7', '#ec4899']
export const pickColor = (seed: string) => AVATAR_COLORS[parseInt(sha256(seed).slice(0, 6), 16) % AVATAR_COLORS.length]

export function chunkText(text: string, size = 1200, overlap = 150, maxChunks = 400): string[] {
  const clean = text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim()
  if (!clean) return []
  if (clean.length <= size) return [clean]
  const out: string[] = []
  let i = 0
  while (i < clean.length && out.length < maxChunks) {
    let end = Math.min(clean.length, i + size)
    if (end < clean.length) {
      // 문단 / 문장 경계에서 자르기
      const window = clean.slice(i, end)
      const cut = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('\n'), window.lastIndexOf('. '), window.lastIndexOf('다. '))
      if (cut > size * 0.5) end = i + cut + 1
    }
    out.push(clean.slice(i, end).trim())
    if (end >= clean.length) break
    i = Math.max(end - overlap, i + 1)
  }
  return out.filter(Boolean)
}

export function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

export function mimeKind(mime: string | undefined, name: string): string {
  const ext = name.toLowerCase().split('.').pop() ?? ''
  const m = mime ?? ''
  if (m.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'bmp', 'tif', 'tiff', 'avif', 'svg'].includes(ext))
    return 'image'
  if (m.startsWith('video/') || ['mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v', 'wmv', 'flv', 'mts', 'm2ts', '3gp'].includes(ext))
    return 'video'
  if (m.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wma', 'aiff', 'aif'].includes(ext)) return 'audio'
  if (ext === 'pdf' || m === 'application/pdf') return 'pdf'
  if (['doc', 'docx', 'rtf', 'odt', 'pages', 'hwp', 'hwpx', 'ppt', 'pptx', 'key', 'xls', 'xlsx', 'numbers', 'odp', 'ods'].includes(ext))
    return 'doc'
  if (['zip', 'tar', 'gz', 'tgz', '7z', 'rar', 'dmg', 'iso'].includes(ext)) return 'archive'
  if (m.startsWith('text/') || TEXT_EXT.has(ext)) return 'text'
  return 'other'
}

export const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'xml', 'yaml', 'yml', 'toml', 'ini', 'log', 'html', 'htm', 'css',
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'php',
  'sh', 'zsh', 'bash', 'sql', 'vue', 'svelte', 'dart', 'lua', 'r', 'scala', 'tex', 'srt', 'vtt', 'env', 'conf', 'gradle', 'dockerfile',
])

const MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', svg: 'image/svg+xml',
  avif: 'image/avif', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg',
  pdf: 'application/pdf', json: 'application/json', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', html: 'text/html',
  zip: 'application/zip', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  m3u8: 'application/vnd.apple.mpegurl', vtt: 'text/vtt', srt: 'text/plain',
}
export function guessMime(name: string): string {
  const ext = name.toLowerCase().split('.').pop() ?? ''
  return MIME[ext] ?? 'application/octet-stream'
}
