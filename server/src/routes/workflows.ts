import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { insert, q, parseJSON, update } from '../db'
import { AuthUser, audit, isAdmin, requireUser } from '../lib/auth'
import { badRequest, forbidden, newId, notFound, now } from '../lib/util'
import { nextScheduled, runWorkflow, Step, Trigger, WorkflowRow } from '../services/workflows'
import { parseWhen } from '../services/reminders'
import { assertChannelRead, assertChannelWrite } from './channels'

const triggerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('message'), channelId: z.string(), contains: z.string().max(100).optional() }),
  z.object({ type: z.literal('reaction'), channelId: z.string(), emoji: z.string().min(1).max(40) }),
  z.object({ type: z.literal('member_joined'), channelId: z.string() }),
  z.object({ type: z.literal('schedule'), time: z.string().regex(/^\d{1,2}:\d{2}$/), days: z.array(z.number().int().min(0).max(6)).min(1) }),
  z.object({ type: z.literal('manual'), channelId: z.string().nullable().optional() }),
])
const stepSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('send_message'), channelId: z.string(), text: z.string().min(1).max(4000), inThread: z.boolean().optional() }),
  z.object({ type: z.literal('send_dm'), to: z.string(), text: z.string().min(1).max(4000) }),
  z.object({ type: z.literal('reminder'), when: z.string().min(1).max(60), text: z.string().min(1).max(500) }),
  z.object({ type: z.literal('list_item'), channelId: z.string(), title: z.string().min(1).max(300), assignToTrigger: z.boolean().optional() }),
  z.object({ type: z.literal('http'), url: z.string().url(), secret: z.string().max(200).optional(), postReply: z.boolean().optional() }),
])
const bodySchema = z.object({ name: z.string().trim().min(1).max(80), enabled: z.boolean().default(true), trigger: triggerSchema, steps: z.array(stepSchema).min(1).max(10) })

const dto = (w: WorkflowRow, user: AuthUser) => ({
  id: w.id,
  name: w.name,
  enabled: !!w.enabled,
  trigger: parseJSON<Trigger>(w.trigger, { type: 'manual' }),
  steps: parseJSON<Step[]>(w.steps, []).map((s) => (s.type === 'http' && s.secret ? { ...s, secret: '••••••••' } : s)),
  createdBy: w.created_by,
  createdAt: w.created_at,
  updatedAt: w.updated_at,
  lastRunAt: w.last_run_at,
  runCount: w.run_count,
  nextRunAt: w.next_run_at,
  canEdit: w.created_by === user.id || isAdmin(user),
})

/** 만드는 사람이 실제로 할 수 있는 일만 워크플로로 만들 수 있다 */
function validate(user: AuthUser, t: Trigger, steps: Step[]) {
  if ('channelId' in t && t.channelId) assertChannelRead(user, t.channelId)
  for (const s of steps) {
    if (s.type === 'send_message' || s.type === 'list_item') assertChannelWrite(user, s.channelId)
    if (s.type === 'http' && !isAdmin(user)) throw forbidden('외부 URL 호출 단계는 관리자만 넣을 수 있습니다')
    if (s.type === 'reminder' && !parseWhen(s.when)) throw badRequest(`리마인더 시각을 알아듣지 못했습니다: ${s.when}`)
    if (s.type === 'send_dm' && s.to !== 'trigger_user' && !q.get('SELECT 1 FROM users WHERE id=? AND active=1', [s.to])) throw badRequest('DM 받을 사람이 없습니다')
  }
  if ((t.type === 'schedule' || t.type === 'manual') && steps.some((s) => s.type === 'reminder' || (s.type === 'send_dm' && s.to === 'trigger_user')) && t.type === 'schedule')
    throw badRequest('예약 실행에는 "실행한 사람"이 없어 그 사람에게 DM·리마인더를 보낼 수 없습니다')
}

