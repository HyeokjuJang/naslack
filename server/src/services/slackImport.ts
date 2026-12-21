import fs from 'node:fs'
import { emojifyPlain, slackEmoji } from '../lib/emoji'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { q, insert, parseJSON } from '../db'
import { SYSTEM_USER_ID } from '../lib/auth'
import { badRequest, newId, now, randomToken } from '../lib/util'
import { sendToUser, sendToUsers } from '../lib/realtime'
import { NoRetryError } from '../lib/jobs'
import { createUser } from '../routes/auth'
import { createChannel, getOrCreateDm, postMessage } from './chat'
import { abs, ensureDirs, internalDir, moveIntoStorage, registerFile, spaceRoot, tmpDir, uniqueRel } from './storage'
import { imageToJpeg, run } from './ffmpeg'

/**
 * 슬랙 워크스페이스 내보내기(ZIP) 가져오기.
 *
 * 내보내기 구조:
 *   users.json, channels.json(공개), groups.json(비공개), mpims.json(그룹 DM), dms.json(1:1 DM)
 *   <채널이름 | DM id>/YYYY-MM-DD.json  ← 하루치 메시지 배열
 *
 * 여러 번 실행해도 안전하다: 사용자(slack_id/이메일), 채널(slack_id), 메시지((channel_id, slack_ts) UNIQUE)를
 * 기준으로 이미 있는 항목은 건너뛴다.
 */

// ───────── 타입 ─────────
export interface SlackImportOptions {
  fileId?: string
  downloadFiles: boolean
  slackToken?: string
  importDms: boolean
  channelFilter?: string[]
}

export type ImportStage = 'queued' | 'extract' | 'users' | 'channels' | 'scan' | 'messages' | 'finalize' | 'done' | 'cancelled' | 'error'

export interface ImportProgress {
  stage: ImportStage
  users: number
  usersCreated: number
  usersMatched: number
  channels: { done: number; total: number }
  messages: { done: number; total: number; imported: number; skipped: number }
  files: { done: number; failed: number; skipped: number }
  reactions: number
  currentChannel: string | null
  cancelRequested?: boolean
}

export interface ImportLogLine {
  t: number
  level: 'info' | 'warn' | 'error'
  text: string
}

export interface ImportRow {
  id: string
  kind: string
  status: string
  source_path: string | null
  options: string | null
  progress: string | null
  log: string | null
  error: string | null
  created_by: string | null
  created_at: number
  finished_at: number | null
}

interface SlackUser {
  id: string
  name?: string
  real_name?: string
  deleted?: boolean
  is_bot?: boolean
  is_app_user?: boolean
  is_restricted?: boolean
  is_ultra_restricted?: boolean
  tz?: string
  profile?: {
    display_name?: string
    real_name?: string
    email?: string
    title?: string
    phone?: string
    image_512?: string
    image_192?: string
    image_original?: string
    is_custom_image?: boolean
  }
}

interface SlackChannel {
  id: string
  name?: string
  created?: number
  creator?: string
  is_archived?: boolean
  is_general?: boolean
  members?: string[]
  topic?: { value?: string }
  purpose?: { value?: string }
  pins?: { id?: string; type?: string }[]
}

interface SlackFile {
  id?: string
  name?: string
  title?: string
  mimetype?: string
  size?: number
  created?: number
  mode?: string
  is_external?: boolean
  url_private?: string
  url_private_download?: string
  permalink?: string
}

interface SlackMessage {
  type?: string
  subtype?: string
  ts: string
  user?: string
  bot_id?: string
  username?: string
  bot_profile?: { name?: string }
  user_profile?: { real_name?: string; display_name?: string; name?: string }
  text?: string
  thread_ts?: string
  edited?: { ts?: string }
  reactions?: { name: string; users?: string[] }[]
  files?: SlackFile[]
  attachments?: any[]
  pinned_to?: string[]
  inviter?: string
  topic?: string
  purpose?: string
  name?: string
  old_name?: string
}

interface ChannelJob {
  slackId: string
  ourId: string
  label: string
  kind: 'public' | 'private' | 'dm' | 'group'
  folder: string | null
  dayFiles: string[]
  pins: Set<string>
}

interface SlackFileMeta {
  id: string | null
  name: string
  size?: number
  mime?: string
  status: 'pending' | 'failed' | 'hidden'
}

// ───────── 취소 / 진행 상황 ─────────
const cancelRequested = new Set<string>()
class CancelledError extends Error {}

export function requestCancel(id: string) {
  cancelRequested.add(id)
}

export function emptyProgress(stage: ImportStage = 'queued'): ImportProgress {
  return {
    stage,
    users: 0,
    usersCreated: 0,
    usersMatched: 0,
    channels: { done: 0, total: 0 },
    messages: { done: 0, total: 0, imported: 0, skipped: 0 },
    files: { done: 0, failed: 0, skipped: 0 },
    reactions: 0,
    currentChannel: null,
  }
}

const adminIds = () => q.all<{ id: string }>("SELECT id FROM users WHERE role IN ('owner','admin') AND active=1").map((r) => r.id)

/** 관리자에게만 진행 상황 전송 (비공개 채널 이름 등이 포함되므로 전체 브로드캐스트하지 않는다) */
export function notifyImport(id: string, progress: unknown, status: string) {
  sendToUsers(adminIds(), 'import.progress', { id, progress, status })
}

class Run {
  progress: ImportProgress
  log: ImportLogLine[]
  status = 'running'
  private lastFlush = 0
  private fileFailLogs = 0

  constructor(public id: string, row: ImportRow) {
    this.progress = emptyProgress('extract')
    this.log = parseJSON<ImportLogLine[]>(row.log, [])
  }

  private push(level: ImportLogLine['level'], text: string) {
    this.log.push({ t: now(), level, text })
    if (this.log.length > 200) this.log.splice(0, this.log.length - 200)
    if (level !== 'info') console.log(`[slack-import ${this.id}] ${text}`)
  }
  info(text: string) {
    this.push('info', text)
  }
  warn(text: string) {
    this.push('warn', text)
  }
  error(text: string) {
    this.push('error', text)
  }
  fileFailed(text: string) {
    this.progress.files.failed++
    if (this.fileFailLogs++ < 30) this.warn(text)
    else if (this.fileFailLogs === 31) this.warn('첨부 파일 실패가 많아 이후 실패는 기록을 생략합니다.')
  }

  stage(s: ImportStage) {
    this.progress.stage = s
    this.flush(true)
  }

  flush(force = false) {
    const t = now()
    if (!force && t - this.lastFlush < 1000) return
    this.lastFlush = t
    if (cancelRequested.has(this.id)) this.progress.cancelRequested = true
    q.run('UPDATE imports SET progress=?, log=? WHERE id=?', [JSON.stringify(this.progress), JSON.stringify(this.log), this.id])
    notifyImport(this.id, this.progress, this.status)
  }

  checkCancel() {
    if (cancelRequested.has(this.id)) throw new CancelledError('취소됨')
  }
}

