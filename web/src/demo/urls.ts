/**
 * 파일 · 아바타 주소 (lib/api.ts 의 fileUrl · thumbUrl · posterUrl · frameUrl · hlsUrl · audioUrl · avatarUrl 가 여기로 온다).
 * 항상 data: · blob: · 번들된 파일 주소를 돌려준다. 서버 주소(/api/…)는 만들지 않는다.
 *
 * 찾는 순서 (key 는 파일 id, 또는 `${id}#thumb` · `${id}#poster` · `${id}#audio`):
 *   1. 이번 실행에서 올린 파일의 blob: 주소 (assets.ts registerBlob)
 *   2. db.fileSrc[key]: `asset:<ASSETS 키>` 또는 data: 주소
 *   3. 없으면 파일 종류에 맞는 그림 · 빈 내용
 */
import type { UrlKind } from '../lib/api'
import type { FileItem } from '../lib/types'
import { avatarSvg, resolveSrc, runtimeUrl, textDataUrl, thumbSvg } from './assets/assets'
import { db, findFile, findUser } from './db'
import { pickColor } from './util'

const lookup = (key: string) => runtimeUrl(key) ?? resolveSrc(db.fileSrc[key])

/** 파일 내용을 실제로 갖고 있는지 (없으면 raw 는 자리 그림 · 빈 내용을 준다) */
export const hasContent = (id: string) => !!lookup(id)

const placeholder = (f: FileItem | undefined, id: string) => thumbSvg(f?.name ?? '파일', pickColor(id))

function raw(id: string, f: FileItem | undefined): string {
  const hit = lookup(id)
  if (hit) return hit
  if (!f || f.kind === 'image' || f.kind === 'video') return placeholder(f, id)
  if (f.kind === 'text') return textDataUrl('(데모 파일입니다)')
  return `data:${f.mime ?? 'application/octet-stream'};base64,`
}

export function assetUrl(kind: UrlKind, id: string, _opts?: { download?: boolean; ms?: number; v?: string | null }): string {
  if (kind === 'avatar') {
    const u = findUser(id)
    const own = u?.avatarFileId ? lookup(u.avatarFileId) : null
    return own ?? avatarSvg(u?.name ?? '', u?.avatarColor ?? pickColor(id))
  }
  const f = findFile(id)
  switch (kind) {
    case 'thumb':
      return lookup(`${id}#thumb`) ?? (f?.kind === 'image' ? raw(id, f) : (lookup(`${id}#poster`) ?? placeholder(f, id)))
    case 'poster':
    case 'frame':
      return lookup(`${id}#poster`) ?? lookup(`${id}#thumb`) ?? placeholder(f, id)
    case 'audio':
      return lookup(`${id}#audio`) ?? raw(id, f)
    case 'hls':
    case 'raw':
    default:
      // 데모 영상은 media.hls=false 라서 hls 주소는 쓰이지 않지만, 쓰이더라도 원본을 준다
      return raw(id, f)
  }
}
