/**
 * 데모 모드 설치. 앱 셸(shell/main.tsx)만 이 파일을 import 한다 (서버에 실리는 일반 빌드에는 들어가지 않는다).
 * installDemo 뒤에는 화면의 모든 요청 · 실시간 · 파일 주소가 기기 안의 예시 데이터로 답한다.
 */
import { setTransport } from '../lib/api'
import { demoHooks } from '../lib/native'
import { overrides, setDemo } from '../lib/runtime'
import { rt } from '../lib/ws'
import DemoMeetingRoom from './DemoMeetingRoom'
import { toast } from '../components/ui'
import { runtimeUrl } from './assets/assets'
import { restoreBlobs } from './blobs'
import { startBots } from './bots'
import { db, flush, load } from './db'
import { MockRealtime } from './rt'
import { dispatch } from './router'
import { registerAgentConnections } from './routes/agents'
import { registerArtifacts } from './routes/artifacts'
import { registerAttendance } from './routes/attendance'
import { registerAuth } from './routes/auth'
import { registerGoals } from './routes/goals'
import { registerCalendar } from './routes/calendar'
import { registerDrive } from './routes/drive'
import { registerMeetings } from './routes/meetings'
import { registerMessages } from './routes/messages'
import { registerProductivity } from './routes/productivity'
import { registerProjects } from './routes/projects'
import { registerSearch } from './routes/search'
import { registerShell } from './routes/shell'
import { demoUpload, uploadIds } from './upload'
import { demoPreview } from './viewer'
import { assetUrl } from './urls'
import { clone } from './util'

/** shell/state.ts 의 ShellState 중 여기서 보는 값 */
export interface DemoState {
  mode?: string
  /** 로그인까지 끝난 데모인지 ("데모 둘러보기" 는 true, 심사용 계정은 로그인 화면부터라 false) */
  demoLoggedIn?: boolean
}

// ───────── 바깥으로 나가는 연결 막기 ─────────
const blocked: string[] = []
/** 막힌 연결 시도 (점검용). 데모에서는 항상 비어 있어야 한다 */
export const listBlocked = () => [...blocked]

/** 기기 안에서 끝나는 주소인지: 앱에 든 파일, blob: · data:, Tauri IPC. 같은 origin 이라도 서버 API · 소켓 경로는 아니다 */
function isLocal(input: unknown): boolean {
  let u: URL
  try {
    u = new URL(String(input), location.href)
  } catch {
    return false
  }
  if (['blob:', 'data:', 'about:', 'ipc:', 'tauri:', 'asset:'].includes(u.protocol)) return true
  if (u.hostname === 'ipc.localhost') return true
  if (u.host !== location.host) return false
  return !(u.pathname.startsWith('/api/') || u.pathname === '/ws')
}

function refuse(what: string, url: unknown): Error {
  const s = String(url).slice(0, 200)
  blocked.push(`${what} ${s}`)
  console.warn(`[demo] 막은 연결 (${what}):`, s)
  return new TypeError('데모에서는 서버에 연결하지 않습니다')
}

function installGuards() {
  const w = window as any
  if (w.__NASLACK_DEMO_GUARD__) return
  w.__NASLACK_DEMO_GUARD__ = true

  const origFetch = window.fetch.bind(window)
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input
    if (!isLocal(url)) return Promise.reject(refuse('fetch', url))
    return origFetch(input, init)
  }

  const origOpen = XMLHttpRequest.prototype.open
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: any[]) {
    if (!isLocal(url)) throw refuse('xhr', url)
    return (origOpen as any).call(this, method, url, ...rest)
  } as typeof XMLHttpRequest.prototype.open

  window.WebSocket = new Proxy(window.WebSocket, {
    construct(target, args) {
      if (!isLocal(args[0])) throw refuse('websocket', args[0])
      return new (target as any)(...args)
    },
  })

  if (typeof window.EventSource === 'function') {
    window.EventSource = new Proxy(window.EventSource, {
      construct(target, args) {
        if (!isLocal(args[0])) throw refuse('eventsource', args[0])
        return new (target as any)(...args)
      },
    })
  }

  if (typeof navigator.sendBeacon === 'function') {
    const origBeacon = navigator.sendBeacon.bind(navigator)
    navigator.sendBeacon = (url: string | URL, data?: BodyInit | null) => {
      if (!isLocal(url)) {
        refuse('beacon', url)
        return false
      }
      return origBeacon(url, data)
    }
  }
}