// ───────── 텍스트 변환 (Slack mrkdwn → 이 앱의 mrkdwn) ─────────
export interface TextCtx {
  user(slackId: string): string | undefined
  userName(slackId: string): string | undefined
  channel(slackId: string): { id: string; name: string } | undefined
}

const ENTITIES: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&amp;': '&' }
const decodeEntities = (s: string) => s.replace(/&(lt|gt|amp);/g, (m) => ENTITIES[m])
const emojify = (s: string) => emojifyPlain(s)

function convertToken(inner: string, ctx: TextCtx): string {
  const bar = inner.indexOf('|')
  const head = bar >= 0 ? inner.slice(0, bar) : inner
  const label = bar >= 0 ? inner.slice(bar + 1) : ''
  if (head.startsWith('@')) {
    const sid = head.slice(1)
    const uid = ctx.user(sid)
    if (uid && uid !== SYSTEM_USER_ID) return `<@${uid}>`
    return `@${decodeEntities(label || ctx.userName(sid) || sid)}`
  }
  if (head.startsWith('#')) {
    const sid = head.slice(1)
    const ch = ctx.channel(sid)
    if (ch) return `<#${ch.id}|${ch.name}>`
    return `#${decodeEntities(label || sid)}`
  }
  if (head.startsWith('!')) {
    const cmd = head.slice(1)
    if (cmd === 'channel' || cmd === 'everyone') return '<!channel>'
    if (cmd === 'here') return '<!here>'
    if (cmd.startsWith('subteam^')) return decodeEntities(label || '@팀')
    if (cmd.startsWith('date^')) return decodeEntities(label)
    return decodeEntities(label || cmd)
  }
  // 링크 <url|label> / <url>: 토큰 구분자(<>|)를 깨지 않도록 &amp; 만 풀어준다
  const url = head.replace(/&amp;/g, '&')
  return label ? `<${url}|${label.replace(/&amp;/g, '&')}>` : `<${url}>`
}

function convertSegment(s: string, ctx: TextCtx, code: boolean): string {
  const plain = (t: string) => (code ? decodeEntities(t) : emojify(decodeEntities(t)))
  let out = ''
  let last = 0
  for (const m of s.matchAll(/<([^<>\n]*)>/g)) {
    out += plain(s.slice(last, m.index))
    out += convertToken(m[1], ctx)
    last = m.index! + m[0].length
  }
  return out + plain(s.slice(last))
}

