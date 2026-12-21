/**
 * 앱 셸 전용 상태 · 명령 (서버 목록, 연결 확인, 데모 켜기/끄기).
 * 앱 안에서는 Rust 명령을 부르고, 일반 브라우저(개발용 http://localhost:5174)에서는
 * localStorage 와 fetch 로 흉내 내어 모든 화면을 Rust 없이 확인할 수 있게 한다.
 */
import { hasTauri, invoke } from '../lib/native'

export interface SavedServer {
  origin: string
  workspaceName: string
  lastUsedAt: number
}

export interface ShellState {
  mode: 'none' | 'demo'
  /** 데모에서 로그인까지 끝난 상태인지 (심사용 계정은 로그인 화면부터 시작한다) */
  demoLoggedIn: boolean
  servers: SavedServer[]
  current: string | null
}

export type ProbeErrorCode = 'dns' | 'timeout' | 'refused' | 'not_naslack' | 'tls_untrusted' | 'cleartext_blocked'
export type ProbeWarning = 'insecure_http'

export interface ProbeOk {
  ok: true
  origin: string
  workspaceName: string
  /** 0.3.0 보다 오래된 서버는 버전을 알려 주지 않는다 */
  version: string | null
  needsSetup: boolean
  warnings: ProbeWarning[]
}
export interface ProbeFail {
  ok: false
  error: ProbeErrorCode
  /** 시도한 주소 (알 수 있을 때) */
  origin?: string
}
export type ProbeResult = ProbeOk | ProbeFail

export interface ConnectOptions {
  workspaceName?: string
  /** 연결한 뒤 열 경로 (초대 링크 등). `/` 로 시작해야 한다. */
  path?: string
  /** false 면 서버 목록에 남기지 않는다 (게스트 참여 링크) */
  remember?: boolean
}

const ERROR_CODES: readonly string[] = ['dns', 'timeout', 'refused', 'not_naslack', 'tls_untrusted', 'cleartext_blocked']
const EMPTY: ShellState = { mode: 'none', demoLoggedIn: false, servers: [], current: null }

/** 어떤 모양으로 오든 화면이 믿고 쓸 수 있는 상태로 다듬는다 */
function cleanState(raw: any): ShellState {
  const servers: SavedServer[] = Array.isArray(raw?.servers)
    ? raw.servers
        .filter((s: any) => s && typeof s.origin === 'string')
        .map((s: any) => ({ origin: s.origin, workspaceName: typeof s.workspaceName === 'string' ? s.workspaceName : '', lastUsedAt: Number(s.lastUsedAt) || 0 }))
    : []
  servers.sort((a, b) => b.lastUsedAt - a.lastUsedAt)
  return {
    mode: raw?.mode === 'demo' ? 'demo' : 'none',
    demoLoggedIn: !!raw?.demoLoggedIn,
    servers,
    current: typeof raw?.current === 'string' ? raw.current : null,
  }
}

function cleanProbe(raw: any, origin?: string): ProbeResult {
  if (raw && raw.ok === true && typeof raw.origin === 'string') {
    return {
      ok: true,
      origin: raw.origin,
      workspaceName: typeof raw.workspaceName === 'string' ? raw.workspaceName : '',
      version: typeof raw.version === 'string' ? raw.version : null,
      needsSetup: !!raw.needsSetup,
      warnings: Array.isArray(raw.warnings) ? raw.warnings.filter((w: unknown) => w === 'insecure_http') : [],
    }
  }
  // Rust 가 값으로 돌려주든 reject 하든 같은 모양으로 받는다
  const code = typeof raw === 'string' ? raw : (raw?.error ?? raw?.code ?? raw?.kind)
  return { ok: false, error: ERROR_CODES.includes(code) ? code : 'refused', origin: typeof raw?.origin === 'string' ? raw.origin : origin }
}

/* ───────── 주소 다듬기 (probe.rs 의 normalize 와 같은 규칙) ───────── */

export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true
  if (h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])]
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
  }
  // 점이 없는 이름 (사내 호스트 이름)
  return !h.includes('.') && !h.includes(':')
}

