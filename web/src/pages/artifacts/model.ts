import { marked, type Token, type Tokens } from 'marked'

export const kinds = { markdown: '마크다운', code: '코드', image: '이미지', video: '동영상', audio: '오디오', link: '링크' }
export type Block = { id: string; kind: keyof typeof kinds; text: string; url?: string }
export type Content = { title: string; blocks: Block[]; resolved: boolean; channels: string[] }
export type Comment = {
  id: string
  author: string
  authorName: string
  block: string | null
  text: string
  resolved: number
}
export type Doc = Content & { id: string; version: number; comments: Comment[]; editable: boolean; canAssign: boolean }
export type Entry = Pick<Doc, 'id' | 'title' | 'version' | 'resolved'> & { updated: number; personal?: number }

export function newBlock(kind: Block['kind'], text = ''): Block {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (n) => n.toString(16).padStart(2, '0')).join('')
  return { id, kind, text }
}

/**
 * 화면에서는 마크다운 블록 하나를 노션처럼 "한 줄짜리 블록"(문단 · 제목 · 목록 항목 …)으로 다룬다.
 * 저장 형식은 그대로 마크다운 글자라서 서버 · 에이전트 쪽은 바뀌는 것이 없다.
 * 한 줄로 나타낼 수 없는 것(표 · HTML · 그림 문법)은 raw 로 두고 마크다운 원문을 고친다.
 */
export type TextType = 'p' | 'h1' | 'h2' | 'h3' | 'bullet' | 'number' | 'todo' | 'quote'
export type PieceType = TextType | 'divider' | 'raw'
export type Piece = { type: PieceType; body: string; indent: number; checked: boolean }