/** 토큰(<@U..>, <#C..|name>, <!here>, <url|label>)을 우리 id 로 바꾸고, 나머지 텍스트의 HTML 엔티티를 푼다. */
export function convertSlackText(src: string | undefined | null, ctx: TextCtx): string {
  if (!src) return ''
  // 코드 블록/인라인 코드 안에서는 :이모지: 변환을 하지 않는다
  const parts = src.split(/(```[\s\S]*?```|`[^`\n]+`)/g)
  return parts.map((p, i) => convertSegment(p, ctx, i % 2 === 1)).join('')
}

// ───────── 유틸 ─────────
const tsToMs = (ts: string | undefined) => (ts ? Math.round(parseFloat(ts) * 1000) : 0)
const handleRe = /^[a-z0-9][a-z0-9._-]{1,30}$/

export function sanitizeHandle(s: string | undefined | null): string {
  if (!s) return ''
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '.')
    .replace(/[^a-z0-9._-]/g, '')
    .replace(/([._-])[._-]+/g, '$1')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 31)
    .replace(/[._-]+$/, '')
}

function uniqueHandle(candidates: (string | undefined | null)[], fallbackSeed: string): string {
  let base = ''
  for (const c of candidates) {
    const h = sanitizeHandle(c)
    if (handleRe.test(h)) {
      base = h
      break
    }
  }
  if (!base) base = sanitizeHandle(`user-${fallbackSeed}`) || `user-${newId().slice(0, 6)}`
  if (!handleRe.test(base)) base = `user-${newId().slice(0, 6)}`
  const taken = (h: string) => !!q.get('SELECT 1 FROM users WHERE handle=?', [h])
  if (!taken(base)) return base
  for (let i = 2; i < 10000; i++) {
    const suffix = `-${i}`
    const cand = base.slice(0, 31 - suffix.length).replace(/[._-]+$/, '') + suffix
    if (!taken(cand)) return cand
  }
  return `user-${newId().slice(0, 10)}`
}

function channelNameTaken(name: string) {
  return !!q.get("SELECT 1 FROM channels WHERE name=? AND kind IN ('public','private')", [name])
}
function uniqueChannelName(name: string) {
  if (!channelNameTaken(name)) return name
  for (let i = 1; i < 1000; i++) {
    const cand = `${name}-slack${i === 1 ? '' : i}`
    if (!channelNameTaken(cand)) return cand
  }
  return `${name}-${newId().slice(0, 6)}`
}

function safeChild(root: string, name: string | undefined): string | null {
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') return null
  const p = path.join(root, name)
  if (path.dirname(p) !== root) return null
  try {
    const st = fs.lstatSync(p)
    return st.isDirectory() && !st.isSymbolicLink() ? p : null
  } catch {
    return null
  }
}

async function readJsonFile<T>(p: string, fallback: T): Promise<T> {
  try {
    const st = await fsp.lstat(p)
    if (!st.isFile()) return fallback
    return JSON.parse(await fsp.readFile(p, 'utf8')) as T
  } catch (e: any) {
    if (e?.code === 'ENOENT') return fallback
    throw new Error(`${path.basename(p)} 파일을 읽을 수 없습니다: ${e?.message ?? e}`)
  }
}

async function listDayFiles(dir: string): Promise<string[]> {
  const ents = await fsp.readdir(dir, { withFileTypes: true })
  return ents
    .filter((e) => e.isFile() && /^\d{4}-\d{2}-\d{2}\.json$/.test(e.name))
    .map((e) => e.name)
    .sort()
    .map((n) => path.join(dir, n))
}

/** 압축을 풀었을 때 users.json 이 들어 있는 폴더 (최상위 또는 한 단계 아래) */
function findExportRoot(dir: string): string {
  if (fs.existsSync(path.join(dir, 'users.json'))) return dir
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && !e.name.startsWith('__MACOSX') && fs.existsSync(path.join(dir, e.name, 'users.json'))) return path.join(dir, e.name)
  }
  throw new NoRetryError('users.json 이 없습니다. 슬랙 워크스페이스 내보내기 ZIP 파일인지 확인하세요.')
}

const isSlackHost = (host: string) => /(^|\.)(slack\.com|slack-edge\.com|slack-files\.com|slack-imgs\.com)$/i.test(host)

/** 슬랙 파일을 임시 파일로 내려받는다. 내보내기 링크의 ?t= 토큰을 우선 쓰고, 없으면 Bearer 토큰. */
async function download(url: string, token: string | undefined, expectHtml: boolean, timeoutMs = 15 * 60_000): Promise<string> {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new Error('잘못된 URL')
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('지원하지 않는 URL')
  const headers: Record<string, string> = {}
  // 토큰은 슬랙 도메인에만 보낸다 (내보내기 파일에 들어 있는 임의의 주소로 토큰이 새지 않도록)
  if (!u.searchParams.has('t') && token && isSlackHost(u.hostname)) headers.authorization = `Bearer ${token}`
  const res = await fetch(u, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
  const ct = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (ct === 'text/html' && !expectHtml) {
    await res.body.cancel().catch(() => {})
    throw new Error('파일 대신 슬랙 로그인 페이지가 반환되었습니다 (토큰 필요)')
  }
  const tmp = path.join(tmpDir(), newId('slk_'))
  try {
    await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(tmp))
  } catch (e) {
    await fsp.rm(tmp, { force: true })
    throw e
  }
  return tmp
}

// ───────── 메시지 분류 ─────────
const SKIP_SUBTYPES = new Set([
  'message_changed',
  'message_deleted',
  'message_replied',
  'reply_broadcast',
  'pinned_item',
  'unpinned_item',
  'joiner_notification',
  'joiner_notification_for_inviter',
  'channel_posting_permissions',
  'sh_room_created',
  'sh_room_shared',
  'ekm_access_denied',
  'file_comment',
  'file_mention',
  'reminder_add',
  'reminder_delete',
])
const SYSTEM_SUBTYPES = new Set([
  'channel_join',
  'group_join',
  'channel_leave',
  'group_leave',
  'channel_topic',
  'group_topic',
  'channel_purpose',
  'group_purpose',
  'channel_name',
  'group_name',
  'channel_archive',
  'group_archive',
  'channel_unarchive',
  'group_unarchive',
  'bot_add',
  'bot_remove',
  'channel_convert_to_private',
  'channel_convert_to_public',
  'huddle_thread',
])

// ───────── 가져오기 본체 ─────────
export async function runSlackImport(importId: string) {
  const row = q.get<ImportRow>('SELECT * FROM imports WHERE id=?', [importId])
  if (!row || row.status === 'cancelled' || row.status === 'done') return
  const opts = parseJSON<SlackImportOptions>(row.options, { downloadFiles: false, importDms: false })
  const r = new Run(importId, row)
  if (r.log.some((l) => l.text.startsWith('압축을 푸는 중'))) r.info('──────── 다시 실행 ────────')
  q.run("UPDATE imports SET status='running', error=NULL, finished_at=NULL WHERE id=?", [importId])
  const work = path.join(tmpDir(), `slack_${importId}`)
  const touched = new Set<string>()
  const newMembers = new Map<string, Set<string>>() // userId → channelIds (실시간 알림용)
  let failure: unknown = null

  try {
    if (!row.source_path) throw new NoRetryError('원본 ZIP 경로가 없습니다')
    const zip = abs(row.source_path)
    if (!fs.existsSync(zip)) throw new NoRetryError(`원본 ZIP 파일이 없습니다: ${row.source_path}`)

    // 1) 압축 풀기
    r.info(`압축을 푸는 중: ${path.basename(zip)}`)
    r.stage('extract')
    await fsp.rm(work, { recursive: true, force: true })
    await fsp.mkdir(work, { recursive: true })
    const uz = await run('unzip', ['-q', '-o', zip, '-d', work], { timeoutMs: 6 * 3600_000 })
    if (uz.code > 1) throw new NoRetryError(`압축 해제 실패 (code ${uz.code}): ${uz.stderr.slice(-500)}`)
    const root = findExportRoot(work)
    r.checkCancel()

    // 2) 사용자
    r.stage('users')
    const ctx = await importUsers(root, r, opts)
    r.checkCancel()

    // 3) 채널
    r.stage('channels')
    const jobs = await importChannels(root, r, opts, ctx, newMembers)
    r.progress.channels.total = jobs.length
    r.checkCancel()

    // 4) 메시지 수 세기
    r.stage('scan')
    for (const job of jobs) {
      if (!job.folder) continue
      job.dayFiles = await listDayFiles(job.folder)
      for (const f of job.dayFiles) {
        const arr = await readJsonFile<unknown>(f, []).catch(() => [])
        if (Array.isArray(arr)) r.progress.messages.total += arr.filter((m: any) => m && typeof m.ts === 'string').length
      }
    }
    r.info(`채널 ${jobs.length}개, 메시지 ${r.progress.messages.total.toLocaleString()}개를 가져옵니다.`)

    // 5) 메시지
    r.stage('messages')
    for (const job of jobs) {
      r.checkCancel()
      r.progress.currentChannel = job.label
      r.flush(true)
      touched.add(job.ourId)
      await importChannelMessages(job, r, opts, ctx)
      r.progress.channels.done++
      r.flush(true)
    }
    r.progress.currentChannel = null
  } catch (e) {
    failure = e
  }

  // 6) 정리: 스레드 답글 수 / 채널 마지막 메시지 시각 (취소/오류여도 가져온 만큼은 정리)
  try {
    if (touched.size) {
      r.progress.stage = 'finalize'
      r.flush(true)
      for (const chId of touched) {
        finalizeChannel(chId)
        await new Promise((res) => setImmediate(res))
      }
    }
  } catch (e: any) {
    r.error(`정리 단계 오류: ${e?.message ?? e}`)
  }
  for (const [uid, chs] of newMembers) sendToUser(uid, 'channel.joined', { channelId: [...chs][0] })

  await fsp.rm(work, { recursive: true, force: true }).catch(() => {})
  cancelRequested.delete(importId)
  // 토큰은 작업이 끝나면 지운다
  const finalOpts = { ...opts, slackToken: undefined }

  const p = r.progress
  const summary = `사용자 ${p.users}명(신규 ${p.usersCreated}), 채널 ${p.channels.done}/${p.channels.total}, 메시지 ${p.messages.imported.toLocaleString()}개 가져옴 (건너뜀 ${p.messages.skipped.toLocaleString()}), 첨부 ${p.files.done}개 (실패 ${p.files.failed}, 생략 ${p.files.skipped}), 반응 ${p.reactions}개`
  let status: string
  let error: string | null = null
  if (!failure) {
    status = 'done'
    r.info(`완료 — ${summary}`)
  } else if (failure instanceof CancelledError) {
    status = 'cancelled'
    r.warn(`취소됨 — ${summary}`)
  } else {
    status = 'error'
    error = (failure as any)?.message ?? String(failure)
    r.error(`실패: ${error}`)
    console.error('[slack-import]', failure)
  }
  r.status = status
  p.stage = status as ImportStage
  p.cancelRequested = undefined
  p.currentChannel = null
  q.run('UPDATE imports SET status=?, error=?, finished_at=?, progress=?, log=?, options=? WHERE id=?', [
    status,
    error,
    now(),
    JSON.stringify(p),
    JSON.stringify(r.log),
    JSON.stringify(finalOpts),
    importId,
  ])
  notifyImport(importId, p, status)
}

// ───────── 사용자 ─────────
interface Ctx extends TextCtx {
  userMap: Map<string, string>
  botNames: Map<string, string>
  names: Map<string, string>
  channelMap: Map<string, { id: string; name: string }>
  resolveUser(slackId: string | undefined, profile?: SlackMessage['user_profile']): string
}

async function importUsers(root: string, r: Run, opts: SlackImportOptions): Promise<Ctx> {
  const list = await readJsonFile<SlackUser[]>(path.join(root, 'users.json'), [])
  if (!Array.isArray(list)) throw new NoRetryError('users.json 형식이 올바르지 않습니다')
  const userMap = new Map<string, string>()
  const botNames = new Map<string, string>()
  const names = new Map<string, string>()
  const channelMap = new Map<string, { id: string; name: string }>()
  userMap.set('USLACKBOT', SYSTEM_USER_ID)
  botNames.set('USLACKBOT', 'Slackbot')
  names.set('USLACKBOT', 'Slackbot')
  let bots = 0

  for (const u of list) {
    if (!u?.id) continue
    const p = u.profile ?? {}
    const name = (p.real_name || u.real_name || p.display_name || u.name || '').trim()
    names.set(u.id, (p.display_name || name || u.name || u.id).trim())
    if (u.id === 'USLACKBOT' || u.is_bot || u.is_app_user) {
      userMap.set(u.id, SYSTEM_USER_ID)
      botNames.set(u.id, name || u.name || 'bot')
      bots++
      continue
    }
    const email = typeof p.email === 'string' && p.email.includes('@') ? p.email.trim().toLowerCase() : null
    let existing = q.get<{ id: string; slack_id: string | null }>('SELECT id, slack_id FROM users WHERE slack_id=?', [u.id])
    if (!existing && email) {
      existing = q.get<{ id: string; slack_id: string | null }>('SELECT id, slack_id FROM users WHERE email=?', [email])
      if (existing && !existing.slack_id) {
        try {
          q.run('UPDATE users SET slack_id=? WHERE id=?', [u.id, existing.id])
        } catch {}
      }
    }
    if (existing) {
      userMap.set(u.id, existing.id)
      r.progress.usersMatched++
      r.progress.users++
      continue
    }
    const handle = uniqueHandle([p.display_name, u.name, email?.split('@')[0], name], u.id)
    try {
      const id = createUser({
        email,
        handle,
        name: name || handle,
        role: u.is_restricted || u.is_ultra_restricted ? 'guest' : 'member',
        title: p.title || undefined,
        slackId: u.id,
        active: !u.deleted,
      })
      if (u.tz && validTz(u.tz)) q.run('UPDATE users SET timezone=? WHERE id=?', [u.tz, id])
      if (p.phone) q.run('UPDATE users SET phone=? WHERE id=?', [p.phone, id])
      userMap.set(u.id, id)
      r.progress.usersCreated++
      r.progress.users++
      if (opts.downloadFiles) await importAvatar(id, p).catch(() => {})
    } catch (e: any) {
      r.warn(`사용자 ${name || u.name || u.id} 를 만들지 못했습니다: ${e?.message ?? e}`)
    }
    if (r.progress.users % 50 === 0) {
      r.flush()
      await new Promise((res) => setImmediate(res))
    }
  }
  r.info(`사용자 ${r.progress.users}명 (신규 ${r.progress.usersCreated}, 기존 계정 연결 ${r.progress.usersMatched}), 봇 ${bots}개`)

  const dbUserCache = new Map<string, string | null>()
  const ctx: Ctx = {
    userMap,
    botNames,
    names,
    channelMap,
    user(sid) {
      const m = userMap.get(sid)
      if (m) return m
      if (!dbUserCache.has(sid)) dbUserCache.set(sid, q.get<{ id: string }>('SELECT id FROM users WHERE slack_id=?', [sid])?.id ?? null)
      return dbUserCache.get(sid) ?? undefined
    },
    userName: (sid) => names.get(sid),
    channel(sid) {
      const m = channelMap.get(sid)
      if (m) return m
      const c = q.get<{ id: string; name: string | null; kind: string }>('SELECT id, name, kind FROM channels WHERE slack_id=?', [sid])
      if (c && c.name && (c.kind === 'public' || c.kind === 'private')) {
        const v = { id: c.id, name: c.name }
        channelMap.set(sid, v)
        return v
      }
      return undefined
    },
    resolveUser(sid, profile) {
      if (!sid) return SYSTEM_USER_ID
      const m = ctx.user(sid)
      if (m) return m
      // users.json 에 없는 사용자(외부 조직 공유 채널 등): 비활성 계정으로 만들어 작성자를 보존
      if (!profile) return SYSTEM_USER_ID
      const name = (profile.real_name || profile.display_name || profile.name || sid).trim()
      try {
        const id = createUser({ handle: uniqueHandle([profile.display_name, profile.name, name], sid), name, slackId: sid, active: false })
        userMap.set(sid, id)
        names.set(sid, name)
        r.progress.usersCreated++
        r.progress.users++
        r.info(`users.json 에 없는 사용자 ${name} 를 비활성 계정으로 추가했습니다.`)
        return id
      } catch {
        userMap.set(sid, SYSTEM_USER_ID)
        return SYSTEM_USER_ID
      }
    },
  }
  return ctx
}

function validTz(tz: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

async function importAvatar(userId: string, p: NonNullable<SlackUser['profile']>) {
  const url = p.image_512 || p.image_192 || p.image_original
  if (!url || p.is_custom_image === false || /gravatar\.com|\/avatars\/ava_/.test(url)) return
  const tmp = await download(url, undefined, false, 30_000)
  try {
    const jpg = await imageToJpeg(tmp, 256)
    await fsp.writeFile(path.join(internalDir('avatars'), `${userId}.jpg`), jpg)
    q.run('UPDATE users SET avatar_file_id=? WHERE id=?', [`av_${now()}`, userId])
  } finally {
    await fsp.rm(tmp, { force: true })
  }
}

// ───────── 채널 ─────────
async function importChannels(root: string, r: Run, opts: SlackImportOptions, ctx: Ctx, newMembers: Map<string, Set<string>>): Promise<ChannelJob[]> {
  // undefined → 전체, [] → 공개/비공개 채널 없음 (DM 만)
  const filter = Array.isArray(opts.channelFilter) ? new Set(opts.channelFilter.map((s) => s.trim().replace(/^#/, '').toLowerCase())) : null
  const pass = (c: SlackChannel) => !filter || filter.has(c.id.toLowerCase()) || (!!c.name && filter.has(c.name.toLowerCase()))
  const jobs: ChannelJob[] = []

  const humanMembers = (ids: string[] | undefined) => {
    const out: string[] = []
    for (const sid of ids ?? []) {
      const uid = ctx.user(sid)
      if (uid && uid !== SYSTEM_USER_ID && !out.includes(uid)) out.push(uid)
    }
    return out
  }
  const addMembers = (chId: string, userIds: string[], adminId?: string) => {
    for (const uid of userIds) {
      const res = q.run('INSERT OR IGNORE INTO channel_members(channel_id,user_id,role,joined_at) VALUES(?,?,?,?)', [
        chId,
        uid,
        uid === adminId ? 'admin' : 'member',
        now(),
      ])
      if (res.changes) {
        if (!newMembers.has(uid)) newMembers.set(uid, new Set())
        newMembers.get(uid)!.add(chId)
      }
    }
  }

  // 공개 / 비공개 채널
  const sets: [string, 'public' | 'private'][] = [
    ['channels.json', 'public'],
    ['groups.json', 'private'],
  ]
  for (const [file, kind] of sets) {
    const list = await readJsonFile<SlackChannel[]>(path.join(root, file), [])
    if (!Array.isArray(list)) continue
    for (const c of list) {
      if (!c?.id || !c.name || !pass(c)) continue
      const members = humanMembers(c.members)
      const creator = c.creator ? ctx.user(c.creator) : undefined
      const creatorId = creator && creator !== SYSTEM_USER_ID ? creator : undefined
      let ourId: string
      let ourName: string
      const existing = q.get<{ id: string; name: string }>('SELECT id, name FROM channels WHERE slack_id=?', [c.id])
      if (existing) {
        ourId = existing.id
        ourName = existing.name
      } else {
        // 슬랙 기본 채널(#general/#random)은 이 앱의 기본 채널과 합친다
        const def =
          kind === 'public' && (c.name === 'general' || c.name === 'random')
            ? q.get<{ id: string; name: string }>("SELECT id, name FROM channels WHERE name=? AND kind='public' AND slack_id IS NULL", [c.name])
            : undefined
        if (def) {
          q.run('UPDATE channels SET slack_id=?, topic=coalesce(topic, ?), description=coalesce(description, ?) WHERE id=?', [
            c.id,
            convertSlackText(c.topic?.value, ctx) || null,
            convertSlackText(c.purpose?.value, ctx) || null,
            def.id,
          ])
          ourId = def.id
          ourName = def.name
          r.info(`#${c.name} 은 기존 #${def.name} 채널에 합칩니다.`)
        } else {
          ourName = uniqueChannelName(c.name.trim().toLowerCase().replace(/\s+/g, '-'))
          const createdBy = creatorId ?? SYSTEM_USER_ID
          ourId = createChannel({
            name: ourName,
            kind,
            createdBy,
            topic: convertSlackText(c.topic?.value, ctx) || undefined,
            description: convertSlackText(c.purpose?.value, ctx) || undefined,
            members: [],
            slackId: c.id,
            createdAt: c.created ? c.created * 1000 : undefined,
          })
          // createChannel 은 만든 사람을 멤버로 넣는다 — 슬랙에서 이미 나간 사람/시스템이면 뺀다
          if (createdBy === SYSTEM_USER_ID || !members.includes(createdBy)) q.run('DELETE FROM channel_members WHERE channel_id=? AND user_id=?', [ourId, createdBy])
          if (c.is_archived) q.run('UPDATE channels SET archived=1 WHERE id=?', [ourId])
          if (ourName !== c.name) r.warn(`채널 이름 #${c.name} 이 이미 있어 #${ourName} 으로 만들었습니다.`)
        }
      }
      addMembers(ourId, members, creatorId)
      ctx.channelMap.set(c.id, { id: ourId, name: ourName })
      jobs.push({
        slackId: c.id,
        ourId,
        label: `#${ourName}`,
        kind,
        folder: safeChild(root, c.name) ?? safeChild(root, c.id),
        dayFiles: [],
        pins: new Set((c.pins ?? []).map((p) => p.id).filter((x): x is string => !!x)),
      })
    }
  }

  // DM / 그룹 DM
  if (opts.importDms) {
    const dmSets: [string, 'dm' | 'group'][] = [
      ['mpims.json', 'group'],
      ['dms.json', 'dm'],
    ]
    for (const [file, kind] of dmSets) {
      const list = await readJsonFile<SlackChannel[]>(path.join(root, file), [])
      if (!Array.isArray(list)) continue
      for (const c of list) {
        if (!c?.id) continue
        const members = humanMembers(c.members)
        if (members.length < 2) {
          r.info(`DM ${c.name ?? c.id}: 사람 참여자가 2명 미만(봇과의 대화 등)이라 건너뜁니다.`)
          continue
        }
        let ourId = q.get<{ id: string }>('SELECT id FROM channels WHERE slack_id=?', [c.id])?.id
        if (!ourId) {
          const fresh = !q.get('SELECT 1 FROM channels WHERE dm_key=?', [[...members].sort().join(',')])
          ourId = getOrCreateDm(members)
          try {
            q.run('UPDATE channels SET slack_id=? WHERE id=? AND slack_id IS NULL', [c.id, ourId])
          } catch {}
          if (fresh && c.created) q.run('UPDATE channels SET created_at=? WHERE id=?', [c.created * 1000, ourId])
        }
        addMembers(ourId, members)
        const names = members.map((u) => q.get<{ name: string }>('SELECT name FROM users WHERE id=?', [u])?.name ?? '?')
        jobs.push({
          slackId: c.id,
          ourId,
          label: `${kind === 'dm' ? 'DM' : '그룹 DM'}: ${names.join(', ')}`,
          kind: members.length > 2 ? 'group' : 'dm',
          folder: safeChild(root, c.name) ?? safeChild(root, c.id),
          dayFiles: [],
          pins: new Set(),
        })
      }
    }
  }
  const pub = jobs.filter((j) => j.kind === 'public').length
  const priv = jobs.filter((j) => j.kind === 'private').length
  r.info(`채널 준비 완료: 공개 ${pub}개, 비공개 ${priv}개, DM ${jobs.length - pub - priv}개`)
  return jobs
}

