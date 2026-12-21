/**
 * 노션식 블록 편집기. 보는 화면이 곧 편집 화면이다.
 * - 블록마다 contentEditable 한 줄. Enter 로 나누고, 맨 앞 Backspace 로 합친다
 * - `# ` `- ` `1. ` `[] ` `> ` ``` --- 입력, `/` 메뉴, 블록 왼쪽 손잡이(+ · 끌어서 이동 · 메뉴)
 * - 글자를 고르면 굵게 · 기울임 · 취소선 · 코드 · 링크 도구가 뜬다
 * - 블록 밖으로 끌거나 여백에서 끌면 블록째로 골라진다 (Backspace 삭제 · ⌘C/⌘X · Shift+↑↓ · Shift+클릭)
 * - 표는 셀마다 고친다 (Tab · Enter 로 이동, 줄 · 칸 추가와 삭제)
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import DOMPurify from 'dompurify'
import { marked } from 'marked'
import {
  Bold,
  Code,
  Copy,
  GripVertical,
  Heading1,
  Heading2,
  Heading3,
  Image,
  Italic,
  Link2,
  List,
  ListOrdered,
  ListTodo,
  MessageSquare,
  Minus,
  Music,
  Plus,
  Strikethrough,
  Table as TableIcon,
  TextQuote,
  Trash2,
  Type,
  Video,
} from 'lucide-react'
import { Menu, MenuItem, promptDialog, toast } from '../../components/ui'
import { BlockView } from './Document'
import {
  format,
  formatTable,
  newBlock,
  parse,
  split,
  table,
  toMarkdown,
  type Block,
  type Grid,
  type Piece,
  type PieceType,
  type TextType,
} from './model'

type At = 'start' | 'end' | number
type Choice = TextType | 'divider' | 'code' | 'table' | 'image' | 'video' | 'audio' | 'link'
const choices: { key: Choice; label: string; hint: string; words: string; icon: typeof Type }[] = [
  { key: 'p', label: '텍스트', hint: '일반 문단', words: 'text paragraph 문단', icon: Type },
  { key: 'h1', label: '제목 1', hint: '큰 제목', words: 'h1 heading 제목', icon: Heading1 },
  { key: 'h2', label: '제목 2', hint: '중간 제목', words: 'h2 heading 제목', icon: Heading2 },
  { key: 'h3', label: '제목 3', hint: '작은 제목', words: 'h3 heading 제목', icon: Heading3 },
  { key: 'bullet', label: '글머리 기호 목록', hint: '간단한 목록', words: 'bullet list 목록', icon: List },
  { key: 'number', label: '번호 매기기 목록', hint: '순서가 있는 목록', words: 'number ordered list 목록', icon: ListOrdered },
  { key: 'todo', label: '할 일 목록', hint: '체크박스', words: 'todo task check 체크', icon: ListTodo },
  { key: 'quote', label: '인용', hint: '인용문', words: 'quote 인용', icon: TextQuote },
  { key: 'divider', label: '구분선', hint: '블록 사이 가로줄', words: 'divider hr line 선', icon: Minus },
  { key: 'code', label: '코드', hint: '코드 조각', words: 'code 코드', icon: Code },
  { key: 'table', label: '표', hint: '셀마다 고치는 표', words: 'table grid 표 테이블', icon: TableIcon },
  { key: 'image', label: '이미지', hint: '주소로 넣기', words: 'image picture 그림 사진', icon: Image },
  { key: 'video', label: '동영상', hint: '주소로 넣기', words: 'video 영상', icon: Video },
  { key: 'audio', label: '오디오', hint: '주소로 넣기', words: 'audio sound 소리 음성', icon: Music },
  { key: 'link', label: '링크', hint: '북마크 카드', words: 'link bookmark url 북마크', icon: Link2 },
]
const lists: PieceType[] = ['bullet', 'number', 'todo']
const placeholders: Partial<Record<PieceType, string>> = {
  p: "글을 입력하거나 '/' 로 블록을 고르세요",
  h1: '제목 1',
  h2: '제목 2',
  h3: '제목 3',
  bullet: '목록',
  number: '목록',
  todo: '할 일',
  quote: '인용',
}
const shortcut = /^(#{1,3}|[-*]|\d+\.|\[ ?\]|>) ([\s\S]*)$/
const isUrl = (v?: string) => /^https?:\/\/\S+$/.test(v ?? '')

function inlineHtml(md: string) {
  return DOMPurify.sanitize(marked.parseInline(md, { async: false, breaks: true, gfm: true }) as string, {
    ALLOWED_TAGS: ['strong', 'em', 'b', 'i', 'code', 'a', 'del', 's', 'br'],
    ALLOWED_ATTR: ['href'],
  })
}

/** 편집한 DOM → 인라인 마크다운 */
function toMd(root: Node): string {
  const wrap = (s: string, mark: string) => {
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s)!
    return m[2] ? m[1] + mark + m[2] + mark + m[3] : s
  }
  const walk = (n: Node): string => {
    if (n.nodeType === 3) return (n.nodeValue ?? '').replace(/ /g, ' ').replace(/<(?=[a-zA-Z/!])/g, '\\<')
    if (n.nodeType !== 1) return ''
    const el = n as HTMLElement
    const inner = () => Array.from(el.childNodes, walk).join('')
    switch (el.tagName) {
      case 'BR':
        return '\n'
      case 'STRONG':
      case 'B':
        return wrap(inner(), '**')
      case 'EM':
      case 'I':
        return wrap(inner(), '*')
      case 'DEL':
      case 'S':
      case 'STRIKE':
        return wrap(inner(), '~~')
      case 'CODE':
        return el.textContent ? '`' + el.textContent + '`' : ''
      case 'A':
        return el.getAttribute('href') ? `[${inner()}](${el.getAttribute('href')})` : inner()
      case 'DIV':
      case 'P':
        return '\n' + inner()
      default:
        return inner()
    }
  }
  return Array.from(root.childNodes, walk)
    .join('')
    .replace(/\n{2,}/g, '\n')
    .replace(/\n+$/, '')
}

