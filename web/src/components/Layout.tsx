import { useEffect, useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { Files } from 'lucide-react'
import { Bell, BellRing, Target, ArrowLeftRight, CalendarDays, Clock, DoorOpen, HardDrive, KanbanSquare, LogOut, MessageSquare, MoreHorizontal, Search, Settings, User as UserIcon, Video } from 'lucide-react'
import { useStore } from '../lib/store'
import { api } from '../lib/api'
import { rt } from '../lib/ws'
import { cx, fromNow } from '../lib/format'
import { Avatar, Menu, MenuItem, Toaster } from './ui'
import { ProfileModal } from './ProfileModal'
import { KeyboardLayer } from './KeyboardLayer'
import { SecurityGate } from './TwoFactor'
import { InstallBanner, NotifyModal } from './NotifySettings'
import { useLab, type LabKey } from '../lib/labs'
import { setAppBadge, startAttentionReporting } from '../lib/pwa'
import { useIsPhone } from '../lib/useMedia'
import { isDemo, isEmbedded, isNativeApp } from '../lib/runtime'
import { native } from '../lib/native'
import type { Notification } from '../lib/types'

const ALL_NAV: { to: string; icon: typeof Target; label: string; lab?: LabKey }[] = [
  { to: '/c', icon: MessageSquare, label: '메시지' },
  { to: '/search', icon: Search, label: '검색' },
  { to: '/artifacts', icon: Files, label: '아티팩트' },
  { to: '/drive', icon: HardDrive, label: '드라이브' },
  { to: '/meetings', icon: Video, label: '회의' },
  { to: '/calendar', icon: CalendarDays, label: '캘린더' },
  { to: '/goals', icon: Target, label: '목표관리', lab: 'goals' },
  { to: '/projects', icon: KanbanSquare, label: '프로젝트' },
  { to: '/attendance', icon: Clock, label: '근태' },
]

export function Layout() {
  const me = useStore((s) => s.me)!
  const ws = useStore((s) => s.workspace)
  const channels = useStore((s) => s.channels)
  const unreadNotif = useStore((s) => s.unreadNotifications)
  const nav = useNavigate()
  const loc = useLocation()
  const [query, setQuery] = useState('')
  // 포커스를 CSS focus-within 대신 상태로 들고 있는다: 한글 조합 중에는 focus-within 이 다시 칠해지지 않아 어두운 배경이 남는다
  const [searchFocused, setSearchFocused] = useState(false)
  const [profile, setProfile] = useState(false)
  const [connected, setConnected] = useState(true)
  const [notifyOpen, setNotifyOpen] = useState(false)
  const [more, setMore] = useState(false)
  const goalsOn = useLab('goals')
  const NAV = ALL_NAV.filter((n) => n.lab !== 'goals' || goalsOn)
  const phone = useIsPhone()
  // 폰에서 대화를 열면 대화가 화면 전체를 쓴다 (위·아래 바 숨김, 대화 화면에 뒤로 가기 버튼)
  const inConversation = phone && /^\/c\/[^/]+/.test(loc.pathname)
  const unread = channels.reduce((n, c) => n + (c.muted ? 0 : c.mentions), 0)
  const isAdmin = me.role === 'owner' || me.role === 'admin'

  useEffect(() => {
    const a = rt.on('_open', () => setConnected(true))
    const b = rt.on('_close', () => setConnected(false))
    const h = (e: Event) => nav((e as CustomEvent).detail)
    window.addEventListener('naslack:navigate', h)
    // 알림 권한은 "알림 설정"에서 버튼을 눌렀을 때만 묻는다 (아이폰은 버튼을 눌러야만 물을 수 있다)
    startAttentionReporting()
    return () => {
      a()
      b()
      window.removeEventListener('naslack:navigate', h)
    }
  }, [nav])

  useEffect(() => {
    document.title = `${unread ? `(${unread}) ` : ''}${ws.name}`
  }, [unread, ws.name])

  // 앱 아이콘 배지 = 안 읽은 알림 수 (푸시로 온 배지와 같은 기준)
  useEffect(() => setAppBadge(unreadNotif), [unreadNotif])

  useEffect(() => {
    if (loc.pathname.startsWith('/search')) setQuery(new URLSearchParams(loc.search).get('q') ?? '')
  }, [loc])

  // 휴대폰 앱이 화면 하나로 끼워 넣은 경우: 앱이 위 · 아래 바와 연결 상태를 그리므로 내용만 그린다
  if (isEmbedded()) {
    return (
      <div className="h-full flex flex-col overflow-x-hidden bg-white pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
        <main className="flex-1 min-w-0 min-h-0 flex flex-col bg-white overflow-hidden">
          <Outlet />
        </main>
        <NotifyModal open={notifyOpen} onClose={() => setNotifyOpen(false)} />
        <ProfileModal open={profile} onClose={() => setProfile(false)} />
        <Toaster />
        <SecurityGate />
      </div>
    )
  }

  return (
    <div className="h-full flex flex-col">
      {/* 상단 바: 전역 검색. 폰에서 대화를 열면 숨긴다 */}
      <header className={cx('shrink-0 bg-rail flex items-center px-3 gap-3 pt-[env(safe-area-inset-top)]', inConversation ? 'hidden' : 'h-[calc(2.75rem+env(safe-area-inset-top))]')}>
        <div className="w-auto md:w-[52px] flex justify-center">
          <img src="/favicon.svg" className="w-6 h-6" alt="" />
        </div>
        {phone && <div className="flex-1 text-white font-semibold truncate">{ws.name}</div>}
        {phone && (
          <button onClick={() => nav('/search')} className="p-1 text-white/80" title="검색">
            <Search className="w-5 h-5" />
          </button>
        )}
        <div className={cx('flex-1 justify-center', phone ? 'hidden' : 'flex')}>
          <form
            className="w-full max-w-2xl"
            onSubmit={(e) => {
              e.preventDefault()
              if (query.trim()) nav(`/search?q=${encodeURIComponent(query.trim())}`)
            }}
          >
            <label className={cx('flex items-center gap-2 rounded-md px-3 h-7', searchFocused ? 'bg-white' : 'bg-white/10 hover:bg-white/15')}>
              <Search className={cx('w-3.5 h-3.5', searchFocused ? 'text-slate-500' : 'text-white/70')} />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onFocus={() => setSearchFocused(true)}
                onBlur={() => setSearchFocused(false)}
                placeholder={`${ws.name}에서 메시지·파일·회의·영상·이미지 검색`}
                className={cx('flex-1 bg-transparent text-sm outline-none', searchFocused ? 'text-slate-900 placeholder:text-slate-400' : 'text-white placeholder:text-white/60')}
              />
            </label>
          </form>
        </div>
        {!connected && <span className="text-xs text-amber-300">재연결 중…</span>}
        {isDemo() && (
          <span className="shrink-0 flex items-center gap-1.5 rounded-full bg-amber-300/15 text-amber-200 text-[11px] leading-none pl-2.5 pr-1 py-1 whitespace-nowrap">
            데모 모드<span className="hidden sm:inline"> · 저장되지 않습니다</span>
            <button onClick={() => void useStore.getState().logout()} className="rounded-full bg-white/15 hover:bg-white/25 text-white px-2 py-1">
              나가기
            </button>
          </span>
        )}
        <Notifications unread={unreadNotif} />
        <Menu
          trigger={(open) => (
            <button onClick={open} className="flex items-center">
              <Avatar user={me} size={26} presence />
            </button>
          )}
        >
          {(close) => (
            <>
              <div className="px-3 py-2 border-b border-slate-100">
                <div className="font-medium text-sm">{me.name}</div>
                <div className="text-xs text-slate-500">@{me.handle}</div>
              </div>
              <MenuItem
                icon={<UserIcon className="w-4 h-4" />}
                onClick={() => {
                  close()
                  setProfile(true)
                }}
              >
                프로필 / 상태
              </MenuItem>
              <MenuItem
                icon={<BellRing className="w-4 h-4" />}
                onClick={() => {
                  close()
                  setNotifyOpen(true)
                }}
              >
                알림 설정
              </MenuItem>
              {isNativeApp() && (
                <MenuItem
                  icon={<ArrowLeftRight className="w-4 h-4" />}
                  onClick={() => {
                    close()
                    void native.switchServer()
                  }}
                >
                  서버 바꾸기
                </MenuItem>
              )}
              {isDemo() && (
                <MenuItem icon={<DoorOpen className="w-4 h-4" />} onClick={() => void useStore.getState().logout()}>
                  데모 나가기
                </MenuItem>
              )}
              <MenuItem icon={<LogOut className="w-4 h-4" />} onClick={() => useStore.getState().logout()}>
                로그아웃
              </MenuItem>
            </>
          )}
        </Menu>
      </header>

      {!inConversation && <InstallBanner onOpenSettings={() => setNotifyOpen(true)} />}

      <div className={cx('flex-1 flex min-h-0', inConversation && 'pt-[env(safe-area-inset-top)] bg-white')}>
        {/* 좌측 레일 (컴퓨터) */}
        <nav className="hidden md:flex w-[68px] shrink-0 bg-rail flex-col items-center py-2 gap-1">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              className={({ isActive }) =>
                cx(
                  'relative w-14 py-1.5 rounded-lg flex flex-col items-center gap-0.5 text-[10.5px] transition-colors',
                  isActive || (n.to === '/c' && (loc.pathname === '/c' || loc.pathname.startsWith('/c/')))
                    ? 'bg-white/15 text-white'
                    : 'text-white/60 hover:text-white hover:bg-white/10',
                )
              }
            >
              <n.icon className="w-5 h-5" />
              {n.label}
              {n.to === '/c' && unread > 0 && (
                <span className="absolute top-0.5 right-1.5 min-w-4 h-4 px-1 rounded-full bg-rose-500 text-white text-[10px] font-bold flex items-center justify-center">
                  {unread > 99 ? '99+' : unread}
                </span>
              )}
            </NavLink>
          ))}
          <div className="flex-1" />
          {isAdmin && (
            <NavLink
              to="/admin"
              className={({ isActive }) =>
                cx('w-14 py-1.5 rounded-lg flex flex-col items-center gap-0.5 text-[10.5px]', isActive ? 'bg-white/15 text-white' : 'text-white/60 hover:text-white hover:bg-white/10')
              }
            >
              <Settings className="w-5 h-5" />
              관리
            </NavLink>
          )}
        </nav>

        <main className="flex-1 min-w-0 flex flex-col bg-white md:rounded-tl-lg overflow-hidden">
          <Outlet />
        </main>
      </div>

      {/* 아래 탭 바 (폰). 대화 화면에서는 숨긴다 */}
      {phone && !inConversation && (
        <nav className="shrink-0 bg-rail flex items-stretch pb-[env(safe-area-inset-bottom)]">
          {NAV.slice(0, 4).map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              className={({ isActive }) =>
                cx(
                  'relative flex-1 h-14 flex flex-col items-center justify-center gap-0.5 text-[11px]',
                  isActive || (n.to === '/c' && loc.pathname.startsWith('/c')) ? 'text-white' : 'text-white/55',
                )
              }
            >
              <n.icon className="w-5 h-5" />
              {n.label}
              {n.to === '/c' && unread > 0 && (
                <span className="absolute top-1.5 left-[calc(50%+4px)] min-w-4 h-4 px-1 rounded-full bg-rose-500 text-white text-[10px] font-bold flex items-center justify-center">
                  {unread > 99 ? '99+' : unread}
                </span>
              )}
            </NavLink>
          ))}
          <button onClick={() => setMore(true)} className={cx('flex-1 h-14 flex flex-col items-center justify-center gap-0.5 text-[11px]', more ? 'text-white' : 'text-white/55')}>
            <MoreHorizontal className="w-5 h-5" />
            더보기
          </button>
        </nav>
      )}
      {more && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-end" onClick={() => setMore(false)}>
          <div className="w-full bg-white rounded-t-2xl p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] grid grid-cols-4 gap-2" onClick={(e) => e.stopPropagation()}>
            {[
              ...NAV.slice(4).map((n) => ({ key: n.to, icon: <n.icon className="w-6 h-6" />, label: n.label, go: () => nav(n.to) })),
              ...(isAdmin ? [{ key: 'admin', icon: <Settings className="w-6 h-6" />, label: '관리', go: () => nav('/admin') }] : []),
              { key: 'notify', icon: <BellRing className="w-6 h-6" />, label: '알림 설정', go: () => setNotifyOpen(true) },
              { key: 'profile', icon: <UserIcon className="w-6 h-6" />, label: '프로필', go: () => setProfile(true) },
              ...(isNativeApp() ? [{ key: 'server', icon: <ArrowLeftRight className="w-6 h-6" />, label: '서버 바꾸기', go: () => void native.switchServer() }] : []),
              ...(isDemo() ? [{ key: 'demo', icon: <DoorOpen className="w-6 h-6" />, label: '데모 나가기', go: () => void useStore.getState().logout() }] : []),
              { key: 'logout', icon: <LogOut className="w-6 h-6" />, label: '로그아웃', go: () => void useStore.getState().logout() },
            ].map((x) => (
              <button
                key={x.key}
                className="flex flex-col items-center gap-1 py-3 rounded-xl hover:bg-slate-50 active:bg-slate-100 text-slate-700 text-xs"
                onClick={() => {
                  setMore(false)
                  x.go()
                }}
              >
                {x.icon}
                {x.label}
              </button>
            ))}
          </div>
        </div>
      )}
      <NotifyModal open={notifyOpen} onClose={() => setNotifyOpen(false)} />
      <ProfileModal open={profile} onClose={() => setProfile(false)} />
      <Toaster />
      <KeyboardLayer />
      <SecurityGate />
    </div>
  )
}

