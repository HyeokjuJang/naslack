import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AtSign,
  BarChart3,
  Bold,
  ChevronDown,
  Clock,
  Code,
  Italic,
  Link2,
  List,
  ListOrdered,
  Loader2,
  Mic,
  Paperclip,
  Quote,
  SendHorizontal,
  Smile,
  SquareCode,
  Strikethrough,
  Type,
  Users,
  Video,
  X,
} from 'lucide-react'
import { api, uploadFile } from '../../lib/api'
import { useStore } from '../../lib/store'
import { rt } from '../../lib/ws'
import { cx, dayjs, fmtDateTime, fmtSize } from '../../lib/format'
import type { ScheduledMessage } from '../../lib/types'
import { Avatar, Button, Field, IconButton, Input, Menu, MenuItem, Modal, Toggle, toast, promptDialog } from '../ui'
import { FileTypeIcon } from '../files/Media'
import { EmojiPicker } from './EmojiPicker'
import { MessageText } from './MessageText'

interface Pending {
  key: string
  file: File
  progress: number
  id?: string
  error?: string
}

/** 슬래시 명령 (서버 /api/commands 가 처리) */
export const COMMANDS: { name: string; usage: string; desc: string }[] = [
  { name: 'remind', usage: '/remind 10분 뒤 회의 준비', desc: '리마인더 설정 (예: 내일 오전 9시, 금요일 3시)' },
  { name: 'poll', usage: '/poll 질문 | 보기1 | 보기2', desc: '투표 만들기 (--multi 여러 개, --anon 익명)' },
  { name: 'summary', usage: '/summary 24시간', desc: 'AI 로 이 대화 요약 (나만 봄)' },
  { name: 'status', usage: '/status 🍱 점심 중', desc: '내 상태 바꾸기 (/status clear 로 지우기)' },
  { name: 'topic', usage: '/topic 이번 주 목표', desc: '채널 주제 바꾸기' },
  { name: 'invite', usage: '/invite @이름', desc: '이 채널에 사람 초대' },
  { name: 'mute', usage: '/mute', desc: '이 대화 음소거 켜기/끄기' },
  { name: 'leave', usage: '/leave', desc: '이 채널 나가기' },
  { name: 'me', usage: '/me 커피 사러 갑니다', desc: '기울임 글씨로 행동 표시' },
  { name: 'shrug', usage: '/shrug 글쎄요', desc: '¯\\_(ツ)_/¯ 붙여 보내기' },
]
const COMMAND_ALIASES = new Set(['remind', '리마인드', '알림', 'poll', '투표', 'summary', 'summarize', '요약', 'status', '상태', 'topic', '주제', 'invite', '초대', 'mute', '음소거', 'leave', '나가기', 'me', 'shrug', 'giphy'])

type Suggest =
  | { type: 'mention'; q: string; start: number; index: number }
  | { type: 'command'; q: string; start: number; index: number }
  | { type: 'emoji'; q: string; start: number; index: number }

type Candidate =
  | { kind: 'user'; id: string; name: string; handle: string }
  | { kind: 'group'; id: string; name: string; handle: string; count: number }
  | { kind: 'special'; handle: string; name: string }
  | { kind: 'command'; name: string; usage: string; desc: string }
  | { kind: 'emoji'; name: string; url: string }
  | { kind: 'std'; name: string; char: string }

// 표준 이모지 이름 (:fire: → 🔥). 처음 ':' 를 칠 때 한 번 받아 둔다
let standardEmoji: Record<string, string> | null = null
let standardLoading: Promise<void> | null = null
function loadStandardEmoji(onDone: () => void) {
  if (standardEmoji) return
  standardLoading ??= api
    .get<Record<string, string>>('/emoji/standard')
    .then((m) => void (standardEmoji = m))
    .catch(() => void (standardLoading = null))
  void standardLoading.then(onDone)
}

