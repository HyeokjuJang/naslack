/**
 * 앱 뼈대가 쓰는 것: 사람 · 내 프로필 · 알림함 · 사이드바 섹션 · 사용자 그룹 · 커스텀 이모지 · 알림 설정 · API 키
 * (server/src/routes/auth.ts, channels.ts, messaging.ts, groups.ts, push.ts, apiKeys.ts 의 응답 모양)
 */
import type { SidebarSection, User, UserGroup } from '../../lib/types'
import { db, need, userDTO } from '../db'
import { publish } from '../rt'
import { route } from '../router'
import { badRequest, demoUnavailable, forbidden, newId, notFound, now } from '../util'

const isAdmin = (u: User) => u.role === 'owner' || u.role === 'admin'

const sections = (): SidebarSection[] => [...db.sections].sort((a, b) => a.position - b.position)

/** 입력창의 :이름 자동 완성에 쓰는 표준 이모지 (서버는 전체 목록을 준다. 데모는 자주 쓰는 것만) */
const STANDARD_EMOJI: Record<string, string> = {
  smile: '😄', grin: '😁', joy: '😂', wink: '😉', blush: '😊', heart_eyes: '😍', thinking: '🤔', sob: '😭', sweat_smile: '😅', sunglasses: '😎',
  thumbsup: '👍', '+1': '👍', thumbsdown: '👎', clap: '👏', pray: '🙏', wave: '👋', ok_hand: '👌', muscle: '💪', raised_hands: '🙌', eyes: '👀',
  heart: '❤️', fire: '🔥', tada: '🎉', rocket: '🚀', star: '⭐', sparkles: '✨', white_check_mark: '✅', x: '❌', warning: '⚠️', bulb: '💡',
  coffee: '☕', pizza: '🍕', sushi: '🍣', rice: '🍚', calendar: '📅', memo: '📝', pushpin: '📌', bell: '🔔', chart: '📊', hourglass: '⏳',
}

function fileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result))
    r.onerror = () => reject(badRequest('이미지를 읽지 못했습니다'))
    r.readAsDataURL(file)
  })
}

