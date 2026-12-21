import dns from 'node:dns/promises'
import net from 'node:net'
import { q, parseJSON } from '../db'
import { now } from '../lib/util'
import { sendToChannel } from '../lib/realtime'
import { getMessage, messageDTO } from './chat'

/**
 * 링크 미리보기 (Slack unfurl).
 * 메시지에 든 http(s) 링크의 og:title / og:description / og:image 를 읽어 meta.unfurls 에 붙인다.
 * 사내망 주소(사설·루프백·링크로컬)는 열지 않는다 (서버를 통해 내부 페이지를 들여다보는 것을 막음).
 */
export interface LinkPreview {
  url: string
  title: string
  description?: string
  image?: string
  siteName?: string
}

const MAX_LINKS = 3
// 유튜브처럼 <head> 가 아주 긴 페이지가 있다 (og 태그가 780KB 지점). </head> 를 만나면 그 전에 멈춘다
const MAX_BYTES = 2 * 1024 * 1024
const TIMEOUT_MS = 5000
const OK_TTL = 24 * 3600_000
const FAIL_TTL = 3600_000

/** NASlack 대화·작업 링크는 웹 화면이 직접 미리보기를 그린다 (서버가 자기 페이지를 읽어 올 필요 없음) */
function isNaslackLink(u: string): boolean {
  try {
    return /^\/(c\/[cd]_|projects\/p_)[A-Za-z0-9_-]+/.test(new URL(u).pathname)
  } catch {
    return false
  }
}

/** 메시지 텍스트에서 미리보기할 URL 을 뽑는다 (<url|라벨>, 맨 URL). 코드 블록 안은 제외 */
export function extractUrls(text: string): string[] {
  const src = text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ')
  const out: string[] = []
  const add = (u: string) => {
    u = u.replace(/[.,;:!?)\]'"]+$/, '')
    if (/^https?:\/\//i.test(u) && !isNaslackLink(u) && !out.includes(u)) out.push(u)
  }
  for (const m of src.matchAll(/<(https?:\/\/[^|>\s]+)(?:\|[^>]*)?>/g)) add(m[1])
  for (const m of src.replace(/<[^>]*>/g, ' ').matchAll(/https?:\/\/[^\s<>]+/g)) add(m[0])
  return out.slice(0, MAX_LINKS)
}

function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    )
  }
  const v = ip.toLowerCase()
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7))
  return v === '::' || v === '::1' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb')
}

async function assertPublicHost(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost') || host.endsWith('.internal')) throw new Error('private host')
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true })
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('private host')
}

/** 리다이렉트를 직접 따라가며 매 단계 주소를 검사한다 */
async function fetchHtml(start: string): Promise<{ url: string; html: string } | null> {
  let url = new URL(start)
  for (let hop = 0; hop < 4; hop++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    await assertPublicHost(url)
    const res = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'user-agent': 'NASlackBot/1.0 (link preview)', accept: 'text/html,application/xhtml+xml', 'accept-language': 'ko,en;q=0.8' },
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      await res.body?.cancel()
      if (!loc) return null
      url = new URL(loc, url)
      continue
    }
    if (!res.ok || !/html/i.test(res.headers.get('content-type') ?? '')) {
      await res.body?.cancel()
      return null
    }
    // 앞부분만 읽는다 (<head> 면 충분)
    const reader = res.body!.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    let tail = '' // 조각 경계에 걸린 '</head>' 도 찾도록 앞 조각의 끝을 붙여서 본다
    while (size < MAX_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.byteLength
      const text = tail + Buffer.from(value).toString('latin1')
      if (text.includes('</head>')) break
      tail = text.slice(-8)
    }
    await reader.cancel().catch(() => {})
    const buf = Buffer.concat(chunks)
    const charset = /charset=["']?([\w-]+)/i.exec(res.headers.get('content-type') ?? '')?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(buf.toString('latin1'))?.[1] ?? 'utf-8'
    let html: string
    try {
      html = new TextDecoder(charset.toLowerCase()).decode(buf)
    } catch {
      html = buf.toString('utf8')
    }
    return { url: url.toString(), html }
  }
  return null
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
function decode(s: string) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (w, n) => ENTITIES[n.toLowerCase()] ?? w)
    .replace(/\s+/g, ' ')
    .trim()
}