export function Composer({
  channelId,
  parentId,
  placeholder,
  onSend,
  autoFocus,
  showAlsoChannel,
}: {
  channelId: string
  parentId?: string
  placeholder: string
  onSend: (text: string, fileIds: string[], alsoChannel: boolean) => Promise<void>
  autoFocus?: boolean
  showAlsoChannel?: boolean
}) {
  const users = useStore((s) => s.users)
  const groups = useStore((s) => s.groups)
  const customEmoji = useStore((s) => s.emoji)
  const [text, setText] = useState('')
  const [files, setFiles] = useState<Pending[]>([])
  const [suggest, setSuggest] = useState<Suggest | null>(null)
  const [emoji, setEmoji] = useState(false)
  const [alsoChannel, setAlsoChannel] = useState(false)
  const [drag, setDrag] = useState(false)
  const [sending, setSending] = useState(false)
  const [toolbar, setToolbar] = useState(() => {
    try {
      return localStorage.getItem('composer:toolbar') === '1'
    } catch {
      return false
    }
  })
  const [scheduleOpen, setScheduleOpen] = useState(false)
  const [pollOpen, setPollOpen] = useState(false)
  const [recording, setRecording] = useState<'audio' | 'video' | null>(null)
  const [result, setResult] = useState<{ title?: string; text: string } | null>(null)
  /** 화면에 보이는 "@이름" → 보낼 토큰 (<@id>, <!subteam^id>) */
  const mentionMap = useRef(new Map<string, string>())
  const ta = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const lastTyping = useRef(0)
  const draftKey = `draft:${channelId}:${parentId ?? ''}`

  useEffect(() => {
    setText(localStorage.getItem(draftKey) ?? '')
    setFiles([])
    mentionMap.current.clear()
    if (autoFocus) setTimeout(() => ta.current?.focus(), 0)
  }, [draftKey, autoFocus])

  useEffect(() => {
    const t = ta.current
    if (!t) return
    t.style.height = 'auto'
    t.style.height = Math.min(240, t.scrollHeight) + 'px'
    try {
      if (text) localStorage.setItem(draftKey, text)
      else localStorage.removeItem(draftKey)
    } catch {}
  }, [text, draftKey])

  // ───────── 자동 완성 후보 ─────────
  const candidates: Candidate[] = (() => {
    if (!suggest) return []
    const needle = suggest.q.toLowerCase()
    if (suggest.type === 'command') return COMMANDS.filter((c) => c.name.startsWith(needle)).map((c) => ({ kind: 'command' as const, ...c }))
    if (suggest.type === 'emoji') {
      const custom: Candidate[] = Object.entries(customEmoji)
        .filter(([n]) => n.includes(needle))
        .slice(0, 8)
        .map(([name, url]) => ({ kind: 'emoji' as const, name, url }))
      // 표준 이모지는 두 글자부터 (슬랙과 같음). 이름이 그걸로 시작하는 것 먼저, 같은 글자는 한 번만
      const seen = new Set<string>()
      const std: Candidate[] =
        needle.length < 2 || !standardEmoji
          ? []
          : Object.entries(standardEmoji)
              .filter(([n]) => n.includes(needle) && !customEmoji[n])
              .sort(([a], [b]) => Number(!a.startsWith(needle)) - Number(!b.startsWith(needle)) || a.length - b.length)
              .filter(([, c]) => (seen.has(c) ? false : (seen.add(c), true)))
              .slice(0, 8 - custom.length)
              .map(([name, char]) => ({ kind: 'std' as const, name, char }))
      return [...custom, ...std]
    }
    const people: Candidate[] = Object.values(users)
      .filter((u) => u.active && u.role !== 'bot' && u.role !== 'visitor' && (u.name + u.handle).toLowerCase().includes(needle))
      .slice(0, 6)
      .map((u) => ({ kind: 'user', id: u.id, name: u.name, handle: u.handle }))
    const gs: Candidate[] = groups
      .filter((g) => (g.handle + g.name).toLowerCase().includes(needle))
      .slice(0, 4)
      .map((g) => ({ kind: 'group', id: g.id, name: g.name, handle: g.handle, count: g.memberIds.length }))
    const sp: Candidate[] = [
      { kind: 'special' as const, handle: 'here', name: '지금 접속한 멤버에게 알림' },
      { kind: 'special' as const, handle: 'channel', name: '채널 멤버 전체에게 알림' },
    ].filter((x) => needle && x.handle.startsWith(needle))
    return [...people, ...gs, ...sp]
  })()

  const addFiles = (list: FileList | File[]) => {
    for (const file of Array.from(list)) {
      const key = Math.random().toString(36).slice(2)
      setFiles((f) => [...f, { key, file, progress: 0 }])
      uploadFile(file, { kind: 'channel', channelId }, (p) => setFiles((f) => f.map((x) => (x.key === key ? { ...x, progress: p } : x))))
        .then((res) => setFiles((f) => f.map((x) => (x.key === key ? { ...x, id: res.id, progress: 1 } : x))))
        .catch((e) => {
          setFiles((f) => f.map((x) => (x.key === key ? { ...x, error: e.message } : x)))
          toast.error(`${file.name}: ${e.message}`)
        })
    }
  }

  // 대화 내역·스레드 영역(data-drop-zone)에 파일을 떨어뜨려도 이 입력창에 첨부한다
  const root = useRef<HTMLDivElement>(null)
  const addFilesRef = useRef(addFiles)
  addFilesRef.current = addFiles
  const [zoneRect, setZoneRect] = useState<DOMRect | null>(null)
  useEffect(() => {
    const zone = root.current?.parentElement?.closest<HTMLElement>('[data-drop-zone]')
    if (!zone) return
    let depth = 0
    const mine = (e: DragEvent) => {
      const t = e.target as HTMLElement | null
      // 입력창 자체는 따로 처리하고, 안쪽에 다른 drop-zone 이 있으면 그쪽에 맡긴다
      if (!t || root.current?.contains(t)) return false
      return t.closest('[data-drop-zone]') === zone && !!e.dataTransfer?.types.includes('Files')
    }
    const enter = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('Files')) return
      depth++
      setZoneRect(zone.getBoundingClientRect())
    }
    const leave = () => {
      depth = Math.max(0, depth - 1)
      if (!depth) setZoneRect(null)
    }
    const over = (e: DragEvent) => {
      if (!mine(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    }
    const drop = (e: DragEvent) => {
      depth = 0
      setZoneRect(null)
      if (!mine(e)) return
      e.preventDefault()
      if (e.dataTransfer?.files.length) {
        addFilesRef.current(e.dataTransfer.files)
        ta.current?.focus()
      }
    }
    const reset = () => {
      depth = 0
      setZoneRect(null)
    }
    zone.addEventListener('dragenter', enter)
    zone.addEventListener('dragleave', leave)
    zone.addEventListener('dragover', over)
    zone.addEventListener('drop', drop)
    window.addEventListener('dragend', reset)
    window.addEventListener('drop', reset)
    return () => {
      zone.removeEventListener('dragenter', enter)
      zone.removeEventListener('dragleave', leave)
      zone.removeEventListener('dragover', over)
      zone.removeEventListener('drop', drop)
      window.removeEventListener('dragend', reset)
      window.removeEventListener('drop', reset)
    }
  }, [])

  const replaceRange = (start: number, insert: string) => {
    const before = text.slice(0, start)
    const after = text.slice(ta.current?.selectionStart ?? text.length)
    const next = `${before}${insert}${after}`
    setText(next)
    setSuggest(null)
    setTimeout(() => {
      const pos = before.length + insert.length
      ta.current?.setSelectionRange(pos, pos)
      ta.current?.focus()
    }, 0)
  }

  const pickCandidate = (c: Candidate) => {
    if (!suggest) return
    if (c.kind === 'command') return replaceRange(0, `/${c.name} `)
    if (c.kind === 'emoji') return replaceRange(suggest.start, `:${c.name}: `)
    if (c.kind === 'std') return replaceRange(suggest.start, `${c.char} `)
    if (c.kind === 'special') return replaceRange(suggest.start, `@${c.handle} `)
    const display = c.kind === 'group' ? `@${c.handle}` : `@${c.name}`
    mentionMap.current.set(display, c.kind === 'group' ? `<!subteam^${c.id}>` : `<@${c.id}>`)
    replaceRange(suggest.start, `${display} `)
  }

  /** 입력창 글 → 보낼 글 (멘션 토큰 치환) */
  const encode = (raw: string) => {
    let out = raw.trim()
    // 긴 이름부터 바꿔야 "@김" 이 "@김철수" 를 망치지 않는다
    for (const [display, token] of [...mentionMap.current].sort((a, b) => b[0].length - a[0].length)) out = out.split(display).join(token)
    out = out.replace(/(^|\s)@(channel|here|전체)(?=\s|$)/g, (_, p, w) => `${p}<!${w === '전체' ? 'channel' : w}>`)
    return out
  }

  const uploading = files.some((f) => !f.id && !f.error)
  const isCommand = (s: string) => {
    const m = /^\/([a-z가-힣]+)(\s|$)/i.exec(s.trim())
    return !!m && COMMAND_ALIASES.has(m[1].toLowerCase())
  }

  const clearAfterSend = () => {
    setText('')
    setFiles([])
    setAlsoChannel(false)
    mentionMap.current.clear()
  }

  const runCommand = async (out: string) => {
    const raw = text
    setText('')
    setSending(true)
    try {
      const r = await api.post<{ ephemeral?: string; title?: string; message?: unknown; navigate?: string }>('/commands', { channelId, parentId: parentId ?? null, text: out })
      mentionMap.current.clear()
      if (r.ephemeral) {
        if (r.title || r.ephemeral.length > 120 || r.ephemeral.includes('\n')) setResult({ title: r.title, text: r.ephemeral })
        else toast.info(r.ephemeral)
      }
      if (r.navigate) window.dispatchEvent(new CustomEvent('naslack:navigate', { detail: r.navigate }))
    } catch (e: any) {
      toast.error(e.message)
      setText(raw)
    } finally {
      setSending(false)
      ta.current?.focus()
    }
  }

  const send = async () => {
    if (uploading || sending) return
    const raw = text
    const out = encode(raw)
    const sentFiles = files
    const fileIds = files.filter((f) => f.id).map((f) => f.id!)
    if (!out && !fileIds.length) return
    if (!fileIds.length && isCommand(out)) return runCommand(out)
    // 전송 중에도 다음 메시지를 바로 입력할 수 있도록 먼저 비운다 (실패 시 복구)
    const also = alsoChannel
    clearAfterSend()
    setSending(true)
    try {
      await onSend(out, fileIds, also)
    } catch (e: any) {
      toast.error(e.message)
      setText((cur) => (cur ? `${raw}\n${cur}` : raw))
      setFiles((cur) => [...sentFiles, ...cur])
    } finally {
      setSending(false)
      ta.current?.focus()
    }
  }

  const schedule = async (sendAt: number) => {
    if (uploading) return toast.info('파일을 다 올린 뒤 예약하세요')
    const out = encode(text)
    const fileIds = files.filter((f) => f.id).map((f) => f.id!)
    if (!out && !fileIds.length) return toast.info('예약할 메시지를 먼저 쓰세요')
    try {
      await api.post<ScheduledMessage>('/scheduled', { channelId, parentId: parentId ?? null, text: out, fileIds, sendAt })
      clearAfterSend()
      toast.success(`${fmtDateTime(sendAt)}에 보내도록 예약했습니다`)
    } catch (e: any) {
      toast.error(e.message)
    }
  }

  const onChange = (v: string) => {
    setText(v)
    const pos = ta.current?.selectionStart ?? v.length
    const head = v.slice(0, pos)
    const cmd = /^\/([a-z가-힣]*)$/i.exec(head)
    const at = head.match(/(^|\s)@([^\s@]{0,20})$/)
    const colon = head.match(/(^|\s):([a-z0-9가-힣_+-]{1,32})$/)
    if (cmd) setSuggest({ type: 'command', q: cmd[1], start: 0, index: 0 })
    else if (at) setSuggest({ type: 'mention', q: at[2], start: pos - at[2].length - 1, index: 0 })
    else if (colon) {
      loadStandardEmoji(() => setSuggest((cur) => (cur?.type === 'emoji' ? { ...cur } : cur)))
      setSuggest({ type: 'emoji', q: colon[2], start: pos - colon[2].length - 1, index: 0 })
    }
    else setSuggest(null)
    if (Date.now() - lastTyping.current > 3000) {
      lastTyping.current = Date.now()
      rt.request('typing', { channelId, parentId }).catch(() => {})
    }
  }

  // ───────── 서식 ─────────
  const wrap = (pre: string, post = pre) => {
    const t = ta.current
    if (!t) return
    const { selectionStart: a, selectionEnd: b } = t
    const sel = text.slice(a, b)
    const next = text.slice(0, a) + pre + sel + post + text.slice(b)
    setText(next)
    setTimeout(() => {
      t.focus()
      if (sel) t.setSelectionRange(a, b + pre.length + post.length)
      else t.setSelectionRange(a + pre.length, a + pre.length)
    }, 0)
  }
  const linePrefix = (make: (i: number) => string) => {
    const t = ta.current
    if (!t) return
    const a = text.lastIndexOf('\n', t.selectionStart - 1) + 1
    let b = text.indexOf('\n', t.selectionEnd)
    if (b < 0) b = text.length
    const block = text
      .slice(a, b)
      .split('\n')
      .map((l, i) => make(i) + l)
      .join('\n')
    setText(text.slice(0, a) + block + text.slice(b))
    setTimeout(() => {
      t.focus()
      t.setSelectionRange(a + block.length, a + block.length)
    }, 0)
  }
  const addLink = async () => {
    const t = ta.current
    if (!t) return
    // 주소를 묻는 동안 입력창이 초점을 잃으므로 선택 범위를 먼저 잡아 둔다
    const a = t.selectionStart
    const b = t.selectionEnd
    const sel = text.slice(a, b)
    const url = (await promptDialog('링크 주소', { initial: 'https://', type: 'url' }))?.trim()
    if (!url || !/^(https?:\/\/|mailto:)/.test(url)) return
    const insert = sel ? `<${url}|${sel}>` : url
    // 묻는 사이에 글이 바뀌었으면(다른 창에서 불러온 초안 등) 잡아 둔 자리가 맞지 않으므로 끝에 붙인다
    setText((cur) => (cur === text ? cur.slice(0, a) + insert + cur.slice(b) : cur + insert))
    setTimeout(() => t.focus(), 0)
  }
  const FORMAT = [
    { icon: Bold, title: '굵게 (⌘B)', run: () => wrap('*') },
    { icon: Italic, title: '기울임 (⌘I)', run: () => wrap('_') },
    { icon: Strikethrough, title: '취소선 (⌘⇧X)', run: () => wrap('~') },
    { icon: Code, title: '코드 (⌘⇧C)', run: () => wrap('`') },
    { icon: SquareCode, title: '코드 블록', run: () => wrap('```\n', '\n```') },
    { icon: Quote, title: '인용 (⌘⇧9)', run: () => linePrefix(() => '> ') },
    { icon: List, title: '글머리표 (⌘⇧8)', run: () => linePrefix(() => '- ') },
    { icon: ListOrdered, title: '번호 목록 (⌘⇧7)', run: () => linePrefix((i) => `${i + 1}. `) },
    { icon: Link2, title: '링크 (⌘⇧U)', run: addLink },
  ]

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return
    if (suggest && candidates.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const d = e.key === 'ArrowDown' ? 1 : -1
        setSuggest({ ...suggest, index: (suggest.index + d + candidates.length) % candidates.length })
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        // 명령은 완전히 쳤으면 Enter 로 바로 실행
        const c = candidates[suggest.index]
        if (!(e.key === 'Enter' && c.kind === 'command' && suggest.q === c.name)) {
          e.preventDefault()
          pickCandidate(c)
          return
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        return setSuggest(null)
      }
    }
    const mod = e.metaKey || e.ctrlKey
    if (mod) {
      const k = e.key.toLowerCase()
      const hit =
        (!e.shiftKey && k === 'b' && FORMAT[0]) ||
        (!e.shiftKey && k === 'i' && FORMAT[1]) ||
        (e.shiftKey && k === 'x' && FORMAT[2]) ||
        (e.shiftKey && k === 'c' && FORMAT[3]) ||
        (e.shiftKey && (k === '9' || k === '(') && FORMAT[5]) ||
        (e.shiftKey && (k === '8' || k === '*') && FORMAT[6]) ||
        (e.shiftKey && (k === '7' || k === '&') && FORMAT[7]) ||
        (e.shiftKey && k === 'u' && FORMAT[8])
      if (hit) {
        e.preventDefault()
        hit.run()
        return
      }
    }
    // 목록 안에서 Shift+Enter 를 누르면 다음 줄에 기호를 이어 준다
    if (e.key === 'Enter' && e.shiftKey && ta.current) {
      const pos = ta.current.selectionStart
      const lineStart = text.lastIndexOf('\n', pos - 1) + 1
      const line = text.slice(lineStart, pos)
      const bullet = /^(\s*[-•] )/.exec(line)?.[1] ?? (/^(\s*)(\d+)\. /.exec(line) ? `${/^(\s*)/.exec(line)![1]}${Number(/(\d+)\./.exec(line)![1]) + 1}. ` : null)
      if (bullet) {
        e.preventDefault()
        if (line.trim() === bullet.trim()) {
          // 빈 항목이면 목록 끝내기
          setText(text.slice(0, lineStart) + text.slice(pos))
          return
        }
        const next = `${text.slice(0, pos)}\n${bullet}${text.slice(pos)}`
        setText(next)
        setTimeout(() => ta.current?.setSelectionRange(pos + 1 + bullet.length, pos + 1 + bullet.length), 0)
        return
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void send()
    }
  }

  const canSend = !uploading && (!!text.trim() || files.some((f) => f.id))

  return (
    <div
      ref={root}
      className={cx('relative border rounded-lg bg-white transition-colors', drag || zoneRect ? 'border-indigo-500 ring-2 ring-indigo-200' : 'border-slate-300 focus-within:border-slate-400')}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
          setDrag(true)
        }
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => {
        e.preventDefault()
        setDrag(false)
        if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files)
      }}
    >
      {zoneRect &&
        createPortal(
          <div
            className="fixed z-50 pointer-events-none border-2 border-dashed border-indigo-400 bg-indigo-50/70 rounded-lg flex items-center justify-center"
            style={{ left: zoneRect.left + 6, top: zoneRect.top + 6, width: zoneRect.width - 12, height: zoneRect.height - 12 }}
          >
            <div className="flex items-center gap-2 rounded-lg bg-white px-4 py-2.5 text-sm font-semibold text-indigo-700 shadow">
              <Paperclip className="w-4 h-4" /> {parentId ? '답글에 파일 첨부' : '파일을 놓아 첨부하기'}
            </div>
          </div>,
          document.body,
        )}
      {suggest && candidates.length > 0 && (
        <div className="absolute bottom-full left-2 mb-1 w-80 max-w-[calc(100vw-2rem)] bg-white border border-slate-200 rounded-lg shadow-lg py-1 z-30">
          {suggest.type === 'command' && <div className="px-3 pt-1 pb-1 text-[11px] font-semibold text-slate-400">명령</div>}
          {candidates.map((c, i) => (
            <button
              key={c.kind + ('id' in c ? c.id : c.name + ('handle' in c ? c.handle : ''))}
              onMouseDown={(e) => {
                e.preventDefault()
                pickCandidate(c)
              }}
              className={cx('w-full flex items-center gap-2 px-3 py-1.5 text-left text-sm', i === suggest.index ? 'bg-indigo-50' : 'hover:bg-slate-50')}
            >
              {c.kind === 'user' && (
                <>
                  <Avatar userId={c.id} size={20} presence />
                  <span className="font-medium">{c.name}</span>
                  <span className="text-slate-400 text-xs">@{c.handle}</span>
                </>
              )}
              {c.kind === 'group' && (
                <>
                  <span className="w-5 h-5 rounded bg-indigo-100 text-indigo-600 flex items-center justify-center">
                    <Users className="w-3 h-3" />
                  </span>
                  <span className="font-medium">@{c.handle}</span>
                  <span className="text-slate-400 text-xs truncate">
                    {c.name} · {c.count}명
                  </span>
                </>
              )}
              {c.kind === 'special' && (
                <>
                  <span className="font-medium">@{c.handle}</span>
                  <span className="text-slate-400 text-xs">{c.name}</span>
                </>
              )}
              {c.kind === 'command' && (
                <span className="min-w-0">
                  <span className="font-medium font-mono">/{c.name}</span> <span className="text-slate-400 text-xs">{c.desc}</span>
                  <span className="block text-[11px] text-slate-400 truncate">{c.usage}</span>
                </span>
              )}
              {c.kind === 'emoji' && (
                <>
                  <img src={c.url} alt="" className="w-5 h-5 object-contain" />
                  <span>:{c.name}:</span>
                </>
              )}
              {c.kind === 'std' && (
                <>
                  <span className="w-5 text-center text-lg leading-none">{c.char}</span>
                  <span>:{c.name}:</span>
                </>
              )}
            </button>
          ))}
        </div>
      )}
      {toolbar && (
        <div className="flex items-center gap-0.5 px-1.5 pt-1.5 border-b border-slate-100 pb-1 overflow-x-auto">
          {FORMAT.map((f) => (
            <IconButton
              key={f.title}
              title={f.title}
              onMouseDown={(e) => {
                e.preventDefault()
                f.run()
              }}
            >
              <f.icon className="w-4 h-4" />
            </IconButton>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="flex flex-wrap gap-2 p-2 pb-0">
          {files.map((f) => (
            <div key={f.key} className="relative flex items-center gap-2 border border-slate-200 rounded-md px-2 py-1.5 bg-slate-50 max-w-60">
              <FileTypeIcon file={{ name: f.file.name, kind: guessKind(f.file) }} className="w-5 h-5 shrink-0" />
              <div className="min-w-0">
                <div className="text-xs font-medium truncate">{f.file.name}</div>
                <div className="text-[11px] text-slate-400">
                  {f.error ? <span className="text-rose-500">실패</span> : f.id ? fmtSize(f.file.size) : `${Math.round(f.progress * 100)}%`}
                </div>
              </div>
              {!f.id && !f.error && <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />}
              <button onClick={() => setFiles((x) => x.filter((y) => y.key !== f.key))} className="text-slate-400 hover:text-slate-700">
                <X className="w-3.5 h-3.5" />
              </button>
              {!f.id && !f.error && <div className="absolute bottom-0 left-0 h-0.5 bg-indigo-500" style={{ width: `${f.progress * 100}%` }} />}
            </div>
          ))}
        </div>
      )}
      {recording ? (
        <ClipRecorder
          kind={recording}
          onDone={(file) => {
            setRecording(null)
            if (file) addFiles([file])
          }}
        />
      ) : (
        <textarea
          ref={ta}
          rows={1}
          value={text}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault()
              addFiles(e.clipboardData.files)
            }
          }}
          onKeyDown={onKeyDown}
          className="w-full resize-none bg-transparent px-3 py-2.5 text-[15px] outline-none placeholder:text-slate-400"
        />
      )}
      <div className="@container flex items-center gap-0.5 px-1.5 pb-1.5 min-w-0">
        <IconButton title="파일 첨부" onClick={() => fileInput.current?.click()}>
          <Paperclip className="w-4 h-4" />
        </IconButton>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files)
            e.target.value = ''
          }}
        />
        <IconButton
          title="서식 도구"
          active={toolbar}
          onClick={() => {
            setToolbar((v) => {
              try {
                localStorage.setItem('composer:toolbar', v ? '0' : '1')
              } catch {}
              return !v
            })
          }}
        >
          <Type className="w-4 h-4" />
        </IconButton>
        <IconButton
          title="멘션"
          onClick={() => {
            onChange(text + (text && !text.endsWith(' ') ? ' @' : '@'))
            ta.current?.focus()
          }}
        >
          <AtSign className="w-4 h-4" />
        </IconButton>
        <div className="relative">
          <IconButton title="이모지" onClick={() => setEmoji((v) => !v)}>
            <Smile className="w-4 h-4" />
          </IconButton>
          {emoji && (
            <EmojiPicker
              className="bottom-full mb-1 left-0"
              onPick={(e) => {
                setText((t) => t + e + (e.startsWith(':') ? ' ' : ''))
                setEmoji(false)
                ta.current?.focus()
              }}
              onClose={() => setEmoji(false)}
            />
          )}
        </div>
        {typeof MediaRecorder !== 'undefined' && (
          <>
            <IconButton title="음성 클립 녹음" onClick={() => setRecording('audio')} disabled={!!recording}>
              <Mic className="w-4 h-4" />
            </IconButton>
            <IconButton title="영상 클립 녹화" onClick={() => setRecording('video')} disabled={!!recording} className="hidden sm:inline-flex">
              <Video className="w-4 h-4" />
            </IconButton>
          </>
        )}
        <IconButton title="투표 만들기" onClick={() => setPollOpen(true)}>
          <BarChart3 className="w-4 h-4" />
        </IconButton>
        {showAlsoChannel && (
          <label className="ml-2 flex items-center gap-1.5 text-xs text-slate-500 select-none whitespace-nowrap shrink-0">
            <input type="checkbox" checked={alsoChannel} onChange={(e) => setAlsoChannel(e.target.checked)} />
            채널에도 보내기
          </label>
        )}
        <div className="flex-1" />
        <span className="text-[11px] text-slate-400 mr-2 whitespace-nowrap hidden @2xl:inline">Enter 전송 · Shift+Enter 줄바꿈 · / 명령</span>
        <div className="flex items-stretch">
          <button
            onClick={() => void send()}
            disabled={!canSend}
            className="p-1.5 rounded-l-md bg-emerald-600 text-white disabled:bg-slate-200 disabled:text-slate-400"
            title="보내기"
          >
            <SendHorizontal className="w-4 h-4" />
          </button>
          <Menu
            up
            trigger={(open) => (
              <button
                onClick={open}
                disabled={!canSend || isCommand(text)}
                className="h-full px-1 rounded-r-md bg-emerald-600 text-white border-l border-emerald-700/40 disabled:bg-slate-200 disabled:text-slate-400"
                title="예약 전송"
              >
                <ChevronDown className="w-3.5 h-3.5" />
              </button>
            )}
          >
            {(close) => (
              <div className="min-w-72 whitespace-nowrap">
                <div className="px-3 pt-1 pb-1.5 text-[11px] font-semibold text-slate-400">예약 전송</div>
                {schedulePresets().map((p) => (
                  <MenuItem key={p.label} icon={<Clock className="w-4 h-4" />} onClick={() => (close(), void schedule(p.at))}>
                    <span className="flex-1">{p.label}</span>
                    <span className="text-xs text-slate-400 ml-3">{dayjs(p.at).format('M/D A h:mm')}</span>
                  </MenuItem>
                ))}
                <MenuItem icon={<Clock className="w-4 h-4" />} onClick={() => (close(), setScheduleOpen(true))}>
                  직접 고르기…
                </MenuItem>
              </div>
            )}
          </Menu>
        </div>
      </div>
      <ScheduleModal open={scheduleOpen} onClose={() => setScheduleOpen(false)} onPick={(at) => (setScheduleOpen(false), void schedule(at))} />
      {pollOpen && <PollModal channelId={channelId} parentId={parentId} onClose={() => setPollOpen(false)} />}
      <Modal open={!!result} onClose={() => setResult(null)} title={result?.title ?? '결과'} width="max-w-2xl">
        <div className="text-xs text-slate-400 mb-2">나에게만 보입니다</div>
        {result && <MessageText text={result.text} />}
      </Modal>
    </div>
  )
}