export function registerShell() {
  // ───────── 사람 ─────────
  route('GET', '/users', () => [...db.users].sort((a, b) => a.name.localeCompare(b.name)).map(userDTO))

  route('PATCH', '/users/me', (c) => {
    const b = c.body as Partial<User>
    if (b.name !== undefined && !String(b.name).trim()) throw badRequest('이름을 적어 주세요')
    const u = c.me
    for (const k of ['name', 'title', 'department', 'phone', 'statusEmoji', 'statusText', 'statusExpiresAt', 'timezone', 'avatarFileId'] as const) {
      if (b[k] !== undefined) (u as any)[k] = b[k]
    }
    const dto = userDTO(u)
    publish('user.updated', dto)
    return dto
  })

  // ───────── 알림함 ─────────
  route('GET', '/notifications', () => [...db.notifications].sort((a, b) => b.created_at - a.created_at).slice(0, 100))
  route('POST', '/notifications/read', (c) => {
    const ids: string[] | undefined = c.body?.ids
    for (const n of db.notifications) {
      if (ids?.length ? ids.includes(n.id) : !n.read_at) n.read_at = n.read_at ?? now()
    }
    return { ok: true }
  })

  // ───────── 사이드바 섹션 ─────────
  route('GET', '/sidebar/sections', () => sections())
  route('POST', '/sidebar/sections', (c) => {
    const name = String(c.body.name ?? '').trim()
    if (!name || name.length > 40) throw badRequest('섹션 이름은 1~40자입니다')
    const s: SidebarSection = { id: newId('sec_'), name, position: Math.max(-1, ...db.sections.map((x) => x.position)) + 1 }
    db.sections.push(s)
    publish('sidebar.sections', sections())
    return s
  })
  route('PATCH', '/sidebar/sections/:id', (c) => {
    const s = need(db.sections.find((x) => x.id === c.params.id))
    const name = c.body.name === undefined ? undefined : String(c.body.name).trim()
    if (name) s.name = name.slice(0, 40)
    if (c.body.move === 'up' || c.body.move === 'down') {
      const list = sections()
      const i = list.findIndex((x) => x.id === s.id)
      const j = c.body.move === 'up' ? i - 1 : i + 1
      if (j >= 0 && j < list.length) {
        ;[list[i], list[j]] = [list[j], list[i]]
        list.forEach((x, k) => (x.position = k))
      }
    }
    publish('sidebar.sections', sections())
    return { ok: true }
  })
  route('DELETE', '/sidebar/sections/:id', (c) => {
    db.sections = db.sections.filter((x) => x.id !== c.params.id)
    for (const ch of db.channels) {
      const mem = ch.members[c.me.id]
      if (mem?.sectionId === c.params.id) mem.sectionId = null
    }
    publish('sidebar.sections', sections())
    publish('channel.joined', {}) // 채널 목록 새로고침
    return { ok: true }
  })

  // ───────── 사용자 그룹 ─────────
  const RESERVED = new Set(['channel', 'here', 'everyone', '전체'])
  const parseHandle = (raw: unknown) => {
    const h = String(raw ?? '').trim().replace(/^@/, '').toLowerCase()
    if (!/^[a-z0-9가-힣][a-z0-9가-힣._-]{0,30}$/.test(h)) throw badRequest('그룹 아이디는 한글·영문 소문자·숫자·._- 1~31자입니다')
    return h
  }
  const checkHandle = (handle: string, exceptId?: string) => {
    if (RESERVED.has(handle)) throw badRequest('쓸 수 없는 이름입니다')
    if (db.users.some((u) => u.handle === handle)) throw badRequest('사람 아이디와 겹칩니다')
    const ex = db.groups.find((g) => g.handle === handle)
    if (ex && ex.id !== exceptId) throw badRequest('이미 있는 그룹 아이디입니다')
  }
  const getGroup = (id: string) => need(db.groups.find((g) => g.id === id), '그룹을 찾을 수 없습니다')
  const validMembers = (ids: unknown) => [...new Set((Array.isArray(ids) ? ids : []).filter((id) => db.users.some((u) => u.id === id)))] as string[]
  const canEdit = (g: UserGroup, u: User) => g.createdBy === u.id || isAdmin(u)

  route('GET', '/groups', () => [...db.groups].sort((a, b) => a.handle.localeCompare(b.handle)))
  route('POST', '/groups', (c) => {
    const handle = parseHandle(c.body.handle)
    const name = String(c.body.name ?? '').trim()
    if (!name || name.length > 60) throw badRequest('그룹 이름은 1~60자입니다')
    checkHandle(handle)
    const g: UserGroup = { id: newId('g_'), handle, name, description: c.body.description ?? null, createdBy: c.me.id, createdAt: now(), memberIds: validMembers(c.body.memberIds) }
    db.groups.push(g)
    publish('groups.changed', {})
    return g
  })
  route('PATCH', '/groups/:id', (c) => {
    const g = getGroup(c.params.id)
    if (!canEdit(g, c.me)) throw forbidden('그룹을 만든 사람이나 관리자만 고칠 수 있습니다')
    if (c.body.handle !== undefined) {
      const handle = parseHandle(c.body.handle)
      if (handle !== g.handle) checkHandle(handle, g.id)
      g.handle = handle
    }
    if (c.body.name !== undefined) {
      const name = String(c.body.name).trim()
      if (!name || name.length > 60) throw badRequest('그룹 이름은 1~60자입니다')
      g.name = name
    }
    if (c.body.description !== undefined) g.description = c.body.description
    if (c.body.memberIds) g.memberIds = validMembers(c.body.memberIds)
    publish('groups.changed', {})
    return g
  })
  route('POST', '/groups/:id/join', (c) => {
    const g = getGroup(c.params.id)
    if (!g.memberIds.includes(c.me.id)) g.memberIds.push(c.me.id)
    publish('groups.changed', {})
    return g
  })
  route('POST', '/groups/:id/leave', (c) => {
    const g = getGroup(c.params.id)
    g.memberIds = g.memberIds.filter((id) => id !== c.me.id)
    publish('groups.changed', {})
    return g
  })
  route('DELETE', '/groups/:id', (c) => {
    const g = getGroup(c.params.id)
    if (!canEdit(g, c.me)) throw forbidden()
    db.groups = db.groups.filter((x) => x.id !== g.id)
    publish('groups.changed', {})
    return { ok: true }
  })

  // ───────── 이모지 ─────────
  route('GET', '/emoji/standard', () => STANDARD_EMOJI)
  route('GET', '/emoji', () => [...db.emoji].sort((a, b) => a.name.localeCompare(b.name)))
  route('POST', '/emoji', async (c) => {
    const fd = c.body as FormData
    const file = fd instanceof FormData ? fd.get('file') : null
    if (!(file instanceof Blob)) throw badRequest('이미지가 필요합니다')
    const name = String(fd.get('name') ?? '')
      .trim()
      .replace(/^:|:$/g, '')
      .toLowerCase()
    if (!/^[a-z0-9가-힣_+-]{1,32}$/.test(name)) throw badRequest('이름은 한글·영문 소문자·숫자·_+- 1~32자입니다')
    if (!['image/png', 'image/gif', 'image/jpeg', 'image/webp'].includes(file.type)) throw badRequest('PNG, GIF, JPG, WEBP 이미지만 올릴 수 있습니다')
    if (db.emoji.some((e) => e.name === name)) throw badRequest('이미 있는 이름입니다')
    // 데모는 다시 불러와도 남도록 그림을 data: 주소로 들고 있어서 서버(1MB)보다 작게 받는다
    if (file.size > 256 * 1024) throw badRequest('데모에서는 256KB 이하 이미지만 올릴 수 있습니다')
    db.emoji.push({ name, url: await fileAsDataUrl(file), createdBy: c.me.id, createdAt: now() })
    publish('emoji.changed', {})
    return { name }
  })
  route('DELETE', '/emoji/:name', (c) => {
    const e = db.emoji.find((x) => x.name === c.params.name)
    if (!e) throw notFound()
    if (e.createdBy !== c.me.id && !isAdmin(c.me)) throw forbidden('올린 사람이나 관리자만 지울 수 있습니다')
    db.emoji = db.emoji.filter((x) => x !== e)
    publish('emoji.changed', {})
    return { ok: true }
  })

  // ───────── 알림 설정: 받는 종류 · 방해 금지는 바꿀 수 있고, 기기 푸시는 없다 ─────────
  route('GET', '/push/config', () => ({ enabled: false, publicKey: '', prefs: db.push.prefs, devices: db.push.devices, appDevices: [], appPush: { available: false, reason: 'no_license' } }))
  route('PUT', '/push/prefs', (c) => {
    const b = c.body
    const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/
    if (!b?.categories || !b.quiet || !hhmm.test(b.quiet.start) || !hhmm.test(b.quiet.end)) throw badRequest('알림 설정이 올바르지 않습니다')
    let snoozeUntil: number | null = typeof b.snoozeUntil === 'number' ? b.snoozeUntil : null
    if (snoozeUntil && snoozeUntil < now()) snoozeUntil = null
    if (snoozeUntil && snoozeUntil > now() + 7 * 86400_000) throw badRequest('일시 중지는 7일까지 할 수 있습니다')
    db.push.prefs = {
      categories: { messages: !!b.categories.messages, meetings: !!b.categories.meetings, work: !!b.categories.work, system: !!b.categories.system },
      preview: !!b.preview,
      skipWhenActive: !!b.skipWhenActive,
      quiet: { enabled: !!b.quiet.enabled, start: b.quiet.start, end: b.quiet.end, weekends: !!b.quiet.weekends },
      snoozeUntil,
    }
    return db.push.prefs
  })
  route('POST', '/push/test', () => ({ results: [] }))
  route('POST', '/push/subscribe', () => {
    throw demoUnavailable()
  })
  route('POST', '/push/unsubscribe', () => ({ ok: true }))
  route('POST', '/push/app-devices', () => {
    throw demoUnavailable()
  })
  route('DELETE', '/push/app-devices/:id', () => ({ ok: true }))
  route('DELETE', '/push/devices/:id', (c) => {
    db.push.devices = db.push.devices.filter((d) => d.id !== c.params.id)
    return { ok: true }
  })

  // ───────── API 키: 꺼진 상태만 보여 준다 ─────────
  route('GET', '/keys', () => ({ enabled: false, allowed: false, endpoint: null, region: 'us-east-1', buckets: [], keys: db.apiKeys }))
  route('POST', '/keys', () => {
    throw demoUnavailable()
  })
  route('DELETE', '/keys/:id', () => {
    throw demoUnavailable()
  })

  // ───────── 관리자 전용 (server lib/auth.ts requireAdmin 과 같은 답). 데모 계정은 구성원이라 화면에 나오지 않지만 불리면 서버처럼 거절한다 ─────────
  const adminOnly = () => {
    throw forbidden('관리자만 사용할 수 있습니다')
  }
  route('GET', '/admin/api-keys', adminOnly)
  route('DELETE', '/admin/api-keys/:id', adminOnly)
  route('PUT', '/admin/network/mode', adminOnly)
}
