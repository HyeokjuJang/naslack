/**
 * 데모 데이터 한 벌 (메모리). 처음에는 seed/*.ts 가 지금 시각 기준으로 만들고,
 * 화면을 다시 불러와도 이어지도록 sessionStorage 에 옮겨 둔다 (앱을 완전히 껐다 켜면 처음 상태로 돌아간다).
 */
import type { FileItem, User } from '../lib/types'
import type { DbChannel, DbMessage, DemoDb } from './types'
import { clearDemoTraces } from '../shell/state'
import { getLang, isEn } from '../lib/i18n'
import { localizeDb } from './localize'
import { clearBlobs } from './blobs'
import { notFound } from './util'
import { seedUsers } from './seed/users'
import { seedChannels } from './seed/channels'
import { seedMessages } from './seed/messages'
import { seedMisc } from './seed/misc'
import { seedFiles } from './seed/files'
import { seedCalendar } from './seed/calendar'
import { seedProjects } from './seed/projects'
import { seedMeetings } from './seed/meetings'
import { seedAttendance } from './seed/attendance'
import { seedGoals } from './seed/goals'
import { seedArtifacts } from './seed/artifacts'

/** shell/state.ts 의 exitDemo 가 지우는 키와 같다 */
const KEY = 'naslack.demo.db'
/** DemoDb 모양이나 seed 내용을 바꾸면 올린다 (저장된 예전 값은 버린다) */
const VERSION = 3

function deviceTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Seoul'
  } catch {
    return 'Asia/Seoul'
  }
}

function empty(): DemoDb {
  return {
    version: VERSION,
    seededAt: Date.now(),
    loggedIn: false,
    meId: '',
    // 근태 화면은 워크스페이스 시간대로 시각을 적는다. 기기 시간대를 써야 어느 나라에서 열어도 오늘 출근 현황이 채워져 보인다
    workspace: { name: '한빛디자인 (데모)', timezone: deviceTimezone(), allowSignup: false },
    users: [],
    online: [],
    channels: [],
    messages: [],
    pollVotes: {},
    saved: [],
    notifications: [],
    sections: [],
    groups: [],
    emoji: [],
    push: {
      prefs: { categories: { messages: true, meetings: true, work: true, system: true }, preview: true, skipWhenActive: true, quiet: { enabled: false, start: '22:00', end: '08:00', weekends: false }, snoozeUntil: null },
      devices: [],
    },
    apiKeys: [],
    scheduled: [],
    reminders: [],
    canvases: {},
    listItems: [],
    webhooks: [],
    workflows: [],
    workflowRuns: [],
    files: [],
    fileSrc: {},
    fileShares: [],
    fileLinks: [],
    transcripts: {},
    calendars: [],
    events: [],
    projects: [],
    tasks: [],
    taskComments: {},
    meetings: [],
    meetingLinks: [],
    attRecords: [],
    leaveTypes: [],
    leaveRequests: [],
    leaveGrants: [],
    ext: {},
  }
}

/** 처음 상태를 만든다. 순서가 중요하다: 사람 → 채널 → 메시지 → 나머지 (뒤의 seed 가 앞에서 만든 id 를 가리킨다) */
function build(): DemoDb {
  const d = empty()
  seedUsers(d)
  seedChannels(d)
  seedMessages(d)
  seedFiles(d)
  seedCalendar(d)
  seedProjects(d)
  seedMeetings(d)
  seedAttendance(d)
  seedGoals(d)
  seedArtifacts(d)
  seedMisc(d)
  // 영어(휴대폰 앱의 영어 화면)면 seed/en.ts 로 옮긴다. 웹은 늘 한국어라 그대로다
  if (isEn()) localizeDb(d)
  return d
}

/**
 * 지금 데이터. `import { db } from '../db'` 로 가져와 바로 읽고 고친다 (live binding 이라 reset 뒤에도 새 값을 본다).
 * 요청 처리기 안에서 고친 것은 router 가 알아서 저장하고, 타이머 등 그 밖에서 고쳤으면 save() 를 부른다.
 */
export let db: DemoDb = empty()

