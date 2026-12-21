import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { q, insert, parseJSON } from '../db'
import { settings } from './settings'
import { AuthUser, isAdmin } from '../lib/auth'
import { badRequest, forbidden, guessMime, mimeKind, newId, notFound, now, sanitizeFileName } from '../lib/util'

/**
 * 저장소 레이아웃 (storage root 기준)
 *   users/{handle}/...      개인 드라이브
 *   shared/...              팀 공용 드라이브
 *   channels/{channelId}/   채널/DM 첨부 파일
 *   meetings/{meetingId}/   회의 녹화/녹음
 *   imports/...             슬랙 등 가져오기 원본
 *   .naslack/derived/{id}/  썸네일, HLS 등 파생 파일 (숨김)
 */
export interface FileRow {
  id: string
  space: 'user' | 'shared' | 'channel' | 'meeting' | 'import'
  space_id: string | null
  path: string
  parent_path: string
  name: string
  is_dir: number
  mime: string | null
  size: number
  mtime: number | null
  kind: string
  owner_id: string | null
  message_id: string | null
  created_at: number
  updated_at: number | null
  media: string | null
  proc_status: string
  proc_progress: number | null
  index_status: string
  trashed_at: number | null
  /** S3 API 로 올린 파일의 MD5 (ETag). 다른 경로로 바뀌면 지운다 */
  md5?: string | null
  /** S3 x-amz-meta-* 메타데이터 (JSON) */
  s3_meta?: string | null
}

/**
 * 실제로 사용 중인 저장소 루트. 부팅 시 한 번 정해지며, 관리자 화면에서 바꾼 값은 재시작 후 적용된다.
 * (실행 중에 바뀌면 DB 레코드와 실제 파일 위치가 어긋나 스캔이 레코드를 지울 수 있다)
 */
let activeRoot: string | null = null
export function storageRoot() {
  if (!activeRoot) {
    activeRoot = settings().storage.root
    fs.mkdirSync(activeRoot, { recursive: true })
  }
  return activeRoot
}
export const internalDir = (...p: string[]) => {
  const d = path.join(storageRoot(), '.naslack', ...p)
  fs.mkdirSync(d, { recursive: true })
  return d
}
export const derivedDir = (fileId: string) => internalDir('derived', fileId)
export const tmpDir = () => internalDir('tmp')

export function abs(rel: string) {
  const root = storageRoot()
  const p = path.resolve(root, rel)
  if (p !== root && !p.startsWith(root + path.sep)) throw forbidden('잘못된 경로입니다')
  return p
}

export function normRel(rel: string) {
  const parts = rel
    .split('/')
    .filter((s) => s && s !== '.')
    .map((s) => {
      if (s === '..') throw badRequest('잘못된 경로입니다')
      return s.normalize('NFC')
    })
  return parts.join('/')
}

export function spaceOf(rel: string): { space: FileRow['space']; spaceId: string | null } {
  const [top, second] = rel.split('/')
  if (top === 'users' && second) {
    const u = q.get<{ id: string }>('SELECT id FROM users WHERE handle=?', [second])
    return { space: 'user', spaceId: u?.id ?? null }
  }
  if (top === 'channels' && second) return { space: 'channel', spaceId: second }
  if (top === 'meetings' && second) return { space: 'meeting', spaceId: second }
  if (top === 'imports') return { space: 'import', spaceId: null }
  return { space: 'shared', spaceId: null }
}

export function spaceRoot(space: string, spaceId?: string | null): string {
  if (space === 'user') {
    const u = q.get<{ handle: string }>('SELECT handle FROM users WHERE id=?', [spaceId])
    if (!u) throw notFound('사용자 없음')
    return `users/${u.handle}`
  }
  if (space === 'channel') return `channels/${spaceId}`
  if (space === 'meeting') return `meetings/${spaceId}`
  if (space === 'import') return 'imports'
  return 'shared'
}

export const getFile = (id: string) => q.get<FileRow>('SELECT * FROM files WHERE id=?', [id])
export const getFileByPath = (rel: string) => q.get<FileRow>('SELECT * FROM files WHERE path=?', [rel])

