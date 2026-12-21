/**
 * 서버 없는 실시간 구현. lib/ws.ts 의 rt 에 useImpl 로 끼운다.
 * - 요청 처리기는 publish('message.new', dto) 처럼 서버가 보냈을 이벤트를 그대로 내보낸다.
 * - rt.request('…') 로 오는 RPC 는 rpc('이름', fn) 으로 등록한다 (등록이 없으면 rtc.* 는 {}, 나머지는 true).
 */
import type { RealtimeLike } from '../lib/ws'
import { db } from './db'
import { clone } from './util'

type Listener = (data: any) => void
type RpcHandler = (data: any) => unknown | Promise<unknown>

const listeners = new Map<string, Set<Listener>>()
const rpcs = new Map<string, RpcHandler>()

function emit(ev: string, data: any) {
  for (const fn of [...(listeners.get(ev) ?? [])]) {
    try {
      fn(data)
    } catch (e) {
      console.error(e)
    }
  }
  for (const fn of [...(listeners.get('*') ?? [])]) fn({ ev, data })
}

/**
 * 화면에 이벤트를 보낸다. 서버의 sendToChannel / sendToUser / broadcast 자리에 쓴다 (데모에는 듣는 사람이 나 하나다).
 * 실제 소켓처럼 응답이 나간 뒤에 도착하도록 다음 틱에 전달하고, 자료는 복사해서 넘긴다.
 */
export function publish(ev: string, data: unknown = {}) {
  const copy = clone(data)
  setTimeout(() => emit(ev, copy), 0)
}

/** 내보낸 이벤트를 데모 안에서 듣는다 (봇이 내가 올린 글에 반응할 때 등). 돌려주는 함수를 부르면 그만 듣는다 */
export function onEvent(ev: string, fn: Listener): () => void {
  if (!listeners.has(ev)) listeners.set(ev, new Set())
  listeners.get(ev)!.add(fn)
  return () => {
    listeners.get(ev)?.delete(fn)
  }
}

/** rt.request(method) 처리기 등록. 같은 이름이면 나중 것이 이긴다 */
export function rpc(method: string, fn: RpcHandler) {
  rpcs.set(method, fn)
}

/** 등록된 RPC 이름 (점검용) */
export const listRpcs = () => [...rpcs.keys()]

/** 지금 보고 있는 채널 (subscribe 로 받은 값). 봇이 "보고 있는 대화" 를 알 때 쓴다 */
export let viewingChannelId: string | null = null

export class MockRealtime implements RealtimeLike {
  connected = true

  connect() {
    this.connected = true
    // 연결이 바로 된 것으로 알린다 ("재연결 중…" 이 보이지 않게)
    setTimeout(() => emit('_open', null), 0)
  }

  close() {
    this.connected = false
  }

  on(ev: string, fn: Listener): () => void {
    return onEvent(ev, fn)
  }

  async request<T = any>(method: string, data?: unknown): Promise<T> {
    await new Promise((r) => setTimeout(r, 15))
    const fn = rpcs.get(method)
    if (fn) return clone(await fn(data ?? {})) as T
    if (!method.startsWith('rtc.')) console.info('[demo] 처리기가 없는 실시간 요청:', method)
    return (method.startsWith('rtc.') ? {} : true) as T
  }
}

// ───────── 기본 RPC (server/src/lib/realtime.ts 와 같은 이름 · 응답) ─────────
rpc('presence.list', () => db.online)
rpc('subscribe', (d: { channelId?: string }) => {
  viewingChannelId = d?.channelId ?? null
  return true
})
// 내가 입력 중인 것은 받을 사람이 없다 (서버도 본인에게는 화면에서 걸러진다)
rpc('typing', () => true)
rpc('client.state', () => true)
