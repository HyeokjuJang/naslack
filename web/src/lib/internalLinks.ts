/**
 * NASlack 안쪽 링크 판별.
 * 같은 주소(origin)의 링크, 또는 다른 주소로 열었더라도(LAN IP ↔ 도메인) 경로·id 모양이 NASlack 인 링크를
 * 앱 안에서 바로 열고 미리보기를 붙이는 데 쓴다.
 */
export type InternalLink =
  | { kind: 'message'; id: string; channelId: string; path: string; url: string }
  | { kind: 'task'; id: string; projectId: string; path: string; url: string }
  | { kind: 'page'; path: string; url: string }

const MSG = /^m_[A-Za-z0-9_-]+$/
const CH = /^[cd]_[A-Za-z0-9_-]+$/
const TASK = /^t_[A-Za-z0-9_-]+$/
const PROJ = /^p_[A-Za-z0-9_-]+$/

export function parseInternalLink(raw: string): InternalLink | null {
  let u: URL
  try {
    u = new URL(raw, location.href)
  } catch {
    return null
  }
  if (!/^https?:$/.test(u.protocol)) return null
  const sameHost = u.host === location.host
  const path = u.pathname + u.search + u.hash
  const parts = u.pathname.split('/').filter(Boolean)
  if (parts[0] === 'c' && parts[1] && CH.test(parts[1])) {
    const m = u.searchParams.get('m') ?? u.searchParams.get('thread')
    if (m && MSG.test(m)) return { kind: 'message', id: m, channelId: parts[1], path, url: raw }
    return { kind: 'page', path, url: raw }
  }
  if (parts[0] === 'projects' && parts[1] && PROJ.test(parts[1])) {
    const t = u.searchParams.get('task')
    if (t && TASK.test(t)) return { kind: 'task', id: t, projectId: parts[1], path, url: raw }
    return { kind: 'page', path, url: raw }
  }
  // 다른 화면은 같은 주소일 때만 안쪽 링크로 본다
  if (sameHost && !u.pathname.startsWith('/api/') && !u.pathname.startsWith('/s3/')) return { kind: 'page', path, url: raw }
  return null
}

export const navigateInApp = (path: string) => window.dispatchEvent(new CustomEvent('naslack:navigate', { detail: path }))

/** 텍스트의 URL 들 (<url|라벨> 포함, 코드 블록 제외) */
export function extractUrls(text: string): string[] {
  const src = text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ')
  const out: string[] = []
  const add = (u: string) => {
    u = u.replace(/[.,;:!?)\]'"]+$/, '')
    if (!out.includes(u)) out.push(u)
  }
  for (const m of src.matchAll(/<(https?:\/\/[^|>\s]+)(?:\|[^>]*)?>/g)) add(m[1])
  for (const m of src.replace(/<[^>]*>/g, ' ').matchAll(/https?:\/\/[^\s<>]+/g)) add(m[0])
  return out
}

/** 미리보기를 붙일 NASlack 링크 (메시지 · 작업), 중복 없이 최대 n 개 */
export function previewLinks(text: string, n = 3) {
  const seen = new Set<string>()
  const out: Extract<InternalLink, { kind: 'message' | 'task' }>[] = []
  for (const url of extractUrls(text)) {
    const l = parseInternalLink(url)
    if (!l || l.kind === 'page' || seen.has(l.kind + l.id)) continue
    seen.add(l.kind + l.id)
    out.push(l)
    if (out.length >= n) break
  }
  return out
}
