import type { WebSocket } from 'ws'
import { q } from '../db'
import { now } from './util'

/**
 * WebSocket 허브.
 *  - 서버 → 클라이언트: { t:'ev', ev, data }
 *  - 클라이언트 → 서버 RPC: { t:'req', id, method, data }  →  { t:'res', id, ok, data | error }
 */
export interface Client {
  ws: WebSocket
  userId: string
  id: string
  subs: Set<string> // 보고 있는 채널 (멤버가 아니어도 공개 채널 실시간 수신)
  /** 계정 없는 외부 회의 참가자: 이 회의의 시그널링 RPC 만 쓸 수 있고 사내 이벤트는 받지 않는다 */
  visitor?: { meetingId: string }
  /** 화면에 보이는지 / 마지막으로 사람이 만진 시각 (폰 푸시를 보낼지 판단) */
  visible: boolean
  interactedAt: number
}

/** 외부 참가자가 부를 수 있는 RPC (회의 관리 RPC 는 제외) */
const VISITOR_RPC = new Set([
  'rtc.join',
  'rtc.createTransport',
  'rtc.connectTransport',
  'rtc.produce',
  'rtc.closeProducer',
  'rtc.setMuted',
  'rtc.consume',
  'rtc.resumeConsumer',
  'rtc.leave',
  'rtc.chat',
])

/** 채널 구독/입력중 표시 권한 (index.ts 에서 채널 권한 함수로 설정) */
let channelGuard: (userId: string, channelId: string) => boolean = () => false
export function setChannelGuard(fn: (userId: string, channelId: string) => boolean) {
  channelGuard = fn
}

type RpcHandler = (client: Client, data: any) => Promise<unknown> | unknown

const clients = new Map<string, Set<Client>>() // userId → clients
const rpc = new Map<string, RpcHandler>()
const disconnectHooks: ((c: Client) => void)[] = []

export function registerRpc(method: string, fn: RpcHandler) {
  rpc.set(method, fn)
}
export function onDisconnect(fn: (c: Client) => void) {
  disconnectHooks.push(fn)
}

export function isOnline(userId: string) {
  return (clients.get(userId)?.size ?? 0) > 0
}
export function onlineUserIds(): string[] {
  return [...clients.entries()].filter(([, s]) => s.size > 0).map(([u]) => u)
}

function send(c: Client, payload: unknown) {
  if (c.ws.readyState === 1) c.ws.send(JSON.stringify(payload))
}

export function sendToUser(userId: string, ev: string, data: unknown) {
  for (const c of clients.get(userId) ?? []) if (!c.visitor) send(c, { t: 'ev', ev, data })
}
export function sendToClient(c: Client, ev: string, data: unknown) {
  send(c, { t: 'ev', ev, data })
}
export function sendToUsers(userIds: Iterable<string>, ev: string, data: unknown) {
  for (const u of new Set(userIds)) sendToUser(u, ev, data)
}
export function broadcast(ev: string, data: unknown) {
  for (const set of clients.values()) for (const c of set) if (!c.visitor) send(c, { t: 'ev', ev, data })
}

/** 채널 멤버 + 해당 채널을 구독(보는 중)한 클라이언트에게 전송 */
export function sendToChannel(channelId: string, ev: string, data: unknown) {
  const members = q.all<{ user_id: string }>('SELECT user_id FROM channel_members WHERE channel_id=?', [channelId])
  const memberSet = new Set(members.map((m) => m.user_id))
  for (const [uid, set] of clients) {
    for (const c of set) {
      if (!c.visitor && (memberSet.has(uid) || c.subs.has(channelId))) send(c, { t: 'ev', ev, data })
    }
  }
}

export function attachClient(ws: WebSocket, userId: string, opts: { visitorMeetingId?: string } = {}) {
  const client: Client = { ws, userId, id: Math.random().toString(36).slice(2), subs: new Set(), visible: true, interactedAt: now() }
  if (opts.visitorMeetingId) client.visitor = { meetingId: opts.visitorMeetingId }
  const wasOnline = isOnline(userId)
  if (!clients.has(userId)) clients.set(userId, new Set())
  clients.get(userId)!.add(client)
  if (!client.visitor) {
    if (!wasOnline) broadcast('presence', { userId, online: true })
    q.run('UPDATE users SET last_seen_at=? WHERE id=?', [now(), userId])
  }

  ws.on('message', async (raw) => {
    let msg: any
    try {
      msg = JSON.parse(String(raw))
    } catch {
      return
    }
    if (msg.t === 'ping') return send(client, { t: 'pong' })
    if (msg.t !== 'req') return
    const fn = rpc.get(msg.method)
    if (!fn) return send(client, { t: 'res', id: msg.id, ok: false, error: `unknown method ${msg.method}` })
    if (client.visitor && (!VISITOR_RPC.has(msg.method) || msg.data?.meetingId !== client.visitor.meetingId))
      return send(client, { t: 'res', id: msg.id, ok: false, error: '권한이 없습니다' })
    try {
      const data = await fn(client, msg.data ?? {})
      send(client, { t: 'res', id: msg.id, ok: true, data })
    } catch (e: any) {
      send(client, { t: 'res', id: msg.id, ok: false, error: e?.message ?? String(e) })
    }
  })
  ws.on('close', () => {
    clients.get(userId)?.delete(client)
    for (const h of disconnectHooks) {
      try {
        h(client)
      } catch (e) {
        console.error('disconnect hook', e)
      }
    }
    if (!client.visitor && !isOnline(userId)) {
      q.run('UPDATE users SET last_seen_at=? WHERE id=?', [now(), userId])
      broadcast('presence', { userId, online: false })
    }
  })
  return client
}

// 기본 RPC
registerRpc('subscribe', (c, d: { channelId?: string }) => {
  c.subs.clear()
  // 볼 권한이 있는 채널만 실시간 구독 (비공개 채널 id 를 알아도 구독 불가)
  if (d.channelId && channelGuard(c.userId, d.channelId)) c.subs.add(d.channelId)
  return true
})
registerRpc('typing', (c, d: { channelId: string; parentId?: string }) => {
  if (!d.channelId || !channelGuard(c.userId, d.channelId)) return false
  sendToChannel(d.channelId, 'typing', { channelId: d.channelId, parentId: d.parentId ?? null, userId: c.userId })
  return true
})
registerRpc('presence.list', () => onlineUserIds())
/** 브라우저 탭이 보이는지 / 사람이 쓰고 있는지 (보이는 화면에서 쓰는 중이면 폰에 푸시를 보내지 않는다) */
registerRpc('client.state', (c, d: { visible?: boolean; interacted?: boolean }) => {
  if (typeof d.visible === 'boolean') c.visible = d.visible
  if (d.interacted || d.visible) c.interactedAt = now()
  return true
})

/** 지금 이 사람이 화면을 보고 있는지 (2분 안에 만진 보이는 탭) 와 보고 있는 채널 */
export function userAttention(userId: string): { active: boolean; viewing: Set<string> } {
  const viewing = new Set<string>()
  let active = false
  for (const c of clients.get(userId) ?? []) {
    if (c.visitor || !c.visible || now() - c.interactedAt > 2 * 60_000) continue
    active = true
    for (const ch of c.subs) viewing.add(ch)
  }
  return { active, viewing }
}
