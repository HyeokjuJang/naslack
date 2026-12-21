import { create } from 'zustand'
import { tr } from './i18n'
import { api } from './api'
import { rt } from './ws'
import { clearOfflineCache, disablePush, pushActiveHere } from './pwa'
import { isDemo, isEmbedded, isNativeApp } from './runtime'
import { native } from './native'
import type { Channel, CustomEmoji, SidebarSection, User, UserGroup } from './types'

interface State {
  me: User | null
  workspace: { name: string; timezone: string }
  users: Record<string, User>
  channels: Channel[]
  sections: SidebarSection[]
  groups: UserGroup[]
  /** 커스텀 이모지 이름 → 이미지 주소 */
  emoji: Record<string, string>
  online: Set<string>
  unreadNotifications: number
  /** 회사가 2단계 인증을 요구하는데 아직 안 켬 */
  needs2faSetup: boolean
  /** 관리자가 실험실에서 켠 기능 */
  labs: Record<string, boolean>
  ready: boolean
  init(): Promise<void>
  refreshChannels(): Promise<void>
  refreshSections(): Promise<void>
  refreshGroups(): Promise<void>
  refreshEmoji(): Promise<void>
  upsertChannel(c: Channel): void
  user(id: string | null | undefined): User | undefined
  setMe(u: User): void
  logout(): Promise<void>
}

export const useStore = create<State>((set, get) => ({
  me: null,
  workspace: { name: 'NASlack', timezone: 'Asia/Seoul' },
  users: {},
  channels: [],
  sections: [],
  groups: [],
  emoji: {},
  online: new Set(),
  unreadNotifications: 0,
  needs2faSetup: false,
  labs: {},
  ready: false,

  async init() {
    const me = await api.get<{ user: User; workspace: any; labs?: Record<string, boolean>; needs2faSetup?: boolean }>('/auth/me')
    const [users, channels, notifs, sections] = await Promise.all([
      api.get<User[]>('/users'),
      api.get<Channel[]>('/channels'),
      api.get<any[]>('/notifications'),
      api.get<SidebarSection[]>('/sidebar/sections').catch(() => [] as SidebarSection[]),
    ])
    set({
      me: me.user,
      workspace: me.workspace,
      users: Object.fromEntries(users.map((u) => [u.id, u])),
      channels,
      sections,
      online: new Set(users.filter((u) => u.online).map((u) => u.id)),
      unreadNotifications: notifs.filter((n) => !n.read_at).length,
      needs2faSetup: !!me.needs2faSetup,
      labs: me.labs ?? {},
      ready: true,
    })
    rt.connect()
    bindRealtime()
    // 그룹·이모지는 첫 화면에 꼭 필요하지 않아 뒤에서 불러온다
    void get().refreshGroups().catch(() => {})
    void get().refreshEmoji().catch(() => {})
  },

  async refreshGroups() {
    set({ groups: await api.get<UserGroup[]>('/groups') })
  },

  async refreshEmoji() {
    const list = await api.get<CustomEmoji[]>('/emoji')
    set({ emoji: Object.fromEntries(list.map((e) => [e.name, e.url])) })
  },

  async refreshChannels() {
    set({ channels: await api.get<Channel[]>('/channels') })
  },

  async refreshSections() {
    set({ sections: await api.get<SidebarSection[]>('/sidebar/sections') })
  },

  upsertChannel(c) {
    const list = get().channels
    const i = list.findIndex((x) => x.id === c.id)
    set({ channels: i >= 0 ? list.map((x) => (x.id === c.id ? c : x)) : [...list, c] })
  },

  user(id) {
    return id ? get().users[id] : undefined
  },

  setMe(u) {
    set({ me: u, users: { ...get().users, [u.id]: u } })
  },

  async logout() {
    // 휴대폰 앱이 끼워 넣은 화면: 로그아웃 · 데모 나가기는 앱이 맡는다 (세션 정리 · 첫 화면 이동)
    if (isEmbedded()) {
      rt.close()
      native.exit()
      return
    }
    // 공용 기기에서 로그아웃하면 이 기기로 내 알림이 가지 않게, 오프라인용으로 저장한 대화도 지운다
    // (앱 · 데모에는 웹 푸시와 서비스 워커가 없다)
    if (!isNativeApp() && !isDemo()) {
      await disablePush().catch(() => {})
      clearOfflineCache()
    }
    await api.post('/auth/logout')
    rt.close()
    location.href = '/login'
  },
}))