// ───────── 메시지 ─────────
interface Prepared {
  ts: string
  createdAt: number
  userId: string
  kind: 'user' | 'system' | 'bot'
  text: string
  parentTs: string | null
  alsoChannel: boolean
  meta: Record<string, unknown>
  fileIds: string[]
  editedAt: number | null
  pinned: boolean
  deleted: boolean
  reactions: { name: string; users?: string[] }[]
}

function attachmentsText(atts: any[] | undefined, ctx: Ctx): string {
  if (!Array.isArray(atts)) return ''
  const out: string[] = []
  for (const a of atts) {
    if (!a || typeof a !== 'object') continue
    const share = a.is_share || a.is_msg_unfurl
    // 링크 미리보기(언퍼를)는 본문에 이미 링크가 있으므로 생략
    if ((a.from_url || a.original_url) && !share) continue
    const lines: string[] = []
    if (a.pretext) lines.push(convertSlackText(a.pretext, ctx))
    const title = a.title ? (a.title_link ? `<${a.title_link}|${a.title}>` : a.title) : ''
    const body = convertSlackText(a.text || (!title && !a.pretext ? a.fallback : ''), ctx)
    if (share) {
      const author = a.author_name || a.author_subname
      const quoted = `${author ? `*${author}*\n` : ''}${body}`
      if (quoted.trim()) lines.push(quoted.split('\n').map((l: string) => `> ${l}`).join('\n'))
    } else {
      if (title) lines.push(`*${convertSlackText(title, ctx)}*`)
      if (body) lines.push(body)
      for (const f of Array.isArray(a.fields) ? a.fields : []) {
        if (f?.title || f?.value) lines.push(`*${convertSlackText(f.title ?? '', ctx)}*: ${convertSlackText(f.value ?? '', ctx)}`)
      }
    }
    if (lines.length) out.push(lines.join('\n'))
  }
  return out.join('\n')
}

