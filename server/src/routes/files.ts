import type { FastifyInstance, FastifyReply } from 'fastify'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { spawn } from 'node:child_process'
import { z } from 'zod'
import { q, insert, parseJSON } from '../db'
import { audit, AuthUser, isAdmin, requireUser, SESSION_COOKIE, userFromToken } from '../lib/auth'
import { badRequest, forbidden, HttpError, localDate, newId, notFound, now, randomToken, sanitizeFileName, sha256 } from '../lib/util'
import {
  abs,
  assertRead,
  canRead,
  canWrite,
  canWriteDir,
  derivedDir,
  diskUsage,
  ensureDirs,
  FileRow,
  fileDTO,
  getFile,
  getFileByPath,
  internalDir,
  likePrefix,
  moveFile,
  moveIntoStorage,
  normRel,
  purgeFile,
  registerFile,
  spaceOf,
  spaceRoot,
  storageRoot,
  tmpDir,
  uniqueRel,
} from '../services/storage'
import { assertChannelRead, isMember } from './channels'
import { queueMedia } from '../services/media'
import { queueIndex } from '../services/indexer'
import { settings } from '../services/settings'
import { imageToJpeg, videoFrameAt } from '../services/ffmpeg'
import { addMember } from '../services/chat'
import { broadcast } from '../lib/realtime'

export type UploadTarget =
  | { kind: 'drive'; path: string }
  | { kind: 'channel'; channelId: string }
  | { kind: 'import' }
  | { kind: 'avatar' }

/** 업로드 대상 확인 → 저장될 상위 폴더 상대경로 */
function resolveTarget(user: AuthUser, t: UploadTarget): string {
  if (t.kind === 'drive') {
    const rel = normRel(t.path)
    if (!rel) throw badRequest('경로가 필요합니다')
    if (!canWriteDir(user, rel)) throw forbidden('이 폴더에 업로드할 수 없습니다')
    return rel
  }
  if (t.kind === 'channel') {
    const ch = assertChannelRead(user, t.channelId)
    if (!isMember(ch.id, user.id)) {
      if (ch.kind === 'public') addMember(ch.id, user.id)
      else throw forbidden()
    }
    return `${spaceRoot('channel', ch.id)}/${localDate().slice(0, 7)}`
  }
  if (t.kind === 'import') {
    if (!isAdmin(user)) throw forbidden()
    return `imports/${localDate()}`
  }
  if (t.kind === 'avatar') return ''
  throw badRequest('잘못된 업로드 대상')
}

export async function finalizeUpload(user: AuthUser, t: UploadTarget, tmpPath: string, name: string, mime?: string): Promise<FileRow | { avatar: true }> {
  if (t.kind === 'avatar') {
    const jpg = await imageToJpeg(tmpPath, 256)
    await fsp.writeFile(path.join(internalDir('avatars'), `${user.id}.jpg`), jpg)
    await fsp.rm(tmpPath, { force: true })
    q.run('UPDATE users SET avatar_file_id=? WHERE id=?', [`av_${now()}`, user.id])
    broadcast('user.updated', { id: user.id, avatarFileId: `av_${now()}` })
    return { avatar: true }
  }
  const parent = resolveTarget(user, t)
  ensureDirs(parent, user.id)
  const rel = uniqueRel(parent, name)
  await moveIntoStorage(tmpPath, rel)
  return registerFile(rel, { ownerId: user.id, mime })
}

function targetFromQuery(qs: any): UploadTarget {
  if (qs.channelId) return { kind: 'channel', channelId: qs.channelId }
  if (qs.kind === 'import') return { kind: 'import' }
  if (qs.kind === 'avatar') return { kind: 'avatar' }
  return { kind: 'drive', path: String(qs.path ?? '') }
}

function syntheticDir(rel: string): FileRow {
  const { space, spaceId } = spaceOf(rel)
  return { id: '', space, space_id: spaceId, path: rel, parent_path: '', name: path.basename(rel), is_dir: 1 } as FileRow
}

function canReadPath(user: AuthUser, rel: string) {
  const row = getFileByPath(rel)
  return canRead(user, row ?? syntheticDir(rel))
}

