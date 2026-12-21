import { db, q, insert } from '../db'
import { newId, now, randomToken, sha256 } from '../lib/util'

/**
 * 채널 웹훅 (디스코드/슬랙 방식 들어오는 웹훅).
 * 주소 = /api/hooks/<id>/<token>. 토큰은 해시만 저장하므로 만들 때·새로 발급할 때 한 번만 보여 준다.
 *
 * 표는 마이그레이션 번호를 쓰지 않고 시작할 때 만든다 (CREATE IF NOT EXISTS 라 몇 번 실행해도 같다).
 */
db.exec(/* sql */ `
CREATE TABLE IF NOT EXISTS channel_webhooks (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  name TEXT NOT NULL,
  avatar_url TEXT,
  token_hash TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  uses INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_webhooks_channel ON channel_webhooks(channel_id);
`)

export interface WebhookRow {
  id: string
  channel_id: string
  name: string
  avatar_url: string | null
  token_hash: string
  created_by: string | null
  created_at: number
  last_used_at: number | null
  uses: number
}

export function webhookDTO(w: WebhookRow) {
  return {
    id: w.id,
    channelId: w.channel_id,
    name: w.name,
    avatarUrl: w.avatar_url,
    createdBy: w.created_by,
    createdAt: w.created_at,
    lastUsedAt: w.last_used_at,
    uses: w.uses,
  }
}

export const getWebhook = (id: string) => q.get<WebhookRow>('SELECT * FROM channel_webhooks WHERE id=?', [id])
export const listWebhooks = (channelId: string) =>
  q.all<WebhookRow>('SELECT * FROM channel_webhooks WHERE channel_id=? ORDER BY created_at', [channelId])

export function createWebhook(o: { channelId: string; name: string; avatarUrl?: string | null; createdBy: string }) {
  const id = newId('wh_')
  const token = randomToken(32)
  insert('channel_webhooks', {
    id,
    channel_id: o.channelId,
    name: o.name,
    avatar_url: o.avatarUrl ?? null,
    token_hash: sha256(token),
    created_by: o.createdBy,
    created_at: now(),
  })
  return { row: getWebhook(id)!, token }
}

export function rotateWebhookToken(id: string) {
  const token = randomToken(32)
  q.run('UPDATE channel_webhooks SET token_hash=? WHERE id=?', [sha256(token), id])
  return token
}

/** 토큰 확인 (길이가 같은 해시끼리 비교) */
export function verifyWebhook(id: string, token: string) {
  const w = getWebhook(id)
  if (!w || !token) return null
  return w.token_hash === sha256(token) ? w : null
}

// ───────── 속도 제한: 웹훅마다 1분에 60건 (토큰 버킷) ─────────
const buckets = new Map<string, { tokens: number; at: number }>()
const RATE = 60
export function takeRate(id: string): number | null {
  const t = now()
  const b = buckets.get(id) ?? { tokens: RATE, at: t }
  b.tokens = Math.min(RATE, b.tokens + ((t - b.at) / 60_000) * RATE)
  b.at = t
  buckets.set(id, b)
  if (b.tokens < 1) return Math.ceil(((1 - b.tokens) / RATE) * 60_000) // 다시 보낼 수 있을 때까지 ms
  b.tokens -= 1
  return null
}

// ───────── 들어온 내용 → 메시지 본문 ─────────

/** 디스코드 마크다운 일부를 메신저 표기(슬랙 mrkdwn)로 바꾼다 */
function fromDiscordMarkdown(s: string) {
  return s
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<$2|$1>')
    .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
    .replace(/~~([^~\n]+)~~/g, '~$1~')
    .replace(/@everyone|@here/g, (m) => (m === '@here' ? '<!here>' : '<!channel>'))
}

/** 슬랙 링크 표기 <url|label> 는 그대로 쓰고, 굵게 등도 같은 표기라 손댈 게 거의 없다 */
const fromSlack = (s: string) => s