/**
 * 화면을 다시 불러온 뒤: 올린 파일의 내용을 IndexedDB 에서 되살리고, 되살리지 못한 것은 목록에서 뺀다.
 * 내용 없이 남겨 두면 빈 PDF · 재생되지 않는 영상이 진짜 파일처럼 보인다. 뺀 것은 화면에 알린다.
 */
async function restoreUploads() {
  const all = uploadIds()
  if (!all.length) return
  // 그사이 영구 삭제했거나 바꾼 아바타는 챙기지 않는다 (저장해 둔 내용도 restoreBlobs 가 치운다)
  const ids = all.filter((id) => db.files.some((f) => f.id === id) || db.users.some((u) => u.avatarFileId === id))
  db.ext.uploads = ids
  await restoreBlobs(new Set(ids))
  const lost = new Set(ids.filter((id) => !runtimeUrl(id) && !db.fileSrc[id]))
  if (!lost.size) return

  const listed = db.files.filter((f) => lost.has(f.id)).length
  db.files = db.files.filter((f) => !lost.has(f.id))
  for (const k of Object.keys(db.fileSrc)) if (lost.has(k.split('#')[0])) delete db.fileSrc[k]
  for (const m of db.messages) {
    if (!m.fileIds.some((id) => lost.has(id))) continue
    m.fileIds = m.fileIds.filter((id) => !lost.has(id))
    if (!m.text.trim() && !m.fileIds.length) m.text = '_(데모: 화면을 다시 불러와 첨부 파일이 사라졌습니다)_'
  }
  let avatar = false
  for (const u of db.users) {
    if (u.avatarFileId && lost.has(u.avatarFileId)) {
      u.avatarFileId = null
      avatar = true
    }
  }
  db.ext.uploads = ids.filter((id) => !lost.has(id))
  flush()

  const what = [listed ? `올린 파일 ${listed}개` : '', avatar ? '프로필 사진' : ''].filter(Boolean).join('과 ')
  // 알림 자리(<Toaster/>)가 그려진 뒤에 띄운다
  if (what) setTimeout(() => toast.info(`데모: 화면을 다시 불러와 ${what}의 내용이 사라져 목록에서 뺐습니다`), 1500)
}

let installed = false

/** 화면(<App/>)을 그리기 전에 한 번 부른다 */
export async function installDemo(state: DemoState = {}): Promise<void> {
  if (installed) return
  installed = true

  setDemo(true)
  installGuards()

  load()
  if (state.demoLoggedIn && !db.loggedIn) {
    db.loggedIn = true
    flush()
  }
  await restoreUploads().catch((e) => console.warn('[demo] 올린 파일 되살리기', e))

  registerAuth()
  registerShell()
  registerMessages()
  registerProductivity()
  registerDrive()
  registerSearch()
  registerCalendar()
  registerGoals()
  registerArtifacts()
  registerAgentConnections()
  registerProjects()
  registerMeetings()
  registerAttendance()

  setTransport({
    request: dispatch,
    upload: async (file, target, onProgress, signal) => clone(await demoUpload(file, target, onProgress, signal)),
    url: assetUrl,
  })
  rt.useImpl(new MockRealtime())
  overrides.MeetingRoom = DemoMeetingRoom
  demoHooks.preview = demoPreview

  startBots()
}