function place(el: HTMLElement, at: At) {
  el.focus()
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    const n = at === 'start' ? 0 : el.value.length
    el.setSelectionRange(n, n)
    return
  }
  const r = document.createRange()
  r.selectNodeContents(el)
  r.collapse(at === 'start')
  if (typeof at === 'number') {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    let left = at
    for (let node = w.nextNode(); node; node = w.nextNode()) {
      const len = node.nodeValue!.length
      if (left <= len) {
        r.setStart(node, left)
        r.collapse(true)
        break
      }
      left -= len
    }
  }
  const s = getSelection()!
  s.removeAllRanges()
  s.addRange(r)
}

/** 커서가 블록 맨 앞(또는 맨 끝)에 있는지 */
function edge(el: HTMLElement, start: boolean) {
  const s = getSelection()
  if (!s?.rangeCount || !s.isCollapsed) return false
  const r = s.getRangeAt(0)
  const t = document.createRange()
  t.selectNodeContents(el)
  if (start) t.setEnd(r.startContainer, r.startOffset)
  else t.setStart(r.endContainer, r.endOffset)
  return !t.toString().length
}

const fire = (el: HTMLElement) => el.dispatchEvent(new Event('input', { bubbles: true }))

function toggleCode(el: HTMLElement) {
  const s = getSelection()
  if (!s?.rangeCount || s.isCollapsed) return
  const r = s.getRangeAt(0)
  const node = r.commonAncestorContainer
  const inside = (node.nodeType === 1 ? (node as Element) : node.parentElement)?.closest('code')
  if (inside && el.contains(inside)) inside.replaceWith(document.createTextNode(inside.textContent ?? ''))
  else {
    const code = document.createElement('code')
    code.textContent = r.toString()
    r.deleteContents()
    r.insertNode(code)
    s.selectAllChildren(code)
  }
  fire(el)
}

async function addLink(el: HTMLElement) {
  const s = getSelection()
  if (!s?.rangeCount || s.isCollapsed) return
  const saved = s.getRangeAt(0).cloneRange()
  const url = (await promptDialog('링크 주소', { placeholder: 'https://…' }))?.trim()
  if (!url) return
  if (!isUrl(url)) return toast.error('http:// 또는 https:// 로 시작하는 주소를 넣어 주세요')
  el.focus()
  s.removeAllRanges()
  s.addRange(saved)
  document.execCommand('createLink', false, url)
}

function Rich({
  id,
  md,
  editable,
  placeholder,
  onText,
  onKeyDown,
  onPaste,
}: {
  id: string
  md: string
  editable: boolean
  placeholder?: string
  onText: (md: string, el: HTMLElement) => void
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void
  onPaste: (e: React.ClipboardEvent<HTMLDivElement>) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const last = useRef<string | null>(null)
  // 내가 방금 입력한 글자면 DOM 을 건드리지 않는다 (커서 · 한글 조합 유지)
  useLayoutEffect(() => {
    const el = ref.current!
    if (last.current === md && !el.dataset.stale) return
    delete el.dataset.stale
    el.innerHTML = inlineHtml(md)
    last.current = md
  })
  return (
    <div
      ref={ref}
      className="nb-rich"
      data-edit={editable && id ? id : undefined}
      data-ph={editable ? placeholder : undefined}
      contentEditable={editable}
      suppressContentEditableWarning
      onInput={(e) => {
        const el = e.currentTarget
        if (!el.textContent && el.innerHTML) el.innerHTML = ''
        const next = toMd(el)
        last.current = next
        onText(next, el)
      }}
      onKeyDown={onKeyDown}
      onPaste={onPaste}
      onClick={(e) => {
        const a = (e.target as HTMLElement).closest('a')
        if (!a) return
        e.preventDefault()
        const href = a.getAttribute('href') ?? ''
        if (/^(https?:|mailto:)/.test(href)) window.open(href, '_blank', 'noopener')
      }}
    />
  )
}

function AutoArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { 'data-edit'?: string }) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const el = ref.current!
    el.style.height = 'auto'
    el.style.height = el.scrollHeight + 'px'
  })
  return <textarea ref={ref} rows={1} spellCheck={false} {...props} />
}

function Raw({ block, editable, onChange }: { block: Block; editable: boolean; onChange: (text: string) => void }) {
  const [on, setOn] = useState(false)
  if (on)
    return (
      <AutoArea
        autoFocus
        className="nb-code"
        aria-label="마크다운 원문"
        value={block.text}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => setOn(false)}
      />
    )
  return (
    <div
      className="nb-raw"
      title={editable ? '눌러서 마크다운 원문 편집' : undefined}
      onClick={(e) => editable && !(e.target as HTMLElement).closest('a') && setOn(true)}
    >
      <BlockView block={block} />
    </div>
  )
}