const piece = (type: PieceType, body = '', indent = 0, checked = false): Piece => ({ type, body, indent, checked })
const soft = (body = '') => !/\n\s*\n/.test(body)
const depth = (pad: string) => Math.min(4, Math.floor(pad.length / 2))
/** 문단으로 보여 줄 수 없는 마크다운: 코드 울타리 · 표 · HTML · 그림 */
const complex = /^\s*(```|~~~|<[a-zA-Z!/])|\n\s*\|?\s*:?-{3,}:?\s*\||!\[[^\]]*\]\(/m

export function parse(text: string): Piece {
  if (!text.trim()) return piece('p')
  if (/^-{3,}$/.test(text.trim())) return piece('divider')
  let m: RegExpExecArray | null
  if ((m = /^(#{1,3}) ([^\n]*)$/.exec(text))) return piece(('h' + m[1].length) as PieceType, m[2] ?? '')
  if ((m = /^( *)- \[([ xX])\] ([\s\S]*)$/.exec(text)) && soft(m[3]))
    return piece('todo', m[3] ?? '', depth(m[1]), m[2] !== ' ')
  if ((m = /^( *)[-*] ([\s\S]*)$/.exec(text)) && soft(m[2])) return piece('bullet', m[2] ?? '', depth(m[1]))
  if ((m = /^( *)\d+\. ([\s\S]*)$/.exec(text)) && soft(m[2])) return piece('number', m[2] ?? '', depth(m[1]))
  const lines = text.split('\n')
  if (lines.every((l) => l.startsWith('> '))) {
    const body = lines.map((l) => l.slice(2)).join('\n')
    if (soft(body)) return piece('quote', body)
  }
  if (soft(text) && !complex.test(text)) return piece('p', text)
  return piece('raw', text)
}

export function format(p: Piece): string {
  const pad = '  '.repeat(p.indent)
  switch (p.type) {
    case 'h1':
    case 'h2':
    case 'h3':
      return '#'.repeat(Number(p.type[1])) + ' ' + p.body.replace(/\n/g, ' ')
    case 'bullet':
      return pad + '- ' + p.body
    case 'number':
      return pad + '1. ' + p.body
    case 'todo':
      return pad + `- [${p.checked ? 'x' : ' '}] ` + p.body
    case 'quote':
      return p.body
        .split('\n')
        .map((l) => '> ' + l)
        .join('\n')
    case 'divider':
      return '---'
    default:
      return p.body
  }
}

type Part = Pick<Block, 'kind' | 'text'>
const md = (p: Piece): Part => ({ kind: 'markdown', text: format(p) })

/** 목록 토큰 → 항목마다 한 블록. 항목 안에 문단이 여럿이거나 코드가 있으면 null (원문 유지) */
function listParts(list: Tokens.List, indent: number): Part[] | null {
  const out: Part[] = []
  for (const item of list.items) {
    const inner = item.tokens.filter((t) => t.type !== 'space' && t.type !== 'checkbox')
    const [first, ...rest] = inner
    if (first && first.type !== 'text' && first.type !== 'paragraph') return null
    if (rest.some((t) => t.type !== 'list')) return null
    const task = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]/.exec(item.raw)
    const body = ((first as Tokens.Text | undefined)?.text ?? '').replace(/^\[[ xX]\]\s+/, '')
    out.push(md(piece(task ? 'todo' : list.ordered ? 'number' : 'bullet', body, Math.min(4, indent), !!task && task[1] !== ' ')))
    for (const sub of rest) {
      const nested = listParts(sub as Tokens.List, indent + 1)
      if (!nested) return null
      out.push(...nested)
    }
  }
  return out
}

/** 여러 문단이 든 마크다운을 한 줄짜리 블록들로 나눈다 (기존 문서 · 붙여넣기) */
export function split(text: string): Part[] {
  let tokens: Token[]
  try {
    tokens = marked.lexer(text)
  } catch {
    return [{ kind: 'markdown', text }]
  }
  const out: Part[] = []
  for (const t of tokens) {
    const raw = () => out.push({ kind: 'markdown', text: t.raw.trim() })
    if (t.type === 'space') continue
    else if (t.type === 'heading') out.push(md(piece(('h' + Math.min(3, t.depth)) as PieceType, t.text)))
    else if (t.type === 'paragraph') out.push({ kind: 'markdown', text: t.text })
    else if (t.type === 'hr') out.push(md(piece('divider')))
    else if (t.type === 'code') out.push({ kind: 'code', text: t.text })
    else if (t.type === 'list') {
      const parts = listParts(t as Tokens.List, 0)
      if (parts) out.push(...parts)
      else raw()
    } else if (t.type === 'blockquote') {
      const inner = ((t as Tokens.Blockquote).tokens ?? []).filter((x) => x.type !== 'space')
      if (inner.length && inner.every((x) => x.type === 'paragraph'))
        out.push(md(piece('quote', inner.map((x) => (x as Tokens.Paragraph).text).join('\n'))))
      else raw()
    } else raw()
  }
  return out
}

/** 불러온 문서의 마크다운 블록을 잘게 나눈다. 첫 조각이 원래 ID 를 이어받아 댓글이 제자리에 남는다 */
export function normalize(blocks: Block[]): Block[] {
  return blocks.flatMap((b) => {
    if (b.kind !== 'markdown') return [b]
    const parts = split(b.text)
    if (!parts.length) return [b]
    return parts.map((p, i) => (i ? newBlock(p.kind, p.text) : { ...b, ...p }))
  })
}

/** 저장할 수 있는 블록만 (주소를 아직 넣지 않은 미디어는 뺀다) */
export const storable = (blocks: Block[]) =>
  blocks.filter((b) => b.kind === 'markdown' || b.kind === 'code' || /^https?:\/\/\S+$/.test(b.url ?? ''))

/** 마크다운 표 ↔ 셀 격자. rows[0] 이 머리글 줄이다 */
export type Grid = { align: (string | null)[]; rows: string[][] }

export function table(text: string): Grid | null {
  if (!text.includes('|')) return null
  let tokens: Token[]
  try {
    tokens = marked.lexer(text).filter((t) => t.type !== 'space')
  } catch {
    return null
  }
  if (tokens.length !== 1 || tokens[0].type !== 'table') return null
  const t = tokens[0] as Tokens.Table
  const cell = (c: Tokens.TableCell) => c.text.replace(/<br\s*\/?>/gi, '\n')
  return { align: t.align, rows: [t.header.map(cell), ...t.rows.map((r) => r.map(cell))] }
}

export function formatTable(g: Grid): string {
  const line = (cells: string[]) => '| ' + cells.join(' | ') + ' |'
  const cell = (c: string) => c.trim().replace(/\|/g, '\\|').replace(/\n/g, '<br>')
  const marks = g.rows[0].map((_, i) => ({ center: ':---:', right: '---:', left: ':---' })[g.align[i] ?? ''] ?? '---')
  return [line(g.rows[0].map(cell)), line(marks), ...g.rows.slice(1).map((r) => line(r.map(cell)))].join('\n')
}

/** 고른 블록들을 복사할 때 쓰는 마크다운 */
export function toMarkdown(blocks: Block[]): string {
  const listed = (b?: Block) => !!b && b.kind === 'markdown' && ['bullet', 'number', 'todo'].includes(parse(b.text).type)
  return blocks
    .map((b, i) => {
      const text =
        b.kind === 'markdown'
          ? b.text
          : b.kind === 'code'
            ? '```\n' + b.text + '\n```'
            : b.kind === 'image'
              ? `![${b.text}](${b.url ?? ''})`
              : `[${b.text || b.url || ''}](${b.url ?? ''})`
      return (i ? (listed(b) && listed(blocks[i - 1]) ? '\n' : '\n\n') : '') + text
    })
    .join('')
}