async function sendStored(reply: FastifyReply, absPath: string, opts: { download?: string; type?: string; cache?: boolean } = {}) {
  const root = path.dirname(absPath)
  if (opts.download) reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(opts.download)}`)
  if (opts.type) reply.type(opts.type)
  return reply.sendFile(path.basename(absPath), root, { cacheControl: opts.cache ?? false, maxAge: opts.cache ? 3600_000 : 0 })
}

/** 원본 내려받기·스트리밍. 폴더는 zip 으로 묶어 보낸다 (/files/:id/raw 와 내려받기 티켓이 같이 쓴다) */
function sendRaw(reply: FastifyReply, f: FileRow, download: boolean) {
  if (f.is_dir) {
    reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(f.name + '.zip')}`)
    reply.type('application/zip')
    const p = spawn('zip', ['-r', '-q', '-', f.name, '-x', '*.DS_Store'], { cwd: path.dirname(abs(f.path)) })
    return reply.send(p.stdout)
  }
  return sendStored(reply, abs(f.path), { download: download ? f.name : undefined, type: f.mime ?? undefined })
}

// ───────── 내려받기 티켓 ─────────
// 모바일 앱은 로그인 쿠키가 없는 시스템 브라우저로 파일을 받는다. 파일 하나만, 5분 동안만 열리는 주소를 내준다.
// 티켓 원문은 응답으로 한 번만 나가고 서버에는 해시만 남는다 (메모리에만 두므로 재시작하면 모두 사라진다).
// 티켓은 발급한 로그인 세션에 묶인다. 로그아웃하거나 세션이 끊기면 남은 시간과 상관없이 같이 죽는다.
const TICKET_TTL = 5 * 60_000
const TICKET_MAX = 5000
const TICKET_PER_USER = 200
const tickets = new Map<string, { fileId: string; userId: string; sid: string; exp: number }>()
const ticketHash = (t: string) => crypto.createHash('sha256').update(t).digest('hex')

function issueTicket(fileId: string, userId: string, sid: string): string {
  const t = now()
  let mine = 0
  for (const [k, v] of tickets) {
    if (v.exp <= t) tickets.delete(k)
    else if (v.userId === userId) mine++
  }
  if (mine >= TICKET_PER_USER || tickets.size >= TICKET_MAX) throw new HttpError(429, '잠시 후 다시 시도하세요')
  const ticket = randomToken(24)
  tickets.set(ticketHash(ticket), { fileId, userId, sid, exp: t + TICKET_TTL })
  return ticket
}

/** 티켓 → 파일. 만료·없는 티켓, 끊긴 세션, 그 사이 비활성화된 사용자, 더는 볼 수 없는 파일은 모두 같은 404 로 답한다 */
function redeemTicket(ticket: string): FileRow {
  const gone = () => notFound('만료되었거나 없는 링크입니다')
  if (!/^[A-Za-z0-9_-]{32}$/.test(ticket)) throw gone()
  const key = ticketHash(ticket)
  const t = tickets.get(key)
  if (!t) throw gone()
  if (t.exp <= now()) {
    tickets.delete(key)
    throw gone()
  }
  // 발급한 세션이 아직 살아 있어야 한다 (로그아웃, 관리자의 세션 끊기, 비밀번호 변경 뒤에는 쓸 수 없다)
  if (!q.get('SELECT 1 FROM sessions WHERE token_hash=? AND user_id=? AND expires_at>?', [t.sid, t.userId, now()])) {
    tickets.delete(key)
    throw gone()
  }
  const u = q.get<AuthUser & { active: number }>('SELECT id, handle, name, email, role, timezone, active FROM users WHERE id=?', [t.userId])
  if (!u || !u.active || u.role === 'visitor') {
    tickets.delete(key)
    throw gone()
  }
  const { active: _active, ...user } = u
  const f = getFile(t.fileId)
  if (!f || f.trashed_at || !canRead(user, f)) throw gone()
  // 폴더는 요청마다 zip 을 새로 묶으므로 한 번만 쓸 수 있다. 파일은 이어받기(Range)가 되도록 만료까지 둔다
  if (f.is_dir) tickets.delete(key)
  return f
}