const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')
const link = (url: string, label: string) => (url && /^https?:\/\//.test(url) ? `<${url}|${label || url}>` : label)

function discordEmbeds(embeds: any[]): string[] {
  const out: string[] = []
  for (const e of embeds.slice(0, 10)) {
    if (!e || typeof e !== 'object') continue
    const lines: string[] = []
    if (e.author?.name) lines.push(`_${str(e.author.name)}_`)
    if (e.title) lines.push(`*${link(str(e.url), str(e.title))}*`)
    if (e.description) lines.push(fromDiscordMarkdown(str(e.description)))
    for (const f of Array.isArray(e.fields) ? e.fields.slice(0, 25) : []) {
      if (f?.name || f?.value) lines.push(`*${str(f.name)}*: ${fromDiscordMarkdown(str(f.value))}`)
    }
    if (e.image?.url) lines.push(str(e.image.url))
    if (e.footer?.text) lines.push(`_${str(e.footer.text)}_`)
    if (lines.length) out.push(lines.map((l) => `> ${l.replace(/\n/g, '\n> ')}`).join('\n'))
  }
  return out
}

function slackAttachments(atts: any[]): string[] {
  const out: string[] = []
  for (const a of atts.slice(0, 20)) {
    if (!a || typeof a !== 'object') continue
    const lines: string[] = []
    if (a.pretext) out.push(fromSlack(str(a.pretext)))
    if (a.author_name) lines.push(`_${link(str(a.author_link), str(a.author_name))}_`)
    if (a.title) lines.push(`*${link(str(a.title_link), str(a.title))}*`)
    if (a.text) lines.push(fromSlack(str(a.text)))
    for (const f of Array.isArray(a.fields) ? a.fields.slice(0, 25) : []) {
      if (f?.title || f?.value) lines.push(`*${str(f.title)}*: ${fromSlack(str(f.value))}`)
    }
    if (a.image_url) lines.push(str(a.image_url))
    if (a.footer) lines.push(`_${str(a.footer)}_`)
    if (!lines.length && a.fallback) lines.push(str(a.fallback))
    if (lines.length) out.push(lines.map((l) => `> ${l.replace(/\n/g, '\n> ')}`).join('\n'))
  }
  return out
}

function slackBlocks(blocks: any[]): string[] {
  const out: string[] = []
  const text = (t: any) => (t && typeof t === 'object' ? str(t.text) : '')
  for (const b of blocks.slice(0, 50)) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'header') out.push(`*${text(b.text)}*`)
    else if (b.type === 'section') {
      const parts = [text(b.text), ...(Array.isArray(b.fields) ? b.fields.map(text) : [])].filter(Boolean)
      if (parts.length) out.push(parts.join('\n'))
    } else if (b.type === 'context') {
      const parts = (Array.isArray(b.elements) ? b.elements : []).map(text).filter(Boolean)
      if (parts.length) out.push(`_${parts.join(' · ')}_`)
    } else if (b.type === 'divider') out.push('───')
    else if (b.type === 'image' && b.image_url) out.push(str(b.image_url))
  }
  return out
}

/** @handle → <@userId> (공백이나 줄 처음에 오는 것만. 이메일 주소는 건드리지 않는다) */
function resolveHandles(text: string) {
  return text.replace(/(^|[\s(])@([a-zA-Z0-9._-]{2,40})\b/g, (whole, pre: string, handle: string) => {
    const u = q.get<{ id: string }>("SELECT id FROM users WHERE handle=? COLLATE NOCASE AND active=1 AND role NOT IN ('visitor')", [handle])
    return u ? `${pre}<@${u.id}>` : whole
  })
}

export interface ParsedPayload {
  format: 'discord' | 'slack'
  text: string
  username?: string
  avatarUrl?: string
}

/** 디스코드(content/embeds) 와 슬랙(text/attachments/blocks) 둘 다 받는다 */
export function parsePayload(body: unknown): ParsedPayload | null {
  if (!body || typeof body !== 'object') return null
  const b = body as Record<string, any>
  const discord = 'content' in b || 'embeds' in b || 'avatar_url' in b
  const parts: string[] = []
  if (discord) {
    if (b.content) parts.push(fromDiscordMarkdown(str(b.content)))
    if (Array.isArray(b.embeds)) parts.push(...discordEmbeds(b.embeds))
  } else {
    // 슬랙은 blocks 가 있으면 text 는 알림용 대체 문구라 blocks 를 우선한다
    const blocks = Array.isArray(b.blocks) ? slackBlocks(b.blocks) : []
    if (blocks.length) parts.push(...blocks)
    else if (b.text) parts.push(fromSlack(str(b.text)))
    if (Array.isArray(b.attachments)) parts.push(...slackAttachments(b.attachments))
  }
  const text = resolveHandles(parts.filter(Boolean).join('\n')).slice(0, 40000)
  if (!text.trim()) return null
  const username = str(b.username).trim().slice(0, 80) || undefined
  const avatar = str(discord ? b.avatar_url : b.icon_url).trim()
  return { format: discord ? 'discord' : 'slack', text, username, avatarUrl: /^https?:\/\//.test(avatar) ? avatar.slice(0, 1000) : undefined }
}

export function markUsed(id: string) {
  q.run('UPDATE channel_webhooks SET uses=uses+1, last_used_at=? WHERE id=?', [now(), id])
}