export function parsePreview(pageUrl: string, html: string): LinkPreview | null {
  const meta: Record<string, string> = {}
  for (const tag of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs: Record<string, string> = {}
    for (const a of tag[0].matchAll(/([a-z:-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi)) attrs[a[1].toLowerCase()] = a[3] ?? a[4] ?? a[5] ?? ''
    const key = (attrs.property ?? attrs.name ?? '').toLowerCase()
    if (key && attrs.content && !(key in meta)) meta[key] = decode(attrs.content)
  }
  const title = meta['og:title'] ?? meta['twitter:title'] ?? decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '')
  if (!title) return null
  let image: string | undefined = meta["og:image"] ?? meta["og:image:url"] ?? meta["twitter:image"]
  if (image) {
    try {
      const u = new URL(image, pageUrl)
      image = u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : undefined
    } catch {
      image = undefined
    }
  }
  const description = meta['og:description'] ?? meta['twitter:description'] ?? meta['description']
  return {
    url: pageUrl,
    title: title.slice(0, 200),
    description: description?.slice(0, 300) || undefined,
    image,
    siteName: (meta['og:site_name'] ?? new URL(pageUrl).hostname.replace(/^www\./, '')).slice(0, 80),
  }
}

export async function getPreview(url: string): Promise<LinkPreview | null> {
  const cached = q.get<{ data: string | null; fetched_at: number }>('SELECT data, fetched_at FROM link_previews WHERE url=?', [url])
  if (cached && now() - cached.fetched_at < (cached.data ? OK_TTL : FAIL_TTL)) return parseJSON<LinkPreview | null>(cached.data, null)
  let p: LinkPreview | null = null
  try {
    const r = await fetchHtml(url)
    if (r) p = parsePreview(r.url, r.html)
    if (p) p.url = url // 사용자가 쓴 주소로 연다
  } catch {
    p = null
  }
  q.run('INSERT INTO link_previews(url,data,fetched_at) VALUES(?,?,?) ON CONFLICT(url) DO UPDATE SET data=excluded.data, fetched_at=excluded.fetched_at', [
    url,
    p ? JSON.stringify(p) : null,
    now(),
  ])
  return p
}

function setMeta(messageId: string, patch: Record<string, unknown>) {
  const m = getMessage(messageId)
  if (!m) return
  const meta = { ...parseJSON<Record<string, unknown>>(m.meta, {}), ...patch }
  for (const k of Object.keys(meta)) if (meta[k] === undefined) delete meta[k]
  q.run('UPDATE messages SET meta=? WHERE id=?', [Object.keys(meta).length ? JSON.stringify(meta) : null, messageId])
  sendToChannel(m.channel_id, 'message.updated', messageDTO(getMessage(messageId)!))
}

/** 메시지를 보내거나 고친 뒤 호출. 비동기로 미리보기를 붙이고 message.updated 를 보낸다 */
export async function unfurlMessage(messageId: string) {
  const m = getMessage(messageId)
  if (!m || m.deleted || m.kind !== 'user') return
  const meta = parseJSON<Record<string, any>>(m.meta, {})
  if (meta.unfurlHidden) return
  const urls = extractUrls(m.text)
  const prev: LinkPreview[] = meta.unfurls ?? []
  if (!urls.length) {
    if (prev.length) setMeta(messageId, { unfurls: undefined })
    return
  }
  const previews = (await Promise.all(urls.map(getPreview))).filter((p): p is LinkPreview => !!p)
  const cur = getMessage(messageId)
  if (!cur || cur.deleted || cur.text !== m.text) return // 그 사이 수정/삭제됨
  if (JSON.stringify(previews) === JSON.stringify(prev)) return
  setMeta(messageId, { unfurls: previews.length ? previews : undefined })
}

/** 작성자가 미리보기를 지움 (다시 붙지 않음) */
export function hideUnfurls(messageId: string) {
  setMeta(messageId, { unfurls: undefined, unfurlHidden: true })
}
