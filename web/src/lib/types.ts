export type Role = 'owner' | 'admin' | 'member' | 'guest' | 'bot' | 'visitor'

export interface User {
  id: string
  handle: string
  name: string
  email: string | null
  role: Role
  title: string | null
  department: string | null
  phone: string | null
  avatarColor: string | null
  avatarFileId: string | null
  statusEmoji: string | null
  statusText: string | null
  statusExpiresAt?: number | null
  timezone: string
  active: boolean
  managerId: string | null
  online: boolean
  lastSeenAt: number | null
  createdAt: number
}

export interface Channel {
  id: string
  name: string | null
  kind: 'public' | 'private' | 'dm' | 'group'
  topic: string | null
  description: string | null
  createdBy: string | null
  createdAt: number
  archived: boolean
  lastMessageAt: number | null
  isMember: boolean
  muted: boolean
  starred: boolean
  role?: string
  sectionId?: string | null
  notifyLevel?: 'all' | 'mentions' | 'none' | null
  posting?: 'everyone' | 'admins' | 'admins_threads'
  retentionDays?: number | null
  isChannelAdmin?: boolean
  lastReadAt: number
  unread: number
  mentions: number
  memberIds: string[]
  memberCount: number
}

export interface SidebarSection {
  id: string
  name: string
  position: number
}

export interface UserGroup {
  id: string
  handle: string
  name: string
  description: string | null
  createdBy: string | null
  createdAt: number
  memberIds: string[]
}

export interface CustomEmoji {
  name: string
  url: string
  createdBy: string | null
  createdAt: number
}

export interface ScheduledMessage {
  id: string
  channelId: string
  parentId: string | null
  text: string
  fileIds: string[]
  sendAt: number
  createdAt: number
  sentAt: number | null
  sentMessageId: string | null
  error: string | null
}

export interface Reminder {
  id: string
  text: string
  messageId: string | null
  message: { id: string; channelId: string; userId: string; text: string; parentId: string | null } | null
  remindAt: number
  createdAt: number
  firedAt: number | null
  doneAt: number | null
}

export interface Poll {
  question: string
  options: string[]
  multi: boolean
  anonymous: boolean
  closed?: boolean
  counts: number[]
  voterCount: number
  voters?: string[][]
}

export interface LinkPreview {
  url: string
  title: string
  description?: string
  image?: string
  siteName?: string
}

export interface FileItem {
  id: string
  name: string
  path: string
  parentPath: string
  space: 'user' | 'shared' | 'channel' | 'meeting' | 'import'
  spaceId: string | null
  isDir: boolean
  mime: string | null
  size: number
  kind: 'dir' | 'image' | 'video' | 'audio' | 'text' | 'pdf' | 'doc' | 'archive' | 'other'
  ownerId: string | null
  messageId: string | null
  createdAt: number
  updatedAt: number
  media: {
    width?: number
    height?: number
    duration?: number
    hls?: boolean
    thumb?: boolean
    poster?: boolean
    direct?: boolean
    audio?: boolean
    renditions?: number[]
    error?: string
  }
  procStatus: 'none' | 'pending' | 'processing' | 'ready' | 'error'
  procProgress: number | null
  indexStatus: 'none' | 'pending' | 'done' | 'error' | 'skipped'
  trashedAt: number | null
}

export interface Reaction {
  emoji: string
  users: string[]
}

export interface Message {
  id: string
  channelId: string
  userId: string
  parentId: string | null
  text: string
  kind: 'user' | 'system' | 'bot'
  meta: Record<string, any>
  files: FileItem[]
  createdAt: number
  editedAt: number | null
  deleted: boolean
  replyCount: number
  lastReplyAt: number | null
  replyUsers: string[]
  alsoChannel: boolean
  pinned: boolean
  reactions: Reaction[]
}

export interface SearchResult {
  type: 'message' | 'file' | 'meeting' | 'task' | 'event'
  id: string
  title: string
  score: number
  similarity?: number
  createdAt: number
  authorId: string | null
  match: { modality: 'text' | 'image' | 'audio'; text: string; startMs: number | null; endMs: number | null; meta: Record<string, any> }
  message?: { text: string; channelId: string; parentId: string | null; channelName: string | null; channelKind: string; userId: string }
  file?: { name: string; kind: string; path: string; size: number; media: FileItem['media']; space: string; spaceId: string | null; messageId: string | null; post?: { messageId: string; channelId: string; parentId: string | null } | null }
  meeting?: { title: string; startedAt: number | null; endedAt: number | null; recordMode: string; status: string }
  task?: { title: string; status: string; key: string; projectId: string }
  event?: { title: string; startAt: number; endAt: number; allDay: boolean }
}

export interface Meeting {
  id: string
  title: string
  channelId: string | null
  messageId: string | null
  hostId: string
  recordMode: 'none' | 'minutes' | 'audio' | 'video'
  status: 'scheduled' | 'live' | 'processing' | 'ended'
  scheduledAt: number | null
  startedAt: number | null
  endedAt: number | null
  transcript?: { start: number; end: number; userId: string; name: string; text: string }[]
  minutes?: string | null
  recordingFileId: string | null
  audioFileId: string | null
  participants: { userId: string; joinedAt: number; leftAt: number | null; name?: string; visitor?: boolean }[]
  error?: string | null
  processLog?: string | null
  createdAt: number
  keepForever?: boolean
  mediaPurgedAt?: number | null
  /** 보관 기간 설정에 따른 자동 삭제 예정 시각 */
  purgeAt?: { video: number | null; audio: number | null; all: number | null }
}

/** 계정 없는 외부인 회의 참가 링크 */
export interface MeetingLink {
  token: string
  path: string
  url: string
  meetingId: string
  meetingTitle?: string
  createdBy: string | null
  creatorName?: string
  createdAt: number
  expiresAt: number | null
  revokedAt: number | null
  requireApproval: boolean
  uses: number
  lastUsedAt: number | null
  active: boolean
}

export interface Notification {
  id: string
  kind: string
  title: string
  body: string | null
  link: string | null
  read_at: number | null
  created_at: number
}
