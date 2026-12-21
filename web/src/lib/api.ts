/** REST API 클라이언트 (/api) */
import { tr } from './i18n'
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public data?: any,
  ) {
    super(message)
  }
}

export type UrlKind = 'raw' | 'thumb' | 'poster' | 'frame' | 'hls' | 'avatar' | 'audio'

/**
 * 서버 대신 요청을 처리하는 대체 전송 계층 (앱의 데모 모드가 끼운다).
 * 설정하지 않으면 아래 코드는 지금까지와 똑같이 서버로 요청한다.
 */
export interface Transport {
  /** 실패는 ApiError 로 던진다 */
  request(method: string, path: string, body?: unknown): Promise<any>
  upload(file: File, target: UploadTarget, onProgress?: (p: number) => void, signal?: AbortSignal): Promise<any>
  url(kind: UrlKind, id: string, opts?: { download?: boolean; ms?: number; v?: string | null }): string
}

let transport: Transport | null = null
export const setTransport = (t: Transport | null) => {
  transport = t
}

const unauthorized = (path: string) => {
  if (!path.startsWith('/auth/')) window.dispatchEvent(new Event('naslack:unauthorized'))
}

async function request<T>(method: string, path: string, body?: unknown, init: RequestInit = {}): Promise<T> {
  if (transport) {
    try {
      return (await transport.request(method, path, body)) as T
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) unauthorized(path)
      throw e
    }
  }
  const headers: Record<string, string> = {}
  let payload: BodyInit | undefined
  if (body instanceof FormData || body instanceof Blob) payload = body as BodyInit
  else if (body !== undefined) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const res = await fetch(`/api${path}`, { method, headers, body: payload, credentials: 'same-origin', ...init })
  const text = await res.text()
  let data: any = text
  try {
    data = text ? JSON.parse(text) : null
  } catch {}
  if (!res.ok) {
    if (res.status === 401) unauthorized(path)
    throw new ApiError(res.status, data?.error ?? res.statusText, data)
  }
  return data as T
}

export const api = {
  get: <T = any>(p: string) => request<T>('GET', p),
  post: <T = any>(p: string, b?: unknown) => request<T>('POST', p, b ?? {}),
  put: <T = any>(p: string, b?: unknown) => request<T>('PUT', p, b ?? {}),
  patch: <T = any>(p: string, b?: unknown) => request<T>('PATCH', p, b ?? {}),
  del: <T = any>(p: string) => request<T>('DELETE', p),
}

export const qs = (o: Record<string, unknown>) => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v))
  const s = p.toString()
  return s ? `?${s}` : ''
}

export type UploadTarget = { kind: 'drive'; path: string } | { kind: 'channel'; channelId: string } | { kind: 'import' } | { kind: 'avatar' }

const CHUNK = 8 * 1024 * 1024
const SMALL = 16 * 1024 * 1024

/**
 * 파일 업로드. 큰 파일(16MB+)은 8MB 청크 단위로 이어받기 업로드.
 * onProgress(0~1)
 */
export async function uploadFile(file: File, target: UploadTarget, onProgress?: (p: number) => void, signal?: AbortSignal): Promise<any> {
  if (transport) return transport.upload(file, target, onProgress, signal)
  if (file.size < SMALL) {
    const fd = new FormData()
    fd.append('file', file, file.name)
    const q =
      target.kind === 'channel' ? qs({ channelId: target.channelId }) : target.kind === 'drive' ? qs({ path: target.path }) : qs({ kind: target.kind })
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', `/api/upload${q}`)
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total)
      xhr.onload = () => {
        const data = JSON.parse(xhr.responseText || '{}')
        if (xhr.status >= 400) reject(new ApiError(xhr.status, data.error ?? tr('업로드 실패')))
        else resolve(data.files?.[0])
      }
      xhr.onerror = () => reject(new ApiError(0, tr('네트워크 오류')))
      signal?.addEventListener('abort', () => xhr.abort())
      xhr.send(fd)
    })
  }
  const init = await api.post<{ id: string; received: number }>('/uploads', { name: file.name, size: file.size, target, mime: file.type })
  let offset = init.received
  while (offset < file.size) {
    if (signal?.aborted) throw new ApiError(0, tr('취소됨'))
    const blob = file.slice(offset, offset + CHUNK)
    let tries = 0
    for (;;) {
      try {
        const r = await fetch(`/api/uploads/${init.id}?offset=${offset}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream' },
          body: blob,
          signal,
        })
        const j = await r.json()
        if (!r.ok) throw new ApiError(r.status, j.error)
        offset = j.received
        break
      } catch (e) {
        if (++tries > 4 || signal?.aborted) throw e
        await new Promise((r) => setTimeout(r, 1000 * tries))
        const st = await api.get<{ received: number }>(`/uploads/${init.id}`)
        offset = st.received
        break
      }
    }
    onProgress?.(offset / file.size)
  }
  return api.post(`/uploads/${init.id}/complete`)
}

export const fileUrl = (id: string, download = false) => (transport ? transport.url('raw', id, { download }) : `/api/files/${id}/raw${download ? '?download=1' : ''}`)
export const thumbUrl = (id: string) => (transport ? transport.url('thumb', id) : `/api/files/${id}/thumb`)
export const posterUrl = (id: string) => (transport ? transport.url('poster', id) : `/api/files/${id}/poster`)
/** 영상의 특정 시점(ms) 프레임 */
export const frameUrl = (id: string, ms: number) => (transport ? transport.url('frame', id, { ms }) : `/api/files/${id}/frame?t=${Math.round(ms)}`)
export const hlsUrl = (id: string) => (transport ? transport.url('hls', id) : `/api/files/${id}/hls/master.m3u8`)
/** 음성 파일의 브라우저 재생용 스트림 */
export const audioUrl = (id: string) => (transport ? transport.url('audio', id) : `/api/files/${id}/audio`)
export const avatarUrl = (userId: string, v?: string | null) => (transport ? transport.url('avatar', userId, { v }) : `/api/users/${userId}/avatar${v ? `?v=${v}` : ''}`)
