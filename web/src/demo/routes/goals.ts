/**
 * 목표 · 보드 · 설정 (server/src/routes/goals.ts 와 같은 경로 · 응답 모양 · 오류 문구)
 * 맡은 경로: /goals*, /channels/:id/goals
 * 자료: db.ext.goals[userId] · db.ext.goalBoards[userId] · db.ext.goalPrefs[userId] (seed/goals.ts 가 처음 값을 넣는다)
 */
import type { User } from '../../lib/types'
import { assertCanPost, assertChannelRead } from '../chat'
import { db, need } from '../db'
import { publish } from '../rt'
import { route } from '../router'
import { badRequest, newId, notFound } from '../util'
import { occursOn, periods, type Goal } from '../../pages/goals/model'

type Board = { id: string; name: string }

function list(userId: string) {
  const users = (db.ext.goals ??= {}) as Record<string, Goal[]>
  return users[userId] ??= []
}
function boards(userId: string) {
  const users = (db.ext.goalBoards ??= {}) as Record<string, Board[]>
  return users[userId] ??= []
}
function prefs(userId: string) {
  const users = (db.ext.goalPrefs ??= {}) as Record<string, { calendarDefault: number }>
  return users[userId] ?? { calendarDefault: 0 }
}
const getGoal = (userId: string, id: string) => need(list(userId).find(g => g.id === id), '목표를 찾을 수 없습니다')
/** 서버의 dto: 반복 목표만 완료한 날짜 목록을 붙인다 */
const dto = (g: Goal): Goal => ({ ...g, completedDates: g.repeatRule && g.repeatRule !== 'none' ? (g.completedDates ?? []) : [] })
const bit = (v: unknown) => (v ? 1 : 0)
const changed = () => publish('goals.changed', {})

/** 하루 목표가 아니면 시간 · 반복 · 캘린더 표시를 지운다 */
function normalize(g: Goal) {
  if (g.horizon !== 'day') Object.assign(g, { startTime: null, endTime: null, repeatRule: 'none', onCalendar: 0 })
  if (!g.repeatRule || g.repeatRule === 'none') g.repeatUntil = null
  return g
}
function validate(user: User, goal: Goal, rows: Goal[], checkDiscussion = true) {
  const rank = (g: Goal) => periods.findIndex(p => p.key === g.horizon)
  if (!goal.title?.trim()) throw badRequest('제목을 입력하세요')
  if (goal.parentId && !rows.some(p => p.id === goal.parentId && p.id !== goal.id && rank(p) > rank(goal)))
    throw badRequest('더 긴 기간의 목표를 선택하세요')
  if (rows.some(c => c.parentId === goal.id && rank(c) >= rank(goal))) throw badRequest('하위 목표보다 긴 기간을 선택하세요')
  if (goal.boardId && !boards(user.id).some(b => b.id === goal.boardId)) throw notFound('보드를 찾을 수 없습니다')
  if (!!goal.startTime !== !!goal.endTime || (goal.startTime && goal.endTime && goal.endTime <= goal.startTime))
    throw badRequest('같은 날의 시작·종료 시간을 순서대로 입력하세요')
  if (goal.repeatUntil && goal.repeatUntil < goal.date) throw badRequest('반복 종료일이 시작일보다 빠릅니다')
  if (goal.threadId && !goal.channelId) throw badRequest('스레드의 채널을 선택하세요')
  if (goal.channelId && checkDiscussion) {
    const ch = assertChannelRead(user, goal.channelId)
    if (ch.archived || !ch.members[user.id]) throw badRequest('참여 중인 채널을 선택하세요')
    assertCanPost(user, ch, goal.threadId)
    if (goal.threadId && !db.messages.some(m => m.id === goal.threadId && m.channelId === ch.id && !m.parentId && !m.deleted))
      throw badRequest('이 채널의 스레드를 선택하세요')
  }
}
function boardName(body: any) {
  const name = typeof body?.name === 'string' ? body.name.trim() : ''
  if (!name || name.length > 64) throw badRequest('보드 이름을 1~64자로 입력하세요')
  return name
}

/** 'YYYY-MM-DD' 를 하루씩 (서버처럼 UTC 로 세어 서머타임에 날이 빠지지 않게) */
function* days(start: string, end: string) {
  for (let ms = Date.parse(start); ms < Date.parse(end); ms += 86400000) yield new Date(ms).toISOString().slice(0, 10)
}

