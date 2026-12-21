/** 실시간 WebSocket 클라이언트: 서버 이벤트 구독 + RPC(request/response) */
type Listener = (data: any) => void

/** rt 가 따르는 모양. 앱의 데모 모드가 서버 없는 구현을 useImpl 로 끼운다. */
export interface RealtimeLike {
  connected: boolean
  connect(opts?: { visitor?: boolean }): void
  close(): void
  on(ev: string, fn: Listener): () => void
  request<T = any>(method: string, data?: unknown, timeoutMs?: number): Promise<T>
}

class RealtimeClient {
  private ws: WebSocket | null = null
  private listeners = new Map<string, Set<Listener>>()
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: number }>()
  private seq = 0
  private retry = 0
  private queue: string[] = []
  private closedByUser = false
  private pingTimer: number | undefined
  private _connected = false
  private impl: RealtimeLike | null = null

  private visitor = false

  get connected() {
    return this.impl ? this.impl.connected : this._connected
  }

  /** 실제 WebSocket 대신 쓸 구현으로 바꾼다. connect() 전에 부른다. */
  useImpl(i: RealtimeLike) {
    this.impl = i
  }

  /** visitor: 계정 없는 외부 회의 참가자로 접속 (회의 하나의 시그널링만 가능) */
  connect(opts: { visitor?: boolean } = {}) {
    if (this.impl) return this.impl.connect(opts)
    this.closedByUser = false
    if (opts.visitor !== undefined) this.visitor = opts.visitor
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws${this.visitor ? '?as=visitor' : ''}`
    const ws = new WebSocket(url)
    this.ws = ws
    ws.onopen = () => {
      this._connected = true
      this.retry = 0
      for (const m of this.queue.splice(0)) ws.send(m)
      this.emit('_open', null)
      clearInterval(this.pingTimer)
      this.pingTimer = window.setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'ping' })), 25_000)
    }
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data)
      if (msg.t === 'ev') this.emit(msg.ev, msg.data)
      else if (msg.t === 'res') {
        const p = this.pending.get(msg.id)
        if (!p) return
        clearTimeout(p.timer)
        this.pending.delete(msg.id)
        msg.ok ? p.resolve(msg.data) : p.reject(new Error(msg.error))
      }
    }
    ws.onclose = (e) => {
      this._connected = false
      clearInterval(this.pingTimer)
      this.emit('_close', null)
      if (this.closedByUser || e.code === 4401) return
      const delay = Math.min(15_000, 500 * 2 ** this.retry++)
      setTimeout(() => this.connect(), delay)
    }
  }

  close() {
    if (this.impl) return this.impl.close()
    this.closedByUser = true
    this.ws?.close()
  }

  on(ev: string, fn: Listener): () => void {
    if (this.impl) return this.impl.on(ev, fn)
    if (!this.listeners.has(ev)) this.listeners.set(ev, new Set())
    this.listeners.get(ev)!.add(fn)
    return () => {
      this.listeners.get(ev)?.delete(fn)
    }
  }

  private emit(ev: string, data: any) {
    for (const fn of this.listeners.get(ev) ?? []) {
      try {
        fn(data)
      } catch (e) {
        console.error(e)
      }
    }
    for (const fn of this.listeners.get('*') ?? []) fn({ ev, data })
  }

  request<T = any>(method: string, data?: unknown, timeoutMs = 15_000): Promise<T> {
    if (this.impl) return this.impl.request<T>(method, data, timeoutMs)
    const id = ++this.seq
    const raw = JSON.stringify({ t: 'req', id, method, data })
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} 시간 초과`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      if (this.ws?.readyState === 1) this.ws.send(raw)
      else this.queue.push(raw)
    })
  }
}

export const rt = new RealtimeClient()