/** 셀마다 고치는 표. 저장은 마크다운 표 그대로다 */
function Table({
  block,
  onChange,
  onRemove,
  onLeave,
}: {
  block: Block
  onChange: (text: string) => void
  onRemove: () => void
  onLeave: (d: 1 | -1) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const sent = useRef(block.text)
  const want = useRef<[number, number] | null>(null)
  const [grid, setGrid] = useState(() => table(block.text)!)
  const [at, setAt] = useState<[number, number] | null>(null)
  // 밖에서 바뀐 글(다른 사람 편집 · 되돌리기)만 다시 읽는다. 내가 친 글자는 그대로 둔다
  if (sent.current !== block.text) {
    sent.current = block.text
    const next = table(block.text)
    if (next) setGrid(next)
  }
  useLayoutEffect(() => {
    if (!want.current) return
    const el = box.current?.querySelector<HTMLElement>(`[data-cell="${want.current.join(':')}"] .nb-rich`)
    if (el) place(el, 'end')
    want.current = null
  })
  const rows = grid.rows
  const cols = rows[0].length
  const put = (g: Grid, focus?: [number, number]) => {
    sent.current = formatTable(g)
    if (focus) want.current = focus
    setGrid(g)
    onChange(sent.current)
  }
  const blank = () => rows[0].map(() => '')
  const addRow = (i: number, focus = true) =>
    put({ ...grid, rows: [...rows.slice(0, i), blank(), ...rows.slice(i)] }, focus ? [i, at?.[1] ?? 0] : undefined)
  const addCol = (i: number, focus = true) =>
    put(
      { align: [...grid.align.slice(0, i), null, ...grid.align.slice(i)], rows: rows.map((r) => [...r.slice(0, i), '', ...r.slice(i)]) },
      focus ? [at?.[0] ?? 0, i] : undefined,
    )
  const delRow = (i: number) => {
    if (rows.length < 2) return onRemove()
    put({ ...grid, rows: rows.filter((_, n) => n !== i) }, [Math.min(i, rows.length - 2), at?.[1] ?? 0])
  }
  const delCol = (i: number) => {
    if (cols < 2) return onRemove()
    put({ align: grid.align.filter((_, n) => n !== i), rows: rows.map((r) => r.filter((_, n) => n !== i)) }, [at?.[0] ?? 0, Math.min(i, cols - 2)])
  }
  const go = (r: number, c: number) => {
    want.current = [r, c]
    setAt([r, c])
  }
  const onKey = (e: React.KeyboardEvent<HTMLDivElement>, r: number, c: number) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    const el = e.currentTarget
    if (e.key === 'Tab') {
      e.preventDefault()
      const n = r * cols + c + (e.shiftKey ? -1 : 1)
      if (n < 0) return
      if (n >= rows.length * cols) return addRow(rows.length)
      go(Math.floor(n / cols), n % cols)
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (r + 1 < rows.length) go(r + 1, c)
      else addRow(rows.length)
    } else if (e.key === 'ArrowUp' && edge(el, true)) {
      e.preventDefault()
      if (r) go(r - 1, c)
      else onLeave(-1)
    } else if (e.key === 'ArrowDown' && edge(el, false)) {
      e.preventDefault()
      if (r + 1 < rows.length) go(r + 1, c)
      else onLeave(1)
    }
  }
  const tools: [string, () => void, boolean?][] = at
    ? [
        ['위에 줄', () => addRow(Math.max(1, at[0]))],
        ['아래에 줄', () => addRow(at[0] + 1)],
        ['왼쪽에 칸', () => addCol(at[1])],
        ['오른쪽에 칸', () => addCol(at[1] + 1)],
        ['줄 삭제', () => delRow(at[0]), true],
        ['칸 삭제', () => delCol(at[1]), true],
      ]
    : []
  return (
    <div
      ref={box}
      className="nb-tbl"
      onFocus={(e) => {
        const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-cell]')
        if (cell) setAt(cell.dataset.cell!.split(':').map(Number) as [number, number])
      }}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setAt(null)}
    >
      {at && (
        <div className="nb-tbl-tools" data-screen-only>
          {tools.map(([label, act, danger]) => (
            <button
              key={label}
              type="button"
              data-danger={danger || undefined}
              onMouseDown={(e) => {
                e.preventDefault()
                act()
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      <div className="nb-tbl-scroll">
        <div className="nb-tbl-box">
          <table>
            <tbody>
              {rows.map((row, r) => (
                <tr key={r}>
                  {row.map((text, c) => {
                    const Cell = r ? 'td' : 'th'
                    return (
                      <Cell key={c} data-cell={r + ':' + c} style={grid.align[c] ? { textAlign: grid.align[c] as 'left' } : undefined}>
                        <Rich
                          id={r || c ? '' : block.id}
                          md={text}
                          editable
                          onText={(md) => put({ ...grid, rows: rows.map((x, i) => (i === r ? x.map((y, j) => (j === c ? md : y)) : x)) })}
                          onKeyDown={(e) => onKey(e, r, c)}
                          onPaste={(e) => {
                            e.preventDefault()
                            const v = e.clipboardData.getData('text/plain').replace(/\s*\n\s*/g, ' ').trim()
                            if (v) document.execCommand('insertText', false, v)
                          }}
                        />
                      </Cell>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          <button type="button" className="nb-tbl-add nb-tbl-row" data-screen-only title="줄 추가" aria-label="줄 추가" onClick={() => addRow(rows.length, false)}>
            <Plus size={14} />
          </button>
          <button type="button" className="nb-tbl-add nb-tbl-col" data-screen-only title="칸 추가" aria-label="칸 추가" onClick={() => addCol(cols, false)}>
            <Plus size={14} />
          </button>
        </div>
      </div>
    </div>
  )
}

function Media({
  block: b,
  editable,
  onChange,
  onRemove,
}: {
  block: Block
  editable: boolean
  onChange: (patch: Partial<Block>) => void
  onRemove: () => void
}) {
  const [url, setUrl] = useState('')
  const item = choices.find((c) => c.key === b.kind)!
  if (!isUrl(b.url)) {
    if (!editable) return null
    const commit = () => {
      if (!isUrl(url.trim())) return false
      onChange({ url: url.trim() })
      return true
    }
    return (
      <label className="nb-embed">
        <item.icon size={18} />
        <input
          data-edit={b.id}
          type="url"
          aria-label={item.label + ' 주소'}
          placeholder={item.label + ' 주소(https://…)를 붙여넣고 Enter'}
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              if (!commit()) toast.error('http:// 또는 https:// 로 시작하는 주소를 넣어 주세요')
            } else if (e.key === 'Backspace' && !url) {
              e.preventDefault()
              onRemove()
            }
          }}
        />
      </label>
    )
  }
  if (!editable && b.kind !== 'link') return <BlockView block={b} />
  return (
    <figure className="nb-media">
      {b.kind === 'image' && <img src={b.url} alt={b.text} />}
      {b.kind === 'audio' && <audio controls preload="metadata" src={b.url} />}
      {b.kind === 'video' && <video controls preload="metadata" src={b.url} />}
      {b.kind === 'link' && (
        <a className="nb-bookmark" href={b.url} target="_blank" rel="noreferrer">
          <strong>{b.text || b.url}</strong>
          <span>{b.url}</span>
        </a>
      )}
      {editable && (
        <input
          className="nb-caption"
          data-screen-only
          aria-label={b.kind === 'link' ? '링크 제목' : '설명'}
          placeholder={b.kind === 'link' ? '링크 제목 입력' : '설명 추가'}
          value={b.text}
          onChange={(e) => onChange({ text: e.target.value })}
        />
      )}
    </figure>
  )
}

/** 글자를 골랐을 때 뜨는 서식 도구 */
function Toolbar({ root }: { root: React.RefObject<HTMLDivElement | null> }) {
  const [at, setAt] = useState<{ x: number; y: number; el: HTMLElement } | null>(null)
  useEffect(() => {
    const update = () => {
      const s = getSelection()
      const node = s?.anchorNode
      const el = (node?.nodeType === 1 ? (node as Element) : node?.parentElement)?.closest<HTMLElement>(
        '.nb-rich[contenteditable=true]',
      )
      if (!s || s.isCollapsed || !s.rangeCount || !el || !root.current?.contains(el)) return setAt(null)
      const r = s.getRangeAt(0).getBoundingClientRect()
      setAt({ x: r.left + r.width / 2, y: Math.max(8, r.top - 42), el })
    }
    document.addEventListener('selectionchange', update)
    return () => document.removeEventListener('selectionchange', update)
  }, [root])
  if (!at) return null
  const run = (cmd: string) => () => document.execCommand(cmd)
  const tools: [string, typeof Bold, () => void][] = [
    ['굵게', Bold, run('bold')],
    ['기울임', Italic, run('italic')],
    ['취소선', Strikethrough, run('strikeThrough')],
    ['코드', Code, () => toggleCode(at.el)],
    ['링크', Link2, () => void addLink(at.el)],
  ]
  return createPortal(
    <div
      className="fixed z-50 flex -translate-x-1/2 rounded-lg border border-slate-200 bg-white p-0.5 shadow-lg"
      style={{ left: at.x, top: at.y }}
    >
      {tools.map(([label, Icon, act]) => (
        <button
          key={label}
          type="button"
          title={label}
          aria-label={label}
          className="grid h-8 w-8 place-items-center rounded text-slate-700 hover:bg-slate-100"
          onMouseDown={(e) => {
            e.preventDefault()
            act()
          }}
        >
          <Icon size={16} />
        </button>
      ))}
    </div>,
    document.body,
  )
}

export type BlockComments = {
  count: (id: string) => number
  open: string | null
  toggle: (id: string) => void
  thread: ReactNode
}

export function Blocks({
  blocks,
  editable,
  onChange,
  comments,
}: {
  blocks: Block[]
  editable: boolean
  onChange?: (blocks: Block[]) => void
  comments?: BlockComments
}) {
  const root = useRef<HTMLDivElement>(null)
  const cur = useRef(blocks)
  cur.current = blocks
  const want = useRef<{ id: string; at: At } | null>(null)
  const [slash, setSlash] = useState<{ id: string; q: string; i: number; x: number; y: number; top: number } | null>(null)
  const [drag, setDrag] = useState<string | null>(null)
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null)
  // 블록째 고르기: picked 는 문서 순서, ends 는 [시작, 끝] (Shift 로 늘릴 때 기준)
  const [picked, setPicked] = useState<string[]>([])
  const [sweeping, setSweeping] = useState(false)
  const ends = useRef<[string, string] | null>(null)
  const sweep = useRef<{ id: string | null; y: number; on: boolean } | null>(null)

  const field = (id: string) => root.current?.querySelector<HTMLElement>(`[data-edit="${id}"]`)
  useLayoutEffect(() => {
    if (!want.current) return
    const el = field(want.current.id)
    if (el) place(el, want.current.at)
    want.current = null
  })

  const set = (next: Block[]) => {
    cur.current = next.length ? next : [newBlock('markdown')]
    onChange?.(cur.current)
  }
  const focus = (id: string, at: At = 'start') => {
    const el = field(id)
    if (el) el.dataset.stale = '1'
    want.current = { id, at }
  }
  const patch = (id: string, p: Partial<Block>) => set(cur.current.map((b) => (b.id === id ? { ...b, ...p } : b)))
  const swap = (id: string, ...next: Block[]) => set(cur.current.flatMap((b) => (b.id === id ? next : [b])))

  const unpick = () => {
    ends.current = null
    if (picked.length) setPicked([])
  }
  /** a 부터 b 까지 블록을 고른다 */
  const pick = (a: string, b: string) => {
    const ids = cur.current.map((x) => x.id)
    const [i, j] = [ids.indexOf(a), ids.indexOf(b)]
    if (i < 0 || j < 0) return
    ends.current = [a, b]
    setPicked(ids.slice(Math.min(i, j), Math.max(i, j) + 1))
    setSlash(null)
    if (document.activeElement !== root.current) {
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      root.current?.focus({ preventScroll: true })
    }
    getSelection()?.removeAllRanges()
  }
  /** 이 블록에 하는 일이 닿는 블록들: 고른 것 가운데 하나면 고른 것 전부 */
  const group = (b: Block) => (picked.includes(b.id) ? cur.current.filter((x) => picked.includes(x.id)) : [b])
  const remove = (gone: Block[]) => {
    const i = cur.current.indexOf(gone[0])
    set(cur.current.filter((x) => !gone.includes(x)))
    unpick()
    const near = cur.current[Math.max(0, i - 1)]
    if (near) focus(near.id, 'end')
  }

  useEffect(() => {
    if (!editable) return
    const el = root.current!
    const paper = el.closest<HTMLElement>('.artifact-paper') ?? el
    // 문서 양옆 · 아래의 빈 곳(스크롤 영역)에서 끌기 시작해도 고를 수 있게 한다
    const area = paper.parentElement ?? paper
    const top = () => el.getBoundingClientRect().top
    const down = (e: MouseEvent) => {
      const t = e.target as HTMLElement
      // 문서 밖(메뉴 · 대화상자)이나 손잡이를 누를 때는 고른 것을 그대로 둔다
      if (e.button || !area.contains(t) || t.closest('.nb-gutter')) return
      const row = t.closest<HTMLElement>('.nb-row')
      const id = row && el.contains(row) ? row.dataset.id! : null
      const plain = !t.closest('button, input, .nb-thread, .nb-tbl-tools')
      if (e.shiftKey && id && plain) {
        const from = ends.current?.[0] ?? document.activeElement?.closest<HTMLElement>('.nb-row')?.dataset.id
        if (from && from !== id) {
          e.preventDefault()
          return pick(from, id)
        }
      }
      unpick()
      // 블록 안에서 시작하거나, 아무것도 없는 여백에서 시작할 때만 끌어서 고른다
      if (id ? plain : t === area || t === paper || t === el || t.classList.contains('nb-page') || t.classList.contains('nb-tail'))
        sweep.current = { id, y: e.clientY - top(), on: false }
    }
    const move = (e: MouseEvent) => {
      const s = sweep.current
      if (!s) return
      if (!(e.buttons & 1)) return up()
      const y = e.clientY - top()
      const [lo, hi] = y < s.y ? [y, s.y] : [s.y, y]
      const base = top()
      const ids = Array.from(el.querySelectorAll<HTMLElement>('.nb-row'))
        .filter((r) => {
          const box = r.getBoundingClientRect()
          return box.bottom - base >= lo && box.top - base <= hi
        })
        .map((r) => r.dataset.id!)
      // 같은 블록 안에서 끄는 동안은 글자 고르기다
      if (!s.on && (s.id ? ids.length < 2 && (!ids.length || ids[0] === s.id) : hi - lo < 4)) return
      if (!s.on) {
        s.on = true
        setSweeping(true)
      }
      e.preventDefault()
      if (!ids.length) {
        getSelection()?.removeAllRanges()
        return unpick()
      }
      if (y < s.y) pick(ids[ids.length - 1], ids[0])
      else pick(ids[0], ids[ids.length - 1])
    }
    const up = () => {
      if (sweep.current?.on) setSweeping(false)
      sweep.current = null
    }
    const key = (e: KeyboardEvent) => {
      if (!picked.length || document.activeElement !== el || e.isComposing) return
      const all = cur.current
      const mine = all.filter((b) => picked.includes(b.id))
      const mod = e.metaKey || e.ctrlKey
      const k = e.key.toLowerCase()
      if (e.key === 'Backspace' || e.key === 'Delete') remove(mine)
      else if (e.key === 'Escape') unpick()
      else if (mod && (k === 'c' || k === 'x')) {
        void navigator.clipboard?.writeText(toMarkdown(mine))
        if (k === 'x') remove(mine)
      } else if (mod && k === 'a') pick(all[0].id, all[all.length - 1].id)
      else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        const d = e.key === 'ArrowUp' ? -1 : 1
        const [a, b] = ends.current ?? [mine[0].id, mine[mine.length - 1].id]
        const next = all[all.findIndex((x) => x.id === b) + d]
        if (next) pick(e.shiftKey ? a : next.id, next.id)
      } else if (e.key === 'Enter') {
        const last = mine[mine.length - 1]
        unpick()
        const f = field(last.id)
        if (f) place(f, 'end')
      } else return
      e.preventDefault()
    }
    document.addEventListener('mousedown', down)
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
    document.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('mousedown', down)
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      document.removeEventListener('keydown', key)
    }
  })

  const hits = slash
    ? choices.filter((c) => (c.label + ' ' + c.words).toLowerCase().includes(slash.q.toLowerCase()))
    : []

  /** 블록 종류 바꾸기. keep 이면 글자를 그대로 옮긴다 */
  function turn(b: Block, key: Choice, keep: boolean) {
    setSlash(null)
    const old = b.kind === 'markdown' ? parse(b.text) : null
    const body = !keep || old?.type === 'divider' ? '' : old ? old.body : b.text
    const base = { id: b.id, url: undefined }
    if (key === 'divider') {
      const i = cur.current.indexOf(b)
      const below = cur.current[i + 1]
      const next = below?.kind === 'markdown' && !below.text ? below : newBlock('markdown')
      set([...cur.current.slice(0, i), { ...base, kind: 'markdown', text: '---' }, next, ...cur.current.slice(i + (next === below ? 2 : 1))])
      return focus(next.id)
    }
    if (key === 'code') swap(b.id, { ...base, kind: 'code', text: body })
    else if (key === 'table') {
      const row = ['', '', '']
      swap(b.id, { ...base, kind: 'markdown', text: formatTable({ align: [null, null, null], rows: [[body.replace(/\n/g, ' '), '', ''], row, row] }) })
    }
    else if (key === 'image' || key === 'video' || key === 'audio' || key === 'link')
      swap(b.id, { ...base, kind: key, text: '' })
    else swap(b.id, { ...base, kind: 'markdown', text: format({ type: key, body, indent: 0, checked: false }) })
    focus(b.id)
  }

  function add(after: Block) {
    const b = newBlock('markdown')
    const i = cur.current.indexOf(after)
    set([...cur.current.slice(0, i + 1), b, ...cur.current.slice(i + 1)])
    focus(b.id)
    requestAnimationFrame(() => {
      const r = field(b.id)?.getBoundingClientRect()
      if (r) setSlash({ id: b.id, q: '', i: 0, x: r.left, y: r.bottom + 4, top: r.top })
    })
  }

  /** 위아래 블록으로 커서 옮기기 */
  function hop(el: HTMLElement, d: 1 | -1) {
    const all = Array.from(root.current!.querySelectorAll<HTMLElement>('[data-edit]'))
    const t = all[all.indexOf(el) + d]
    if (t) place(t, d < 0 ? 'end' : 'start')
    return !!t
  }

  function onText(b: Block, md: string, el: HTMLElement) {
    const p = parse(b.text)
    const plain = (el.textContent ?? '').replace(/ /g, ' ')
    if (p.type === 'p') {
      if (plain === '```') return turn(b, 'code', false)
      if (plain === '---') return turn(b, 'divider', false)
      const m = shortcut.exec(md)
      if (m && !shortcut.test(p.body)) {
        const type: TextType =
          m[1][0] === '#' ? (('h' + m[1].length) as TextType) : m[1] === '>' ? 'quote' : m[1][0] === '[' ? 'todo' : /\d/.test(m[1]) ? 'number' : 'bullet'
        patch(b.id, { text: format({ type, body: m[2], indent: 0, checked: false }) })
        return focus(b.id)
      }
    }
    if (/^\/\S*$/.test(plain)) {
      const r = el.getBoundingClientRect()
      setSlash({ id: b.id, q: plain.slice(1), i: 0, x: r.left, y: r.bottom + 4, top: r.top })
    } else if (slash?.id === b.id) setSlash(null)
    const text = format({ ...p, body: md })
    patch(b.id, { text })
    const now = parse(text)
    if (now.type !== p.type || now.body !== md) focus(b.id, 'end')
  }

  function onKey(e: React.KeyboardEvent<HTMLDivElement>, b: Block) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    const el = e.currentTarget
    const p = parse(b.text)
    const stop = () => e.preventDefault()
    if (slash?.id === b.id && hits.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        stop()
        return setSlash({ ...slash, i: (slash.i + (e.key === 'ArrowDown' ? 1 : hits.length - 1)) % hits.length })
      }
      if (e.key === 'Enter') {
        stop()
        return turn(b, hits[Math.min(slash.i, hits.length - 1)].key, false)
      }
    }
    if (slash && e.key === 'Escape') return setSlash(null)
    const key = e.key.toLowerCase()
    if ((e.metaKey || e.ctrlKey) && (key === 'e' || key === 'k' || (key === 's' && e.shiftKey))) {
      stop()
      if (key === 'e') toggleCode(el)
      else if (key === 'k') void addLink(el)
      else document.execCommand('strikeThrough')
      return
    }
    if ((e.metaKey || e.ctrlKey) && key === 'a' && (getSelection()?.toString().length ?? 0) >= (el.textContent?.length ?? 0)) {
      // 블록 글을 이미 다 골랐으면 한 번 더 눌러 문서 전체를 고른다
      stop()
      return pick(cur.current[0].id, cur.current[cur.current.length - 1].id)
    }
    const i = cur.current.indexOf(b)
    const list = lists.includes(p.type)
    if (e.key === 'Enter') {
      if (e.shiftKey) {
        if (p.type[0] === 'h') stop()
        return
      }
      stop()
      const r = getSelection()!.getRangeAt(0)
      r.deleteContents()
      const tail = document.createRange()
      tail.selectNodeContents(el)
      tail.setStart(r.endContainer, r.endOffset)
      const box = document.createElement('div')
      box.append(tail.extractContents())
      const after = toMd(box)
      const before = toMd(el)
      if (list && !before && !after) {
        patch(b.id, { text: format(p.indent ? { ...p, indent: p.indent - 1 } : { ...p, type: 'p' }) })
        return focus(b.id)
      }
      const blank: Piece = { type: list ? p.type : 'p', body: '', indent: list ? p.indent : 0, checked: false }
      if (!before && after) {
        // 맨 앞에서 Enter: 위에 빈 줄을 넣고 지금 블록은 그대로 둔다
        swap(b.id, newBlock('markdown', format(blank)), { ...b, text: format({ ...p, body: after }) })
        return focus(b.id)
      }
      const nb = newBlock('markdown', format({ ...blank, body: after }))
      swap(b.id, { ...b, text: format({ ...p, body: before }) }, nb)
      el.dataset.stale = '1'
      return focus(nb.id)
    }
    if (e.key === 'Backspace' && edge(el, true)) {
      if (p.type !== 'p') {
        stop()
        patch(b.id, { text: format(p.indent ? { ...p, indent: p.indent - 1 } : { ...p, type: 'p' }) })
        return focus(b.id)
      }
      const prev = cur.current[i - 1]
      if (!prev) return
      stop()
      const pp = prev.kind === 'markdown' ? parse(prev.text) : null
      if (pp?.type === 'divider') set(cur.current.filter((x) => x !== prev))
      else if (pp && pp.type !== 'raw') {
        const at = field(prev.id)?.textContent?.length ?? 0
        set(cur.current.flatMap((x) => (x === b ? [] : x === prev ? [{ ...prev, text: format({ ...pp, body: pp.body + p.body }) }] : [x])))
        focus(prev.id, at)
      } else if (!p.body) {
        set(cur.current.filter((x) => x !== b))
        focus(prev.id, 'end')
      }
      return
    }
    if (e.key === 'Tab') {
      stop()
      if (!list) return
      const prev = cur.current[i - 1]
      const pp = prev?.kind === 'markdown' ? parse(prev.text) : null
      const max = pp && lists.includes(pp.type) ? pp.indent + 1 : 0
      const indent = e.shiftKey ? Math.max(0, p.indent - 1) : Math.min(p.indent + 1, max, 4)
      if (indent !== p.indent) patch(b.id, { text: format({ ...p, indent }) })
      return
    }
    if (e.key === 'ArrowUp' && edge(el, true) && hop(el, -1)) stop()
    if (e.key === 'ArrowDown' && edge(el, false) && hop(el, 1)) stop()
  }

  function onPaste(e: React.ClipboardEvent<HTMLDivElement>, b: Block) {
    e.preventDefault()
    const text = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n')
    if (!text) return
    if (isUrl(text.trim()) && !getSelection()?.isCollapsed) return void document.execCommand('createLink', false, text.trim())
    if (!text.trim().includes('\n')) return void document.execCommand('insertText', false, text.trim())
    const parts = split(text).map((p) => newBlock(p.kind, p.text))
    if (!parts.length) return
    if (parse(b.text).body) swap(b.id, b, ...parts)
    else swap(b.id, { ...parts[0], id: b.id }, ...parts.slice(1))
    const tail = parts[parts.length - 1]
    focus(parts.length === 1 && !parse(b.text).body ? b.id : tail.id, 'end')
  }

  function onCodeKey(e: React.KeyboardEvent<HTMLTextAreaElement>, b: Block) {
    if (e.nativeEvent.isComposing) return
    const el = e.currentTarget
    if (e.key === 'Tab') {
      e.preventDefault()
      document.execCommand('insertText', false, '  ')
    } else if (e.key === 'Backspace' && !b.text) {
      e.preventDefault()
      turn(b, 'p', false)
    } else if (e.key === 'ArrowUp' && !el.selectionEnd) {
      if (hop(el, -1)) e.preventDefault()
    } else if (e.key === 'ArrowDown' && el.selectionStart === el.value.length) {
      e.preventDefault()
      if (!hop(el, 1)) {
        const nb = newBlock('markdown')
        set([...cur.current, nb])
        focus(nb.id)
      }
    }
  }

  let order: number[] = []
  const rows = blocks.map((b, i) => {
    const p: Piece | null = b.kind === 'markdown' ? parse(b.text) : null
    let type: string = p ? p.type : b.kind
    let body: ReactNode
    if (!p || !lists.includes(p.type)) order = []
    if (p?.type === 'divider')
      body = (
        <div className="nb-divider">
          <hr />
        </div>
      )
    else if (p?.type === 'raw' && editable && table(b.text)) {
      type = 'table'
      body = (
        <Table
          block={b}
          onChange={(text) => patch(b.id, { text })}
          onRemove={() => turn(b, 'p', false)}
          onLeave={(d) => {
            const f = field(b.id)
            if (!f || hop(f, d) || d < 0) return
            const nb = newBlock('markdown')
            set([...cur.current, nb])
            focus(nb.id)
          }}
        />
      )
    } else if (p?.type === 'raw')
      body = <Raw block={b} editable={editable} onChange={(text) => patch(b.id, { text })} />
    else if (p) {
      if (p.type === 'number') {
        order = order.slice(0, p.indent + 1)
        order[p.indent] = (order[p.indent] ?? 0) + 1
      } else if (lists.includes(p.type)) order = order.slice(0, p.indent)
      body = (
        <div className={'nb-text nb-' + p.type} data-on={p.checked || undefined} style={p.indent ? { marginLeft: p.indent * 24 } : undefined}>
          {p.type === 'bullet' && <span className="nb-mark">{['•', '◦', '▪'][p.indent % 3]}</span>}
          {p.type === 'number' && <span className="nb-mark nb-num">{order[p.indent]}.</span>}
          {p.type === 'todo' && (
            <span
              className="nb-check"
              role="checkbox"
              aria-checked={p.checked}
              aria-label="완료"
              data-on={p.checked || undefined}
              onClick={() => editable && patch(b.id, { text: format({ ...p, checked: !p.checked }) })}
            >
              {p.checked ? '✓' : ''}
            </span>
          )}
          <Rich
            id={b.id}
            md={p.body}
            editable={editable}
            placeholder={placeholders[p.type]}
            onText={(md, el) => onText(b, md, el)}
            onKeyDown={(e) => onKey(e, b)}
            onPaste={(e) => onPaste(e, b)}
          />
        </div>
      )
    } else if (b.kind === 'code')
      body = editable ? (
        <AutoArea
          className="nb-code"
          data-edit={b.id}
          aria-label="코드"
          placeholder="코드 입력"
          value={b.text}
          onChange={(e) => patch(b.id, { text: e.target.value })}
          onKeyDown={(e) => onCodeKey(e, b)}
        />
      ) : (
        <pre className="nb-code">
          <code>{b.text}</code>
        </pre>
      )
    else {
      type = 'media'
      body = <Media block={b} editable={editable} onChange={(v) => patch(b.id, v)} onRemove={() => turn(b, 'p', false)} />
    }
    const count = comments?.count(b.id) ?? 0
    const mark = drop?.id === b.id && drag !== b.id ? (drop.after ? 'after' : 'before') : undefined
    return (
      <div key={b.id}>
        <div
          className="nb-row"
          data-type={type}
          data-drop={mark}
          data-id={b.id}
          data-picked={picked.includes(b.id) || undefined}
          onDragOver={(e) => {
            if (!drag) return
            e.preventDefault()
            const r = e.currentTarget.getBoundingClientRect()
            const after = e.clientY > r.top + r.height / 2
            if (drop?.id !== b.id || drop.after !== after) setDrop({ id: b.id, after })
          }}
          onDrop={(e) => {
            e.preventDefault()
            const one = cur.current.find((x) => x.id === drag)
            const from = one ? group(one) : []
            if (drop && from.length && !from.some((x) => x.id === drop.id)) {
              const rest = cur.current.filter((x) => !from.includes(x))
              const at = rest.findIndex((x) => x.id === drop.id) + (drop.after ? 1 : 0)
              set([...rest.slice(0, at), ...from, ...rest.slice(at)])
            }
            setDrag(null)
            setDrop(null)
          }}
        >
          {editable && (
            <div className="nb-gutter" data-screen-only>
              <button type="button" className="nb-plus" title="아래에 블록 추가" aria-label="아래에 블록 추가" onClick={() => add(b)}>
                <Plus size={16} />
              </button>
              <Menu
                align="left"
                trigger={(open) => (
                  <button
                    type="button"
                    className="nb-grip"
                    title="끌어서 이동 · 눌러서 메뉴"
                    aria-label={i + 1 + '번 블록 메뉴'}
                    draggable
                    onClick={open}
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = 'move'
                      e.dataTransfer.setData('text/plain', b.id)
                      const row = e.currentTarget.closest('.nb-row')
                      if (row) e.dataTransfer.setDragImage(row, 0, 0)
                      setDrag(b.id)
                    }}
                    onDragEnd={() => {
                      setDrag(null)
                      setDrop(null)
                    }}
                  >
                    <GripVertical size={16} />
                  </button>
                )}
              >
                {(close) => {
                  const act = (fn: () => void) => () => {
                    close()
                    fn()
                  }
                  return (
                    <>
                      <MenuItem danger icon={<Trash2 size={15} />} onClick={act(() => remove(group(b)))}>
                        {picked.includes(b.id) && picked.length > 1 ? picked.length + '개 삭제' : '삭제'}
                      </MenuItem>
                      <MenuItem icon={<Copy size={15} />} onClick={act(() => swap(b.id, b, { ...b, id: newBlock(b.kind).id }))}>
                        복제
                      </MenuItem>
                      {comments && (
                        <MenuItem icon={<MessageSquare size={15} />} onClick={act(() => comments.toggle(b.id))}>
                          댓글
                        </MenuItem>
                      )}
                      <div className="mt-1 border-t border-slate-100 px-3 pb-1 pt-2 text-xs text-slate-400">전환</div>
                      {choices
                        .slice(0, 10)
                        .filter((c) => c.key !== 'divider' && (p ? c.key !== p.type : c.key !== b.kind))
                        .map((c) => (
                          <MenuItem key={c.key} icon={<c.icon size={15} />} onClick={act(() => turn(b, c.key, true))}>
                            {c.label}
                          </MenuItem>
                        ))}
                    </>
                  )
                }}
              </Menu>
            </div>
          )}
          <div className="nb-body">{body}</div>
          {comments && (
            <button
              type="button"
              className="nb-cmt"
              data-screen-only
              data-has={count > 0 || comments.open === b.id || undefined}
              title="댓글"
              aria-label={`${i + 1}번 블록 댓글 ${count}개`}
              onClick={() => comments.toggle(b.id)}
            >
              <MessageSquare size={15} />
              {count > 0 && count}
            </button>
          )}
        </div>
        {comments?.open === b.id && (
          <div className="nb-thread" data-screen-only>
            {comments.thread}
          </div>
        )}
      </div>
    )
  })

  const slashBlock = slash && blocks.find((b) => b.id === slash.id)
  return (
    <div ref={root} className="nb-blocks" tabIndex={-1} data-sweep={sweeping || undefined}>
      {rows}
      {editable && (
        <div
          className="nb-tail"
          data-screen-only
          onClick={() => {
            const last = cur.current[cur.current.length - 1]
            if (last?.kind === 'markdown' && !last.text) return void field(last.id)?.focus()
            const nb = newBlock('markdown')
            set([...cur.current, nb])
            focus(nb.id)
          }}
        />
      )}
      {editable && <Toolbar root={root} />}
      {slash &&
        slashBlock &&
        createPortal(
          <div
            className="fixed z-50 max-h-80 w-72 overflow-y-auto rounded-lg border border-slate-200 bg-white py-1 shadow-lg"
            style={{ left: slash.x, ...(slash.y + 328 <= window.innerHeight ? { top: slash.y } : { bottom: window.innerHeight - slash.top + 4 }) }}
            role="listbox"
            aria-label="블록 종류"
          >
            {hits.length ? (
              hits.map((c, n) => (
                <button
                  key={c.key}
                  type="button"
                  role="option"
                  aria-selected={n === slash.i}
                  className={'flex w-full items-center gap-3 px-3 py-1.5 text-left ' + (n === slash.i ? 'bg-slate-100' : '')}
                  onMouseEnter={() => setSlash({ ...slash, i: n })}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    turn(slashBlock, c.key, false)
                  }}
                >
                  <span className="grid h-9 w-9 place-items-center rounded border border-slate-200 bg-white text-slate-600">
                    <c.icon size={18} />
                  </span>
                  <span>
                    <span className="block text-sm text-slate-800">{c.label}</span>
                    <span className="block text-xs text-slate-500">{c.hint}</span>
                  </span>
                </button>
              ))
            ) : (
              <p className="px-3 py-2 text-sm text-slate-500">맞는 블록이 없습니다</p>
            )}
          </div>,
          document.body,
        )}
    </div>
  )
}
