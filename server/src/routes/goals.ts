import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { insert, q, update } from '../db'
import { sendToUsers } from '../lib/realtime'
import { requireUser, type AuthUser } from '../lib/auth'
import { badRequest, newId, notFound } from '../lib/util'
import { assertCanPost, assertChannelRead, isMember } from './channels'
import { occursOn } from '../../../shared/goalSchedule'

const horizons = ['day', 'week', 'month', 'year', 'life'] as const
const bit = z.union([z.literal(0), z.literal(1)])
const time = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
  .nullable()
const fields = z.object({
  title: z.string().trim().min(1).max(200),
  note: z.string().max(4000),
  horizon: z.enum(horizons),
  date: z.iso.date(),
  onCalendar: bit.optional(),
  parentId: z.string().nullable(),
  startTime: time.optional(),
  endTime: time.optional(),
  repeatRule: z.enum(['none', 'daily', 'weekdays', 'weekly', 'monthly']).optional(),
  repeatUntil: z.iso.date().nullable().optional(),
  boardId: z.string().nullable().optional(),
  channelId: z.string().nullable().optional(),
  threadId: z.string().nullable().optional(),
})
type Draft = z.infer<typeof fields>
type Goal = Draft & { id: string; done: number }
const columns = 'id,title,note,horizon,date,parentId,done,onCalendar,startTime,endTime,repeatRule,repeatUntil,boardId,channelId,threadId'
const idParam = z.object({ id: z.string() })
function get(ownerId: string, id: string) {
  const item = q.get<Goal>(`SELECT ${columns} FROM goals WHERE ownerId=? AND id=?`, [ownerId, id])
  if (!item) throw notFound('목표를 찾을 수 없습니다')
  return item
}
function completedDates(id: string) {
  return q.all<{ date: string }>('SELECT date FROM goal_completions WHERE goalId=?', [id]).map((c) => c.date)
}
const dto = (g: Goal) => ({ ...g, completedDates: g.repeatRule !== 'none' ? completedDates(g.id) : [] })
function validate(user: AuthUser, goal: Draft, id?: string, checkDiscussion = true) {
  const rank = horizons.indexOf(goal.horizon)
  if (goal.parentId && (goal.parentId === id || horizons.indexOf(get(user.id, goal.parentId).horizon) <= rank))
    throw badRequest('더 긴 기간의 목표를 선택하세요')
  if (
    id &&
    q.all<Goal>('SELECT horizon FROM goals WHERE ownerId=? AND parentId=?', [user.id, id]).some((c) => horizons.indexOf(c.horizon) >= rank)
  )
    throw badRequest('하위 목표보다 긴 기간을 선택하세요')
  if (goal.boardId && !q.get('SELECT 1 FROM goal_boards WHERE ownerId=? AND id=?', [user.id, goal.boardId]))
    throw notFound('보드를 찾을 수 없습니다')
  if (!!goal.startTime !== !!goal.endTime || (goal.startTime && goal.endTime && goal.endTime <= goal.startTime))
    throw badRequest('같은 날의 시작·종료 시간을 순서대로 입력하세요')
  if (goal.repeatUntil && goal.repeatUntil < goal.date) throw badRequest('반복 종료일이 시작일보다 빠릅니다')
  if (
    goal.repeatRule === 'weekdays' &&
    goal.repeatUntil &&
    ![0, 1, 2].some((offset) => {
      const d = new Date(goal.date)
      d.setUTCDate(d.getUTCDate() + offset)
      return occursOn(goal, d.toISOString().slice(0, 10))
    })
  )
    throw badRequest('반복 범위에 평일이 없습니다')
  if (goal.threadId && !goal.channelId) throw badRequest('스레드의 채널을 선택하세요')
  if (goal.channelId && checkDiscussion) {
    const ch = assertChannelRead(user, goal.channelId)
    if (ch.archived || !isMember(ch.id, user.id)) throw badRequest('참여 중인 채널을 선택하세요')
    assertCanPost(user, ch, goal.threadId)
    if (
      goal.threadId &&
      !q.get('SELECT 1 FROM messages WHERE id=? AND channel_id=? AND parent_id IS NULL AND deleted=0', [goal.threadId, ch.id])
    )
      throw badRequest('이 채널의 스레드를 선택하세요')
  }
}
function normalize<T extends Draft>(g: T) {
  if (g.horizon !== 'day') Object.assign(g, { startTime: null, endTime: null, repeatRule: 'none', onCalendar: 0 })
  if (!g.repeatRule || g.repeatRule === 'none') g.repeatUntil = null
  return g
}
function prefs(owner: string) {
  return (
    q.get<{ calendarDefault: number }>('SELECT calendarDefault FROM goal_preferences WHERE ownerId=?', [owner]) ?? { calendarDefault: 0 }
  )
}
const boardName = z.object({ name: z.string().trim().min(1).max(64) })
export default async function goalRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser)
  app.get('/goals/preferences', async (req) => prefs(req.user.id))
  app.put('/goals/preferences', async (req) => {
    const { calendarDefault } = z.object({ calendarDefault: bit }).parse(req.body)
    q.run('INSERT INTO goal_preferences VALUES(?,?) ON CONFLICT(ownerId) DO UPDATE SET calendarDefault=excluded.calendarDefault', [
      req.user.id,
      calendarDefault,
    ])
    return { calendarDefault }
  })
  app.get('/goals/boards', async (req) => q.all('SELECT id,name FROM goal_boards WHERE ownerId=? ORDER BY name', [req.user.id]))
  app.post('/goals/boards', async (req) => {
    const { name } = boardName.parse(req.body)
    const id = newId('board_')
    if (!q.run('INSERT OR IGNORE INTO goal_boards VALUES(?,?,?)', [id, req.user.id, name]).changes)
      throw badRequest('같은 이름의 보드가 있습니다')
    return { id, name }
  })
  app.patch('/goals/boards/:id', async (req) => {
    const { id } = idParam.parse(req.params),
      { name } = boardName.parse(req.body)
    if (!q.get('SELECT 1 FROM goal_boards WHERE ownerId=? AND id=?', [req.user.id, id])) throw notFound()
    if (!q.run('UPDATE OR IGNORE goal_boards SET name=? WHERE ownerId=? AND id=?', [name, req.user.id, id]).changes)
      throw badRequest('같은 이름의 보드가 있습니다')
    return { id, name }
  })
  app.delete('/goals/boards/:id', async (req) => {
    const { id } = idParam.parse(req.params)
    q.tx(() => {
      if (!q.run('DELETE FROM goal_boards WHERE ownerId=? AND id=?', [req.user.id, id]).changes) throw notFound()
      q.run('UPDATE goals SET boardId=NULL WHERE ownerId=? AND boardId=?', [req.user.id, id])
    })
    return { ok: true }
  })
  app.get('/channels/:id/goals', async (req) => {
    const { id } = idParam.parse(req.params)
    assertChannelRead(req.user, id)
    const { thread } = z.object({ thread: z.string().optional() }).parse(req.query)
    return q.all('SELECT id,title,date,ownerId,threadId FROM goals WHERE channelId=? AND (? IS NULL OR threadId=?) ORDER BY date,title', [
      id,
      thread ?? null,
      thread ?? null,
    ])
  })
  app.get('/goals', async (req) => q.all<Goal>(`SELECT ${columns} FROM goals WHERE ownerId=? ORDER BY rowid`, [req.user.id]).map(dto))
  app.get('/goals/calendar', async (req) => {
    const { start, end } = z.object({ start: z.iso.date(), end: z.iso.date() }).parse(req.query)
    const first = Date.parse(start),
      last = Date.parse(end)
    if (last <= first || last - first > 366 * 86400000) throw badRequest('1년 이내의 날짜 범위를 선택하세요')
    const rows = q.all<Goal>(
      `SELECT ${columns} FROM goals WHERE ownerId=? AND horizon='day' AND onCalendar=1 AND date<? AND (date>=? OR (repeatRule<>'none' AND (repeatUntil IS NULL OR repeatUntil>=?)))`,
      [req.user.id, end, start, start],
    )
    return rows.flatMap((g) => {
      const completed = new Set(g.repeatRule === 'none' ? [] : completedDates(g.id))
      const events = []
      for (let ms = first; ms < last; ms += 86400000) {
        const date = new Date(ms).toISOString().slice(0, 10)
        if (occursOn(g, date))
          events.push({
            id: g.id,
            title: g.title,
            date,
            startTime: g.startTime,
            endTime: g.endTime,
            done: g.repeatRule === 'none' ? g.done : Number(completed.has(date)),
          })
      }
      return events
    })
  })
  app.post('/goals', async (req) => {
    const g = normalize(fields.parse(req.body))
    validate(req.user, g)
    const id = newId('goal_')
    insert('goals', { ...g, id, ownerId: req.user.id, onCalendar: g.onCalendar ?? prefs(req.user.id).calendarDefault })
    sendToUsers([req.user.id], 'goals.changed', {})
    return dto(get(req.user.id, id))
  })
  app.put('/goals/:id/occurrence', async (req) => {
    const { id } = idParam.parse(req.params),
      g = get(req.user.id, id)
    const { date, done } = z.object({ date: z.iso.date(), done: bit }).parse(req.body)
    if (g.repeatRule === 'none' || !occursOn(g, date)) throw badRequest('반복 회차를 찾을 수 없습니다')
    if (done) q.run('INSERT OR IGNORE INTO goal_completions VALUES(?,?)', [id, date])
    else q.run('DELETE FROM goal_completions WHERE goalId=? AND date=?', [id, date])
    sendToUsers([req.user.id], 'goals.changed', {})
    return dto(g)
  })
  app.patch('/goals/:id', async (req) => {
    const { id } = idParam.parse(req.params),
      current = get(req.user.id, id)
    const patch = fields.partial().extend({ done: bit.optional() }).parse(req.body)
    const g = normalize({ ...current, ...patch })
    if (patch.done !== undefined && g.repeatRule !== 'none') throw badRequest('완료할 반복 회차를 선택하세요')
    validate(req.user, g, id, g.channelId !== current.channelId || g.threadId !== current.threadId)
    q.tx(() => {
      if (g.repeatRule !== current.repeatRule && (g.repeatRule === 'none' || current.repeatRule === 'none')) {
        q.run('DELETE FROM goal_completions WHERE goalId=?', [id])
        g.done = 0
      }
      update('goals', { id, ownerId: req.user.id }, { ...fields.parse(g), done: g.done })
    })
    sendToUsers([req.user.id], 'goals.changed', {})
    return dto(get(req.user.id, id))
  })
  app.delete('/goals/:id', async (req) => {
    const { id } = idParam.parse(req.params)
    get(req.user.id, id)
    q.tx(() => {
      q.run('UPDATE goals SET parentId=NULL WHERE ownerId=? AND parentId=?', [req.user.id, id])
      q.run('DELETE FROM goal_completions WHERE goalId=?', [id])
      q.run('DELETE FROM goals WHERE ownerId=? AND id=?', [req.user.id, id])
    })
    sendToUsers([req.user.id], 'goals.changed', {})
    return { ok: true }
  })
}
