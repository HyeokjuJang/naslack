/* 슬랙 가져오기 화면에서 쓰는 서버 응답 타입 (server/src/routes/slackImport.ts 와 맞춘다) */

export type ImportStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled'
export type ImportStage = 'queued' | 'extract' | 'users' | 'channels' | 'scan' | 'messages' | 'finalize' | 'done' | 'cancelled' | 'error'

export interface ImportProgress {
  stage: ImportStage
  users: number
  usersCreated: number
  usersMatched: number
  channels: { done: number; total: number }
  messages: { done: number; total: number; imported: number; skipped: number }
  files: { done: number; failed: number; skipped: number }
  reactions: number
  currentChannel: string | null
  cancelRequested?: boolean
}

export interface ImportLogLine {
  t: number
  level: 'info' | 'warn' | 'error'
  text: string
}

export interface ImportItem {
  id: string
  kind: string
  status: ImportStatus
  fileId: string | null
  fileName: string | null
  fileSize: number | null
  options: { downloadFiles: boolean; importDms: boolean; channelFilter: string[] | null; hasToken: boolean }
  progress: ImportProgress | null
  error: string | null
  createdBy: string | null
  createdByName: string | null
  createdAt: number
  finishedAt: number | null
  log?: ImportLogLine[]
}

export interface InspectChannel {
  id: string
  name: string
  kind: 'public' | 'private'
  archived: boolean
  members: number
  days: number
  topic: string
  existing: boolean
}

export interface InspectResult {
  users: { total: number; bots: number; deleted: number; withEmail: number; existing: number }
  channels: InspectChannel[]
  mpims: number
  dms: number
  dmDays: number
}

export interface InviteLink {
  userId: string
  name: string
  email: string
  handle: string
  path: string
  expiresAt: number
}

export const STATUS_LABEL: Record<ImportStatus, string> = {
  queued: '대기 중',
  running: '진행 중',
  done: '완료',
  error: '실패',
  cancelled: '취소됨',
}

export const STATUS_COLOR: Record<ImportStatus, 'slate' | 'indigo' | 'green' | 'rose' | 'amber'> = {
  queued: 'slate',
  running: 'indigo',
  done: 'green',
  error: 'rose',
  cancelled: 'amber',
}

export const isActive = (s: ImportStatus | undefined) => s === 'queued' || s === 'running'

/** 클립보드 복사 (http LAN 접속처럼 보안 컨텍스트가 아니면 textarea 방식으로 대체) */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* 아래 방식으로 재시도 */
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  ta.remove()
  return ok
}
