/**
 * 파일 올리기 (lib/api.ts uploadFile 의 데모 구현). 서버로 보내지 않고 기기 안에서만 들고 있는다.
 * 내용은 blob: 주소로 쓰고, 화면을 다시 불러와도 남도록 IndexedDB 에 둔다 (blobs.ts).
 * IndexedDB 에 못 넣었을 때만 작은 파일을 data: 주소로 저장한다. 어느 쪽에도 못 남긴 파일은
 * 다시 불러온 뒤 index.ts 가 목록에서 빼고 알린다 (빈 내용을 진짜 파일처럼 내주지 않는다).
 */
import type { UploadTarget } from '../lib/api'
import type { FileItem } from '../lib/types'
import { registerBlob } from './assets/assets'
import { putBlob } from './blobs'
import { db, me, save, userDTO } from './db'
import { publish } from './rt'
import { badRequest, demoUnavailable, httpError, newId, now } from './util'

/** IndexedDB 에 못 넣었을 때, 이보다 작으면 data: 주소로 저장한다 (sessionStorage 용량 때문에 작게 잡는다) */
const KEEP_BYTES = 300 * 1024

const EXT_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', heic: 'image/heic',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/x-m4v',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  hwp: 'application/x-hwp', hwpx: 'application/x-hwpx', zip: 'application/zip',
}

/** 데모에서 올린 파일의 id 목록 (아바타 포함). 내용이 기기에만 있어 다시 불러올 때 따로 챙긴다 */
export const uploadIds = (): string[] => (db.ext.uploads ??= [])
export const isUpload = (id: string) => uploadIds().includes(id)

export const guessMime = (name: string) => EXT_MIME[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream'

/** 서버의 mimeKind 와 같은 분류 */
export function mimeKind(mime: string, name: string): FileItem['kind'] {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  if (mime === 'application/pdf') return 'pdf'
  if (mime.startsWith('text/') || ['json', 'md', 'csv', 'log', 'xml', 'yml', 'yaml', 'js', 'ts', 'html', 'css'].includes(ext)) return 'text'
  if (['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'hwp', 'hwpx', 'key', 'pages', 'numbers'].includes(ext)) return 'doc'
  if (['zip', 'tar', 'gz', '7z', 'rar'].includes(ext)) return 'archive'
  return 'other'
}

/**
 * FileItem 하나를 만든다 (db 에 넣지는 않는다). path 는 저장소 기준 전체 경로다:
 *   'users/<handle>/…' 내 드라이브, 'shared/…' 공용, 'channels/<채널 id>/…' 채널 첨부, 'meetings/<회의 id>/…'
 * space · spaceId · parentPath · kind · mime 은 path 와 이름에서 정한다. 나머지는 o 로 덮는다.
 * 주의: 모듈의 db 를 읽으므로 seed 안에서는 쓰지 않는다 (seed 가 도는 동안 db 는 아직 비어 있어 spaceId · ownerId 가 null 이 된다).
 */
export function makeFile(path: string, o: Partial<FileItem> = {}): FileItem {
  const parts = path.split('/').filter(Boolean)
  const name = o.name ?? parts[parts.length - 1] ?? 'untitled'
  const parentPath = parts.slice(0, -1).join('/')
  const isDir = !!o.isDir
  const mime = isDir ? null : (o.mime ?? guessMime(name))
  let space: FileItem['space'] = 'shared'
  let spaceId: string | null = null
  if (parts[0] === 'users') {
    space = 'user'
    spaceId = db.users.find((u) => u.handle === parts[1])?.id ?? null
  } else if (parts[0] === 'channels') {
    space = 'channel'
    spaceId = parts[1] ?? null
  } else if (parts[0] === 'meetings') {
    space = 'meeting'
    spaceId = parts[1] ?? null
  } else if (parts[0] === 'imports') space = 'import'
  const ts = o.createdAt ?? now()
  return {
    id: newId('f_'),
    name,
    path: parts.join('/'),
    parentPath,
    space,
    spaceId,
    isDir,
    mime,
    size: 0,
    kind: isDir ? 'dir' : mimeKind(mime ?? '', name),
    ownerId: db.meId,
    messageId: null,
    createdAt: ts,
    updatedAt: ts,
    media: {},
    procStatus: isDir ? 'none' : 'ready',
    procProgress: null,
    indexStatus: isDir ? 'none' : 'done',
    trashedAt: null,
    ...o,
  }
}

/** 같은 폴더에 같은 이름이 있으면 '이름 (2).png' 처럼 바꾼다 */
export function uniqueName(parentPath: string, name: string) {
  const taken = new Set(db.files.filter((f) => f.parentPath === parentPath && !f.trashedAt).map((f) => f.name))
  if (!taken.has(name)) return name
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let i = 2; ; i++) {
    const n = `${base} (${i})${ext}`
    if (!taken.has(n)) return n
  }
}

const readDataUrl = (file: Blob) =>
  new Promise<string | null>((resolve) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => resolve(null)
    r.readAsDataURL(file)
  })

const imageSize = (url: string) =>
  new Promise<{ width?: number; height?: number }>((resolve) => {
    const img = new Image()
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight })
    img.onerror = () => resolve({})
    img.src = url
  })