export default async function fileRoutes(app: FastifyInstance) {
  // 청크 업로드 본문 (스트림 그대로 받기)
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload))

  // 공개 공유 링크 (로그인 불필요)
  app.get('/s/:token', async (req, reply) => {
    const link = q.get<any>('SELECT * FROM share_links WHERE token=?', [(req.params as any).token])
    if (!link || (link.expires_at && link.expires_at < now())) throw notFound('만료되었거나 없는 링크입니다')
    const f = getFile(link.file_id)
    if (!f || f.trashed_at || f.is_dir) throw notFound()
    // 범위 요청(영상 이어보기)마다 세지 않도록 처음부터 받는 요청만 센다
    const range = req.headers.range
    if (!range || /^bytes=0-/.test(range)) q.run('UPDATE share_links SET downloads=downloads+1, last_access_at=? WHERE token=?', [now(), link.token])
    return sendStored(reply, abs(f.path), { download: (req.query as any).dl ? f.name : undefined, type: f.mime ?? undefined })
  })
  app.get('/s/:token/info', async (req) => {
    const link = q.get<any>('SELECT * FROM share_links WHERE token=?', [(req.params as any).token])
    if (!link || (link.expires_at && link.expires_at < now())) throw notFound()
    const f = getFile(link.file_id)
    if (!f) throw notFound()
    return { name: f.name, size: f.size, kind: f.kind, mime: f.mime }
  })

  // 내려받기 티켓 (로그인 불필요, 티켓이 곧 권한). 주소에 티켓이 들어가므로 요청 기록을 남기지 않고, 다른 곳에 저장·전달되지 않게 한다
  app.get('/dl/:ticket', { logLevel: 'silent' }, async (req, reply) => {
    const f = redeemTicket(String((req.params as any).ticket ?? ''))
    reply.header('referrer-policy', 'no-referrer').header('x-robots-tag', 'noindex').header('cache-control', 'private, no-store')
    return sendRaw(reply, f, true)
  })

  app.register(async (r) => {
    r.addHook('preHandler', requireUser)

    // ───────── 드라이브 목록 ─────────
    r.get('/drive', async (req) => {
      const qs = z.object({ path: z.string().default(''), view: z.string().optional() }).parse(req.query)
      const u = req.user
      if (qs.view === 'shared-with-me') {
        const rows = q.all<FileRow>(
          `SELECT f.* FROM file_shares s JOIN files f ON f.id=s.file_id
            WHERE ((s.target_type='user' AND s.target_id=?) OR s.target_type='all') AND f.space_id<>? AND f.trashed_at IS NULL
            GROUP BY f.id ORDER BY f.is_dir DESC, f.name`,
          [u.id, u.id],
        )
        return { path: '', view: qs.view, canWrite: false, items: rows.map(fileDTO), breadcrumbs: [] }
      }
      if (qs.view === 'recent') {
        const rows = q.all<FileRow>(
          `SELECT * FROM files WHERE is_dir=0 AND trashed_at IS NULL AND (owner_id=? OR (space='user' AND space_id=?)) ORDER BY created_at DESC LIMIT 100`,
          [u.id, u.id],
        )
        return { path: '', view: qs.view, canWrite: false, items: rows.map(fileDTO), breadcrumbs: [] }
      }
      if (qs.view === 'trash') {
        const rows = q.all<FileRow>('SELECT * FROM files WHERE trashed_at IS NOT NULL AND (owner_id=? OR (space=? AND space_id=?)) ORDER BY trashed_at DESC', [u.id, 'user', u.id])
        return { path: '', view: qs.view, canWrite: true, items: rows.map(fileDTO), breadcrumbs: [] }
      }
      if (qs.view === 'channels') {
        const chans = q.all<any>(
          `SELECT c.id, c.name, c.kind FROM channels c WHERE c.id IN (SELECT DISTINCT space_id FROM files WHERE space='channel')
             AND (c.kind='public' OR c.id IN (SELECT channel_id FROM channel_members WHERE user_id=?))`,
          [u.id],
        )
        return {
          path: 'channels',
          view: qs.view,
          canWrite: false,
          breadcrumbs: [],
          items: chans.map((c) => ({ id: `chdir_${c.id}`, name: c.name ? `#${c.name}` : 'DM', path: `channels/${c.id}`, isDir: true, kind: 'dir', space: 'channel', spaceId: c.id })),
        }
      }
      const rel = normRel(qs.path || spaceRoot('user', u.id))
      if (!canReadPath(u, rel)) throw forbidden('이 폴더를 볼 수 없습니다')
      if (!fs.existsSync(abs(rel))) {
        if (rel === spaceRoot('user', u.id) || rel === 'shared') ensureDirs(rel, u.id)
        else throw notFound('폴더가 없습니다')
      }
      const rows = q.all<FileRow>('SELECT * FROM files WHERE parent_path=? AND trashed_at IS NULL ORDER BY is_dir DESC, name COLLATE NOCASE', [rel])
      const parts = rel.split('/')
      const crumbs = []
      const rootDepth = parts[0] === 'shared' || parts[0] === 'imports' ? 1 : 2
      for (let i = rootDepth; i <= parts.length; i++) crumbs.push({ name: i === rootDepth ? rootLabel(parts.slice(0, i).join('/'), u) : parts[i - 1], path: parts.slice(0, i).join('/') })
      return { path: rel, canWrite: canWriteDir(u, rel), items: rows.map(fileDTO), breadcrumbs: crumbs }
    })

    r.get('/drive/usage', async (req) => {
      const mine = q.get<{ n: number; s: number }>("SELECT count(*) n, coalesce(sum(size),0) s FROM files WHERE space='user' AND space_id=? AND is_dir=0", [req.user.id])!
      const total = q.get<{ n: number; s: number }>('SELECT count(*) n, coalesce(sum(size),0) s FROM files WHERE is_dir=0')!
      const byKind = q.all("SELECT kind, count(*) n, coalesce(sum(size),0) s FROM files WHERE is_dir=0 GROUP BY kind")
      return { mine: { files: mine.n, bytes: mine.s }, all: { files: total.n, bytes: total.s }, byKind, disk: await diskUsage() }
    })

    r.post('/drive/folder', async (req) => {
      const b = z.object({ path: z.string(), name: z.string().min(1) }).parse(req.body)
      const parent = normRel(b.path)
      if (!canWriteDir(req.user, parent)) throw forbidden()
      const rel = `${parent}/${sanitizeFileName(b.name)}`
      if (fs.existsSync(abs(rel))) throw badRequest('같은 이름이 이미 있습니다')
      ensureDirs(rel, req.user.id)
      return fileDTO(getFileByPath(rel)!)
    })

    // ───────── 업로드 (일반 multipart) ─────────
    r.post('/upload', async (req) => {
      const target = targetFromQuery(req.query)
      resolveTarget(req.user, target)
      const out: any[] = []
      for await (const part of req.files()) {
        const tmp = path.join(tmpDir(), newId('up_'))
        await pipeline(part.file, fs.createWriteStream(tmp))
        if (part.file.truncated) {
          await fsp.rm(tmp, { force: true })
          throw badRequest('파일이 너무 큽니다 (청크 업로드를 사용하세요)')
        }
        const res = await finalizeUpload(req.user, target, tmp, part.filename, part.mimetype)
        out.push('avatar' in res ? res : fileDTO(res))
      }
      return { files: out }
    })

    // ───────── 청크(이어받기) 업로드: 대용량 영상 등 ─────────
    r.post('/uploads', async (req) => {
      const b = z.object({ name: z.string().min(1), size: z.number().nonnegative(), target: z.any(), mime: z.string().optional() }).parse(req.body)
      if (b.size > settings().storage.maxUploadGB * 1024 ** 3) throw badRequest('업로드 용량 제한을 초과했습니다')
      resolveTarget(req.user, b.target)
      const id = newId('up_')
      const tmp = path.join(tmpDir(), id)
      await fsp.writeFile(tmp, '')
      insert('uploads', { id, user_id: req.user.id, target: JSON.stringify({ ...b.target, mime: b.mime }), name: b.name, size: b.size, tmp_path: tmp, created_at: now() })
      return { id, received: 0 }
    })
    r.get('/uploads/:id', async (req) => {
      const u = q.get<any>('SELECT * FROM uploads WHERE id=? AND user_id=?', [(req.params as any).id, req.user.id])
      if (!u) throw notFound()
      return { id: u.id, received: u.received, size: u.size }
    })
    r.put('/uploads/:id', { bodyLimit: 64 * 1024 * 1024 }, async (req) => {
      const u = q.get<any>('SELECT * FROM uploads WHERE id=? AND user_id=?', [(req.params as any).id, req.user.id])
      if (!u) throw notFound()
      const offset = Number((req.query as any).offset ?? 0)
      if (offset !== u.received) return { id: u.id, received: u.received, mismatch: true }
      const ws = fs.createWriteStream(u.tmp_path, { flags: 'r+', start: offset })
      await pipeline(req.body as NodeJS.ReadableStream, ws)
      const size = (await fsp.stat(u.tmp_path)).size
      q.run('UPDATE uploads SET received=? WHERE id=?', [size, u.id])
      return { id: u.id, received: size }
    })
    r.post('/uploads/:id/complete', async (req) => {
      const u = q.get<any>('SELECT * FROM uploads WHERE id=? AND user_id=?', [(req.params as any).id, req.user.id])
      if (!u) throw notFound()
      if (u.received < u.size) throw badRequest(`업로드가 완료되지 않았습니다 (${u.received}/${u.size})`)
      const t = parseJSON<any>(u.target, {})
      const res = await finalizeUpload(req.user, t, u.tmp_path, u.name, t.mime)
      q.run('DELETE FROM uploads WHERE id=?', [u.id])
      return 'avatar' in res ? res : fileDTO(res)
    })

    // ───────── 파일 정보/수정 ─────────
    r.get('/files/:id', async (req) => {
      const f = assertRead(req.user, (req.params as any).id)
      const shares = q.all('SELECT target_type, target_id, permission FROM file_shares WHERE file_id=?', [f.id])
      const links = canWrite(req.user, f) ? q.all('SELECT token, created_at, expires_at FROM share_links WHERE file_id=?', [f.id]) : []
      return { ...fileDTO(f), canWrite: canWrite(req.user, f), shares, links }
    })

    r.patch('/files/:id', async (req) => {
      const f = assertRead(req.user, (req.params as any).id)
      if (!canWrite(req.user, f)) throw forbidden()
      const b = z.object({ name: z.string().min(1).optional(), parentPath: z.string().optional() }).parse(req.body)
      const parent = b.parentPath !== undefined ? normRel(b.parentPath) : f.parent_path
      if (b.parentPath !== undefined && !canWriteDir(req.user, parent)) throw forbidden('대상 폴더에 쓸 수 없습니다')
      if (f.is_dir && (parent === f.path || parent.startsWith(f.path + '/'))) throw badRequest('하위 폴더로 이동할 수 없습니다')
      const rel = `${parent}/${sanitizeFileName(b.name ?? f.name)}`
      if (rel === f.path) return fileDTO(f)
      return fileDTO(await moveFile(f, rel))
    })

    r.delete('/files/:id', async (req) => {
      const f = getFile((req.params as any).id)
      if (!f) throw notFound()
      if (!canWrite(req.user, f)) throw forbidden()
      if ((req.query as any).permanent || f.trashed_at) {
        await purgeFile(f)
        return { ok: true, purged: true }
      }
      const ts = now()
      if (f.is_dir) q.run("UPDATE files SET trashed_at=? WHERE path=? OR path LIKE ? ESCAPE '\\'", [ts, f.path, likePrefix(f.path)])
      else q.run('UPDATE files SET trashed_at=? WHERE id=?', [ts, f.id])
      return { ok: true }
    })

    r.post('/files/:id/restore', async (req) => {
      const f = getFile((req.params as any).id)
      if (!f || !canWrite(req.user, f)) throw notFound()
      q.run("UPDATE files SET trashed_at=NULL WHERE id=? OR path LIKE ? ESCAPE '\\'", [f.id, likePrefix(f.path)])
      // 글을 지울 때 함께 휴지통에 들어간 파일: 글은 없으니 독립된 파일로 되살린다 (검색에 다시 나온다)
      q.run('UPDATE files SET message_id=NULL WHERE id=? AND message_id IN (SELECT id FROM messages WHERE deleted=1)', [f.id])
      return fileDTO(getFile(f.id)!)
    })

    r.post('/files/:id/reprocess', async (req) => {
      const f = assertRead(req.user, (req.params as any).id)
      if (!canWrite(req.user, f) && !isAdmin(req.user)) throw forbidden()
      if (['image', 'video', 'audio'].includes(f.kind)) queueMedia(f.id)
      queueIndex('file', f.id)
      return { ok: true }
    })

    // ───────── 공유 ─────────
    r.post('/files/:id/shares', async (req) => {
      const f = assertRead(req.user, (req.params as any).id)
      if (!canWrite(req.user, f)) throw forbidden()
      const b = z.object({ targetType: z.enum(['user', 'all']), targetId: z.string().default(''), permission: z.enum(['read', 'write']).default('read') }).parse(req.body)
      q.run('INSERT OR REPLACE INTO file_shares(file_id,target_type,target_id,permission,created_by,created_at) VALUES(?,?,?,?,?,?)', [
        f.id,
        b.targetType,
        b.targetId,
        b.permission,
        req.user.id,
        now(),
      ])
      return { ok: true }
    })
    r.delete('/files/:id/shares', async (req) => {
      const f = assertRead(req.user, (req.params as any).id)
      if (!canWrite(req.user, f)) throw forbidden()
      const b = z.object({ targetType: z.string(), targetId: z.string().default('') }).parse(req.query)
      q.run('DELETE FROM file_shares WHERE file_id=? AND target_type=? AND target_id=?', [f.id, b.targetType, b.targetId])
      return { ok: true }
    })
    r.post('/files/:id/link', async (req) => {
      const f = assertRead(req.user, (req.params as any).id)
      if (!canWrite(req.user, f) && f.owner_id !== req.user.id) throw forbidden()
      const b = z.object({ days: z.number().optional() }).parse(req.body ?? {})
      const token = randomToken(12)
      insert('share_links', { token, file_id: f.id, created_by: req.user.id, created_at: now(), expires_at: b.days ? now() + b.days * 86400_000 : null })
      audit(req.user.id, 'file.link.create', f.id, { days: b.days ?? null })
      return { token, path: `/api/s/${token}` }
    })
    r.delete('/links/:token', async (req) => {
      const l = q.get<any>('SELECT * FROM share_links WHERE token=?', [(req.params as any).token])
      if (!l) throw notFound()
      const f = getFile(l.file_id)
      if (l.created_by !== req.user.id && !(f && canWrite(req.user, f))) throw forbidden()
      q.run('DELETE FROM share_links WHERE token=?', [l.token])
      return { ok: true }
    })

    // ───────── 다운로드/스트리밍 ─────────
    r.get('/files/:id/raw', async (req, reply) => {
      const f = assertRead(req.user, (req.params as any).id)
      return sendRaw(reply, f, !!(req.query as any).download)
    })
    r.post('/files/:id/download-ticket', async (req, reply) => {
      const f = assertRead(req.user, (req.params as any).id)
      // requireUser 가 읽는 것과 같은 세션 토큰(유효한 Bearer 가 먼저). 티켓을 이 세션에 묶는다
      const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined
      const token = bearer && userFromToken(bearer)?.id === req.user.id ? bearer : (req.cookies[SESSION_COOKIE] ?? bearer)
      if (!token) throw new HttpError(401, '로그인이 필요합니다', 'unauthorized')
      const ticket = issueTicket(f.id, req.user.id, sha256(token))
      reply.header('cache-control', 'no-store')
      return { url: `/api/dl/${ticket}`, expiresIn: TICKET_TTL / 1000 }
    })

    r.get('/files/:id/thumb', async (req, reply) => {
      const f = assertRead(req.user, (req.params as any).id)
      const p = path.join(derivedDir(f.id), 'thumb.jpg')
      if (!fs.existsSync(p)) throw notFound()
      return sendStored(reply, p, { type: 'image/jpeg', cache: true })
    })
    r.get('/files/:id/poster', async (req, reply) => {
      const f = assertRead(req.user, (req.params as any).id)
      const p = path.join(derivedDir(f.id), 'poster.jpg')
      if (!fs.existsSync(p)) throw notFound()
      return sendStored(reply, p, { type: 'image/jpeg', cache: true })
    })
    // 검색 결과에서 맞은 장면을 보여 주는 시점별 프레임 (처음 요청할 때 만들어 두고 다시 쓴다)
    r.get('/files/:id/frame', async (req, reply) => {
      const f = assertRead(req.user, (req.params as any).id)
      if (f.kind !== 'video') throw notFound()
      const sec = Math.max(0, Math.round((Number((req.query as any).t) || 0) / 1000))
      const dir = path.join(derivedDir(f.id), 'frames')
      const p = path.join(dir, `${sec}.jpg`)
      if (!fs.existsSync(p)) {
        await fsp.mkdir(dir, { recursive: true })
        const tmp = path.join(dir, `${sec}.${newId('t')}.jpg`)
        try {
          await videoFrameAt(abs(f.path), sec, tmp, 480)
          await fsp.rename(tmp, p)
        } catch {
          await fsp.rm(tmp, { force: true })
          throw notFound('프레임을 만들 수 없습니다')
        }
      }
      return sendStored(reply, p, { type: 'image/jpeg', cache: true })
    })
    r.get('/files/:id/audio', async (req, reply) => {
      const f = assertRead(req.user, (req.params as any).id)
      const p = path.join(derivedDir(f.id), 'audio.m4a')
      if (!fs.existsSync(p)) return sendStored(reply, abs(f.path), { type: f.mime ?? undefined })
      return sendStored(reply, p, { type: 'audio/mp4' })
    })
    r.get('/files/:id/transcript', async (req) => {
      const f = assertRead(req.user, (req.params as any).id)
      const p = path.join(derivedDir(f.id), 'transcript.json')
      if (!fs.existsSync(p)) return []
      return JSON.parse(await fsp.readFile(p, 'utf8'))
    })
    r.get('/files/:id/hls/*', async (req, reply) => {
      const f = assertRead(req.user, (req.params as any).id)
      const sub = normRel((req.params as any)['*'])
      const p = path.join(derivedDir(f.id), 'hls', sub)
      if (!fs.existsSync(p)) throw notFound()
      const type = p.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : p.endsWith('.ts') ? 'video/mp2t' : undefined
      return sendStored(reply, p, { type, cache: !p.endsWith('.m3u8') })
    })
  })

  // 아바타 (로그인 사용자 누구나)
  app.get('/users/:id/avatar', { preHandler: requireUser }, async (req, reply) => {
    const p = path.join(internalDir('avatars'), `${(req.params as any).id}.jpg`)
    if (!fs.existsSync(p)) throw notFound()
    return sendStored(reply, p, { type: 'image/jpeg', cache: true })
  })
}

function rootLabel(rel: string, u: AuthUser) {
  if (rel === spaceRoot('user', u.id)) return '내 드라이브'
  if (rel === 'shared') return '팀 드라이브'
  if (rel.startsWith('users/')) return `${rel.split('/')[1]} 님의 드라이브`
  if (rel.startsWith('channels/')) {
    const c = q.get<{ name: string | null }>('SELECT name FROM channels WHERE id=?', [rel.split('/')[1]])
    return c?.name ? `#${c.name}` : 'DM 파일'
  }
  if (rel.startsWith('meetings/')) return '회의 녹화'
  if (rel === 'imports') return '가져오기'
  return rel
}

void storageRoot