function systemText(st: string, m: SlackMessage, ctx: Ctx, fallback: string): string {
  switch (st) {
    case 'channel_join':
    case 'group_join': {
      const inv = m.inviter ? ctx.user(m.inviter) : undefined
      return inv && inv !== SYSTEM_USER_ID ? `<@${inv}> 님의 초대로 채널에 참여했습니다.` : '채널에 참여했습니다.'
    }
    case 'channel_leave':
    case 'group_leave':
      return '채널에서 나갔습니다.'
    case 'channel_topic':
    case 'group_topic':
      return m.topic ? `채널 주제를 "${convertSlackText(m.topic, ctx)}"(으)로 변경했습니다.` : '채널 주제를 지웠습니다.'
    case 'channel_purpose':
    case 'group_purpose':
      return m.purpose ? `채널 설명을 "${convertSlackText(m.purpose, ctx)}"(으)로 변경했습니다.` : '채널 설명을 지웠습니다.'
    case 'channel_name':
    case 'group_name':
      return `채널 이름을 #${m.old_name ?? ''} 에서 #${m.name ?? ''}(으)로 변경했습니다.`
    case 'channel_archive':
    case 'group_archive':
      return '채널을 보관했습니다.'
    case 'channel_unarchive':
    case 'group_unarchive':
      return '채널 보관을 해제했습니다.'
    case 'huddle_thread':
      return fallback || '허들을 진행했습니다.'
  }
  return fallback
}