// ───────── 권한 ─────────
export function channelAccessible(user: AuthUser, channelId: string): boolean {
  const ch = q.get<{ kind: string }>('SELECT kind FROM channels WHERE id=?', [channelId])
  if (!ch) return false
  if (ch.kind === 'public' && user.role !== 'guest') return true
  return !!q.get('SELECT 1 FROM channel_members WHERE channel_id=? AND user_id=?', [channelId, user.id])
}
export function meetingAccessible(user: AuthUser, meetingId: string): boolean {
  if (q.get('SELECT 1 FROM meeting_participants WHERE meeting_id=? AND user_id=?', [meetingId, user.id])) return true
  const m = q.get<{ channel_id: string | null; host_id: string }>('SELECT channel_id, host_id FROM meetings WHERE id=?', [meetingId])
  if (!m) return false
  if (m.host_id === user.id) return true
  return m.channel_id ? channelAccessible(user, m.channel_id) : false
}

function ancestorPaths(rel: string): string[] {
  const parts = rel.split('/')
  const out: string[] = []
  for (let i = parts.length; i >= 1; i--) out.push(parts.slice(0, i).join('/'))
  return out
}

function sharePermission(user: AuthUser, f: FileRow): 'read' | 'write' | null {
  const paths = ancestorPaths(f.path)
  const rows = q.all<{ permission: string }>(
    `SELECT s.permission FROM file_shares s JOIN files f ON f.id=s.file_id
      WHERE f.path IN (${paths.map(() => '?').join(',')})
        AND ((s.target_type='user' AND s.target_id=?) OR s.target_type='all')`,
    [...paths, user.id],
  )
  if (!rows.length) return null
  return rows.some((r) => r.permission === 'write') ? 'write' : 'read'
}

export function canRead(user: AuthUser, f: FileRow): boolean {
  switch (f.space) {
    case 'user':
      return f.space_id === user.id || sharePermission(user, f) !== null
    case 'shared':
      return user.role !== 'guest' || sharePermission(user, f) !== null
    case 'channel':
      return channelAccessible(user, f.space_id!)
    case 'meeting':
      return meetingAccessible(user, f.space_id!) || isAdmin(user)
    case 'import':
      return isAdmin(user)
  }
  return false
}

export function canWrite(user: AuthUser, f: Pick<FileRow, 'space' | 'space_id' | 'path' | 'owner_id'> & Partial<FileRow>): boolean {
  switch (f.space) {
    case 'user':
      return f.space_id === user.id || (f.id ? sharePermission(user, f as FileRow) === 'write' : false)
    case 'shared':
      return user.role !== 'guest'
    case 'channel':
      return f.owner_id === user.id || isAdmin(user)
    case 'meeting':
    case 'import':
      return isAdmin(user)
  }
  return false
}

/** 폴더 경로(상대) 에 쓰기 가능한지 */
export function canWriteDir(user: AuthUser, relDir: string): boolean {
  const { space, spaceId } = spaceOf(relDir)
  const dirRow = relDir ? getFileByPath(relDir) : undefined
  if (dirRow) return canWrite(user, dirRow)
  return canWrite(user, { space, space_id: spaceId, path: relDir, owner_id: null })
}

export function assertRead(user: AuthUser, id: string): FileRow {
  const f = getFile(id)
  if (!f || f.trashed_at) throw notFound('파일을 찾을 수 없습니다')
  if (!canRead(user, f)) throw forbidden()
  return f
}

// ───────── 등록 ─────────
export function uniqueRel(parentRel: string, name: string): string {
  const safe = sanitizeFileName(name)
  const ext = path.extname(safe)
  const base = safe.slice(0, safe.length - ext.length)
  let candidate = parentRel ? `${parentRel}/${safe}` : safe
  let i = 1
  while (fs.existsSync(abs(candidate)) || getFileByPath(candidate)) {
    candidate = `${parentRel ? parentRel + '/' : ''}${base} (${i++})${ext}`
  }
  return candidate
}

/** 상위 폴더 레코드를 보장 (space 루트 아래) */
export function ensureDirs(relDir: string, ownerId: string | null) {
  if (!relDir) return
  fs.mkdirSync(abs(relDir), { recursive: true })
  const parts = relDir.split('/')
  // 최상위 공간 루트(users/x, channels/x, meetings/x, shared, imports)는 레코드를 만들지 않는다
  const top = parts[0]
  const rootDepth = top === 'shared' || top === 'imports' ? 1 : 2
  for (let i = rootDepth + 1; i <= parts.length; i++) {
    const rel = parts.slice(0, i).join('/')
    if (!getFileByPath(rel)) {
      const { space, spaceId } = spaceOf(rel)
      insert('files', {
        id: newId('f_'),
        space,
        space_id: spaceId,
        path: rel,
        parent_path: parts.slice(0, i - 1).join('/'),
        name: parts[i - 1],
        is_dir: 1,
        kind: 'dir',
        owner_id: ownerId,
        created_at: now(),
        mtime: now(),
        proc_status: 'none',
        index_status: 'skipped',
      })
    }
  }
}

