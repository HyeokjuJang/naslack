/**
 * 프로젝트 · 작업 (server/src/routes/projects.ts, services/projects.ts 와 같은 경로 · 응답 모양)
 * 맡은 경로: /projects*, /tasks*
 */
import type { User } from '../../lib/types'
import type { Priority, Project, Task, TaskComment, TaskStatus } from '../../pages/projects/types'
import { deriveKey } from '../../pages/projects/types'
import { postMessage } from '../chat'
import { db, findChannel, findUser, need } from '../db'
import { publish } from '../rt'
import { tr } from '../../lib/i18n'
import { route } from '../router'
import { badRequest, dateStr, forbidden, newId, now } from '../util'

const TASK_STATUSES: TaskStatus[] = ['todo', 'doing', 'review', 'done']
const TASK_PRIORITIES: Priority[] = ['low', 'medium', 'high', 'urgent']
/** 서버가 프로젝트 채널에 글을 올릴 때 쓰는 계정 */
const SYSTEM_USER_ID = 'u_system'

const isAdmin = (u: User) => u.role === 'owner' || u.role === 'admin'
const getProject = (id: string) => db.projects.find((p) => p.id === id)
const getTask = (id: string) => db.tasks.find((t) => t.id === id)
const memberRole = (p: Project, userId: string) => p.members.find((m) => m.userId === userId)?.role ?? null
const activeUser = (id: string) => !!findUser(id)?.active
const userName = (id: string | null | undefined) => findUser(id)?.name ?? ''
const taskLink = (t: Task) => `/projects/${t.projectId}?task=${t.id}`

// ───────── 권한 ─────────
function canView(u: User, p: Project) {
  if (isAdmin(u)) return true
  if (memberRole(p, u.id)) return true
  return !p.private && u.role !== 'guest'
}
const canManage = (u: User, p: Project) => isAdmin(u) || p.ownerId === u.id || memberRole(p, u.id) === 'admin'
function assertView(u: User, projectId: string) {
  const p = need(getProject(projectId), '프로젝트를 찾을 수 없습니다')
  if (!canView(u, p)) throw forbidden('이 프로젝트에 접근할 수 없습니다')
  return p
}
function assertManage(u: User, projectId: string) {
  const p = assertView(u, projectId)
  if (!canManage(u, p)) throw forbidden('프로젝트 관리자만 변경할 수 있습니다')
  return p
}

// ───────── DTO ─────────
function projectDTO(p: Project, viewer: User): Project {
  const counts = { todo: 0, doing: 0, review: 0, done: 0, total: 0, overdue: 0 }
  const today = dateStr()
  for (const t of db.tasks) {
    if (t.projectId !== p.id) continue
    if (t.status in counts) counts[t.status]++
    counts.total++
    if (t.status !== 'done' && t.dueDate && t.dueDate < today) counts.overdue++
  }
  return {
    id: p.id,
    key: p.key,
    name: p.name,
    description: p.description,
    color: p.color,
    channelId: p.channelId,
    ownerId: p.ownerId,
    private: p.private,
    createdAt: p.createdAt,
    archived: p.archived,
    memberIds: p.members.map((m) => m.userId),
    members: p.members,
    counts,
    canManage: canManage(viewer, p),
    isMember: p.members.some((m) => m.userId === viewer.id),
  }
}

function taskDTO(t: Task, p = getProject(t.projectId)): Task {
  const { project: _project, ...row } = t
  return { ...row, key: `${p?.key ?? '?'}-${t.number}`, commentCount: db.taskComments[t.id]?.length ?? 0 }
}

// ───────── 도우미 ─────────
const emitProjectChanged = (p: Project, data: Record<string, unknown> = {}) => publish('project.changed', { projectId: p.id, ...data })

/** 프로젝트에 연결된 채널에 봇 글을 올린다 */
function postProjectBot(p: Project, text: string, link?: string) {
  if (!p.channelId) return
  try {
    const ch = findChannel(p.channelId)
    if (!ch || ch.archived) return
    postMessage({ channelId: p.channelId, userId: SYSTEM_USER_ID, kind: 'bot', text, meta: { botName: 'NASlack', ...(link ? { link } : {}) } })
  } catch (e) {
    console.error('[demo] 프로젝트 봇 글을 올리지 못했습니다', e)
  }
}