function prepareMessage(m: SlackMessage, job: ChannelJob, ctx: Ctx, threadParents: Set<string>): { p: Prepared; files: SlackFile[]; hidden: number } | null {
  const st = m.subtype ?? ''
  if (SKIP_SUBTYPES.has(st)) return null
  const createdAt = tsToMs(m.ts)
  const parentTs = m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : null
  const base: Prepared = {
    ts: m.ts,
    createdAt,
    userId: SYSTEM_USER_ID,
    kind: 'user',
    text: '',
    parentTs,
    alsoChannel: st === 'thread_broadcast',
    meta: {},
    fileIds: [],
    editedAt: m.edited?.ts ? tsToMs(m.edited.ts) : null,
    pinned: (m.pinned_to ?? []).includes(job.slackId) || job.pins.has(m.ts),
    deleted: false,
    reactions: Array.isArray(m.reactions) ? m.reactions : [],
  }
  if (st === 'tombstone') {
    // 삭제된 원글: 답글이 달려 있으면 스레드를 유지하기 위해 '삭제된 메시지'로 남긴다
    if (!threadParents.has(m.ts)) return null
    return { p: { ...base, parentTs: null, deleted: true, reactions: [], pinned: false }, files: [], hidden: 0 }
  }

  const isBot = st === 'bot_message' || (m.user ? ctx.botNames.has(m.user) : !!m.bot_id)
  if (isBot) {
    base.kind = 'bot'
    base.userId = SYSTEM_USER_ID
    base.meta.botName = m.username || m.bot_profile?.name || (m.user ? ctx.botNames.get(m.user) : undefined) || 'bot'
  } else {
    base.userId = ctx.resolveUser(m.user, m.user_profile)
    if (base.userId === SYSTEM_USER_ID) {
      base.kind = 'bot'
      base.meta.botName = m.user_profile?.real_name || (m.user ? ctx.names.get(m.user) : undefined) || m.user || '알 수 없는 사용자'
    }
  }

  let text = convertSlackText(m.text, ctx)
  if (SYSTEM_SUBTYPES.has(st)) {
    base.kind = 'system'
    text = systemText(st, m, ctx, text)
  } else {
    if (st === 'me_message' && text) text = `_${text}_`
    const extra = attachmentsText(m.attachments, ctx)
    if (extra) text = text ? `${text}\n${extra}` : extra
  }

  // 첨부 파일
  const files: SlackFile[] = []
  const slackFiles: SlackFileMeta[] = []
  for (const f of Array.isArray(m.files) ? m.files : []) {
    if (!f) continue
    const name = f.name || f.title || f.id || 'file'
    if (f.mode === 'tombstone' || f.mode === 'hidden_by_limit') {
      slackFiles.push({ id: f.id ?? null, name, status: 'hidden' })
      continue
    }
    if (f.mode === 'external' || f.is_external) {
      const link = f.url_private || f.permalink
      if (link) text = `${text ? text + '\n' : ''}<${link}|${f.title || name}>`
      continue
    }
    files.push(f)
  }
  if (slackFiles.length) base.meta.slackFiles = slackFiles

  base.text = text
  if (!text.trim() && !files.length && !slackFiles.length && base.kind !== 'system') return null
  return { p: base, files, hidden: slackFiles.length }
}

async function fetchSlackFile(f: SlackFile, job: ChannelJob, ownerId: string, opts: SlackImportOptions): Promise<string> {
  const url = f.url_private_download || f.url_private
  if (!url) throw new Error('다운로드 주소가 없습니다')
  const name = f.name || f.title || f.id || 'file'
  const tmp = await download(url, opts.slackToken, /\.html?$/i.test(name) || f.mimetype === 'text/html')
  try {
    const dir = `${spaceRoot('channel', job.ourId)}/slack`
    ensureDirs(dir, null)
    const rel = uniqueRel(dir, name)
    await moveIntoStorage(tmp, rel)
    if (f.created) {
      const t = new Date(f.created * 1000)
      await fsp.utimes(abs(rel), t, t).catch(() => {})
    }
    return registerFile(rel, { ownerId: ownerId === SYSTEM_USER_ID ? null : ownerId, mime: f.mimetype }).id
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {})
  }
}

/** 첨부 파일들을 받아 fileIds 에 넣고, 실패/미수신 항목은 meta.slackFiles 에 남긴다 (다시 실행하면 재시도). */
async function handleFiles(files: SlackFile[], p: Prepared, job: ChannelJob, r: Run, opts: SlackImportOptions) {
  const pending: SlackFileMeta[] = (p.meta.slackFiles as SlackFileMeta[] | undefined) ?? []
  for (const f of files) {
    const name = f.name || f.title || f.id || 'file'
    if (!opts.downloadFiles) {
      pending.push({ id: f.id ?? null, name, size: f.size, mime: f.mimetype, status: 'pending' })
      r.progress.files.skipped++
      continue
    }
    try {
      p.fileIds.push(await fetchSlackFile(f, job, p.userId, opts))
      r.progress.files.done++
    } catch (e: any) {
      pending.push({ id: f.id ?? null, name, size: f.size, mime: f.mimetype, status: 'failed' })
      r.fileFailed(`첨부 파일 ${name} (${job.label}) 받기 실패: ${e?.message ?? e}`)
    }
  }
  if (pending.length) p.meta.slackFiles = pending
}

