import { memo, useMemo } from 'react'
import DOMPurify from 'dompurify'
import { useStore } from '../../lib/store'
import { parseInternalLink } from '../../lib/internalLinks'

/**
 * 슬랙 mrkdwn 호환 렌더러:
 *  *굵게* _기울임_ ~취소선~ `코드` ```코드 블록``` > 인용
 *  <@userId> 멘션, <#channelId|이름>, <!channel> <!here>, <url|라벨>, 일반 URL 자동 링크
 */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const unesc = (s: string) => s.replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&')

/** NASlack 링크는 앱 안에서 열고, 다른 링크는 새 창으로 */
function linkTag(url: string, label: string) {
  const internal = parseInternalLink(url)
  if (internal) return `<a href="${esc(internal.path)}" data-internal="1">${esc(label)}</a>`
  return `<a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(label)}</a>`
}

export interface RenderCtx {
  groups?: Record<string, { handle: string; memberIds: string[] }>
  emoji?: Record<string, string>
}

export function renderMrkdwn(text: string, users: Record<string, { name: string }>, meId?: string, highlight?: string, ctx: RenderCtx = {}) {
  const blocks: string[] = []
  // 코드 블록 보호
  let src = text.replace(/```([\s\S]*?)```/g, (_, code) => {
    blocks.push(`<pre><code>${esc(code.replace(/^\n/, ''))}</code></pre>`)
    return `\u0000B${blocks.length - 1}\u0000`
  })
  const inline: string[] = []
  src = src.replace(/`([^`\n]+)`/g, (_, code) => {
    inline.push(`<code>${esc(code)}</code>`)
    return `\u0000I${inline.length - 1}\u0000`
  })
  // 토큰 (<...>) 을 먼저 치환해 보호
  const tokens: string[] = []
  src = src.replace(/<([^<>\n]+)>/g, (whole, inner: string) => {
    let html: string | null = null
    if (inner.startsWith('@')) {
      const id = inner.slice(1).split('|')[0]
      const name = users[id]?.name ?? inner.split('|')[1] ?? '알 수 없음'
      html = `<span class="mention${id === meId ? ' mention-me' : ''}" data-user="${esc(id)}">@${esc(name)}</span>`
    } else if (inner.startsWith('#')) {
      const [id, name] = inner.slice(1).split('|')
      html = `<a href="/c/${esc(id)}" data-internal="1" class="mention">#${esc(name ?? id)}</a>`
    } else if (inner.startsWith('!subteam^')) {
      const [id, label] = inner.slice(9).split('|')
      const g = ctx.groups?.[id]
      const mine = !!meId && !!g?.memberIds.includes(meId)
      html = `<span class="mention${mine ? ' mention-me' : ''}" title="사용자 그룹">@${esc(g?.handle ?? label ?? '그룹')}</span>`
    } else if (inner === '!channel' || inner === '!here' || inner === '!everyone') {
      html = `<span class="mention mention-me">@${inner.slice(1)}</span>`
    } else if (/^(https?:\/\/|mailto:)/.test(inner)) {
      const [url, label] = inner.split('|')
      html = linkTag(url, label ?? url)
    }
    if (html === null) return whole
    tokens.push(html)
    return `\u0000T${tokens.length - 1}\u0000`
  })
  let html = esc(src)
  // 자동 링크
  html = html.replace(/(^|[\s(])(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, (_, pre, url) => `${pre}${linkTag(unesc(url), unesc(url))}`)
  // 서식
  html = html.replace(/(^|[\s(>])\*(?!\s)([^*\n]+?)\*(?=$|[\s).,!?:;<])/g, '$1<b>$2</b>')
  html = html.replace(/(^|[\s(>])_(?!\s)([^_\n]+?)_(?=$|[\s).,!?:;<])/g, '$1<i>$2</i>')
  html = html.replace(/(^|[\s(>])~(?!\s)([^~\n]+?)~(?=$|[\s).,!?:;<])/g, '$1<s>$2</s>')
  // 커스텀 이모지 :name:
  if (ctx.emoji && Object.keys(ctx.emoji).length) {
    html = html.replace(/:([a-z0-9가-힣_+-]{1,32}):/g, (w, name) => {
      const url = ctx.emoji![name]
      if (!url) return w
      tokens.push(`<img src="${esc(url)}" alt=":${esc(name)}:" title=":${esc(name)}:" class="inline-block h-[1.375em] w-auto align-text-bottom" />`)
      return `\u0000T${tokens.length - 1}\u0000`
    })
  }
  // 글머리표 / 번호 목록: 같은 종류가 이어지는 줄을 하나의 목록으로 묶는다
  {
    const out: string[] = []
    let list: { tag: 'ul' | 'ol'; start: number; items: string[] } | null = null
    const flush = () => {
      if (!list) return
      const cls = list.tag === 'ul' ? 'list-disc pl-5 my-0.5' : 'list-decimal pl-6 my-0.5'
      const startAttr = list.tag === 'ol' && list.start !== 1 ? ` start="${list.start}"` : ''
      // 목록은 블록이라 앞뒤 줄바꿈(<br>)을 따로 넣지 않도록 직전 줄에 붙인다
      const html = `<${list.tag}${startAttr} class="${cls}">${list.items.map((x) => `<li>${x}</li>`).join('')}</${list.tag}>`
      if (out.length) out[out.length - 1] += html
      else out.push(html)
      out.push('\u0003') // 목록 뒤 줄바꿈 표시 (아래에서 지움)
      list = null
    }
    for (const l of html.split('\n')) {
      const b = /^\s*(?:[-•]|\*(?=\s))\s+(.*)$/.exec(l)
      const n = b ? null : /^\s*(\d{1,3})[.)]\s+(.*)$/.exec(l)
      if (b || n) {
        const tag = b ? 'ul' : 'ol'
        if (!list || list.tag !== tag) {
          flush()
          list = { tag, start: n ? Number(n[1]) : 1, items: [] }
        }
        list.items.push(b ? b[1] : n![2])
        continue
      }
      flush()
      out.push(l)
    }
    flush()
    html = out
      .join('\n')
      .replace(/\n?\u0003\n?/g, (m) => (m.startsWith('\n') && m.endsWith('\n') ? '' : ''))
  }
  // 인용
  html = html
    .split('\n')
    .map((l) => (l.startsWith('&gt; ') || l === '&gt;' ? `<blockquote>${l.replace(/^&gt; ?/, '')}</blockquote>` : l))
    .join('\n')
    .replace(/<\/blockquote>\n<blockquote>/g, '<br>')
  html = html.replace(/\n/g, '<br>')
  html = html.replace(/\u0000T(\d+)\u0000/g, (_, i) => tokens[+i])
  html = html.replace(/\u0000I(\d+)\u0000/g, (_, i) => inline[+i])
  html = html.replace(/\u0000B(\d+)\u0000/g, (_, i) => blocks[+i])
  if (highlight) {
    const words = highlight.split(/\s+/).filter((w) => w.length >= 2).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    if (words.length) html = html.replace(new RegExp(`(?<![<][^>]*)(${words.join('|')})`, 'gi'), '<mark class="bg-amber-100 rounded">$1</mark>')
  }
  return DOMPurify.sanitize(html, { ADD_ATTR: ['target', 'data-user', 'data-internal', 'start'] })
}

