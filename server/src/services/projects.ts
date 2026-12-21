import { q, parseJSON } from '../db'
import { AuthUser, isAdmin, SYSTEM_USER_ID } from '../lib/auth'
import { forbidden, localDate, notFound } from '../lib/util'
import { broadcast, sendToUsers } from '../lib/realtime'
import { postMessage } from './chat'
import { settings } from './settings'

export const TASK_STATUSES = ['todo', 'doing', 'review', 'done'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]
export const TASK_PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const
export const STATUS_LABEL: Record<TaskStatus, string> = { todo: '할 일', doing: '진행 중', review: '검토', done: '완료' }

export interface ProjectRow {
  id: string
  key: string
  name: string
  description: string | null
  color: string
  channel_id: string | null
  owner_id: string | null
  private: number
  task_seq: number
  created_at: number
  archived: number
}

export interface TaskRow {
  id: string
  project_id: string
  number: number
  title: string
  description: string | null
  status: TaskStatus
  priority: string
  assignee_id: string | null
  reporter_id: string | null
  start_date: string | null
  due_date: string | null
  position: number
  labels: string | null
  meeting_id: string | null
  created_at: number
  updated_at: number | null
  completed_at: number | null
}

export function getProject(id: string) {
  return q.get<ProjectRow>('SELECT * FROM projects WHERE id=?', [id])
}
export function getTask(id: string) {
  return q.get<TaskRow>('SELECT * FROM tasks WHERE id=?', [id])
}

export function memberRows(projectId: string) {
  return q.all<{ user_id: string; role: string }>('SELECT user_id, role FROM project_members WHERE project_id=?', [projectId])
}
export function memberIds(projectId: string) {
  return memberRows(projectId).map((r) => r.user_id)
}
export function memberRole(projectId: string, userId: string) {
  return q.get<{ role: string }>('SELECT role FROM project_members WHERE project_id=? AND user_id=?', [projectId, userId])?.role ?? null
}

/** 열람: 공개 프로젝트(게스트 제외) 또는 멤버. 관리자는 항상 가능 */
export function canView(u: AuthUser, p: ProjectRow) {
  if (isAdmin(u)) return true
  if (memberRole(p.id, u.id)) return true
  return !p.private && u.role !== 'guest'
}
/** 프로젝트 설정/멤버 관리: 관리자, 프로젝트 소유자, 프로젝트 관리자 */
export function canManage(u: AuthUser, p: ProjectRow) {
  return isAdmin(u) || p.owner_id === u.id || memberRole(p.id, u.id) === 'admin'
}

export function assertView(u: AuthUser, projectId: string) {
  const p = getProject(projectId)
  if (!p) throw notFound('프로젝트를 찾을 수 없습니다')
  if (!canView(u, p)) throw forbidden('이 프로젝트에 접근할 수 없습니다')
  return p
}
export function assertManage(u: AuthUser, projectId: string) {
  const p = assertView(u, projectId)
  if (!canManage(u, p)) throw forbidden('프로젝트 관리자만 변경할 수 있습니다')
  return p
}

export function projectDTO(p: ProjectRow, viewer?: AuthUser) {
  const members = memberRows(p.id)
  const counts = { todo: 0, doing: 0, review: 0, done: 0, total: 0, overdue: 0 }
  for (const r of q.all<{ status: TaskStatus; n: number }>('SELECT status, count(*) n FROM tasks WHERE project_id=? GROUP BY status', [p.id])) {
    if (r.status in counts) counts[r.status] = r.n
    counts.total += r.n
  }
  const today = localDate(Date.now(), settings().workspace.timezone)
  counts.overdue = q.get<{ n: number }>("SELECT count(*) n FROM tasks WHERE project_id=? AND status<>'done' AND due_date IS NOT NULL AND due_date<?", [
    p.id,
    today,
  ])!.n
  return {
    id: p.id,
    key: p.key,
    name: p.name,
    description: p.description,
    color: p.color,
    channelId: p.channel_id,
    ownerId: p.owner_id,
    private: !!p.private,
    createdAt: p.created_at,
    archived: !!p.archived,
    memberIds: members.map((m) => m.user_id),
    members: members.map((m) => ({ userId: m.user_id, role: m.role })),
    counts,
    canManage: viewer ? canManage(viewer, p) : undefined,
    isMember: viewer ? members.some((m) => m.user_id === viewer.id) : undefined,
  }
}