/** 이미 가져온 메시지의 실패/미수신 첨부를 다시 받는다 */
async function retryFiles(messageId: string, m: SlackMessage, job: ChannelJob, r: Run, opts: SlackImportOptions) {
  const row = q.get<{ meta: string | null; user_id: string }>('SELECT meta, user_id FROM messages WHERE id=?', [messageId])
  if (!row) return
  const meta = parseJSON<Record<string, any>>(row.meta, {})
  const list: SlackFileMeta[] = Array.isArray(meta.slackFiles) ? meta.slackFiles : []
  if (!list.some((x) => x.status === 'pending' || x.status === 'failed')) return
  const added: string[] = []
  const keep: SlackFileMeta[] = []
  for (const x of list) {
    const f = x.status !== 'hidden' && x.id ? (m.files ?? []).find((ff) => ff?.id === x.id) : undefined
    if (!f) {
      keep.push(x)
      continue
    }
    try {
      added.push(await fetchSlackFile(f, job, row.user_id, opts))
      r.progress.files.done++
    } catch (e: any) {
      keep.push({ ...x, status: 'failed' })
      r.fileFailed(`첨부 파일 ${x.name} (${job.label}) 다시 받기 실패: ${e?.message ?? e}`)
    }
  }
  if (!added.length) return
  meta.files = [...(Array.isArray(meta.files) ? meta.files : []), ...added]
  if (keep.length) meta.slackFiles = keep
  else delete meta.slackFiles
  q.tx(() => {
    q.run('UPDATE messages SET meta=? WHERE id=?', [JSON.stringify(meta), messageId])
    for (const fid of added) q.run('UPDATE files SET message_id=? WHERE id=? AND message_id IS NULL', [messageId, fid])
  })
}

async function loadChannelMessages(job: ChannelJob, r: Run): Promise<{ msgs: SlackMessage[]; raw: number }> {
  const byTs = new Map<string, SlackMessage>()
  let raw = 0
  for (const f of job.dayFiles) {
    let arr: unknown
    try {
      arr = await readJsonFile<unknown>(f, [])
    } catch (e: any) {
      r.warn(`${job.label} ${path.basename(f)}: ${e?.message ?? e}`)
      continue
    }
    if (!Array.isArray(arr)) continue
    for (const m of arr as SlackMessage[]) {
      if (!m || typeof m.ts !== 'string') continue
      raw++
      if (!/^\d+(\.\d+)?$/.test(m.ts)) continue
      // 같은 ts 가 중복되면 (메시지 수정 이력 등) 마지막 것을 쓴다
      byTs.set(m.ts, m)
    }
  }
  // ts 순으로 정렬하면 원글이 항상 답글보다 먼저 온다 (답글 ts > thread_ts)
  const msgs = [...byTs.values()].sort((a, b) => parseFloat(a.ts) - parseFloat(b.ts) || a.ts.localeCompare(b.ts))
  return { msgs, raw }
}

async function importChannelMessages(job: ChannelJob, r: Run, opts: SlackImportOptions, ctx: Ctx) {
  if (!job.folder) {
    r.info(`${job.label}: 메시지 폴더가 없어 채널만 만들었습니다.`)
    return
  }
  const { msgs, raw } = await loadChannelMessages(job, r)
  // 중복/잘못된 ts 로 빠진 개수만큼 진행률 보정
  r.progress.messages.done += raw - msgs.length
  r.progress.messages.skipped += raw - msgs.length
  const tsMap = new Map<string, string>()
  for (const row of q.all<{ slack_ts: string; id: string }>('SELECT slack_ts, id FROM messages WHERE channel_id=? AND slack_ts IS NOT NULL', [job.ourId]))
    tsMap.set(row.slack_ts, row.id)
  const threadParents = new Set<string>()
  for (const m of msgs) if (m.thread_ts && m.thread_ts !== m.ts) threadParents.add(m.thread_ts)

  let imported = 0
  let skipped = 0
  const CHUNK = 100
  for (let i = 0; i < msgs.length; i += CHUNK) {
    // 큰 채널을 처리하는 동안에도 다른 요청(취소 등)을 받을 수 있게 이벤트 루프에 양보
    await new Promise((res) => setImmediate(res))
    r.checkCancel()
    const chunk = msgs.slice(i, i + CHUNK)
    const ready: Prepared[] = []
    for (const m of chunk) {
      const existing = tsMap.get(m.ts)
      if (existing) {
        skipped++
        if (opts.downloadFiles && m.files?.length) await retryFiles(existing, m, job, r, opts)
        continue
      }
      const prep = prepareMessage(m, job, ctx, threadParents)
      if (!prep) {
        skipped++
        continue
      }
      r.progress.files.skipped += prep.hidden // 슬랙 요금제 제한 등으로 숨겨진 파일
      if (prep.files.length) await handleFiles(prep.files, prep.p, job, r, opts)
      ready.push(prep.p)
    }
    q.tx(() => {
      for (const p of ready) {
        const parentId = p.parentTs ? tsMap.get(p.parentTs) ?? null : null
        if (p.parentTs && !parentId) p.meta.slackThreadTs = p.parentTs // 원글이 내보내기에 없음 → 일반 메시지로
        const row = postMessage({
          channelId: job.ourId,
          userId: p.userId,
          text: p.text,
          parentId,
          fileIds: p.fileIds,
          kind: p.kind,
          meta: Object.keys(p.meta).length ? p.meta : undefined,
          createdAt: p.createdAt,
          slackTs: p.ts,
          alsoChannel: p.alsoChannel && !!parentId,
          silent: true,
        })
        tsMap.set(p.ts, row.id)
        if (p.editedAt || p.pinned || p.deleted)
          q.run('UPDATE messages SET edited_at=coalesce(?, edited_at), pinned=?, deleted=? WHERE id=?', [p.editedAt, p.pinned ? 1 : 0, p.deleted ? 1 : 0, row.id])
        for (const rx of p.reactions) {
          if (!rx?.name) continue
          const emoji = slackEmoji(rx.name)
          for (const su of rx.users ?? []) {
            const uid = ctx.user(su)
            if (!uid) continue
            const res = q.run('INSERT OR IGNORE INTO reactions(message_id,user_id,emoji,created_at) VALUES(?,?,?,?)', [row.id, uid, emoji, p.createdAt])
            r.progress.reactions += res.changes
          }
        }
        imported++
      }
    })
    r.progress.messages.done += chunk.length
    r.progress.messages.imported += ready.length
    r.progress.messages.skipped += chunk.length - ready.length
    r.flush()
  }
  // 고정 메시지 (channels.json 의 pins)
  for (const ts of job.pins) q.run('UPDATE messages SET pinned=1 WHERE channel_id=? AND slack_ts=?', [job.ourId, ts])
  r.info(`${job.label}: ${imported.toLocaleString()}개 가져옴${skipped ? `, ${skipped.toLocaleString()}개 건너뜀 (이미 있음/시스템 이벤트)` : ''}`)
}