type OnFileHook = (f: FileRow, reason: 'new' | 'changed') => void
const hooks: OnFileHook[] = []
/** 새 파일이 등록되면 호출 (미디어 처리/임베딩 큐에 넣기 위해 media/indexer 모듈이 등록) */
export function onFileRegistered(fn: OnFileHook) {
  hooks.push(fn)
}

export function registerFile(
  rel: string,
  opts: { ownerId: string | null; messageId?: string | null; mime?: string; silent?: boolean; md5?: string | null; s3Meta?: Record<string, string> | null },
): FileRow {
  const st = fs.statSync(abs(rel))
  const name = path.basename(rel)
  const parent = path.dirname(rel) === '.' ? '' : path.dirname(rel)
  const { space, spaceId } = spaceOf(rel)
  const mime = opts.mime && opts.mime !== 'application/octet-stream' ? opts.mime : guessMime(name)
  const kind = st.isDirectory() ? 'dir' : mimeKind(mime, name)
  const existing = getFileByPath(rel)
  if (existing) {
    // 내용이 바뀌었으므로 MD5/메타데이터는 새로 받은 값으로 (없으면 비운다)
    q.run('UPDATE files SET size=?, mtime=?, updated_at=?, mime=?, kind=?, trashed_at=NULL, md5=?, s3_meta=? WHERE id=?', [
      st.size,
      Math.round(st.mtimeMs),
      now(),
      mime,
      kind,
      opts.md5 ?? null,
      opts.s3Meta && Object.keys(opts.s3Meta).length ? JSON.stringify(opts.s3Meta) : null,
      existing.id,
    ])
    const f = getFile(existing.id)!
    if (!opts.silent) for (const h of hooks) h(f, 'changed')
    return f
  }
  ensureDirs(parent, opts.ownerId)
  const id = newId('f_')
  insert('files', {
    id,
    space,
    space_id: spaceId,
    path: rel,
    parent_path: parent,
    name,
    is_dir: st.isDirectory() ? 1 : 0,
    mime,
    size: st.size,
    mtime: Math.round(st.mtimeMs),
    kind,
    owner_id: opts.ownerId,
    message_id: opts.messageId ?? null,
    created_at: now(),
    proc_status: 'none',
    index_status: st.isDirectory() ? 'skipped' : 'pending',
    md5: opts.md5 ?? null,
    s3_meta: opts.s3Meta && Object.keys(opts.s3Meta).length ? JSON.stringify(opts.s3Meta) : null,
  })
  const f = getFile(id)!
  if (!opts.silent && !f.is_dir) for (const h of hooks) h(f, 'new')
  return f
}

/** 임시 파일을 저장소로 이동 (다른 볼륨이면 복사) */
export async function moveIntoStorage(tmpPath: string, rel: string) {
  const dest = abs(rel)
  await fsp.mkdir(path.dirname(dest), { recursive: true })
  try {
    await fsp.rename(tmpPath, dest)
  } catch (e: any) {
    if (e.code !== 'EXDEV') throw e
    await fsp.copyFile(tmpPath, dest)
    await fsp.unlink(tmpPath)
  }
}

type DeleteHook = (f: FileRow) => void
const deleteHooks: DeleteHook[] = []
export function onFileDeleted(fn: DeleteHook) {
  deleteHooks.push(fn)
}

/** 레코드 + 실제 파일 + 파생 파일 삭제 (하위 포함) */
export async function purgeFile(f: FileRow) {
  const rows = f.is_dir ? q.all<FileRow>("SELECT * FROM files WHERE path=? OR path LIKE ? ESCAPE '\\'", [f.path, likePrefix(f.path)]) : [f]
  for (const r of rows) {
    for (const h of deleteHooks) h(r)
    q.run('DELETE FROM files WHERE id=?', [r.id])
    q.run('DELETE FROM file_shares WHERE file_id=?', [r.id])
    await fsp.rm(path.join(storageRoot(), '.naslack', 'derived', r.id), { recursive: true, force: true })
  }
  await fsp.rm(abs(f.path), { recursive: true, force: true })
}

export function likePrefix(p: string) {
  return p.replace(/[\\%_]/g, (m) => '\\' + m) + '/%'
}