export function taskDTO(t: TaskRow, projectKey?: string) {
  const key = projectKey ?? q.get<{ key: string }>('SELECT key FROM projects WHERE id=?', [t.project_id])?.key ?? '?'
  const commentCount = q.get<{ n: number }>('SELECT count(*) n FROM task_comments WHERE task_id=?', [t.id])!.n
  return {
    id: t.id,
    projectId: t.project_id,
    number: t.number,
    key: `${key}-${t.number}`,
    title: t.title,
    description: t.description,
    status: t.status,
    priority: t.priority,
    assigneeId: t.assignee_id,
    reporterId: t.reporter_id,
    startDate: t.start_date,
    dueDate: t.due_date,
    position: t.position,
    labels: parseJSON<string[]>(t.labels, []),
    meetingId: t.meeting_id,
    createdAt: t.created_at,
    updatedAt: t.updated_at,
    completedAt: t.completed_at,
    commentCount,
  }
}

/** 실시간: 비공개면 멤버에게, 공개면 전체에게 */
export function emitProjectChanged(p: ProjectRow, data: Record<string, unknown> = {}) {
  const payload = { projectId: p.id, ...data }
  if (p.private) sendToUsers(memberIds(p.id), 'project.changed', payload)
  else broadcast('project.changed', payload)
}

/** 프로젝트에 연결된 채널에 봇 메시지 */
export function postProjectBot(p: ProjectRow, text: string, link?: string) {
  if (!p.channel_id) return
  try {
    if (!q.get('SELECT 1 FROM channels WHERE id=? AND archived=0', [p.channel_id])) return
    postMessage({ channelId: p.channel_id, userId: SYSTEM_USER_ID, kind: 'bot', text, meta: link ? { link } : undefined })
  } catch (e) {
    console.error('[projects] bot message failed', e)
  }
}

export const taskLink = (t: { project_id: string; id: string }) => `/projects/${t.project_id}?task=${t.id}`

/** 프로젝트 이름에서 키 추출 (영문 대문자 2~6자). 영문이 없으면 PRJ */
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
  if (base.length < 2) base = 'PRJ'
  return base
}

export function uniqueKey(base: string) {
  const taken = (k: string) => !!q.get('SELECT 1 FROM projects WHERE key=?', [k])
  if (!taken(base)) return base
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  const stem = base.slice(0, 5)
  for (const c of A) if (!taken(stem + c)) return stem + c
  const stem4 = base.slice(0, 4)
  for (const c1 of A) for (const c2 of A) if (!taken(stem4 + c1 + c2)) return stem4 + c1 + c2
  for (;;) {
    const k = Array.from({ length: 6 }, () => A[Math.floor(Math.random() * 26)]).join('')
    if (!taken(k)) return k
  }
}

/** 컬럼 내 순서 재배치: index 위치에 들어갈 position 계산 (자기 자신 제외) */
export function positionAt(projectId: string, status: string, index: number, excludeId?: string): number {
  const rows = q.all<{ id: string; position: number }>('SELECT id, position FROM tasks WHERE project_id=? AND status=? ORDER BY position, created_at', [
    projectId,
    status,
  ]).filter((r) => r.id !== excludeId)
  const i = Math.max(0, Math.min(index, rows.length))
  const before = rows[i - 1]?.position
  const after = rows[i]?.position
  let pos: number
  if (before === undefined && after === undefined) pos = 1024
  else if (before === undefined) pos = after! - 1024
  else if (after === undefined) pos = before + 1024
  else pos = (before + after) / 2
  // 간격이 너무 좁아지면 컬럼 전체를 다시 번호 매김
  if ((before !== undefined && Math.abs(pos - before) < 1e-6) || (after !== undefined && Math.abs(after - pos) < 1e-6)) {
    q.tx(() => rows.forEach((r, k) => q.run('UPDATE tasks SET position=? WHERE id=?', [(k + (k >= i ? 2 : 1)) * 1024, r.id])))
    pos = (i + 1) * 1024
  }
  return pos
}

export function endPosition(projectId: string, status: string) {
  const max = q.get<{ m: number | null }>('SELECT max(position) m FROM tasks WHERE project_id=? AND status=?', [projectId, status])!.m
  return (max ?? 0) + 1024
}