export function registerGoals() {
  // ───────── 설정 · 보드 ─────────
  route('GET', '/goals/preferences', c => prefs(c.me.id))
  route('PUT', '/goals/preferences', c => {
    const calendarDefault = bit(c.body.calendarDefault)
    ;(db.ext.goalPrefs ??= {})[c.me.id] = { calendarDefault }
    return { calendarDefault }
  })
  route('GET', '/goals/boards', c => [...boards(c.me.id)].sort((a, b) => a.name.localeCompare(b.name)))
  route('POST', '/goals/boards', c => {
    const name = boardName(c.body)
    const rows = boards(c.me.id)
    if (rows.some(b => b.name === name)) throw badRequest('같은 이름의 보드가 있습니다')
    const board = { id: newId('board_'), name }
    rows.push(board)
    return board
  })
  route('PATCH', '/goals/boards/:id', c => {
    const name = boardName(c.body)
    const rows = boards(c.me.id)
    const board = need(rows.find(b => b.id === c.params.id))
    if (rows.some(b => b.name === name && b.id !== board.id)) throw badRequest('같은 이름의 보드가 있습니다')
    board.name = name
    return board
  })
  route('DELETE', '/goals/boards/:id', c => {
    const rows = boards(c.me.id)
    const board = need(rows.find(b => b.id === c.params.id))
    rows.splice(rows.indexOf(board), 1)
    for (const g of list(c.me.id)) if (g.boardId === board.id) g.boardId = null
    return { ok: true }
  })

  // ───────── 채널 · 스레드에 연결된 목표 (모든 사람의 것) ─────────
  route('GET', '/channels/:id/goals', c => {
    assertChannelRead(c.me, c.params.id)
    const thread = c.query.thread ?? null
    const all = Object.entries((db.ext.goals ?? {}) as Record<string, Goal[]>).flatMap(([ownerId, rows]) => rows.map(g => ({ ...g, ownerId })))
    return all
      .filter(g => g.channelId === c.params.id && (thread === null || g.threadId === thread))
      .sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title))
      .map(g => ({ id: g.id, title: g.title, date: g.date, ownerId: g.ownerId, threadId: g.threadId ?? null }))
  })

  // ───────── 목표 ─────────
  route('GET', '/goals', c => list(c.me.id).map(dto))
  route('GET', '/goals/calendar', c => {
    const { start, end } = c.query
    if (!start || !end || Date.parse(end) <= Date.parse(start) || Date.parse(end) - Date.parse(start) > 366 * 86400000)
      throw badRequest('1년 이내의 날짜 범위를 선택하세요')
    return list(c.me.id)
      .filter(g => g.horizon === 'day' && g.onCalendar)
      .flatMap(g => {
        const done = new Set(g.completedDates ?? [])
        return [...days(start, end)].filter(date => occursOn(g, date)).map(date => ({
          id: g.id,
          title: g.title,
          date,
          startTime: g.startTime ?? null,
          endTime: g.endTime ?? null,
          done: !g.repeatRule || g.repeatRule === 'none' ? g.done : Number(done.has(date)),
        }))
      })
  })
  route('POST', '/goals', c => {
    const rows = list(c.me.id)
    const goal = normalize({
      repeatRule: 'none',
      startTime: null,
      endTime: null,
      repeatUntil: null,
      boardId: null,
      channelId: null,
      threadId: null,
      ...c.body,
      title: String(c.body.title ?? '').trim(),
      note: c.body.note ?? '',
      onCalendar: c.body.onCalendar ?? prefs(c.me.id).calendarDefault,
      id: newId('goal_'),
      done: 0,
    } as Goal)
    validate(c.me, goal, rows)
    rows.push(goal)
    changed()
    return dto(goal)
  })
  route('PUT', '/goals/:id/occurrence', c => {
    const goal = getGoal(c.me.id, c.params.id)
    const date = String(c.body.date ?? '')
    if (!goal.repeatRule || goal.repeatRule === 'none' || !occursOn(goal, date)) throw badRequest('반복 회차를 찾을 수 없습니다')
    const dates = new Set(goal.completedDates ?? [])
    if (c.body.done) dates.add(date)
    else dates.delete(date)
    goal.completedDates = [...dates].sort()
    changed()
    return dto(goal)
  })
  route('PATCH', '/goals/:id', c => {
    const rows = list(c.me.id)
    const goal = getGoal(c.me.id, c.params.id)
    const next = normalize({ ...goal, ...c.body, id: goal.id })
    if (c.body.done !== undefined && next.repeatRule !== 'none') throw badRequest('완료할 반복 회차를 선택하세요')
    validate(c.me, next, rows, next.channelId !== goal.channelId || next.threadId !== goal.threadId)
    const was = goal.repeatRule ?? 'none'
    if (next.repeatRule !== was && (next.repeatRule === 'none' || was === 'none')) {
      next.completedDates = []
      next.done = 0
    }
    Object.assign(goal, next)
    changed()
    return dto(goal)
  })
  route('DELETE', '/goals/:id', c => {
    const rows = list(c.me.id)
    const goal = getGoal(c.me.id, c.params.id)
    rows.splice(rows.indexOf(goal), 1)
    for (const g of rows) if (g.parentId === goal.id) g.parentId = null
    changed()
    return { ok: true }
  })
}
