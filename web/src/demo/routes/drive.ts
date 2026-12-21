/**
 * 드라이브 · 파일 (server/src/routes/files.ts 와 services/storage.ts 의 응답 모양 · 권한 규칙 · 문구)
 * 파일 내용은 서버가 아니라 ../urls.ts 가 주소로 풀어 준다 (raw · thumb · poster · audio 요청은 여기로 오지 않는다).
 * 올리기는 lib/api.ts uploadFile 이 ../upload.ts 로 바로 가므로 /upload · /uploads 는 화면에서 불리지 않는다.
 */
import type { FileItem, User } from '../../lib/types'
import { db, findChannel, findFile, findUser, need } from '../db'
import { tr } from '../../lib/i18n'
import { route } from '../router'
import { assetUrl } from '../urls'
import { DAY, badRequest, demoUnavailable, forbidden, newId, notFound, now } from '../util'

const isAdmin = (u: User) => u.role === 'owner' || u.role === 'admin'

/** 서버의 normRel: 앞뒤 '/' 와 '.' 을 떼고 '..' 은 막는다 */
function normRel(rel: unknown) {
  return String(rel ?? '')
    .split('/')
    .filter((s) => s && s !== '.')
    .map((s) => {
      if (s === '..') throw badRequest('잘못된 경로입니다')
      return s.normalize('NFC')
    })
    .join('/')
}

/** 서버의 sanitizeFileName */
function safeName(name: unknown) {
  const cleaned = String(name ?? '')
    .normalize('NFC')
    .replace(/[/\\\0]/g, '_')
    .replace(/^\.+/, '_')
    .trim()
  return cleaned.slice(0, 200) || 'untitled'
}

type Where = Pick<FileItem, 'space' | 'spaceId' | 'path' | 'ownerId'> & { id?: string }

function spaceOf(rel: string): { space: FileItem['space']; spaceId: string | null } {
  const [top, second] = rel.split('/')
  if (top === 'users' && second) return { space: 'user', spaceId: db.users.find((u) => u.handle === second)?.id ?? null }
  if (top === 'channels' && second) return { space: 'channel', spaceId: second }
  if (top === 'meetings' && second) return { space: 'meeting', spaceId: second }
  if (top === 'imports') return { space: 'import', spaceId: null }
  return { space: 'shared', spaceId: null }
}

const byPath = (rel: string) => db.files.find((f) => f.path === rel)
const under = (f: FileItem, dirPath: string) => f.path === dirPath || f.path.startsWith(dirPath + '/')

/** 이 파일이나 상위 폴더가 나(또는 전 직원)에게 공유되어 있는지 */
function sharePermission(user: User, f: Where): 'read' | 'write' | null {
  const parts = f.path.split('/')
  const paths = new Set(parts.map((_, i) => parts.slice(0, i + 1).join('/')))
  const ids = new Set(db.files.filter((x) => paths.has(x.path)).map((x) => x.id))
  const rows = db.fileShares.filter((s) => ids.has(s.file_id) && ((s.target_type === 'user' && s.target_id === user.id) || s.target_type === 'all'))
  if (!rows.length) return null
  return rows.some((r) => r.permission === 'write') ? 'write' : 'read'
}

function channelAccessible(user: User, channelId: string) {
  const ch = findChannel(channelId)
  if (!ch) return false
  if (ch.kind === 'public' && user.role !== 'guest') return true
  return !!ch.members[user.id]
}

export function canRead(user: User, f: Where): boolean {
  switch (f.space) {
    case 'user':
      return f.spaceId === user.id || sharePermission(user, f) !== null
    case 'shared':
      return user.role !== 'guest' || sharePermission(user, f) !== null
    case 'channel':
      return channelAccessible(user, f.spaceId ?? '')
    case 'meeting':
      // 데모의 회의 기록은 모두 내가 볼 수 있는 회의다
      return true
    case 'import':
      return isAdmin(user)
  }
  return false
}

function canWrite(user: User, f: Where): boolean {
  switch (f.space) {
    case 'user':
      return f.spaceId === user.id || (f.id ? sharePermission(user, f) === 'write' : false)
    case 'shared':
      return user.role !== 'guest'
    case 'channel':
      return f.ownerId === user.id || isAdmin(user)
    case 'meeting':
    case 'import':
      return isAdmin(user)
  }
  return false
}

const synthetic = (rel: string): Where => ({ ...spaceOf(rel), path: rel, ownerId: null })
const canWriteDir = (user: User, rel: string) => canWrite(user, (rel && byPath(rel)) || synthetic(rel))

function assertRead(user: User, id: string): FileItem {
  const f = findFile(id)
  if (!f || f.trashedAt) throw notFound('파일을 찾을 수 없습니다')
  if (!canRead(user, f)) throw forbidden()
  return f
}