export default async function workflowRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser)

  const get = (id: string) => {
    const w = q.get<WorkflowRow>('SELECT * FROM workflows WHERE id=?', [id])
    if (!w) throw notFound('워크플로를 찾을 수 없습니다')
    return w
  }
  const assertEdit = (w: WorkflowRow, user: AuthUser) => {
    if (w.created_by !== user.id && !isAdmin(user)) throw forbidden('만든 사람이나 관리자만 고칠 수 있습니다')
  }

  app.get('/workflows', async (req) => q.all<WorkflowRow>('SELECT * FROM workflows ORDER BY name').map((w) => dto(w, req.user)))

  app.post('/workflows', async (req) => {
    if (req.user.role === 'guest') throw forbidden()
    const b = bodySchema.parse(req.body)
    validate(req.user, b.trigger, b.steps)
    const id = newId('wf_')
    insert('workflows', {
      id,
      name: b.name,
      enabled: b.enabled ? 1 : 0,
      trigger: b.trigger,
      steps: b.steps,
      created_by: req.user.id,
      created_at: now(),
      updated_at: now(),
      next_run_at: b.trigger.type === 'schedule' ? nextScheduled(b.trigger) : null,
    })
    audit(req.user.id, 'workflow.create', id, { name: b.name })
    return dto(get(id), req.user)
  })

  app.put('/workflows/:id', async (req) => {
    const w = get((req.params as { id: string }).id)
    assertEdit(w, req.user)
    const b = bodySchema.parse(req.body)
    // 가려진 비밀값은 그대로 둔다
    const old = parseJSON<Step[]>(w.steps, [])
    b.steps = b.steps.map((s, i) => (s.type === 'http' && s.secret === '••••••••' ? { ...s, secret: (old[i] as any)?.secret } : s))
    validate(req.user, b.trigger, b.steps)
    update('workflows', { id: w.id }, {
      name: b.name,
      enabled: b.enabled ? 1 : 0,
      trigger: b.trigger,
      steps: b.steps,
      updated_at: now(),
      next_run_at: b.trigger.type === 'schedule' ? nextScheduled(b.trigger) : null,
    })
    return dto(get(w.id), req.user)
  })

  app.patch('/workflows/:id', async (req) => {
    const w = get((req.params as { id: string }).id)
    assertEdit(w, req.user)
    const b = z.object({ enabled: z.boolean() }).parse(req.body)
    update('workflows', { id: w.id }, { enabled: b.enabled ? 1 : 0, updated_at: now() })
    return dto(get(w.id), req.user)
  })

  app.delete('/workflows/:id', async (req) => {
    const w = get((req.params as { id: string }).id)
    assertEdit(w, req.user)
    q.tx(() => {
      q.run('DELETE FROM workflow_runs WHERE workflow_id=?', [w.id])
      q.run('DELETE FROM workflows WHERE id=?', [w.id])
    })
    audit(req.user.id, 'workflow.delete', w.id, { name: w.name })
    return { ok: true }
  })

  app.post('/workflows/:id/run', async (req) => {
    const w = get((req.params as { id: string }).id)
    const t = parseJSON<Trigger>(w.trigger, { type: 'manual' })
    if (t.type === 'manual' && t.channelId) assertChannelRead(req.user, t.channelId)
    else assertEdit(w, req.user) // 수동이 아닌 워크플로는 만든 사람만 시험 실행
    if (!w.enabled) throw badRequest('꺼진 워크플로입니다')
    const b = z.object({ channelId: z.string().nullable().optional(), text: z.string().max(4000).optional() }).parse(req.body ?? {})
    const channelId = b.channelId ?? ('channelId' in t ? (t.channelId ?? null) : null)
    return runWorkflow(w, { userId: req.user.id, channelId, messageId: null, parentId: null, text: b.text ?? '', emoji: '' })
  })

  app.get('/workflows/:id/runs', async (req) => {
    const w = get((req.params as { id: string }).id)
    assertEdit(w, req.user)
    return q
      .all<{ id: string; started_at: number; finished_at: number | null; status: string; log: string | null }>('SELECT * FROM workflow_runs WHERE workflow_id=? ORDER BY started_at DESC LIMIT 50', [w.id])
      .map((r) => ({ id: r.id, startedAt: r.started_at, finishedAt: r.finished_at, status: r.status, log: r.log }))
  })
}