export const MessageText = memo(function MessageText({ text, highlight, className }: { text: string; highlight?: string; className?: string }) {
  const users = useStore((s) => s.users)
  const meId = useStore((s) => s.me?.id)
  const groupList = useStore((s) => s.groups)
  const emoji = useStore((s) => s.emoji)
  const groups = useMemo(() => Object.fromEntries(groupList.map((g) => [g.id, g])), [groupList])
  const html = useMemo(() => renderMrkdwn(text, users, meId, highlight, { groups, emoji }), [text, users, meId, highlight, groups, emoji])
  return (
    <div
      className={`msg-text text-[15px] leading-relaxed text-slate-800 break-words ${className ?? ''}`}
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={(e) => {
        const a = (e.target as HTMLElement).closest('a[data-internal]') as HTMLAnchorElement | null
        if (a) {
          e.preventDefault()
          window.dispatchEvent(new CustomEvent('naslack:navigate', { detail: a.getAttribute('href') }))
        }
      }}
    />
  )
})

/** 알림/미리보기용 평문 */
export function plainText(text: string, users: Record<string, { name: string }>) {
  return text
    .replace(/<@([^|>]+)(\|[^>]*)?>/g, (_, id) => `@${users[id]?.name ?? '사용자'}`)
    .replace(/<#[^|>]+\|([^>]+)>/g, '#$1')
    .replace(/<!(channel|here)>/g, '@$1')
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/[*_~`]/g, '')
}
