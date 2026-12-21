export type TaskStatus = 'todo' | 'doing' | 'review' | 'done'
export type Priority = 'low' | 'medium' | 'high' | 'urgent'

export interface Project {
  id: string
  key: string
  name: string
  description: string | null
  color: string
  channelId: string | null
  ownerId: string | null
  private: boolean
  createdAt: number
  archived: boolean
  memberIds: string[]
  members: { userId: string; role: 'admin' | 'member' }[]
  counts: { todo: number; doing: number; review: number; done: number; total: number; overdue: number }
  canManage?: boolean
  isMember?: boolean
}

export interface Task {
  id: string
  projectId: string
  number: number
  key: string
  title: string
  description: string | null
  status: TaskStatus
  priority: Priority
  assigneeId: string | null
  reporterId: string | null
  startDate: string | null
  dueDate: string | null
  position: number
  labels: string[]
  meetingId: string | null
  createdAt: number
  updatedAt: number | null
  completedAt: number | null
  commentCount: number
  project?: { id: string; key: string; name: string; color: string }
}

export interface TaskComment {
  id: string
  userId: string
  text: string
  createdAt: number
}

export interface TaskDetailData extends Task {
  project: { id: string; key: string; name: string; color: string }
  comments: TaskComment[]
}

export const STATUSES: { value: TaskStatus; label: string; dot: string; header: string }[] = [
  { value: 'todo', label: '할 일', dot: 'bg-slate-400', header: 'text-slate-700' },
  { value: 'doing', label: '진행 중', dot: 'bg-sky-500', header: 'text-sky-700' },
  { value: 'review', label: '검토', dot: 'bg-amber-500', header: 'text-amber-700' },
  { value: 'done', label: '완료', dot: 'bg-emerald-500', header: 'text-emerald-700' },
]
export const STATUS_LABEL = Object.fromEntries(STATUSES.map((s) => [s.value, s.label])) as Record<TaskStatus, string>

export const PRIORITIES: { value: Priority; label: string; cls: string; rank: number }[] = [
  { value: 'urgent', label: '긴급', cls: 'bg-rose-100 text-rose-700 ring-rose-200', rank: 0 },
  { value: 'high', label: '높음', cls: 'bg-amber-100 text-amber-800 ring-amber-200', rank: 1 },
  { value: 'medium', label: '보통', cls: 'bg-sky-100 text-sky-700 ring-sky-200', rank: 2 },
  { value: 'low', label: '낮음', cls: 'bg-slate-100 text-slate-600 ring-slate-200', rank: 3 },
]
export const PRIORITY = Object.fromEntries(PRIORITIES.map((p) => [p.value, p])) as Record<Priority, (typeof PRIORITIES)[number]>

export const PROJECT_COLORS = ['#0ea5e9', '#6366f1', '#a855f7', '#ec4899', '#ef4444', '#f97316', '#eab308', '#22c55e', '#14b8a6', '#64748b']

/** 서버와 같은 규칙으로 키 미리보기 */
export function deriveKey(name: string) {
  const words = name
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9\s]/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/[^A-Za-z]/g, ''))
    .filter(Boolean)
  let base = ''
  if (words.length >= 2) base = words.map((w) => w[0]).join('')
  if (base.length < 2) base = words.join('').slice(0, 4)
  base = base.toUpperCase().slice(0, 5)
  return base.length < 2 ? 'PRJ' : base
}

export const todayStr = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