function uniqueKey(base: string) {
  const taken = (k: string) => db.projects.some((p) => p.key === k)
  if (!taken(base)) return base
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  const stem = base.slice(0, 5)
  for (const ch of A) if (!taken(stem + ch)) return stem + ch
  for (;;) {
    const k = Array.from({ length: 6 }, () => A[Math.floor(Math.random() * 26)]).join('')
    if (!taken(k)) return k
  }
}

const column = (projectId: string, status: string, excludeId?: string) =>
  db.tasks.filter((t) => t.projectId === projectId && t.status === status && t.id !== excludeId).sort((a, b) => a.position - b.position || a.createdAt - b.createdAt)

/** 컬럼 안 index 자리에 들어갈 position (자기 자신 제외) */
function positionAt(projectId: string, status: string, index: number, excludeId?: string): number {
  const rows = column(projectId, status, excludeId)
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
    rows.forEach((r, k) => (r.position = (k + (k >= i ? 2 : 1)) * 1024))
    pos = (i + 1) * 1024
  }
  return pos
}
const endPosition = (projectId: string, status: string) => column(projectId, status).reduce((m, t) => Math.max(m, t.position), 0) + 1024

/** 다음 작업 번호 (서버의 projects.task_seq: 지운 번호를 다시 쓰지 않는다) */
function nextNumber(projectId: string) {
  const st = (db.ext.projects ??= { seq: {} }) as { seq: Record<string, number> }
  const max = db.tasks.reduce((m, t) => (t.projectId === projectId ? Math.max(m, t.number) : m), 0)
  return (st.seq[projectId] = Math.max(st.seq[projectId] ?? 0, max) + 1)
}

// ───────── 입력 확인 ─────────
const isDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
function checkDate(v: unknown) {
  if (v !== undefined && v !== null && !isDate(v)) throw badRequest('날짜 형식은 YYYY-MM-DD 입니다')
}
function parseKey(v: unknown) {
  const k = String(v).trim().toUpperCase()
  if (!/^[A-Z]{2,6}$/.test(k)) throw badRequest('프로젝트 키는 영문 대문자 2~6자입니다')
  return k
}
function cleanLabels(v: unknown): string[] {
  if (!Array.isArray(v)) throw badRequest('라벨 형식이 올바르지 않습니다')
  const out = [...new Set(v.map((s) => String(s).trim()).filter(Boolean))]
  if (out.length > 20 || out.some((s) => s.length > 30)) throw badRequest('라벨은 30자 이하로 20개까지 넣을 수 있습니다')
  return out
}
function checkChannel(id: unknown) {
  if (!id) return
  const ch = findChannel(String(id))
  if (!ch || (ch.kind !== 'public' && ch.kind !== 'private')) throw badRequest('연결할 채널을 찾을 수 없습니다')
}