/** 저장된 값이 있으면 이어서 쓰고, 없으면 처음 상태를 만든다 */
export function load() {
  try {
    const raw = sessionStorage.getItem(KEY)
    if (raw) {
      const saved = JSON.parse(raw) as DemoDb
      // 다른 언어로 만든 저장본은 버린다 (ext.lang 이 없으면 한국어)
      if (saved?.version === VERSION && saved.meId && (saved.ext?.lang ?? 'ko') === getLang()) {
        // 나중에 생긴 칸이 비어 있지 않게 빈 값 위에 덮는다
        db = { ...empty(), ...saved }
        return
      }
    }
  } catch {
    // 못 읽으면 새로 만든다
  }
  // 새 데모: 나가기 없이 끝난(앱을 꺼 버린) 지난 데모가 남긴 글 · 보기 설정 · 올린 파일을 치운다
  clearDemoTraces()
  db = build()
  flush()
}

let timer: number | undefined
/** 데모를 나가는 중: 지운 것을 다시 쓰지 않는다 */
let closed = false
/** 조금 뒤에 한 번에 저장한다 */
export function save() {
  if (closed) return
  clearTimeout(timer)
  timer = window.setTimeout(flush, 250)
}

/** 저장이 용량에 걸려 실패했는지 (index.ts 가 한 번 알린다) */
export let saveFailed = false

/** 바로 저장 (화면을 떠나기 직전 등) */
export function flush() {
  clearTimeout(timer)
  timer = undefined
  if (closed) return
  try {
    sessionStorage.setItem(KEY, JSON.stringify(db))
    saveFailed = false
    return
  } catch {
    // 용량이 모자라다: 아래에서 올린 파일의 내용을 빼고 다시 해 본다
  }
  // 올린 파일의 data: 내용이 가장 크다. 저장본에서만 빼고(지금 화면은 그대로) 나머지 변경은 지킨다.
  // 내용이 빠진 파일은 다시 불러올 때 index.ts 가 목록에서 정리한다.
  const uploads: string[] = db.ext.uploads ?? []
  const fileSrc = Object.fromEntries(Object.entries(db.fileSrc).filter(([k]) => !uploads.includes(k.split('#')[0])))
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ ...db, fileSrc }))
    saveFailed = false
  } catch {
    // 그래도 안 되면 저장 없이 계속한다 (다시 불러오면 마지막으로 저장된 상태)
    if (!saveFailed) console.warn('[demo] 저장 공간이 모자라 변경을 저장하지 못했습니다')
    saveFailed = true
  }
}

/** 처음 상태로 되돌린다 (로그인 여부는 유지) */
export function reset() {
  const loggedIn = db.loggedIn
  void clearBlobs()
  db = build()
  db.loggedIn = loggedIn
  flush()
}

/** 저장한 것을 지우고 더는 저장하지 않는다 (데모 나가기. 화면이 곧 다시 불러와진다) */
export function clearSaved() {
  closed = true
  clearTimeout(timer)
  timer = undefined
  try {
    sessionStorage.removeItem(KEY)
  } catch {
    // 무시
  }
}

if (typeof window !== 'undefined') {
  // location.href 로 화면을 통째로 다시 불러오는 곳이 있어서, 떠날 때 미뤄 둔 저장을 마친다
  window.addEventListener('pagehide', () => {
    if (timer !== undefined) flush()
  })
}

// ───────── 찾기 ─────────
export const online = (userId: string) => db.online.includes(userId)
/** 화면에 주는 User (online 은 지금 접속 상태로 채운다) */
export const userDTO = (u: User): User => ({ ...u, online: online(u.id) })
export const me = (): User => db.users.find((u) => u.id === db.meId)!
export const findUser = (id: string | null | undefined) => (id ? db.users.find((u) => u.id === id) : undefined)
export const findChannel = (id: string): DbChannel | undefined => db.channels.find((c) => c.id === id)
export const findMessage = (id: string): DbMessage | undefined => db.messages.find((m) => m.id === id)
export const findFile = (id: string): FileItem | undefined => db.files.find((f) => f.id === id)

/** 없으면 404 를 던진다 */
export function need<T>(v: T | undefined | null, message?: string): T {
  if (v === undefined || v === null) throw notFound(message)
  return v
}