/** 입력한 주소로 시도할 origin 목록. 주소로 읽을 수 없으면 빈 배열. */
export function candidates(input: string): string[] {
  const text = input.trim()
  if (!text || /\s/.test(text)) return []
  const scheme = text.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1].toLowerCase()
  if (scheme && scheme !== 'http' && scheme !== 'https') return []
  let u: URL
  try {
    u = new URL(scheme ? text : `https://${text}`)
  } catch {
    return []
  }
  if (!u.hostname || u.username || u.password) return []
  if (scheme) return [u.origin]
  if (!isPrivateHost(u.hostname)) return [u.origin]
  // 사내 주소를 주소만 적은 경우: 기본 포트(HTTPS 8443, HTTP 8787)를 차례로 시도
  const host = u.hostname
  // URL 은 scheme 의 기본 포트(:443)를 지우므로, 적어 준 포트는 입력한 글자에서도 읽는다 (IPv6 는 `]` 로 끝나 걸리지 않는다)
  const port = u.port || text.split(/[/?#]/)[0].match(/:(\d{1,5})$/)?.[1]
  if (!port) return [`https://${host}:8443`, `http://${host}:8787`]
  try {
    return [new URL(`https://${host}:${port}`).origin, new URL(`http://${host}:${port}`).origin]
  } catch {
    return []
  }
}

/** 화면에 보일 짧은 주소 (https:// 는 숨긴다) */
export const displayHost = (origin: string): string => {
  try {
    const u = new URL(origin)
    return u.protocol === 'http:' ? origin : u.host
  } catch {
    return origin
  }
}

/* ───────── 브라우저 대체 구현 ───────── */

const KEY = 'naslack.shell.state'
/** 데모 데이터 저장 위치 (web/src/demo/db.ts 와 같은 키) */
const DEMO_DB_KEY = 'naslack.demo.db'
/** 데모에서 올린 파일 내용 (web/src/demo/blobs.ts 와 같은 이름) */
const DEMO_FILES_DB = 'naslack.demo.files'

/**
 * 데모 동안 제품 화면이 기기에 남긴 것을 지운다: 보내지 않은 글(draft:…), 보기 설정, 올린 파일 내용.
 * 내장 화면의 origin 에는 첫 화면과 데모만 살기 때문에 셸 상태(KEY)만 남기고 모두 지워도 된다.
 */
export function clearDemoTraces() {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i)
      if (k && k !== KEY) localStorage.removeItem(k)
    }
  } catch {
    // 무시
  }
  try {
    sessionStorage.removeItem(DEMO_DB_KEY)
  } catch {
    // 무시
  }
  try {
    indexedDB.deleteDatabase(DEMO_FILES_DB)
  } catch {
    // 무시
  }
}

function readLocal(): ShellState {
  try {
    return cleanState(JSON.parse(localStorage.getItem(KEY) ?? 'null'))
  } catch {
    return { ...EMPTY }
  }
}
function writeLocal(s: ShellState) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s))
  } catch {
    // 저장이 막힌 브라우저에서는 이번 화면 동안만 유지된다
  }
}

/** 개발용: `?probe=tls_untrusted` 처럼 붙이면 실제로 접속하지 않고 그 결과를 돌려준다 (ok, insecure_http 도 가능) */
function forcedProbe(): string | null {
  if (!import.meta.env.DEV) return null
  return new URLSearchParams(location.search).get('probe')
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function fetchJson(url: string): Promise<{ status: number; json: any }> {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 6000)
  try {
    // 서버는 /api/app-info 를 다른 출처에서 읽게 열어 두지 않는다 (앱은 Rust 로 확인한다).
    // 브라우저로 띄운 개발 서버에서는 Vite 가 대신 받아 온다 (vite.app.config.ts 의 /__probe).
    const target = import.meta.env.DEV ? `/__probe?url=${encodeURIComponent(url)}` : url
    const res = await fetch(target, { signal: ctl.signal, credentials: 'omit', cache: 'no-store' })
    if (import.meta.env.DEV && res.status === 502) throw new TypeError('probe failed')
    let json: any = null
    try {
      json = await res.json()
    } catch {
      // JSON 이 아니면 NASlack 이 아니다
    }
    return { status: res.status, json }
  } finally {
    clearTimeout(timer)
  }
}

async function probeOne(origin: string): Promise<ProbeResult> {
  const warnings: ProbeWarning[] = origin.startsWith('http://') ? ['insecure_http'] : []
  try {
    const info = await fetchJson(`${origin}/api/app-info`)
    if (info.status === 200 && info.json?.app === 'naslack') {
      return { ok: true, origin, workspaceName: String(info.json.workspaceName ?? ''), version: typeof info.json.version === 'string' ? info.json.version : null, needsSetup: !!info.json.needsSetup, warnings }
    }
    if (info.status === 404) {
      // 0.3.0 이전 서버: 로그인 상태 응답의 모양으로 알아본다
      const st = await fetchJson(`${origin}/api/auth/status`)
      if (st.status === 200 && st.json && 'needsSetup' in st.json && 'workspaceName' in st.json) {
        return { ok: true, origin, workspaceName: String(st.json.workspaceName ?? ''), version: null, needsSetup: !!st.json.needsSetup, warnings }
      }
    }
    return { ok: false, error: 'not_naslack', origin }
  } catch (e) {
    // 브라우저는 DNS · 인증서 · 거부를 구분해 주지 않는다. 앱에서는 Rust 가 정확히 가려낸다.
    return { ok: false, error: (e as Error)?.name === 'AbortError' ? 'timeout' : 'refused', origin }
  }
}

