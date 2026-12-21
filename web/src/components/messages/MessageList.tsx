import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api, qs } from '../../lib/api'
import { rt } from '../../lib/ws'
import { useStore } from '../../lib/store'
import { dayjs, fmtDay } from '../../lib/format'
import type { FileItem, Message } from '../../lib/types'
import { MessageItem } from './MessageItem'
import { Spinner } from '../ui'

/** 채널 메시지 목록: 페이지네이션, 실시간 갱신, 특정 메시지로 이동 */
export function MessageList({
  channelId,
  jumpTo,
  onOpenThread,
  onOpenFile,
  header,
}: {
  channelId: string
  jumpTo?: string | null
  onOpenThread: (id: string) => void
  onOpenFile: (f: FileItem) => void
  header?: React.ReactNode
}) {
  const [msgs, setMsgs] = useState<Message[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [hasNewer, setHasNewer] = useState(false)
  const [loading, setLoading] = useState(true)
  const [highlight, setHighlight] = useState<string | null>(null)
  const [typing, setTyping] = useState<Record<string, number>>({})
  const scroller = useRef<HTMLDivElement>(null)
  const atBottom = useRef(true)
  const restore = useRef<{ height: number; top: number } | null>(null)
  const users = useStore((s) => s.users)
  const meId = useStore((s) => s.me!.id)
  /** "새 메시지" 구분선을 그릴 첫 안 읽은 메시지 */
  const [firstUnread, setFirstUnread] = useState<string | null>(null)
  /** 안 읽음으로 표시한 뒤에는 이 채널을 보고 있어도 자동으로 읽음 처리하지 않는다 (내가 글을 쓰면 풀림) */
  const holdUnread = useRef(false)

  const markRead = useCallback(() => {
    if (document.hidden || holdUnread.current) return
    api.post(`/channels/${channelId}/read`, {}).catch(() => {})
  }, [channelId])

  useEffect(() => {
    holdUnread.current = false
    const h = (e: Event) => {
      const d = (e as CustomEvent<{ channelId: string; messageId: string }>).detail
      if (d.channelId !== channelId) return
      holdUnread.current = true
      setFirstUnread(d.messageId)
    }
    window.addEventListener('naslack:unread', h)
    return () => window.removeEventListener('naslack:unread', h)
  }, [channelId])

  // 초기 로드 / 이동
  useEffect(() => {
    let alive = true
    setLoading(true)
    setMsgs([])
    const lastRead = useStore.getState().channels.find((c) => c.id === channelId)?.lastReadAt ?? 0
    const url = jumpTo ? `/channels/${channelId}/messages${qs({ around: jumpTo, limit: 60 })}` : `/channels/${channelId}/messages${qs({ limit: 50 })}`
    api.get(url).then((r) => {
      if (!alive) return
      setMsgs(r.messages)
      setHasMore(r.hasMore)
      setHasNewer(!!r.hasNewer)
      setLoading(false)
      const unreadMsg = lastRead ? (r.messages as Message[]).find((m) => m.createdAt > lastRead && m.userId !== meId) : undefined
      setFirstUnread(unreadMsg?.id ?? null)
      if (jumpTo) {
        setHighlight(jumpTo)
        requestAnimationFrame(() => document.getElementById(`m-${jumpTo}`)?.scrollIntoView({ block: 'center' }))
        setTimeout(() => setHighlight(null), 4000)
      } else {
        atBottom.current = true
        requestAnimationFrame(() => {
          if (!scroller.current) return
          scroller.current.scrollTop = scroller.current.scrollHeight
          // 안 읽은 글이 한 화면보다 많으면 첫 안 읽은 글로
          const div = unreadMsg && document.getElementById('new-divider')
          if (div && scroller.current.scrollHeight - div.offsetTop > scroller.current.clientHeight) {
            div.scrollIntoView({ block: 'start' })
            atBottom.current = false
          }
        })
      }
      markRead()
    })
    rt.request('subscribe', { channelId }).catch(() => {})
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelId, jumpTo, markRead])

  // 실시간
  useEffect(() => {
    const offs = [
      rt.on('message.new', (m: Message) => {
        if (m.channelId !== channelId) return
        if (m.parentId && !m.alsoChannel) return
        if (hasNewer) return
        setMsgs((x) => (x.some((y) => y.id === m.id) ? x : [...x, m]))
        setTyping((t) => {
          const n = { ...t }
          delete n[m.userId]
          return n
        })
        if (m.userId === meId) {
          atBottom.current = true
          holdUnread.current = false
          setFirstUnread(null)
        }
        markRead()
      }),
      rt.on('message.updated', (m: Message) => {
        if (m.channelId !== channelId) return
        setMsgs((x) => x.map((y) => (y.id === m.id ? m : y)))
      }),
      rt.on('file.updated', (f: Partial<FileItem> & { id: string }) => {
        setMsgs((x) => x.map((m) => (m.files.some((ff) => ff.id === f.id) ? { ...m, files: m.files.map((ff) => (ff.id === f.id ? { ...ff, ...f } : ff)) } : m)))
      }),
      rt.on('typing', (d) => {
        if (d.channelId !== channelId || d.parentId || d.userId === meId) return
        setTyping((t) => ({ ...t, [d.userId]: Date.now() }))
      }),
    ]
    const iv = setInterval(() => setTyping((t) => Object.fromEntries(Object.entries(t).filter(([, ts]) => Date.now() - ts < 5000))), 2000)
    const onVis = () => !document.hidden && markRead()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      offs.forEach((o) => o())
      clearInterval(iv)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [channelId, meId, markRead, hasNewer])

  // 스크롤 유지
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    if (restore.current) {
      el.scrollTop = el.scrollHeight - restore.current.height + restore.current.top
      restore.current = null
    } else if (atBottom.current) el.scrollTop = el.scrollHeight
  }, [msgs])

  const loadOlder = async () => {
    if (!hasMore || loading || !msgs.length) return
    setLoading(true)
    const el = scroller.current!
    const r = await api.get(`/channels/${channelId}/messages${qs({ before: msgs[0].createdAt, limit: 50 })}`)
    restore.current = { height: el.scrollHeight, top: el.scrollTop }
    setMsgs((x) => [...r.messages, ...x])
    setHasMore(r.hasMore)
    setLoading(false)
  }
  const loadNewer = async () => {
    if (!hasNewer || loading || !msgs.length) return
    setLoading(true)
    const r = await api.get(`/channels/${channelId}/messages${qs({ after: msgs[msgs.length - 1].createdAt, limit: 100 })}`)
    setMsgs((x) => [...x, ...r.messages])
    setHasNewer(r.hasNewer)
    setLoading(false)
  }

  const typingNames = Object.keys(typing)
    .map((id) => users[id]?.name)
    .filter(Boolean)

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div
        ref={scroller}
        className="flex-1 overflow-y-auto"
        onScroll={(e) => {
          const el = e.currentTarget
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
          if (el.scrollTop < 200) void loadOlder()
          if (atBottom.current) void loadNewer()
        }}
      >
        {!hasMore && !loading && header}
        {loading && msgs.length === 0 && (
          <div className="flex justify-center py-10">
            <Spinner />
          </div>
        )}
        {hasMore && (
          <div className="flex justify-center py-3">
            <Spinner className="w-4 h-4" />
          </div>
        )}
        {msgs.map((m, i) => {
          const prev = msgs[i - 1]
          const newDay = !prev || !dayjs(prev.createdAt).isSame(m.createdAt, 'day')
          const compact = !!prev && !newDay && prev.userId === m.userId && prev.kind === m.kind && prev.meta?.botName === m.meta?.botName && m.kind !== 'system' && m.createdAt - prev.createdAt < 5 * 60_000 && !m.alsoChannel
          return (
            <Fragment key={m.id}>
              {newDay && (
                <div className="sticky top-0 z-10 flex items-center my-2 px-5">
                  <div className="flex-1 border-t border-slate-200" />
                  <span className="mx-2 text-xs font-semibold text-slate-600 bg-white border border-slate-200 rounded-full px-3 py-0.5">{fmtDay(m.createdAt)}</span>
                  <div className="flex-1 border-t border-slate-200" />
                </div>
              )}
              {m.id === firstUnread && (
                <div id="new-divider" className="flex items-center my-1 px-5">
                  <div className="flex-1 border-t border-rose-400" />
                  <span className="ml-2 text-[11px] font-bold text-rose-500">새 메시지</span>
                </div>
              )}
              <MessageItem m={m} compact={compact && m.id !== firstUnread} highlighted={highlight === m.id} onOpenThread={onOpenThread} onOpenFile={onOpenFile} />
            </Fragment>
          )
        })}
        <div className="h-3" />
      </div>
      <div className="h-5 px-5 text-xs text-slate-500">{typingNames.length > 0 && `${typingNames.join(', ')} 님이 입력 중…`}</div>
    </div>
  )
}