function rootLabel(rel: string, u: User) {
  if (rel === `users/${u.handle}`) return tr('내 드라이브')
  if (rel === 'shared') return tr('팀 드라이브')
  if (rel.startsWith('users/')) {
    const h = rel.split('/')[1]
    return tr('{name} 님의 드라이브', { name: db.users.find((x) => x.handle === h)?.name ?? h })
  }
  if (rel.startsWith('channels/')) {
    const c = findChannel(rel.split('/')[1])
    return c?.name ? `#${c.name}` : tr('DM 파일')
  }
  if (rel.startsWith('meetings/')) return tr('회의 녹화')
  if (rel === 'imports') return tr('가져오기')
  return rel
}

/** 파일 행이 없어도 있는 것으로 치는 폴더: 각 공간의 맨 위 */
function isRoot(rel: string) {
  const parts = rel.split('/')
  if (rel === 'shared') return true
  if (parts.length !== 2) return false
  if (parts[0] === 'users') return db.users.some((u) => u.handle === parts[1])
  if (parts[0] === 'channels') return !!findChannel(parts[1])
  if (parts[0] === 'meetings') return db.files.some((f) => f.space === 'meeting' && f.spaceId === parts[1])
  return false
}

const sortListing = (rows: FileItem[]) => rows.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, 'ko', { sensitivity: 'base', numeric: true }))

/** 폴더를 옮기거나 이름을 바꾼다 (하위 경로까지) */
function moveFile(f: FileItem, newRel: string) {
  if (byPath(newRel)) throw badRequest('같은 이름의 항목이 이미 있습니다')
  const parts = newRel.split('/')
  const { space, spaceId } = spaceOf(newRel)
  if (f.isDir) {
    for (const c of db.files) {
      if (c.id === f.id || !c.path.startsWith(f.path + '/')) continue
      c.path = newRel + c.path.slice(f.path.length)
      c.parentPath = newRel + c.parentPath.slice(f.path.length)
      c.space = space
      c.spaceId = spaceId
    }
  }
  f.path = newRel
  f.parentPath = parts.slice(0, -1).join('/')
  f.name = parts[parts.length - 1]
  f.space = space
  f.spaceId = spaceId
  f.updatedAt = now()
  return f
}

/** 완전히 지운다 (폴더면 안의 것까지) */
function purge(f: FileItem) {
  const gone = new Set((f.isDir ? db.files.filter((x) => under(x, f.path)) : [f]).map((x) => x.id))
  db.files = db.files.filter((x) => !gone.has(x.id))
  db.fileShares = db.fileShares.filter((s) => !gone.has(s.file_id))
  db.fileLinks = db.fileLinks.filter((l) => !gone.has(l.file_id))
  for (const id of gone) {
    delete db.transcripts[id]
    for (const k of [id, `${id}#thumb`, `${id}#poster`, `${id}#audio`]) delete db.fileSrc[k]
    if (db.ext.fileText) delete db.ext.fileText[id]
  }
  for (const m of db.messages) if (m.fileIds.some((id) => gone.has(id))) m.fileIds = m.fileIds.filter((id) => !gone.has(id))
}

/** 데모의 NAS: 2TB 디스크 */
const DISK_TOTAL = 2_000_398_934_016
const DISK_USED_BASE = 583_412_000_000

