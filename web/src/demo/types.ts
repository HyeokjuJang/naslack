/**
 * 데모(서버 없는 예시 화면)의 데이터 모양.
 * 화면이 쓰는 타입(lib/types.ts 와 각 페이지의 types.ts)을 그대로 쓰고, 서버가 따로 계산해 주는 값만 원본 형태로 둔다.
 */
import type { CustomEmoji, FileItem, Meeting, MeetingLink, Message, Notification, Reminder, ScheduledMessage, SidebarSection, User, UserGroup } from '../lib/types'
import type { CalendarInfo } from '../pages/calendar/types'
import type { Project, Task, TaskComment } from '../pages/projects/types'
import type { AttRecord, LeaveRequest, LeaveType } from '../pages/attendance/util'

/** 모양을 화면 쪽 파일에서 정하는 자료 (캔버스, 웹훅, 일정 원본 등) */
export type DbRecord = Record<string, any>

/** 채널 멤버 한 명의 설정 (서버의 channel_members 행) */
export interface DbMember {
  role: 'admin' | 'member'
  joinedAt: number
  lastReadAt: number
  muted: boolean
  starred: boolean
  sectionId: string | null
  notifyLevel: 'all' | 'mentions' | 'none' | null
}

/** 채널 원본. 화면에 주는 Channel 은 chat.ts 의 channelDTO 가 만든다 (안 읽음 수 등은 그때 센다) */
export interface DbChannel {
  id: string
  name: string | null
  kind: 'public' | 'private' | 'dm' | 'group'
  topic: string | null
  description: string | null
  createdBy: string | null
  createdAt: number
  archived: boolean
  lastMessageAt: number | null
  posting: 'everyone' | 'admins' | 'admins_threads'
  retentionDays: number | null
  /** DM: 멤버 id 를 정렬해 ',' 로 이은 값 */
  dmKey: string | null
  members: Record<string, DbMember>
}

/** 메시지 원본. 첨부는 파일 id 로만 들고, messageDTO 가 db.files 에서 찾아 files 로 채운다 */
export interface DbMessage extends Omit<Message, 'files'> {
  fileIds: string[]
}

export interface NotifyPrefs {
  categories: { messages: boolean; meetings: boolean; work: boolean; system: boolean }
  preview: boolean
  skipWhenActive: boolean
  quiet: { enabled: boolean; start: string; end: string; weekends: boolean }
  snoozeUntil: number | null
}

export interface DemoDb {
  /** 모양이 바뀌면 올린다. 저장된 값과 다르면 새로 만든다 */
  version: number
  seededAt: number
  loggedIn: boolean
  meId: string
  workspace: { name: string; timezone: string; allowSignup: boolean }

  // ───── 사람 ─────
  /** online 값은 쓰지 않는다 (db.online 이 기준) */
  users: User[]
  online: string[]

  // ───── 메시지 ─────
  channels: DbChannel[]
  messages: DbMessage[]
  /** 메시지 id → 투표 */
  pollVotes: Record<string, { userId: string; option: number; at: number }[]>
  /** 내가 저장한 메시지 */
  saved: { messageId: string; at: number }[]
  notifications: Notification[]
  sections: SidebarSection[]
  groups: UserGroup[]
  /** url 은 data: 주소 */
  emoji: CustomEmoji[]
  push: { prefs: NotifyPrefs; devices: DbRecord[] }
  apiKeys: DbRecord[]

  // ───── 메시지 보조 기능 (routes/productivity.ts) ─────
  scheduled: ScheduledMessage[]
  reminders: Reminder[]
  /** 채널 id → 캔버스 */
  canvases: Record<string, DbRecord>
  listItems: DbRecord[]
  webhooks: DbRecord[]
  workflows: DbRecord[]
  workflowRuns: DbRecord[]

  // ───── 드라이브 (routes/drive.ts) ─────
  files: FileItem[]
  /**
   * 파일 내용이 어디 있는지. 키는 파일 id, 또는 `${id}#thumb` / `${id}#poster` / `${id}#audio`.
   * 값은 `asset:<assets.ts 의 ASSETS 키>` 또는 `data:` 주소. urls.ts 가 푼다.
   */
  fileSrc: Record<string, string>
  fileShares: DbRecord[]
  fileLinks: DbRecord[]
  /** 파일 id → 받아쓰기 */
  transcripts: Record<string, DbRecord>

  // ───── 캘린더 (routes/calendar.ts) ─────
  calendars: CalendarInfo[]
  /** 일정 원본 (반복 규칙 포함). 화면에 주는 CalEvent 는 routes/calendar.ts 가 펼친다 */
  events: DbRecord[]

  // ───── 프로젝트 (routes/projects.ts) ─────
  projects: Project[]
  tasks: Task[]
  /** 작업 id → 댓글 */
  taskComments: Record<string, TaskComment[]>

  // ───── 회의 (routes/meetings.ts) ─────
  meetings: Meeting[]
  meetingLinks: MeetingLink[]

  // ───── 근태 (routes/attendance.ts) ─────
  attRecords: AttRecord[]
  leaveTypes: LeaveType[]
  leaveRequests: LeaveRequest[]
  leaveGrants: DbRecord[]

  /** 위에 자리가 없는 자료는 여기에 `ext.<영역>` 으로 둔다 (db.ts 를 고치지 않아도 되게) */
  ext: Record<string, any>
}