async function probeLocal(input: string): Promise<ProbeResult> {
  const list = candidates(input)
  const forced = forcedProbe()
  if (forced) {
    await sleep(700)
    const origin = list[0] ?? 'https://example.ts.net'
    if (forced === 'ok') return { ok: true, origin, workspaceName: '한빛디자인', version: '0.3.0', needsSetup: false, warnings: [] }
    if (forced === 'insecure_http') return { ok: true, origin: list.find((o) => o.startsWith('http://')) ?? origin.replace(/^https:/, 'http:'), workspaceName: '한빛디자인', version: '0.3.0', needsSetup: false, warnings: ['insecure_http'] }
    return cleanProbe(forced, origin)
  }
  if (!list.length) return { ok: false, error: 'dns' }
  let last: ProbeResult = { ok: false, error: 'dns' }
  for (const origin of list) {
    const u = new URL(origin)
    if (u.protocol === 'http:' && !isPrivateHost(u.hostname)) {
      last = { ok: false, error: 'cleartext_blocked', origin }
      continue
    }
    last = await probeOne(origin)
    if (last.ok) return last
  }
  return last
}

/* ───────── 공개 함수 ───────── */

export async function shellState(): Promise<ShellState> {
  if (!hasTauri()) return readLocal()
  try {
    return cleanState(await invoke('shell_state'))
  } catch (e) {
    console.warn('[shell] shell_state', e)
    return { ...EMPTY }
  }
}

/** 주소가 NASlack 서버인지 확인한다. 실패해도 throw 하지 않고 이유를 돌려준다. */
export async function probeServer(input: string): Promise<ProbeResult> {
  if (!hasTauri()) return probeLocal(input)
  try {
    return cleanProbe(await invoke('probe_server', { input }))
  } catch (e) {
    return cleanProbe(e)
  }
}

/**
 * 서버를 저장하고 그 서버 화면으로 이동한다. 앱에서는 Rust 가 이동시키므로 돌아오지 않을 수 있다.
 * 브라우저에서는 주소를 저장한 뒤 그 주소로 이동한다.
 */
export async function connect(origin: string, opts: ConnectOptions = {}): Promise<void> {
  const path = opts.path && opts.path.startsWith('/') && !opts.path.startsWith('//') ? opts.path : null
  const remember = opts.remember !== false
  if (hasTauri()) {
    await invoke('connect', { origin, workspaceName: opts.workspaceName ?? null, path, remember })
    return
  }
  const s = readLocal()
  if (remember) {
    const old = s.servers.find((x) => x.origin === origin)
    s.servers = [{ origin, workspaceName: opts.workspaceName ?? old?.workspaceName ?? '', lastUsedAt: Date.now() }, ...s.servers.filter((x) => x.origin !== origin)]
    s.current = origin
  }
  s.mode = 'none'
  s.demoLoggedIn = false
  writeLocal(s)
  // 개발용 강제 결과는 가짜 주소라 이동하지 않고 "연결합니다" 화면에 머문다
  if (forcedProbe()) return
  window.location.assign(origin + (path ?? ''))
}

export async function serverRemove(origin: string): Promise<ShellState> {
  if (hasTauri()) {
    await invoke('server_remove', { origin })
    return shellState()
  }
  const s = readLocal()
  s.servers = s.servers.filter((x) => x.origin !== origin)
  if (s.current === origin) s.current = null
  writeLocal(s)
  return s
}

/**
 * 데모 모드를 켠다. 부른 쪽이 `/` (바로 둘러보기) 또는 `/login` (심사용 계정) 으로 다시 불러온다.
 * fresh=false: 이미 켜진 데모의 로그인 여부만 바꾼다 (지금 데이터는 그대로 둔다).
 */
export async function enterDemo(loggedIn: boolean, fresh = true): Promise<void> {
  // 나가기 버튼 없이 끝난(앱을 꺼 버린) 지난 데모의 흔적이 새 데모에 보이지 않게 한다
  if (fresh) clearDemoTraces()
  if (hasTauri()) {
    await invoke('enter_demo', { loggedIn })
    return
  }
  const s = readLocal()
  s.mode = 'demo'
  s.demoLoggedIn = loggedIn
  writeLocal(s)
}

/** 데모를 끝낸다. 예시 데이터에 한 변경과 데모 동안 화면이 기기에 적어 둔 것도 함께 지운다 (서버 목록은 그대로). */
export async function exitDemo(): Promise<void> {
  clearDemoTraces()
  if (hasTauri()) {
    await invoke('exit_demo')
    return
  }
  const s = readLocal()
  s.mode = 'none'
  s.demoLoggedIn = false
  writeLocal(s)
}