let bound = false
let refreshTimer: number | undefined
function scheduleRefresh() {
  clearTimeout(refreshTimer)
  refreshTimer = window.setTimeout(() => useStore.getState().refreshChannels(), 300)
}

function bindRealtime() {
  if (bound) return
  bound = true
  const s = useStore
  rt.on('presence', ({ userId, online }) => {
    const set = new Set(s.getState().online)
    online ? set.add(userId) : set.delete(userId)
    s.setState({ online: set })
  })
  rt.on('labs.changed', (labs: Record<string, boolean>) => s.setState({ labs }))
  rt.on('user.updated', (u: Partial<User> & { id: string }) => {
    const users = s.getState().users
    s.setState({ users: { ...users, [u.id]: { ...users[u.id], ...u } as User } })
    if (s.getState().me?.id === u.id) s.setState({ me: { ...s.getState().me!, ...u } })
  })
  rt.on('message.new', (m) => {
    const st = s.getState()
    const ch = st.channels.find((c) => c.id === m.channelId)
    if (!ch) return scheduleRefresh()
    if (m.parentId && !m.alsoChannel) return
    const mine = m.userId === st.me?.id
    const mention = m.text?.includes(`<@${st.me?.id}>`) || m.text?.includes('<!channel>')
    s.setState({
      channels: st.channels.map((c) =>
        c.id === m.channelId
          ? {
              ...c,
              lastMessageAt: m.createdAt,
              unread: mine ? c.unread : c.unread + 1,
              mentions: mine ? c.mentions : c.mentions + (mention || c.kind === 'dm' || c.kind === 'group' ? 1 : 0),
            }
          : c,
      ),
    })
  })
  rt.on('channel.joined', scheduleRefresh)
  rt.on('channel.left', scheduleRefresh)
  rt.on('channel.updated', scheduleRefresh)
  rt.on('channel.unread', scheduleRefresh)
  rt.on('sidebar.sections', (sections: SidebarSection[]) => s.setState({ sections }))
  rt.on('groups.changed', () => void s.getState().refreshGroups().catch(() => {}))
  rt.on('emoji.changed', () => void s.getState().refreshEmoji().catch(() => {}))
  rt.on('channel.read', ({ channelId }) => {
    s.setState({ channels: s.getState().channels.map((c) => (c.id === channelId ? { ...c, unread: 0, mentions: 0, lastReadAt: Date.now() } : c)) })
  })
  rt.on('notification', (n) => {
    s.setState({ unreadNotifications: s.getState().unreadNotifications + 1 })
    // 브라우저 알림 (탭이 백그라운드일 때). 이 기기가 푸시를 받고 있으면 푸시가 대신 뜨고, 방해 금지 중이면 띄우지 않는다
    if (isNativeApp()) {
      // 앱: 창을 보고 있지 않을 때 기기 알림으로 띄운다 (누르면 셸이 naslack:navigate 를 보낸다)
      if ((document.hidden || !document.hasFocus()) && !n.quiet) void native.notify({ title: n.title, body: n.body ?? '', path: n.link, tag: n.id })
    } else if (document.hidden && !n.quiet && !pushActiveHere && 'Notification' in window && Notification.permission === 'granted') {
      const notif = new Notification(n.title, { body: n.body ?? '', icon: '/favicon.svg', tag: n.id })
      notif.onclick = () => {
        window.focus()
        if (n.link) window.dispatchEvent(new CustomEvent('naslack:navigate', { detail: n.link }))
      }
    }
  })
  rt.on('_open', () => {
    rt.request<string[]>('presence.list').then((ids) => s.setState({ online: new Set(ids) }))
    scheduleRefresh()
  })
}

export function channelLabel(c: Channel, meId?: string) {
  if (c.kind === 'dm' || c.kind === 'group') {
    const st = useStore.getState()
    const others = c.memberIds.filter((id) => id !== meId)
    if (!others.length) return tr('{name} (나)', { name: st.users[meId!]?.name ?? tr('나') })
    return others.map((id) => st.users[id]?.name ?? tr('알 수 없음')).join(', ')
  }
  return c.name ?? ''
}