/** 스레드 답글 수 / 마지막 답글 시각 / 참여자, 채널 마지막 메시지 시각을 다시 계산한다. */
export function finalizeChannel(chId: string) {
  q.tx(() => {
    const parents = q.all<{ id: string }>('SELECT DISTINCT parent_id id FROM messages WHERE channel_id=? AND parent_id IS NOT NULL', [chId])
    for (const p of parents) {
      const reps = q.all<{ user_id: string; created_at: number }>('SELECT user_id, created_at FROM messages WHERE parent_id=? AND deleted=0 ORDER BY created_at', [p.id])
      const users: string[] = []
      for (const x of reps) if (!users.includes(x.user_id)) users.push(x.user_id)
      q.run('UPDATE messages SET reply_count=?, last_reply_at=?, reply_users=? WHERE id=?', [
        reps.length,
        reps.length ? reps[reps.length - 1].created_at : null,
        JSON.stringify(users.slice(-5)),
        p.id,
      ])
    }
    q.run('UPDATE channels SET last_message_at=(SELECT max(created_at) FROM messages WHERE channel_id=? AND deleted=0) WHERE id=?', [chId, chId])
    // 가져온 과거 대화는 읽은 것으로 처리 (수천 개의 '안 읽음' 방지)
    const lastImported = q.get<{ t: number | null }>('SELECT max(created_at) t FROM messages WHERE channel_id=? AND slack_ts IS NOT NULL', [chId])?.t
    if (lastImported) q.run('UPDATE channel_members SET last_read_at=max(last_read_at, ?) WHERE channel_id=?', [lastImported, chId])
  })
}

// ───────── 미리보기 (가져오기 전에 ZIP 내용 확인) ─────────
export async function inspectSlackZip(zipAbs: string) {
  const list = await run('unzip', ['-Z1', zipAbs], { timeoutMs: 120_000 })
  if (list.code !== 0) throw badRequest('ZIP 파일을 읽을 수 없습니다')
  const entries = list.stdout
    .toString('utf8')
    .split('\n')
    .map((s) => s.replace(/\r$/, ''))
    .filter(Boolean)
  const usersEntry = entries
    .filter((e) => (e === 'users.json' || e.endsWith('/users.json')) && !e.startsWith('__MACOSX'))
    .sort((a, b) => a.length - b.length)[0]
  if (!usersEntry) throw badRequest('users.json 이 없습니다. 슬랙 워크스페이스 내보내기 ZIP 파일인지 확인하세요.')
  const prefix = usersEntry.slice(0, usersEntry.length - 'users.json'.length)
  const entrySet = new Set(entries)
  const readEntry = async <T>(name: string): Promise<T[]> => {
    if (!entrySet.has(prefix + name)) return []
    const r = await run('unzip', ['-p', zipAbs, prefix + name], { timeoutMs: 120_000 })
    if (r.code !== 0) return []
    try {
      const v = JSON.parse(r.stdout.toString('utf8'))
      return Array.isArray(v) ? v : []
    } catch {
      return []
    }
  }
  const dayCount = new Map<string, number>()
  for (const e of entries) {
    if (!e.startsWith(prefix)) continue
    const m = e.slice(prefix.length).match(/^([^/]+)\/\d{4}-\d{2}-\d{2}\.json$/)
    if (m) dayCount.set(m[1], (dayCount.get(m[1]) ?? 0) + 1)
  }
  const users = await readEntry<SlackUser>('users.json')
  const channels = await readEntry<SlackChannel>('channels.json')
  const groups = await readEntry<SlackChannel>('groups.json')
  const mpims = await readEntry<SlackChannel>('mpims.json')
  const dms = await readEntry<SlackChannel>('dms.json')
  const ch = (c: SlackChannel, kind: 'public' | 'private') => ({
    id: c.id,
    name: c.name ?? c.id,
    kind,
    archived: !!c.is_archived,
    members: c.members?.length ?? 0,
    days: dayCount.get(c.name ?? '') ?? dayCount.get(c.id) ?? 0,
    topic: (c.topic?.value || c.purpose?.value || '').replace(/&(lt|gt|amp);/g, (m) => ENTITIES[m]),
    existing: !!q.get('SELECT 1 FROM channels WHERE slack_id=?', [c.id]),
  })
  const humans = users.filter((u) => u && !u.is_bot && !u.is_app_user && u.id !== 'USLACKBOT')
  return {
    users: {
      total: humans.length,
      bots: users.length - humans.length,
      deleted: humans.filter((u) => u.deleted).length,
      withEmail: humans.filter((u) => u.profile?.email).length,
      existing: humans.filter((u) => q.get('SELECT 1 FROM users WHERE slack_id=? OR (email IS NOT NULL AND email=?)', [u.id, u.profile?.email?.toLowerCase() ?? ''])).length,
    },
    channels: [...channels.map((c) => ch(c, 'public')), ...groups.map((c) => ch(c, 'private'))],
    mpims: mpims.length,
    dms: dms.length,
    dmDays: [...mpims, ...dms].reduce((n, c) => n + (dayCount.get(c.name ?? '') ?? dayCount.get(c.id) ?? 0), 0),
  }
}

/** 이 워크스페이스에 가져온(슬랙 id 가 있는) 사용자 중 이메일이 있고 아직 비밀번호가 없는 사람에게 초대 링크를 만든다. */
export function createImportInvites(createdBy: string, days = 14) {
  const users = q.all<{ id: string; name: string; email: string; handle: string }>(
    `SELECT id, name, email, handle FROM users
      WHERE slack_id IS NOT NULL AND email IS NOT NULL AND password_hash IS NULL AND active=1 AND role NOT IN ('bot','owner')
      ORDER BY name`,
  )
  const out: { userId: string; name: string; email: string; handle: string; path: string; expiresAt: number }[] = []
  const t = now()
  for (const u of users) {
    // 아직 유효한 초대가 있으면 재사용 (여러 번 눌러도 링크가 늘어나지 않게)
    const inv = q.get<{ token: string; expires_at: number }>(
      'SELECT token, expires_at FROM invites WHERE email=? AND used_at IS NULL AND expires_at>? ORDER BY expires_at DESC LIMIT 1',
      [u.email, t + 86400_000],
    )
    let token = inv?.token
    let expiresAt = inv?.expires_at ?? 0
    if (!token) {
      token = randomToken(18)
      expiresAt = t + days * 86400_000
      insert('invites', { token, email: u.email, role: 'member', created_by: createdBy, created_at: t, expires_at: expiresAt })
    }
    out.push({ userId: u.id, name: u.name, email: u.email, handle: u.handle, path: `/invite/${token}`, expiresAt })
  }
  return out
}