export function registerDrive() {
  // ───────── 드라이브 목록 ─────────
  route('GET', '/drive', (c) => {
    const u = c.me
    const view = c.query.view
    const live = db.files.filter((f) => !f.trashedAt)
    if (view === 'shared-with-me') {
      const ids = new Set(db.fileShares.filter((s) => (s.target_type === 'user' && s.target_id === u.id) || s.target_type === 'all').map((s) => s.file_id))
      return { path: '', view, canWrite: false, items: sortListing(live.filter((f) => ids.has(f.id) && f.spaceId !== u.id)), breadcrumbs: [] }
    }
    if (view === 'recent') {
      const rows = live.filter((f) => !f.isDir && (f.ownerId === u.id || (f.space === 'user' && f.spaceId === u.id)))
      return { path: '', view, canWrite: false, items: rows.sort((a, b) => b.createdAt - a.createdAt).slice(0, 100), breadcrumbs: [] }
    }
    if (view === 'trash') {
      const rows = db.files.filter((f) => f.trashedAt && (f.ownerId === u.id || (f.space === 'user' && f.spaceId === u.id)))
      return { path: '', view, canWrite: true, items: rows.sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0)), breadcrumbs: [] }
    }
    if (view === 'channels') {
      const withFiles = new Set(db.files.filter((f) => f.space === 'channel').map((f) => f.spaceId))
      const chans = db.channels.filter((ch) => withFiles.has(ch.id) && (ch.kind === 'public' || ch.members[u.id]))
      return {
        path: 'channels',
        view,
        canWrite: false,
        breadcrumbs: [],
        // 서버는 id · name · path · isDir · kind · space · spaceId 만 준다. 카드의 날짜가 비지 않게 updatedAt 을 더했다
        items: chans.map((ch) => ({
          id: `chdir_${ch.id}`,
          name: ch.name ? `#${ch.name}` : 'DM',
          path: `channels/${ch.id}`,
          isDir: true,
          kind: 'dir',
          space: 'channel',
          spaceId: ch.id,
          updatedAt: Math.max(...live.filter((f) => f.space === 'channel' && f.spaceId === ch.id).map((f) => f.updatedAt), ch.createdAt),
        })),
      }
    }
    const rel = normRel(c.query.path || `users/${u.handle}`)
    const row = byPath(rel)
    if (!canRead(u, row ?? synthetic(rel))) throw forbidden('이 폴더를 볼 수 없습니다')
    if (!(row && row.isDir && !row.trashedAt) && !isRoot(rel)) throw notFound('폴더가 없습니다')
    const parts = rel.split('/')
    const rootDepth = parts[0] === 'shared' || parts[0] === 'imports' ? 1 : 2
    const breadcrumbs = []
    for (let i = rootDepth; i <= parts.length; i++) {
      const p = parts.slice(0, i).join('/')
      breadcrumbs.push({ name: i === rootDepth ? rootLabel(p, u) : parts[i - 1], path: p })
    }
    return { path: rel, canWrite: canWriteDir(u, rel), items: sortListing(live.filter((f) => f.parentPath === rel)), breadcrumbs }
  })

  route('GET', '/drive/usage', (c) => {
    const files = db.files.filter((f) => !f.isDir)
    const sum = (rows: FileItem[]) => rows.reduce((s, f) => s + f.size, 0)
    const mine = files.filter((f) => f.space === 'user' && f.spaceId === c.me.id)
    const kinds = new Map<string, { kind: string; n: number; s: number }>()
    for (const f of files) {
      const k = kinds.get(f.kind) ?? { kind: f.kind, n: 0, s: 0 }
      k.n++
      k.s += f.size
      kinds.set(f.kind, k)
    }
    return {
      mine: { files: mine.length, bytes: sum(mine) },
      all: { files: files.length, bytes: sum(files) },
      byKind: [...kinds.values()],
      disk: { total: DISK_TOTAL, free: DISK_TOTAL - DISK_USED_BASE - sum(files) },
    }
  })

  route('POST', '/drive/folder', (c) => {
    if (typeof c.body.path !== 'string' || !String(c.body.name ?? '').length) throw badRequest('폴더 이름을 적어 주세요')
    const parent = normRel(c.body.path)
    if (!canWriteDir(c.me, parent)) throw forbidden()
    const name = safeName(c.body.name)
    const rel = `${parent}/${name}`
    if (byPath(rel)) throw badRequest('같은 이름이 이미 있습니다')
    const ts = now()
    const f: FileItem = {
      id: newId('f_'),
      name,
      path: rel,
      parentPath: parent,
      ...spaceOf(rel),
      isDir: true,
      mime: null,
      size: 0,
      kind: 'dir',
      ownerId: c.me.id,
      messageId: null,
      createdAt: ts,
      updatedAt: ts,
      media: {},
      procStatus: 'none',
      procProgress: null,
      indexStatus: 'none',
      trashedAt: null,
    }
    db.files.push(f)
    return f
  })

  // ───────── 파일 정보 · 수정 ─────────
  route('GET', '/files/:id', (c) => {
    const f = assertRead(c.me, c.params.id)
    const writable = canWrite(c.me, f)
    const shares = db.fileShares.filter((s) => s.file_id === f.id).map((s) => ({ target_type: s.target_type, target_id: s.target_id, permission: s.permission }))
    const links = writable ? db.fileLinks.filter((l) => l.file_id === f.id).map((l) => ({ token: l.token, created_at: l.created_at, expires_at: l.expires_at })) : []
    return { ...f, canWrite: writable, shares, links }
  })

  route('PATCH', '/files/:id', (c) => {
    const f = assertRead(c.me, c.params.id)
    if (!canWrite(c.me, f)) throw forbidden()
    const b = c.body as { name?: string; parentPath?: string }
    if (b.name !== undefined && !String(b.name).length) throw badRequest('이름을 적어 주세요')
    const parent = b.parentPath !== undefined ? normRel(b.parentPath) : f.parentPath
    if (b.parentPath !== undefined && !canWriteDir(c.me, parent)) throw forbidden('대상 폴더에 쓸 수 없습니다')
    if (f.isDir && (parent === f.path || parent.startsWith(f.path + '/'))) throw badRequest('하위 폴더로 이동할 수 없습니다')
    const rel = `${parent}/${safeName(b.name ?? f.name)}`
    if (rel === f.path) return f
    return moveFile(f, rel)
  })

  route('DELETE', '/files/:id', (c) => {
    const f = need(findFile(c.params.id))
    if (!canWrite(c.me, f)) throw forbidden()
    if (c.query.permanent || f.trashedAt) {
      purge(f)
      return { ok: true, purged: true }
    }
    const ts = now()
    for (const x of db.files) if (x.id === f.id || (f.isDir && x.path.startsWith(f.path + '/'))) x.trashedAt = ts
    return { ok: true }
  })

  route('POST', '/files/:id/restore', (c) => {
    const f = findFile(c.params.id)
    if (!f || !canWrite(c.me, f)) throw notFound()
    for (const x of db.files) if (x.id === f.id || x.path.startsWith(f.path + '/')) x.trashedAt = null
    return f
  })

  // 다시 인코딩 · 색인: 데모의 파일은 이미 처리가 끝난 상태라 그대로 둔다
  route('POST', '/files/:id/reprocess', (c) => {
    const f = assertRead(c.me, c.params.id)
    if (!canWrite(c.me, f) && !isAdmin(c.me)) throw forbidden()
    return { ok: true }
  })

  // ───────── 공유 ─────────
  route('POST', '/files/:id/shares', (c) => {
    const f = assertRead(c.me, c.params.id)
    if (!canWrite(c.me, f)) throw forbidden()
    const targetType = c.body.targetType
    if (targetType !== 'user' && targetType !== 'all') throw badRequest('공유 대상이 올바르지 않습니다')
    const targetId = String(c.body.targetId ?? '')
    if (targetType === 'user' && !findUser(targetId)) throw badRequest('사용자를 찾을 수 없습니다')
    const permission = c.body.permission === 'write' ? 'write' : 'read'
    db.fileShares = db.fileShares.filter((s) => !(s.file_id === f.id && s.target_type === targetType && s.target_id === targetId))
    db.fileShares.push({ file_id: f.id, target_type: targetType, target_id: targetId, permission, created_by: c.me.id, created_at: now() })
    return { ok: true }
  })

  route('DELETE', '/files/:id/shares', (c) => {
    const f = assertRead(c.me, c.params.id)
    if (!canWrite(c.me, f)) throw forbidden()
    const targetId = c.query.targetId ?? ''
    db.fileShares = db.fileShares.filter((s) => !(s.file_id === f.id && s.target_type === c.query.targetType && s.target_id === targetId))
    return { ok: true }
  })

  // 외부 공유 링크: 주소는 화면이 shareOrigin()(https://demo.invalid)으로 만들어 보여 준다. 실제로 열리지 않는다
  route('POST', '/files/:id/link', (c) => {
    const f = assertRead(c.me, c.params.id)
    if (!canWrite(c.me, f) && f.ownerId !== c.me.id) throw forbidden()
    const days = Number(c.body?.days) || 0
    const token = newId('')
    db.fileLinks.push({ token, file_id: f.id, created_by: c.me.id, created_at: now(), expires_at: days ? now() + days * DAY : null })
    return { token, path: `/api/s/${token}` }
  })

  route('DELETE', '/links/:token', (c) => {
    const l = need(db.fileLinks.find((x) => x.token === c.params.token))
    const f = findFile(l.file_id)
    if (l.created_by !== c.me.id && !(f && canWrite(c.me, f))) throw forbidden()
    db.fileLinks = db.fileLinks.filter((x) => x.token !== l.token)
    return { ok: true }
  })

  // ───────── 내려받기 · 받아쓰기 ─────────
  // 데모의 내려받기는 lib/native.ts 가 파일 주소를 바로 연다. 이 경로로 오더라도 같은 주소를 준다
  route('POST', '/files/:id/download-ticket', (c) => {
    const f = assertRead(c.me, c.params.id)
    return { url: assetUrl('raw', f.id, { download: true }), expiresIn: 300 }
  })

  route('GET', '/files/:id/transcript', (c) => {
    const f = assertRead(c.me, c.params.id)
    return db.transcripts[f.id] ?? []
  })

  // ───────── 올리기 ─────────
  // 데모에서는 uploadFile 이 서버 요청 없이 ../upload.ts 로 처리한다. 화면 밖에서 직접 부른 경우에만 여기로 온다
  route('POST', '/upload', () => {
    throw demoUnavailable()
  })
  route('POST', '/uploads', () => {
    throw demoUnavailable()
  })
  route('GET', '/uploads/:id', () => {
    throw notFound()
  })
  route('PUT', '/uploads/:id', () => {
    throw notFound()
  })
  route('POST', '/uploads/:id/complete', () => {
    throw notFound()
  })
}
