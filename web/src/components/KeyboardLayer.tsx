import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router-dom'
import { Hash, Lock, Search, Users } from 'lucide-react'
import { api } from '../lib/api'
import { channelLabel, useStore } from '../lib/store'
import { visibleOrder } from '../lib/sidebar'
import { cx } from '../lib/format'
import type { Channel } from '../lib/types'
import { Avatar, Modal, toast } from './ui'

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
const MOD = isMac ? '⌘' : 'Ctrl'
const ALT = isMac ? '⌥' : 'Alt'

/** 전역 단축키 + ⌘K 빠른 이동 + 단축키 도움말. Layout 에 한 번 둔다 */
export function KeyboardLayer() {
  const nav = useNavigate()
  const loc = useLocation()
  const [switcher, setSwitcher] = useState(false)
  const [help, setHelp] = useState(false)
  const locRef = useRef(loc.pathname)
  locRef.current = loc.pathname

  useEffect(() => {
    const currentChannel = () => /^\/c\/([^/?]+)/.exec(locRef.current)?.[1]
    const go = (dir: 1 | -1, unreadOnly: boolean) => {
      const { channels, sections } = useStore.getState()
      const order = visibleOrder(channels, sections)
      if (!order.length) return
      const cur = order.findIndex((c) => c.id === currentChannel())
      for (let step = 1; step <= order.length; step++) {
        const c = order[(((cur < 0 ? (dir === 1 ? -1 : 0) : cur) + dir * step) % order.length + order.length) % order.length]
        if (!unreadOnly || (c.unread > 0 && !c.muted)) return nav(`/c/${c.id}`)
      }
      if (unreadOnly) toast.info('안 읽은 채널이 없습니다')
    }
    const h = (e: KeyboardEvent) => {
      if (e.isComposing) return
      const mod = isMac ? e.metaKey : e.ctrlKey
      const key = e.key.toLowerCase()
      if (mod && !e.shiftKey && !e.altKey && (key === 'k' || key === 't')) {
        e.preventDefault()
        setSwitcher((v) => !v)
      } else if (mod && (key === '/' || key === '?')) {
        e.preventDefault()
        setHelp((v) => !v)
      } else if (e.altKey && !mod && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault()
        go(e.key === 'ArrowDown' ? 1 : -1, e.shiftKey)
      } else if (mod && !e.shiftKey && (e.key === '[' || e.key === ']')) {
        e.preventDefault()
        nav(e.key === '[' ? -1 : 1)
      } else if (e.key === 'Escape' && e.shiftKey && !mod) {
        // 모든 채널 읽음 처리
        e.preventDefault()
        const unread = useStore.getState().channels.filter((c) => c.unread > 0)
        if (!unread.length) return
        Promise.all(unread.map((c) => api.post(`/channels/${c.id}/read`, {})))
          .then(() => toast.success(`${unread.length}개 대화를 모두 읽음으로 표시했습니다`))
          .catch((err) => toast.error(err.message))
      }
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [nav])

  return (
    <>
      {switcher && <QuickSwitcher onClose={() => setSwitcher(false)} />}
      <ShortcutHelp open={help} onClose={() => setHelp(false)} />
    </>
  )
}

type Item =
  | { type: 'channel'; key: string; label: string; channel: Channel; joined: boolean }
  | { type: 'user'; key: string; label: string; userId: string; handle: string }

function QuickSwitcher({ onClose }: { onClose: () => void }) {
  const nav = useNavigate()
  const me = useStore((s) => s.me!)
  const channels = useStore((s) => s.channels)
  const users = useStore((s) => s.users)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const [publicChannels, setPublicChannels] = useState<Channel[]>([])
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    api
      .get<Channel[]>('/channels/browse')
      .then(setPublicChannels)
      .catch(() => {})
  }, [])

  const items = useMemo<Item[]>(() => {
    const joined: Item[] = channels.filter((c) => !c.archived).map((c) => ({ type: 'channel', key: c.id, label: channelLabel(c, me.id), channel: c, joined: true }))
    const joinedIds = new Set(channels.map((c) => c.id))
    const others: Item[] = publicChannels
      .filter((c) => !c.archived && !joinedIds.has(c.id))
      .map((c) => ({ type: 'channel', key: c.id, label: c.name ?? '', channel: c, joined: false }))
    const dmWith = new Set(channels.filter((c) => c.kind === 'dm').flatMap((c) => c.memberIds.filter((id) => id !== me.id)))
    const people: Item[] = Object.values(users)
      .filter((u) => u.active && u.role !== 'bot' && u.role !== 'visitor' && !dmWith.has(u.id) && u.id !== me.id)
      .map((u) => ({ type: 'user', key: 'u:' + u.id, label: u.name, userId: u.id, handle: u.handle }))

    const needle = query.trim().toLowerCase().replace(/^[#@]/, '')
    if (!needle) {
      // 안 읽은 대화 먼저, 그다음 최근 대화
      return joined
        .slice()
        .sort((a, b) => {
          const ca = (a as any).channel as Channel
          const cb = (b as any).channel as Channel
          const ua = ca.unread > 0 && !ca.muted ? 1 : 0
          const ub = cb.unread > 0 && !cb.muted ? 1 : 0
          return ub - ua || (cb.lastMessageAt ?? 0) - (ca.lastMessageAt ?? 0)
        })
        .slice(0, 12)
    }
    const score = (it: Item) => {
      const hay = [it.label, it.type === 'user' ? it.handle : ''].map((x) => x.toLowerCase())
      if (hay.some((x) => x === needle)) return 0
      if (hay.some((x) => x.startsWith(needle))) return 1
      if (hay.some((x) => x.split(/[\s,·-]+/).some((w) => w.startsWith(needle)))) return 2
      if (hay.some((x) => x.includes(needle))) return 3
      return -1
    }
    return [...joined, ...people, ...others]
      .map((it, i) => ({ it, s: score(it), i }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => a.s - b.s || a.i - b.i)
      .slice(0, 20)
      .map((x) => x.it)
  }, [query, channels, publicChannels, users, me.id])

  useEffect(() => setIndex(0), [query])
  useEffect(() => {
    listRef.current?.querySelector(`[data-i="${index}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [index])

  const pick = async (it: Item | undefined) => {
    if (!it) return
    onClose()
    try {
      if (it.type === 'channel') nav(`/c/${it.channel.id}`)
      else {
        const c = await api.post<Channel>('/dms', { userIds: [it.userId] })
        await useStore.getState().refreshChannels()
        nav(`/c/${c.id}`)
      }
    } catch (e: any) {
      toast.error(e.message)
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-slate-900/40 p-4 pt-[12vh]" onMouseDown={onClose}>
      <div className="w-full max-w-xl bg-white rounded-xl shadow-2xl overflow-hidden" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 px-4 border-b border-slate-200">
          <Search className="w-4 h-4 text-slate-400" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'ArrowDown') (e.preventDefault(), setIndex((i) => Math.min(items.length - 1, i + 1)))
              else if (e.key === 'ArrowUp') (e.preventDefault(), setIndex((i) => Math.max(0, i - 1)))
              else if (e.key === 'Enter') (e.preventDefault(), void pick(items[index]))
              else if (e.key === 'Escape') (e.preventDefault(), onClose())
            }}
            placeholder="이동할 채널이나 사람"
            className="flex-1 h-12 outline-none text-[15px]"
          />
          <kbd className="text-[11px] text-slate-400 border border-slate-200 rounded px-1.5">esc</kbd>
        </div>
        <div ref={listRef} className="max-h-[50vh] overflow-y-auto py-1">
          {!query.trim() && <div className="px-4 pt-1 pb-1 text-[11px] font-semibold text-slate-400">최근 대화</div>}
          {items.length === 0 && <div className="p-6 text-center text-sm text-slate-400">찾는 채널이나 사람이 없습니다</div>}
          {items.map((it, i) => (
            <button
              key={it.key}
              data-i={i}
              onMouseMove={() => setIndex(i)}
              onClick={() => void pick(it)}
              className={cx('w-full flex items-center gap-2.5 px-4 py-1.5 text-left text-[14px]', i === index ? 'bg-indigo-500 text-white' : 'text-slate-700')}
            >
              <ItemIcon it={it} meId={me.id} />
              <span className={cx('truncate', it.type === 'channel' && it.channel.unread > 0 && !it.channel.muted && 'font-semibold')}>{it.label}</span>
              {it.type === 'user' && <span className={cx('text-xs', i === index ? 'text-white/70' : 'text-slate-400')}>@{it.handle}</span>}
              {it.type === 'channel' && !it.joined && <span className={cx('text-xs', i === index ? 'text-white/70' : 'text-slate-400')}>참여 안 함</span>}
              <span className="flex-1" />
              {it.type === 'channel' && it.channel.mentions > 0 && !it.channel.muted && (
                <span className="min-w-5 h-[18px] px-1.5 rounded-full bg-rose-500 text-white text-[11px] font-bold flex items-center justify-center">{it.channel.mentions}</span>
              )}
            </button>
          ))}
        </div>
        <div className="px-4 py-2 border-t border-slate-100 text-[11px] text-slate-400 flex gap-3">
          <span>↑↓ 선택</span>
          <span>↵ 이동</span>
          <span>
            {MOD}/ 단축키 모두 보기
          </span>
        </div>
      </div>
    </div>,
    document.body,
  )
}

function ItemIcon({ it, meId }: { it: Item; meId: string }) {
  if (it.type === 'user') return <Avatar userId={it.userId} size={20} presence />
  const c = it.channel
  if (c.kind === 'dm') return <Avatar userId={c.memberIds.find((id) => id !== meId) ?? meId} size={20} presence />
  if (c.kind === 'group') return <Users className="w-4 h-4 shrink-0" />
  if (c.kind === 'private') return <Lock className="w-4 h-4 shrink-0" />
  return <Hash className="w-4 h-4 shrink-0" />
}

const SHORTCUTS: [string, string][] = [
  [`${MOD} K`, '채널·사람으로 빠르게 이동'],
  [`${ALT} ↑ / ↓`, '이전 / 다음 채널'],
  [`${ALT} Shift ↑ / ↓`, '이전 / 다음 안 읽은 채널'],
  ['Shift Esc', '모든 채널 읽음으로 표시'],
  [`${MOD} [ / ]`, '뒤로 / 앞으로'],
  [`${MOD} /`, '이 도움말'],
  ['Enter', '메시지 보내기'],
  ['Shift Enter', '줄바꿈'],
  ['@', '사람·그룹 멘션'],
  ['/', '명령 (/remind, /poll, /summary, /workflow …)'],
  [`${MOD} B / I`, '굵게 / 기울임'],
]

function ShortcutHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Modal open={open} onClose={onClose} title="키보드 단축키" width="max-w-md">
      <div className="divide-y divide-slate-100">
        {SHORTCUTS.map(([k, d]) => (
          <div key={k} className="flex items-center justify-between py-2 text-sm">
            <span className="text-slate-700">{d}</span>
            <kbd className="text-xs font-mono bg-slate-100 border border-slate-200 rounded px-2 py-0.5 text-slate-700">{k}</kbd>
          </div>
        ))}
      </div>
    </Modal>
  )
}