function schedulePresets() {
  const now = dayjs()
  const list: { label: string; at: number }[] = []
  const later = now.add(1, 'hour').startOf('hour')
  if (later.hour() < 21) list.push({ label: '1시간 뒤', at: later.valueOf() })
  if (now.hour() < 13) list.push({ label: '오늘 오후 1시', at: now.hour(13).startOf('hour').valueOf() })
  list.push({ label: '내일 오전 9시', at: now.add(1, 'day').hour(9).startOf('hour').valueOf() })
  const daysToMon = (8 - now.day()) % 7 || 7
  list.push({ label: '다음 월요일 오전 9시', at: now.add(daysToMon, 'day').hour(9).startOf('hour').valueOf() })
  return list
}

function ScheduleModal({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (at: number) => void }) {
  const [value, setValue] = useState('')
  useEffect(() => {
    if (open) setValue(dayjs().add(1, 'day').hour(9).startOf('hour').format('YYYY-MM-DDTHH:mm'))
  }, [open])
  const at = value ? new Date(value).getTime() : NaN
  const ok = Number.isFinite(at) && at > Date.now() + 60_000
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="예약 전송"
      width="max-w-sm"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button onClick={() => onPick(at)} disabled={!ok}>
            예약
          </Button>
        </>
      }
    >
      <Field label="보낼 시각" hint={ok ? fmtDateTime(at) : '지금보다 뒤 시각을 고르세요'}>
        <Input type="datetime-local" value={value} min={dayjs().format('YYYY-MM-DDTHH:mm')} onChange={(e) => setValue(e.target.value)} />
      </Field>
    </Modal>
  )
}