/** 올리는 것처럼 보이게 진행률을 흘린다 (크기에 따라 0.4~1.6초) */
function simulate(size: number, onProgress?: (p: number) => void, signal?: AbortSignal) {
  const total = Math.min(1600, 400 + size / 4000)
  const start = performance.now()
  return new Promise<void>((resolve, reject) => {
    const tick = () => {
      if (signal?.aborted) return reject(httpError(0, '취소됨'))
      const p = Math.min(1, (performance.now() - start) / total)
      onProgress?.(p)
      if (p >= 1) resolve()
      else setTimeout(tick, 60)
    }
    tick()
  })
}

export async function demoUpload(file: File, target: UploadTarget, onProgress?: (p: number) => void, signal?: AbortSignal): Promise<any> {
  if (!db.loggedIn) throw httpError(401, '로그인이 필요합니다')
  if (target.kind === 'import') throw demoUnavailable()
  if (file.size > 200 * 1024 * 1024) throw badRequest('데모에서는 200MB 이하 파일만 올릴 수 있습니다')
  const user = me()
  const dir = target.kind === 'channel' ? `channels/${target.channelId}` : target.kind === 'drive' ? target.path.replace(/^\/+|\/+$/g, '') : `users/${user.handle}/.avatar`
  if (target.kind === 'channel' && !db.channels.some((c) => c.id === target.channelId)) throw badRequest('채널을 찾을 수 없습니다')

  await simulate(file.size, onProgress, signal)

  const name = target.kind === 'avatar' ? file.name : uniqueName(dir, file.name.replace(/[/\\]/g, '_') || 'untitled')
  const f = makeFile(`${dir}/${name}`, { mime: file.type || undefined, size: file.size, ownerId: user.id })
  const blobUrl = URL.createObjectURL(file)
  registerBlob(f.id, blobUrl)
  uploadIds().push(f.id)
  if (!(await putBlob(f.id, file)) && file.size <= KEEP_BYTES) {
    const data = await readDataUrl(file)
    if (data) db.fileSrc[f.id] = data
  }
  if (f.kind === 'image') f.media = { ...(await imageSize(blobUrl)), thumb: true }
  else if (f.kind === 'video') f.media = { direct: true, hls: false }
  else if (f.kind === 'audio') f.media = { audio: true }

  if (target.kind === 'avatar') {
    // 아바타는 드라이브 목록에 넣지 않고 주소만 기억한다
    user.avatarFileId = f.id
    publish('user.updated', userDTO(user))
    save()
    return { avatar: f.id }
  }
  db.files.push(f)
  save()
  return f
}