/** 이동/이름변경 (하위 경로까지 갱신) */
export async function moveFile(f: FileRow, newRel: string) {
  if (fs.existsSync(abs(newRel))) throw badRequest('같은 이름의 항목이 이미 있습니다')
  const newParent = path.dirname(newRel) === '.' ? '' : path.dirname(newRel)
  ensureDirs(newParent, f.owner_id)
  await fsp.rename(abs(f.path), abs(newRel))
  const { space, spaceId } = spaceOf(newRel)
  q.tx(() => {
    if (f.is_dir) {
      const children = q.all<FileRow>("SELECT id, path, parent_path FROM files WHERE path LIKE ? ESCAPE '\\'", [likePrefix(f.path)])
      for (const c of children) {
        const np = newRel + c.path.slice(f.path.length)
        const npp = newRel + c.parent_path.slice(f.path.length)
        q.run('UPDATE files SET path=?, parent_path=?, space=?, space_id=? WHERE id=?', [np, npp, space, spaceId, c.id])
      }
    }
    q.run('UPDATE files SET path=?, parent_path=?, name=?, space=?, space_id=?, updated_at=? WHERE id=?', [
      newRel,
      newParent,
      path.basename(newRel),
      space,
      spaceId,
      now(),
      f.id,
    ])
  })
  return getFile(f.id)!
}

export function fileDTO(f: FileRow) {
  const media = parseJSON<Record<string, unknown>>(f.media, {})
  return {
    id: f.id,
    name: f.name,
    path: f.path,
    parentPath: f.parent_path,
    space: f.space,
    spaceId: f.space_id,
    isDir: !!f.is_dir,
    mime: f.mime,
    size: f.size,
    kind: f.kind,
    ownerId: f.owner_id,
    messageId: f.message_id,
    createdAt: f.created_at,
    updatedAt: f.updated_at ?? f.mtime ?? f.created_at,
    media,
    procStatus: f.proc_status,
    procProgress: f.proc_progress,
    indexStatus: f.index_status,
    trashedAt: f.trashed_at,
  }
}

// ───────── NAS 스캔: SMB/Finder 등 외부에서 직접 넣은 파일을 감지해 색인 ─────────
const SKIP = new Set(['.naslack', '.DS_Store', '.Spotlight-V100', '.Trashes', '.fseventsd', '.TemporaryItems', '@eaDir', 'Thumbs.db'])
let scanning = false
export async function scanStorage(log: (m: string) => void = () => {}) {
  if (scanning) return { added: 0, changed: 0, removed: 0 }
  scanning = true
  let added = 0
  let changed = 0
  let removed = 0
  try {
    const root = storageRoot()
    const seen = new Set<string>()
    async function walk(relDir: string, depth: number) {
      let entries: fs.Dirent[]
      try {
        entries = await fsp.readdir(path.join(root, relDir), { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (SKIP.has(e.name) || e.name.startsWith('._') || e.name.startsWith('.~')) continue
        const rel = normRel(relDir ? `${relDir}/${e.name}` : e.name)
        const top = rel.split('/')[0]
        if (!['users', 'shared', 'channels', 'meetings', 'imports'].includes(top)) continue
        // 공간 루트 디렉터리 자체는 레코드 없음
        const isSpaceRoot = depth === 0 || (depth === 1 && ['users', 'channels', 'meetings'].includes(top))
        if (e.isDirectory()) {
          if (!isSpaceRoot) {
            seen.add(rel)
            if (!getFileByPath(rel)) {
              ensureDirs(rel, spaceOf(rel).spaceId)
              added++
            }
          }
          await walk(rel, depth + 1)
        } else if (e.isFile() && !isSpaceRoot) {
          seen.add(rel)
          const st = await fsp.stat(path.join(root, rel))
          const row = getFileByPath(rel)
          if (!row) {
            const { space, spaceId } = spaceOf(rel)
            registerFile(rel, { ownerId: space === 'user' ? spaceId : null })
            added++
          } else if (row.size !== st.size || Math.abs((row.mtime ?? 0) - st.mtimeMs) > 2000) {
            registerFile(rel, { ownerId: row.owner_id })
            changed++
          }
        }
      }
    }
    await walk('', 0)
    // 사라진 파일
    const all = q.all<FileRow>('SELECT * FROM files')
    for (const f of all) {
      if (!seen.has(f.path) && !fs.existsSync(abs(f.path))) {
        for (const h of deleteHooks) h(f)
        q.run('DELETE FROM files WHERE id=?', [f.id])
        removed++
      }
    }
    log(`스캔 완료: +${added} ~${changed} -${removed}`)
  } finally {
    scanning = false
  }
  return { added, changed, removed }
}

export async function diskUsage() {
  const st = await fsp.statfs(storageRoot())
  return { total: st.blocks * st.bsize, free: st.bavail * st.bsize }
}