function PollModal({ channelId, parentId, onClose }: { channelId: string; parentId?: string; onClose: () => void }) {
  const [question, setQuestion] = useState('')
  const [options, setOptions] = useState(['', ''])
  const [multi, setMulti] = useState(false)
  const [anonymous, setAnonymous] = useState(false)
  const [busy, setBusy] = useState(false)
  const filled = options.map((o) => o.trim()).filter(Boolean)
  const submit = async () => {
    setBusy(true)
    try {
      await api.post('/polls', { channelId, parentId: parentId ?? null, question, options: filled, multi, anonymous })
      onClose()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      open
      onClose={onClose}
      title="투표 만들기"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button onClick={submit} disabled={busy || !question.trim() || filled.length < 2}>
            올리기
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="질문">
          <Input autoFocus value={question} maxLength={300} onChange={(e) => setQuestion(e.target.value)} placeholder="예: 워크숍 날짜는 언제가 좋을까요?" />
        </Field>
        <Field label="보기 (2~10개)">
          <div className="space-y-1.5">
            {options.map((o, i) => (
              <div key={i} className="flex gap-1.5">
                <Input
                  value={o}
                  maxLength={120}
                  placeholder={`보기 ${i + 1}`}
                  onChange={(e) => {
                    const next = [...options]
                    next[i] = e.target.value
                    if (i === options.length - 1 && e.target.value && options.length < 10) next.push('')
                    setOptions(next)
                  }}
                />
                {options.length > 2 && (
                  <IconButton title="보기 지우기" onClick={() => setOptions(options.filter((_, j) => j !== i))}>
                    <X className="w-4 h-4" />
                  </IconButton>
                )}
              </div>
            ))}
          </div>
        </Field>
        <div className="flex flex-col gap-2">
          <Toggle checked={multi} onChange={setMulti} label="여러 개 고를 수 있게" />
          <Toggle checked={anonymous} onChange={setAnonymous} label="익명 (누가 골랐는지 안 보임)" />
        </div>
      </div>
    </Modal>
  )
}

/** 음성·영상 클립 녹음 (최대 5분). 끝나면 파일로 넘겨 일반 첨부처럼 올린다 */
function ClipRecorder({ kind, onDone }: { kind: 'audio' | 'video'; onDone: (file: File | null) => void }) {
  const [elapsed, setElapsed] = useState(0)
  const [err, setErr] = useState('')
  const rec = useRef<MediaRecorder | null>(null)
  const stream = useRef<MediaStream | null>(null)
  const chunks = useRef<Blob[]>([])
  const cancelled = useRef(false)
  const video = useRef<HTMLVideoElement>(null)
  const MAX = 300

  useEffect(() => {
    let timer: number | undefined
    navigator.mediaDevices
      ?.getUserMedia(kind === 'video' ? { audio: true, video: { width: 1280, height: 720 } } : { audio: true })
      .then((s) => {
        stream.current = s
        if (video.current) {
          video.current.srcObject = s
          void video.current.play().catch(() => {})
        }
        const r = new MediaRecorder(s)
        rec.current = r
        r.ondataavailable = (e) => e.data.size && chunks.current.push(e.data)
        r.onstop = () => {
          s.getTracks().forEach((t) => t.stop())
          if (cancelled.current || !chunks.current.length) return onDone(null)
          const type = r.mimeType || (kind === 'video' ? 'video/webm' : 'audio/webm')
          const ext = type.includes('mp4') ? (kind === 'video' ? 'mp4' : 'm4a') : type.includes('ogg') ? 'ogg' : 'webm'
          const name = `${kind === 'video' ? '영상 클립' : '음성 메모'} ${dayjs().format('YYYY-MM-DD HHmm')}.${ext}`
          onDone(new File(chunks.current, name, { type }))
        }
        r.start(1000)
        const t0 = Date.now()
        timer = window.setInterval(() => {
          const sec = Math.floor((Date.now() - t0) / 1000)
          setElapsed(sec)
          if (sec >= MAX && r.state === 'recording') r.stop()
        }, 250)
      })
      .catch((e) => setErr(e?.name === 'NotAllowedError' ? '마이크·카메라 권한이 없습니다' : (e?.message ?? '녹음을 시작하지 못했습니다')))
    return () => {
      clearInterval(timer)
      if (rec.current?.state === 'recording') {
        cancelled.current = true
        rec.current.stop()
      }
      stream.current?.getTracks().forEach((t) => t.stop())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind])

  const stop = (cancel: boolean) => {
    cancelled.current = cancel
    if (rec.current?.state === 'recording') rec.current.stop()
    else onDone(null)
  }
  const mm = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`
  return (
    <div className="flex items-center gap-3 px-3 py-2.5">
      {kind === 'video' && <video ref={video} muted playsInline className="w-32 h-20 rounded bg-slate-900 object-cover" />}
      {err ? (
        <span className="text-sm text-rose-600 flex-1">{err}</span>
      ) : (
        <span className="flex items-center gap-2 text-sm text-slate-700 flex-1">
          <span className="w-2.5 h-2.5 rounded-full bg-rose-500 animate-pulse" />
          {kind === 'video' ? '녹화 중' : '녹음 중'} {mm} <span className="text-xs text-slate-400">/ 5:00</span>
        </span>
      )}
      <Button size="sm" variant="secondary" onClick={() => stop(true)}>
        취소
      </Button>
      {!err && (
        <Button size="sm" onClick={() => stop(false)}>
          완료
        </Button>
      )}
    </div>
  )
}

function guessKind(f: File): any {
  if (f.type.startsWith('image/')) return 'image'
  if (f.type.startsWith('video/')) return 'video'
  if (f.type.startsWith('audio/')) return 'audio'
  if (f.type === 'application/pdf') return 'pdf'
  return 'other'
}