export function registerProjects() {
  // ───────── 프로젝트 ─────────
  route('GET', '/projects', (c) => {
    const archived = c.query.archived === '1'
    return db.projects
      .filter((p) => p.archived === archived)
      // 비공개 프로젝트는 멤버에게만 목록에 보인다
      .filter((p) => (p.private ? !!memberRole(p, c.me.id) : canView(c.me, p)))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p) => projectDTO(p, c.me))
  })

  route('POST', '/projects', (c) => {
    if (c.me.role === 'guest') throw forbidden('게스트는 프로젝트를 만들 수 없습니다')
    const b = c.body
    const name = String(b.name ?? '').trim()
    if (!name || name.length > 80) throw badRequest('프로젝트 이름을 입력하세요')
    let key: string
    if (b.key) {
      key = parseKey(b.key)
      if (db.projects.some((p) => p.key === key)) throw badRequest(`이미 사용 중인 키입니다: ${key}`)
    } else key = uniqueKey(deriveKey(name))
    checkChannel(b.channelId)
    const others = [...new Set<string>(Array.isArray(b.memberIds) ? b.memberIds : [])].filter((uid) => uid !== c.me.id && activeUser(uid))
    const p: Project = {
      id: newId('p_'),
      key,
      name,
      description: b.description ?? null,
      color: b.color ?? '#0ea5e9',
      channelId: b.channelId ?? null,
      ownerId: c.me.id,
      private: !!b.private,
      createdAt: now(),
      archived: false,
      memberIds: [],
      members: [{ userId: c.me.id, role: 'admin' }, ...others.map((userId) => ({ userId, role: 'member' as const }))],
      counts: { todo: 0, doing: 0, review: 0, done: 0, total: 0, overdue: 0 },
    }
    p.memberIds = p.members.map((m) => m.userId)
    db.projects.push(p)
    emitProjectChanged(p)
    return projectDTO(p, c.me)
  })

  route('GET', '/projects/:id', (c) => projectDTO(assertView(c.me, c.params.id), c.me))

  route('PATCH', '/projects/:id', (c) => {
    const p = assertManage(c.me, c.params.id)
    const b = c.body
    if (b.name !== undefined && (!String(b.name).trim() || String(b.name).trim().length > 80)) throw badRequest('프로젝트 이름을 입력하세요')
    const key = b.key !== undefined ? parseKey(b.key) : undefined
    if (key && key !== p.key && db.projects.some((x) => x.key === key)) throw badRequest(`이미 사용 중인 키입니다: ${key}`)
    checkChannel(b.channelId)
    if (b.name !== undefined) p.name = String(b.name).trim()
    if (key) p.key = key
    if (b.description !== undefined) p.description = b.description
    if (b.color !== undefined) p.color = b.color
    if (b.private !== undefined) p.private = !!b.private
    if (b.channelId !== undefined) p.channelId = b.channelId
    if (b.archived !== undefined) p.archived = !!b.archived
    emitProjectChanged(p)
    return projectDTO(p, c.me)
  })

  // 삭제는 보관이다 (설정에서 되살릴 수 있다)
  route('DELETE', '/projects/:id', (c) => {
    const p = assertManage(c.me, c.params.id)
    p.archived = true
    emitProjectChanged(p, { archived: true })
    return { ok: true }
  })

  route('POST', '/projects/:id/members', (c) => {
    const p = assertManage(c.me, c.params.id)
    const b = c.body
    const role: 'admin' | 'member' = b.role === 'admin' ? 'admin' : 'member'
    const ids = [...new Set<string>([...(Array.isArray(b.userIds) ? b.userIds : []), ...(b.userId ? [b.userId] : [])])]
    if (!ids.length) throw badRequest('추가할 사용자를 선택하세요')
    for (const uid of ids) {
      if (!activeUser(uid)) continue
      const existing = p.members.find((m) => m.userId === uid)
      if (existing) {
        if (b.userId && existing.role !== role) existing.role = role
        continue
      }
      p.members.push({ userId: uid, role })
    }
    p.memberIds = p.members.map((m) => m.userId)
    emitProjectChanged(p)
    return projectDTO(p, c.me)
  })

  const removeMember = (projectId: string, userId: string, actor: User) => {
    const p = need(getProject(projectId), '프로젝트를 찾을 수 없습니다')
    // 본인은 스스로 나갈 수 있다
    if (userId !== actor.id) assertManage(actor, projectId)
    else assertView(actor, projectId)
    if (p.ownerId === userId) throw badRequest('프로젝트 소유자는 제외할 수 없습니다')
    p.members = p.members.filter((m) => m.userId !== userId)
    p.memberIds = p.members.map((m) => m.userId)
    emitProjectChanged(p)
    return projectDTO(p, actor)
  }
  route('DELETE', '/projects/:id/members/:userId', (c) => removeMember(c.params.id, c.params.userId, c.me))
  route('DELETE', '/projects/:id/members', (c) => {
    const userId = c.query.userId ?? c.body.userId
    if (!userId) throw badRequest('제외할 사용자를 선택하세요')
    return removeMember(c.params.id, userId, c.me)
  })

  // ───────── 작업 ─────────
  route('GET', '/projects/:id/tasks', (c) => {
    const p = assertView(c.me, c.params.id)
    const f = c.query
    const text = f.q?.trim().toLowerCase()
    const num = text?.match(/^(?:[a-z]+-)?(\d+)$/)
    return db.tasks
      .filter((t) => t.projectId === p.id)
      .filter((t) => !f.status || t.status === f.status)
      .filter((t) => (!f.assigneeId ? true : f.assigneeId === 'none' ? !t.assigneeId : t.assigneeId === (f.assigneeId === 'me' ? c.me.id : f.assigneeId)))
      .filter((t) => !text || `${t.title}\n${t.description ?? ''}\n${t.labels.join(',')}`.toLowerCase().includes(text) || (!!num && t.number === Number(num[1])))
      .sort((a, b) => a.status.localeCompare(b.status) || a.position - b.position || a.createdAt - b.createdAt)
      .map((t) => taskDTO(t, p))
  })

  route('POST', '/projects/:id/tasks', (c) => {
    const p = assertView(c.me, c.params.id)
    if (p.archived) throw badRequest('보관된 프로젝트입니다')
    if (c.me.role === 'guest' && !memberRole(p, c.me.id)) throw forbidden()
    const b = c.body
    const title = String(b.title ?? '').trim()
    if (!title || title.length > 300) throw badRequest('작업 제목을 입력하세요')
    const status: TaskStatus = b.status ?? 'todo'
    const priority: Priority = b.priority ?? 'medium'
    if (!TASK_STATUSES.includes(status)) throw badRequest('상태 값이 올바르지 않습니다')
    if (!TASK_PRIORITIES.includes(priority)) throw badRequest('우선순위 값이 올바르지 않습니다')
    checkDate(b.startDate)
    checkDate(b.dueDate)
    if (b.assigneeId && !activeUser(b.assigneeId)) throw badRequest('담당자를 찾을 수 없습니다')
    const labels = b.labels === undefined ? [] : cleanLabels(b.labels)
    const ts = now()
    const number = nextNumber(p.id)
    const t: Task = {
      id: newId('t_'),
      projectId: p.id,
      number,
      key: `${p.key}-${number}`,
      title,
      description: b.description ?? null,
      status,
      priority,
      assigneeId: b.assigneeId ?? null,
      reporterId: c.me.id,
      startDate: b.startDate ?? null,
      dueDate: b.dueDate ?? null,
      position: typeof b.position === 'number' && Number.isFinite(b.position) ? b.position : b.top ? positionAt(p.id, status, 0) : endPosition(p.id, status),
      labels,
      meetingId: b.meetingId ?? null,
      createdAt: ts,
      updatedAt: ts,
      completedAt: status === 'done' ? ts : null,
      commentCount: 0,
    }
    db.tasks.push(t)
    // 담당자가 비공개 프로젝트 멤버가 아니면 자동 추가
    if (t.assigneeId && p.private && !memberRole(p, t.assigneeId)) {
      p.members.push({ userId: t.assigneeId, role: 'member' })
      p.memberIds = p.members.map((m) => m.userId)
    }
    const assignee = userName(t.assigneeId)
    postProjectBot(p, `${tr('📌 새 작업 {key} · {title}', { key: `${p.key}-${number}`, title: t.title })}\n${tr('작성: {name}', { name: c.me.name })}${assignee ? ` · ${tr('담당: {name}', { name: assignee })}` : ''}${t.dueDate ? ` · ${tr('마감: {date}', { date: t.dueDate })}` : ''}`, taskLink(t))
    emitProjectChanged(p, { taskId: t.id })
    return taskDTO(t, p)
  })

  route('GET', '/tasks/mine', (c) => {
    const rank: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 }
    return db.tasks
      .filter((t) => t.assigneeId === c.me.id && t.status !== 'done' && getProject(t.projectId)?.archived === false)
      .sort(
        (a, b) =>
          Number(!a.dueDate) - Number(!b.dueDate) || (a.dueDate ?? '').localeCompare(b.dueDate ?? '') || (rank[a.priority] ?? 3) - (rank[b.priority] ?? 3) || a.createdAt - b.createdAt,
      )
      .map((t) => {
        const p = getProject(t.projectId)!
        return { ...taskDTO(t, p), project: { id: p.id, key: p.key, name: p.name, color: p.color } }
      })
  })

  route('GET', '/tasks/:id', (c) => {
    const t = need(getTask(c.params.id), '작업을 찾을 수 없습니다')
    const p = assertView(c.me, t.projectId)
    const comments = [...(db.taskComments[t.id] ?? [])].sort((a, b) => a.createdAt - b.createdAt)
    return { ...taskDTO(t, p), project: { id: p.id, key: p.key, name: p.name, color: p.color }, comments }
  })

  route('PATCH', '/tasks/:id', (c) => {
    const t = need(getTask(c.params.id), '작업을 찾을 수 없습니다')
    const p = assertView(c.me, t.projectId)
    if (c.me.role === 'guest' && !memberRole(p, c.me.id)) throw forbidden()
    const b = c.body
    if (b.title !== undefined && (!String(b.title).trim() || String(b.title).trim().length > 300)) throw badRequest('작업 제목을 입력하세요')
    if (b.status !== undefined && !TASK_STATUSES.includes(b.status)) throw badRequest('상태 값이 올바르지 않습니다')
    if (b.priority !== undefined && !TASK_PRIORITIES.includes(b.priority)) throw badRequest('우선순위 값이 올바르지 않습니다')
    checkDate(b.startDate)
    checkDate(b.dueDate)
    if (b.assigneeId && b.assigneeId !== t.assigneeId && !activeUser(b.assigneeId)) throw badRequest('담당자를 찾을 수 없습니다')
    const labels = b.labels === undefined ? undefined : cleanLabels(b.labels)

    const prev = { status: t.status, assigneeId: t.assigneeId }
    const status: TaskStatus = b.status ?? t.status
    let position: number | undefined = typeof b.position === 'number' && Number.isFinite(b.position) ? b.position : undefined
    if (position === undefined && typeof b.index === 'number') position = positionAt(p.id, status, Math.max(0, Math.floor(b.index)), t.id)
    else if (position === undefined && b.status && b.status !== t.status) position = endPosition(p.id, status)
    const ts = now()

    if (b.title !== undefined) t.title = String(b.title).trim()
    if (b.description !== undefined) t.description = b.description
    if (b.status !== undefined) t.status = b.status
    if (b.priority !== undefined) t.priority = b.priority
    if (b.assigneeId !== undefined) t.assigneeId = b.assigneeId
    if (b.startDate !== undefined) t.startDate = b.startDate
    if (b.dueDate !== undefined) t.dueDate = b.dueDate
    if (labels !== undefined) t.labels = labels
    if (position !== undefined) t.position = position
    t.updatedAt = ts
    if (b.status && b.status !== prev.status) t.completedAt = b.status === 'done' ? ts : null

    const k = `${p.key}-${t.number}`
    if (b.assigneeId && b.assigneeId !== prev.assigneeId && p.private && !memberRole(p, b.assigneeId)) {
      p.members.push({ userId: b.assigneeId, role: 'member' })
      p.memberIds = p.members.map((m) => m.userId)
    }
    if (b.status && b.status !== prev.status && b.status === 'done') postProjectBot(p, `${tr('✅ 완료 {key} · {title}', { key: k, title: t.title })}\n${tr('처리: {name}', { name: c.me.name })}`, taskLink(t))
    emitProjectChanged(p, { taskId: t.id })
    return taskDTO(t, p)
  })

  route('DELETE', '/tasks/:id', (c) => {
    const t = need(getTask(c.params.id), '작업을 찾을 수 없습니다')
    const p = assertView(c.me, t.projectId)
    if (!isAdmin(c.me) && t.reporterId !== c.me.id && memberRole(p, c.me.id) !== 'admin' && p.ownerId !== c.me.id) throw forbidden('작성자 또는 프로젝트 관리자만 삭제할 수 있습니다')
    delete db.taskComments[t.id]
    db.tasks = db.tasks.filter((x) => x.id !== t.id)
    emitProjectChanged(p, { taskId: t.id, deleted: true })
    return { ok: true }
  })

  route('POST', '/tasks/:id/comments', (c) => {
    const t = need(getTask(c.params.id), '작업을 찾을 수 없습니다')
    const p = assertView(c.me, t.projectId)
    if (c.me.role === 'guest' && !memberRole(p, c.me.id)) throw forbidden()
    const text = String(c.body.text ?? '').trim()
    if (!text || text.length > 10000) throw badRequest('댓글 내용을 입력하세요')
    const ts = now()
    const comment: TaskComment = { id: newId('tc_'), userId: c.me.id, text, createdAt: ts }
    ;(db.taskComments[t.id] ??= []).push(comment)
    t.updatedAt = ts
    emitProjectChanged(p, { taskId: t.id })
    return comment
  })

  route('DELETE', '/tasks/:id/comments/:commentId', (c) => {
    const t = need(getTask(c.params.id), '작업을 찾을 수 없습니다')
    const p = assertView(c.me, t.projectId)
    const list = db.taskComments[t.id] ?? []
    const cm = need(
      list.find((x) => x.id === c.params.commentId),
      '댓글을 찾을 수 없습니다',
    )
    if (cm.userId !== c.me.id && !isAdmin(c.me)) throw forbidden()
    db.taskComments[t.id] = list.filter((x) => x.id !== cm.id)
    emitProjectChanged(p, { taskId: t.id })
    return { ok: true }
  })
}
