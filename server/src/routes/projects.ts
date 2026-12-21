import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { q, insert, update } from '../db'
import { AuthUser, isAdmin, requireUser } from '../lib/auth'
import { badRequest, forbidden, newId, notFound, now } from '../lib/util'
import { notifyUser } from '../services/chat'
import { queueIndex, removeFromIndex } from '../services/indexer'
import {
  assertManage,
  assertView,
  canView,
  deriveKey,
  emitProjectChanged,
  endPosition,
  getProject,
  getTask,
  memberRole,
  positionAt,
  postProjectBot,
  projectDTO,
  ProjectRow,
  STATUS_LABEL,
  TASK_PRIORITIES,
  TASK_STATUSES,
  taskDTO,
  taskLink,
  TaskRow,
  uniqueKey,
} from '../services/projects'

const dateStr = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, '날짜 형식은 YYYY-MM-DD 입니다')
  .nullable()
const keyStr = z
  .string()
  .trim()
  .transform((s) => s.toUpperCase())
  .pipe(z.string().regex(/^[A-Z]{2,6}$/, '프로젝트 키는 영문 대문자 2~6자입니다'))
const colorStr = z.string().regex(/^#[0-9a-fA-F]{3,8}$/)
const labelsArr = z.array(z.string().trim().min(1).max(30)).max(20)

const userName = (id: string | null | undefined) => (id ? (q.get<{ name: string }>('SELECT name FROM users WHERE id=?', [id])?.name ?? '') : '')
const activeUser = (id: string) => !!q.get("SELECT 1 FROM users WHERE id=? AND active=1 AND role<>'bot'", [id])

export default async function projectsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser)

  // ───────── 프로젝트 ─────────
  app.get('/projects', async (req) => {
    const { archived } = z.object({ archived: z.enum(['0', '1']).optional() }).parse(req.query)
    const rows = q.all<ProjectRow>('SELECT * FROM projects WHERE archived=? ORDER BY name COLLATE NOCASE', [archived === '1' ? 1 : 0])
    return rows.filter((p) => {
      // 비공개 프로젝트는 멤버에게만 목록에 보인다 (관리자는 직접 링크로 열람 가능)
      if (p.private) return !!memberRole(p.id, req.user.id)
      return canView(req.user, p)
    }).map((p) => projectDTO(p, req.user))
  })

  app.post('/projects', async (req) => {
    if (req.user.role === 'guest') throw forbidden('게스트는 프로젝트를 만들 수 없습니다')
    const b = z
      .object({
        name: z.string().trim().min(1).max(80),
        key: keyStr.optional().or(z.literal('').transform(() => undefined)),
        description: z.string().max(5000).nullable().optional(),
        color: colorStr.optional(),
        private: z.boolean().default(false),
        memberIds: z.array(z.string()).default([]),
        channelId: z.string().nullable().optional(),
      })
      .parse(req.body)
    let key: string
    if (b.key) {
      if (q.get('SELECT 1 FROM projects WHERE key=?', [b.key])) throw badRequest(`이미 사용 중인 키입니다: ${b.key}`)
      key = b.key
    } else key = uniqueKey(deriveKey(b.name))
    if (b.channelId && !q.get("SELECT 1 FROM channels WHERE id=? AND kind IN ('public','private')", [b.channelId])) throw badRequest('연결할 채널을 찾을 수 없습니다')
    const id = newId('p_')
    q.tx(() => {
      insert('projects', {
        id,
        key,
        name: b.name,
        description: b.description ?? null,
        color: b.color ?? '#0ea5e9',
        channel_id: b.channelId ?? null,
        owner_id: req.user.id,
        private: b.private ? 1 : 0,
        task_seq: 0,
        created_at: now(),
      })
      q.run('INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,?)', [id, req.user.id, 'admin'])
      for (const uid of new Set(b.memberIds)) {
        if (uid !== req.user.id && activeUser(uid)) q.run('INSERT OR IGNORE INTO project_members(project_id,user_id,role) VALUES(?,?,?)', [id, uid, 'member'])
      }
    })
    const p = getProject(id)!
    for (const uid of b.memberIds) {
      if (uid !== req.user.id && activeUser(uid))
        notifyUser(uid, { kind: 'project', title: `프로젝트에 추가되었습니다: ${p.name}`, body: `${req.user.name}님이 추가했습니다`, link: `/projects/${id}` })
    }
    emitProjectChanged(p)
    return projectDTO(p, req.user)
  })

  app.get('/projects/:id', async (req) => {
    const p = assertView(req.user, (req.params as { id: string }).id)
    return projectDTO(p, req.user)
  })

  app.patch('/projects/:id', async (req) => {
    const { id } = req.params as { id: string }
    const p = assertManage(req.user, id)
    const b = z
      .object({
        name: z.string().trim().min(1).max(80).optional(),
        key: keyStr.optional(),
        description: z.string().max(5000).nullable().optional(),
        color: colorStr.optional(),
        private: z.boolean().optional(),
        channelId: z.string().nullable().optional(),
        archived: z.boolean().optional(),
      })
      .parse(req.body)
    if (b.key && b.key !== p.key && q.get('SELECT 1 FROM projects WHERE key=?', [b.key])) throw badRequest(`이미 사용 중인 키입니다: ${b.key}`)
    if (b.channelId && !q.get("SELECT 1 FROM channels WHERE id=? AND kind IN ('public','private')", [b.channelId])) throw badRequest('연결할 채널을 찾을 수 없습니다')
    update('projects', { id }, {
      name: b.name,
      key: b.key,
      description: b.description,
      color: b.color,
      private: b.private,
      channel_id: b.channelId,
      archived: b.archived,
    })
    const np = getProject(id)!
    if (b.key && b.key !== p.key) for (const t of q.all<{ id: string }>('SELECT id FROM tasks WHERE project_id=?', [id])) queueIndex('task', t.id, 2000)
    // 공개 → 비공개 전환 시 이전 열람자도 갱신하도록 양쪽 모두 알림
    emitProjectChanged(p)
    if (p.private !== np.private) emitProjectChanged(np)
    return projectDTO(np, req.user)
  })

  app.delete('/projects/:id', async (req) => {
    const { id } = req.params as { id: string }
    const p = assertManage(req.user, id)
    update('projects', { id }, { archived: 1 })
    emitProjectChanged(p, { archived: true })
    return { ok: true }
  })

  app.post('/projects/:id/members', async (req) => {
    const { id } = req.params as { id: string }
    const p = assertManage(req.user, id)
    const b = z
      .object({ userId: z.string().optional(), userIds: z.array(z.string()).optional(), role: z.enum(['admin', 'member']).default('member') })
      .parse(req.body)
    const ids = [...new Set([...(b.userIds ?? []), ...(b.userId ? [b.userId] : [])])]
    if (!ids.length) throw badRequest('추가할 사용자를 선택하세요')
    for (const uid of ids) {
      if (!activeUser(uid)) continue
      const existing = memberRole(id, uid)
      if (existing) {
        if (b.userId && existing !== b.role) q.run('UPDATE project_members SET role=? WHERE project_id=? AND user_id=?', [b.role, id, uid])
        continue
      }
      q.run('INSERT INTO project_members(project_id,user_id,role) VALUES(?,?,?)', [id, uid, b.role])
      if (uid !== req.user.id)
        notifyUser(uid, { kind: 'project', title: `프로젝트에 추가되었습니다: ${p.name}`, body: `${req.user.name}님이 추가했습니다`, link: `/projects/${id}` })
    }
    emitProjectChanged(p)
    return projectDTO(getProject(id)!, req.user)
  })

  const removeMember = async (projectId: string, userId: string, actor: AuthUser) => {
    const p = getProject(projectId)
    if (!p) throw notFound('프로젝트를 찾을 수 없습니다')
    // 본인은 스스로 나갈 수 있다
    if (userId !== actor.id) assertManage(actor, projectId)
    else assertView(actor, projectId)
    if (p.owner_id === userId) throw badRequest('프로젝트 소유자는 제외할 수 없습니다')
    emitProjectChanged(p) // 제외되는 사람도 갱신을 받도록 삭제 전에 전송
    q.run('DELETE FROM project_members WHERE project_id=? AND user_id=?', [projectId, userId])
    return projectDTO(getProject(projectId)!, actor)
  }
  app.delete('/projects/:id/members/:userId', async (req) => {
    const { id, userId } = req.params as { id: string; userId: string }
    return removeMember(id, userId, req.user)
  })
  app.delete('/projects/:id/members', async (req) => {
    const { id } = req.params as { id: string }
    const { userId } = z.object({ userId: z.string() }).parse({ ...(req.query as object), ...((req.body as object) ?? {}) })
    return removeMember(id, userId, req.user)
  })

  // ───────── 작업 ─────────
  app.get('/projects/:id/tasks', async (req) => {
    const { id } = req.params as { id: string }
    const p = assertView(req.user, id)
    const f = z
      .object({ status: z.enum(TASK_STATUSES).optional(), assigneeId: z.string().optional(), q: z.string().optional() })
      .parse(req.query)
    const where = ['project_id=?']
    const params: unknown[] = [id]
    if (f.status) (where.push('status=?'), params.push(f.status))
    if (f.assigneeId === 'none') where.push('assignee_id IS NULL')
    else if (f.assigneeId) (where.push('assignee_id=?'), params.push(f.assigneeId === 'me' ? req.user.id : f.assigneeId))
    if (f.q?.trim()) {
      const like = `%${f.q.trim()}%`
      const num = f.q.trim().match(/^(?:[A-Za-z]+-)?(\d+)$/)
      where.push(`(title LIKE ? OR description LIKE ? OR labels LIKE ?${num ? ' OR number=?' : ''})`)
      params.push(like, like, like, ...(num ? [Number(num[1])] : []))
    }
    const rows = q.all<TaskRow>(`SELECT * FROM tasks WHERE ${where.join(' AND ')} ORDER BY status, position, created_at`, params)
    return rows.map((t) => taskDTO(t, p.key))
  })

  app.post('/projects/:id/tasks', async (req) => {
    const { id } = req.params as { id: string }
    const p = assertView(req.user, id)
    if (p.archived) throw badRequest('보관된 프로젝트입니다')
    if (req.user.role === 'guest' && !memberRole(id, req.user.id)) throw forbidden()
    const b = z
      .object({
        title: z.string().trim().min(1).max(300),
        description: z.string().max(20000).nullable().optional(),
        status: z.enum(TASK_STATUSES).default('todo'),
        priority: z.enum(TASK_PRIORITIES).default('medium'),
        assigneeId: z.string().nullable().optional(),
        startDate: dateStr.optional(),
        dueDate: dateStr.optional(),
        labels: labelsArr.optional(),
        position: z.number().finite().optional(),
        top: z.boolean().optional(),
        meetingId: z.string().nullable().optional(),
      })
      .parse(req.body)
    if (b.assigneeId && !activeUser(b.assigneeId)) throw badRequest('담당자를 찾을 수 없습니다')
    const taskId = newId('t_')
    const ts = now()
    const number = q.tx(() => {
      q.run('UPDATE projects SET task_seq=task_seq+1 WHERE id=?', [id])
      const n = q.get<{ task_seq: number }>('SELECT task_seq FROM projects WHERE id=?', [id])!.task_seq
      const position = b.position ?? (b.top ? positionAt(id, b.status, 0) : endPosition(id, b.status))
      insert('tasks', {
        id: taskId,
        project_id: id,
        number: n,
        title: b.title,
        description: b.description ?? null,
        status: b.status,
        priority: b.priority,
        assignee_id: b.assigneeId ?? null,
        reporter_id: req.user.id,
        start_date: b.startDate ?? null,
        due_date: b.dueDate ?? null,
        position,
        labels: b.labels?.length ? JSON.stringify([...new Set(b.labels)]) : null,
        meeting_id: b.meetingId ?? null,
        created_at: ts,
        updated_at: ts,
        completed_at: b.status === 'done' ? ts : null,
      })
      return n
    })
    const t = getTask(taskId)!
    queueIndex('task', taskId, 500)
    // 담당자가 비공개 프로젝트 멤버가 아니면 자동 추가
    if (t.assignee_id && p.private && !memberRole(id, t.assignee_id)) q.run('INSERT OR IGNORE INTO project_members(project_id,user_id,role) VALUES(?,?,?)', [id, t.assignee_id, 'member'])
    if (t.assignee_id && t.assignee_id !== req.user.id) {
      notifyUser(t.assignee_id, {
        kind: 'task',
        title: `작업이 배정되었습니다: ${p.key}-${number}`,
        body: `${t.title} · ${req.user.name}`,
        link: taskLink(t),
      })
    }
    const assignee = userName(t.assignee_id)
    postProjectBot(p, `📌 새 작업 ${p.key}-${number} · ${t.title}\n작성: ${req.user.name}${assignee ? ` · 담당: ${assignee}` : ''}${t.due_date ? ` · 마감: ${t.due_date}` : ''}`, taskLink(t))
    emitProjectChanged(p, { taskId })
    return taskDTO(t, p.key)
  })

  app.get('/tasks/mine', async (req) => {
    const rows = q.all<TaskRow & { pkey: string; pname: string; pcolor: string }>(
      `SELECT t.*, p.key AS pkey, p.name AS pname, p.color AS pcolor FROM tasks t JOIN projects p ON p.id=t.project_id
        WHERE t.assignee_id=? AND t.status<>'done' AND p.archived=0
        ORDER BY t.due_date IS NULL, t.due_date, CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, t.created_at`,
      [req.user.id],
    )
    return rows.map((t) => ({ ...taskDTO(t, t.pkey), project: { id: t.project_id, key: t.pkey, name: t.pname, color: t.pcolor } }))
  })

  app.get('/tasks/:id', async (req) => {
    const t = getTask((req.params as { id: string }).id)
    if (!t) throw notFound('작업을 찾을 수 없습니다')
    const p = assertView(req.user, t.project_id)
    const comments = q.all<{ id: string; user_id: string; text: string; created_at: number }>(
      'SELECT * FROM task_comments WHERE task_id=? ORDER BY created_at',
      [t.id],
    )
    return {
      ...taskDTO(t, p.key),
      project: { id: p.id, key: p.key, name: p.name, color: p.color },
      comments: comments.map((c) => ({ id: c.id, userId: c.user_id, text: c.text, createdAt: c.created_at })),
    }
  })

  app.patch('/tasks/:id', async (req) => {
    const { id } = req.params as { id: string }
    const t = getTask(id)
    if (!t) throw notFound('작업을 찾을 수 없습니다')
    const p = assertView(req.user, t.project_id)
    if (req.user.role === 'guest' && !memberRole(p.id, req.user.id)) throw forbidden()
    const b = z
      .object({
        title: z.string().trim().min(1).max(300).optional(),
        description: z.string().max(20000).nullable().optional(),
        status: z.enum(TASK_STATUSES).optional(),
        priority: z.enum(TASK_PRIORITIES).optional(),
        assigneeId: z.string().nullable().optional(),
        startDate: dateStr.optional(),
        dueDate: dateStr.optional(),
        labels: labelsArr.optional(),
        position: z.number().finite().optional(),
        index: z.number().int().min(0).optional(), // 대상 컬럼 내 위치 (서버가 이웃 사이 값 계산)
      })
      .parse(req.body)
    if (b.assigneeId && b.assigneeId !== t.assignee_id && !activeUser(b.assigneeId)) throw badRequest('담당자를 찾을 수 없습니다')
    const status = b.status ?? t.status
    let position: number | undefined = b.position
    if (position === undefined && b.index !== undefined) position = positionAt(p.id, status, b.index, t.id)
    else if (position === undefined && b.status && b.status !== t.status) position = endPosition(p.id, status)
    const ts = now()
    update('tasks', { id }, {
      title: b.title,
      description: b.description,
      status: b.status,
      priority: b.priority,
      assignee_id: b.assigneeId,
      start_date: b.startDate,
      due_date: b.dueDate,
      labels: b.labels === undefined ? undefined : b.labels.length ? JSON.stringify([...new Set(b.labels)]) : null,
      position,
      updated_at: ts,
      completed_at: b.status && b.status !== t.status ? (b.status === 'done' ? ts : null) : undefined,
    })
    const nt = getTask(id)!
    const contentChanged = b.title !== undefined || b.description !== undefined || b.status !== undefined || b.assigneeId !== undefined || b.dueDate !== undefined
    if (contentChanged) queueIndex('task', id, 2000)

    const k = `${p.key}-${t.number}`
    if (b.assigneeId && b.assigneeId !== t.assignee_id) {
      if (p.private && !memberRole(p.id, b.assigneeId)) q.run('INSERT OR IGNORE INTO project_members(project_id,user_id,role) VALUES(?,?,?)', [p.id, b.assigneeId, 'member'])
      if (b.assigneeId !== req.user.id)
        notifyUser(b.assigneeId, { kind: 'task', title: `작업이 배정되었습니다: ${k}`, body: `${nt.title} · ${req.user.name}`, link: taskLink(nt) })
    }
    if (b.status && b.status !== t.status) {
      if (b.status === 'done') postProjectBot(p, `✅ 완료 ${k} · ${nt.title}\n처리: ${req.user.name}`, taskLink(nt))
      // 담당자/작성자에게 상태 변경 알림 (본인 제외)
      for (const uid of new Set([nt.assignee_id, nt.reporter_id])) {
        if (uid && uid !== req.user.id)
          notifyUser(uid, { kind: 'task', title: `${k} 상태 변경: ${STATUS_LABEL[b.status]}`, body: `${nt.title} · ${req.user.name}`, link: taskLink(nt) })
      }
    }
    emitProjectChanged(p, { taskId: id })
    return taskDTO(nt, p.key)
  })

  app.delete('/tasks/:id', async (req) => {
    const { id } = req.params as { id: string }
    const t = getTask(id)
    if (!t) throw notFound('작업을 찾을 수 없습니다')
    const p = assertView(req.user, t.project_id)
    const role = memberRole(p.id, req.user.id)
    if (!isAdmin(req.user) && t.reporter_id !== req.user.id && role !== 'admin' && p.owner_id !== req.user.id)
      throw forbidden('작성자 또는 프로젝트 관리자만 삭제할 수 있습니다')
    q.tx(() => {
      q.run('DELETE FROM task_comments WHERE task_id=?', [id])
      q.run('DELETE FROM tasks WHERE id=?', [id])
    })
    removeFromIndex('task', id)
    emitProjectChanged(p, { taskId: id, deleted: true })
    return { ok: true }
  })

  app.post('/tasks/:id/comments', async (req) => {
    const { id } = req.params as { id: string }
    const t = getTask(id)
    if (!t) throw notFound('작업을 찾을 수 없습니다')
    const p = assertView(req.user, t.project_id)
    if (req.user.role === 'guest' && !memberRole(p.id, req.user.id)) throw forbidden()
    const b = z.object({ text: z.string().trim().min(1).max(10000) }).parse(req.body)
    const cid = newId('tc_')
    const ts = now()
    insert('task_comments', { id: cid, task_id: id, user_id: req.user.id, text: b.text, created_at: ts })
    q.run('UPDATE tasks SET updated_at=? WHERE id=?', [ts, id])
    queueIndex('task', id, 2000)
    const targets = new Set<string>()
    if (t.assignee_id) targets.add(t.assignee_id)
    if (t.reporter_id) targets.add(t.reporter_id)
    for (const r of q.all<{ user_id: string }>('SELECT DISTINCT user_id FROM task_comments WHERE task_id=?', [id])) targets.add(r.user_id)
    targets.delete(req.user.id)
    for (const uid of targets) {
      notifyUser(uid, { kind: 'task', title: `${req.user.name} · ${p.key}-${t.number} 댓글`, body: b.text.slice(0, 140), link: taskLink(t) })
    }
    emitProjectChanged(p, { taskId: id })
    return { id: cid, userId: req.user.id, text: b.text, createdAt: ts }
  })

  app.delete('/tasks/:id/comments/:commentId', async (req) => {
    const { id, commentId } = req.params as { id: string; commentId: string }
    const t = getTask(id)
    if (!t) throw notFound('작업을 찾을 수 없습니다')
    const p = assertView(req.user, t.project_id)
    const c = q.get<{ user_id: string }>('SELECT user_id FROM task_comments WHERE id=? AND task_id=?', [commentId, id])
    if (!c) throw notFound('댓글을 찾을 수 없습니다')
    if (c.user_id !== req.user.id && !isAdmin(req.user)) throw forbidden()
    q.run('DELETE FROM task_comments WHERE id=?', [commentId])
    queueIndex('task', id, 2000)
    emitProjectChanged(p, { taskId: id })
    return { ok: true }
  })
}