function Notifications({ unread }: { unread: number }) {
  const [items, setItems] = useState<Notification[]>([])
  const nav = useNavigate()
  return (
    <Menu
      trigger={(open) => (
        <button
          onClick={async () => {
            open()
            setItems(await api.get('/notifications'))
            await api.post('/notifications/read')
            useStore.setState({ unreadNotifications: 0 })
          }}
          className="relative p-1 text-white/80 hover:text-white"
          title="알림"
        >
          <Bell className="w-5 h-5" />
          {unread > 0 && <span className="absolute top-0 right-0 w-2.5 h-2.5 rounded-full bg-rose-500 border border-rail" />}
        </button>
      )}
    >
      {(close) => (
        <div className="w-80 max-h-[60vh] overflow-y-auto">
          <div className="px-3 py-2 text-xs font-semibold text-slate-500 border-b border-slate-100">알림</div>
          {items.length === 0 && <div className="p-6 text-center text-sm text-slate-400">알림이 없습니다</div>}
          {items.map((n) => (
            <button
              key={n.id}
              onClick={() => {
                close()
                if (n.link) nav(n.link)
              }}
              className={cx('w-full text-left px-3 py-2 hover:bg-slate-50 border-b border-slate-50', !n.read_at && 'bg-indigo-50/50')}
            >
              <div className="text-sm font-medium text-slate-800 truncate">{n.title}</div>
              {n.body && <div className="text-xs text-slate-500 line-clamp-2">{n.body}</div>}
              <div className="text-[11px] text-slate-400 mt-0.5">{fromNow(n.created_at)}</div>
            </button>
          ))}
        </div>
      )}
    </Menu>
  )
}
