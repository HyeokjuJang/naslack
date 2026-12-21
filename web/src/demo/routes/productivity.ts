/**
 * 메시지 보조 기능: 캔버스 · 채널 리스트 · 예약 메시지 · 리마인더 · 웹훅 · 워크플로 · 슬래시 명령 · AI 요약/번역
 * (server/src/routes/canvas.ts, productivity.ts, webhooks.ts, workflows.ts 와 같은 응답 모양 · 오류 문구)
 * 맡은 경로: /channels/:id/canvas, /channels/:id/list, /list/:id, /scheduled*, /reminders*, /channels/:id/webhooks, /webhooks/:id*, /workflows*, /commands, /ai/*
 * 투표(/polls, /messages/:id/vote)는 routes/messages.ts 에 있다.
 */
import { ApiError } from '../../lib/api'
import { shareOrigin } from '../../lib/runtime'
import type { Reminder, ScheduledMessage, User } from '../../lib/types'
import { addMember, assertCanPost, assertChannelRead, assertChannelWrite, getOrCreateDm, isChannelAdmin, messageDTO, notifyMe, plainText, postMessage } from '../chat'
import { db, findChannel, findFile, findMessage, findUser, need, save, userDTO } from '../db'
import { isEn, tr } from '../../lib/i18n'
import { localizeSeed } from '../localize'
import { route } from '../router'
import { publish } from '../rt'
import { C } from '../seed/channels'
import { U } from '../seed/users'
import type { DbChannel, DbRecord } from '../types'
import { DAY, HOUR, MIN, ago, at, badRequest, dateStr, forbidden, newId, notFound, now } from '../util'

const isAdmin = (u: User) => u.role === 'owner' || u.role === 'admin'
/** 워크플로 · 웹훅이 올리는 글의 작성자 (서버의 SYSTEM_USER_ID). 이름은 meta.botName 으로 보인다 */
const BOT_USER = 'u_system'
const SECRET_MASK = '••••••••'

// ───────── 처음 내용 (seed/misc.ts 에 없는 것: 캔버스 · 리스트 · 웹훅 · 워크플로) ─────────
const CANVAS_DESIGN = `# 디자인팀 작업 안내

## 이번 주 목표
- 홈페이지 개편 **A안 수정본** 금요일까지
- 브랜드 가이드 2차 의견 반영
- 뉴스레터 11월호 표지

## 파일 이름 규칙
\`프로젝트_화면이름_v버전\` 예: \`홈페이지_첫화면_v3\`

## 리뷰 받는 법
1. 시안을 이 채널에 올립니다.
2. 봐 줄 사람을 @로 부릅니다.
3. 의견은 스레드에 모읍니다.

> 급한 건은 DM 보다 채널에 올려 주세요. 다른 분도 같이 볼 수 있습니다.
`

const CANVAS_GENERAL = `# 한빛디자인 생활 안내

- **출근 시간**: 오전 9시 ~ 10시 사이 자유롭게
- **점심**: 12시 30분, #점심 채널에서 같이 갈 사람을 찾습니다
- **회의실**: 3층 라운지 · 2층 작은 방 (캘린더에서 예약)
- **휴가**: 근태 메뉴에서 신청하면 팀장에게 알림이 갑니다

궁금한 것은 경영지원 윤지아 님에게 물어보세요.
`

/** 처음 한 번 채운다 (영어 화면이면 seed/en.ts 로 옮긴다). seed/check-en.ts 도 부른다 */
export function seedOnce() {
  if (db.ext.productivitySeeded) return
  db.ext.productivitySeeded = true

  if (findChannel(C.design)) db.canvases[C.design] ??= { content: CANVAS_DESIGN, version: 3, updatedBy: U.lead, updatedAt: ago(2 * DAY) }
  if (findChannel(C.general)) db.canvases[C.general] ??= { content: CANVAS_GENERAL, version: 1, updatedBy: U.office, updatedAt: ago(20 * DAY) }

  if (!db.listItems.length && findChannel(C.design)) {
    const item = (i: number, title: string, o: DbRecord = {}): DbRecord => ({
      id: `li_demo_000${i}`,
      channelId: C.design,
      title,
      note: null,
      status: 'todo',
      assigneeId: null,
      dueDate: null,
      position: i,
      createdBy: U.lead,
      createdAt: ago((6 - i) * DAY),
      updatedAt: ago((6 - i) * DAY),
      doneAt: null,
      ...o,
    })
    db.listItems = [
      item(1, '홈페이지 첫 화면 A안 수정', { status: 'doing', assigneeId: U.designer, dueDate: dateStr(-2), note: '모바일에서 사진 비율 4:3 으로' }),
      item(2, '숫자 영역 3개로 정리', { assigneeId: U.me, dueDate: dateStr(-3) }),
      item(3, '접근성 점검 (색 대비 · 키보드 이동)', { assigneeId: U.me, dueDate: dateStr(-6) }),
      item(4, '뉴스레터 11월호 표지', { assigneeId: U.designer }),
      item(5, '브랜드 가이드 1차 의견 정리', { status: 'done', assigneeId: U.lead, doneAt: ago(3 * DAY) }),
    ]
  }

  if (!db.webhooks.length) {
    db.webhooks = [
      { id: 'wh_demo_0001', channelId: C.dev, name: '배포 알림', avatarUrl: null, createdBy: U.dev1, createdAt: ago(60 * DAY), lastUsedAt: ago(5 * HOUR), uses: 132 },
      { id: 'wh_demo_0002', channelId: C.design, name: '시안 댓글 알림', avatarUrl: null, createdBy: U.me, createdAt: ago(21 * DAY), lastUsedAt: ago(DAY), uses: 18 },
    ].filter((w) => findChannel(w.channelId))
  }

  if (!db.workflows.length) {
    db.workflows = [
      {
        id: 'wf_demo_0001',
        name: '새 멤버 환영',
        enabled: true,
        trigger: { type: 'member_joined', channelId: C.general },
        steps: [{ type: 'send_dm', to: 'trigger_user', text: '{{user_name}} 님, {{channel}} 에 오신 것을 환영합니다! 👋 캔버스의 생활 안내를 먼저 읽어 보세요.' }],
        createdBy: U.office,
        createdAt: ago(90 * DAY),
        updatedAt: ago(30 * DAY),
        lastRunAt: ago(12 * DAY),
        runCount: 7,
        nextRunAt: null,
      },
      {
        id: 'wf_demo_0002',
        name: '주간 보고 알림',
        enabled: true,
        trigger: { type: 'schedule', time: '09:30', days: [1] },
        steps: [{ type: 'send_message', channelId: C.general, text: '좋은 아침입니다. 이번 주 할 일을 각자 프로젝트에 정리해 주세요. ({{date}})' }],
        createdBy: U.lead,
        createdAt: ago(45 * DAY),
        updatedAt: ago(45 * DAY),
        lastRunAt: lastWeekday(1, 9, 30),
        runCount: 6,
        nextRunAt: nextScheduled({ time: '09:30', days: [1] }),
      },
      {
        id: 'wf_demo_0003',
        name: '리뷰 요청',
        enabled: true,
        trigger: { type: 'manual', channelId: C.design },
        steps: [
          { type: 'send_message', channelId: C.design, text: '🔎 {{user_name}} 님이 시안 리뷰를 요청했습니다. 오늘 안에 의견 부탁드립니다.' },
          { type: 'list_item', channelId: C.design, title: '{{user_name}} 님 시안 리뷰', assignToTrigger: false },
        ],
        createdBy: U.me,
        createdAt: ago(10 * DAY),
        updatedAt: ago(10 * DAY),
        lastRunAt: ago(4 * DAY),
        runCount: 2,
        nextRunAt: null,
      },
    ]
    db.workflowRuns = [
      { id: 'wr_demo_0001', workflowId: 'wf_demo_0003', startedAt: ago(4 * DAY), finishedAt: ago(4 * DAY) + 400, status: 'ok', log: '메시지 → #디자인\n리스트 항목 → #디자인' },
      { id: 'wr_demo_0002', workflowId: 'wf_demo_0003', startedAt: ago(9 * DAY), finishedAt: ago(9 * DAY) + 380, status: 'ok', log: '메시지 → #디자인\n리스트 항목 → #디자인' },
    ]
  }
  localizeSeed(db.canvases)
  localizeSeed(db.listItems)
  localizeSeed(db.webhooks)
  localizeSeed(db.workflows)
  localizeSeed(db.workflowRuns)
  save()
}

// ───────── 시각 알아듣기 (server/src/services/reminders.ts parseWhen 을 기기 시간대로 옮긴 것) ─────────
const DAY_IDX: Record<string, number> = { 일: 0, 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6 }

export function parseWhen(input: string, base = now()): { at: number; rest: string } | null {
  let s = ` ${input.trim()} `
  const take = (re: RegExp) => {
    const m = re.exec(s)
    if (m) s = s.slice(0, m.index) + ' ' + s.slice(m.index + m[0].length)
    return m
  }
  const rest = () => s.replace(/\s+/g, ' ').trim()
  const rel =
    take(/\s(\d+(?:\.\d+)?)\s*(초|분|시간|일|주)\s*(?:뒤에?|후에?|있다가)?(?=\s)/) ?? take(/\sin\s+(\d+(?:\.\d+)?)\s*(sec|secs|seconds?|min|mins|minutes?|h|hrs?|hours?|d|days?|w|weeks?)(?=\s)/i)
  if (rel) {
    const unit = rel[2].toLowerCase()
    const ms = /^(초|s)/.test(unit) ? 1000 : /^(분|m)/.test(unit) ? MIN : /^(시간|h)/.test(unit) ? HOUR : /^(일|d)/.test(unit) ? DAY : 7 * DAY
    return { at: base + Math.round(Number(rel[1]) * ms), rest: rest() }
  }

  const today = new Date(base)
  const wd = today.getDay()
  let dayOffset: number | null = null
  const dayWord = take(/\s(오늘|내일|모레|글피|tomorrow|today)(?=\s)/i)
  if (dayWord) dayOffset = ({ 오늘: 0, today: 0, 내일: 1, tomorrow: 1, 모레: 2, 글피: 3 } as Record<string, number>)[dayWord[1].toLowerCase()] ?? 0
  const week = take(/\s(다음\s*주|담주|이번\s*주)\s*([일월화수목금토])요일(?=\s)/) ?? take(/\s([일월화수목금토])요일(?=\s)/)
  let weekly = false
  if (week) {
    const target = DAY_IDX[week[2] ?? week[1]]
    const monIdx = (d: number) => (d + 6) % 7
    if (week[2] && /다음|담/.test(week[1])) dayOffset = 7 - monIdx(wd) + monIdx(target)
    else if (week[2]) dayOffset = monIdx(target) - monIdx(wd)
    else {
      dayOffset = (target - wd + 7) % 7
      weekly = true
    }
  }
  const dateM = take(/\s(\d{1,2})[/.월]\s*(\d{1,2})일?(?=\s)/)

  let hour: number | null = null
  let minute = 0
  const hm =
    take(/\s(오전|오후|아침|저녁|밤|새벽|am|pm)?\s*(\d{1,2}):(\d{2})\s*(am|pm)?(?=\s)/i) ?? take(/\s(오전|오후|아침|저녁|밤|새벽)?\s*(\d{1,2})시\s*(?:(\d{1,2})분|(반))?(?:에)?(?=\s)/)
  if (hm) {
    hour = Number(hm[2])
    minute = hm[3] === undefined ? (hm[4] === '반' ? 30 : 0) : /^\d+$/.test(hm[3]) ? Number(hm[3]) : 0
    const ap = (hm[1] ?? (typeof hm[4] === 'string' && /am|pm/i.test(hm[4]) ? hm[4] : '')).toLowerCase()
    if (/오후|저녁|밤|pm/.test(ap) && hour < 12) hour += 12
    if (/오전|새벽|아침|am/.test(ap) && hour === 12) hour = 0
    if (!ap && hour >= 1 && hour <= 6 && !/:/.test(hm[0])) hour += 12
  }
  if (hour === null && dayOffset === null && !dateM) return null
  if (hour === null) hour = 9

  let t: number
  if (dateM) {
    const mk = (y: number) => new Date(y, Number(dateM[1]) - 1, Number(dateM[2]), hour!, minute).getTime()
    t = mk(today.getFullYear())
    if (t <= base) t = mk(today.getFullYear() + 1)
  } else {
    t = new Date(today.getFullYear(), today.getMonth(), today.getDate() + (dayOffset ?? 0), hour, minute).getTime()
    if (dayOffset === null && t <= base) t += DAY
    if (weekly && t <= base) t += 7 * DAY
  }
  if (t <= base) return null
  return { at: t, rest: rest() }
}

/** 다음 예약 실행 시각 (서버의 nextScheduled) */
function nextScheduled(t: { time: string; days: number[] }, from = now()): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t.time)
  if (!m || !t.days.length) return null
  for (let i = 0; i < 8; i++) {
    const d = new Date(from)
    d.setDate(d.getDate() + i)
    if (!t.days.includes(d.getDay())) continue
    d.setHours(+m[1], +m[2], 0, 0)
    if (d.getTime() > from) return d.getTime()
  }
  return null
}

/** 가장 최근에 지난 그 요일의 hh:mm */
function lastWeekday(day: number, hh: number, mm: number) {
  for (let i = 0; i < 8; i++) {
    const t = at(i, hh, mm)
    if (new Date(t).getDay() === day && t < now()) return t
  }
  return ago(7 * DAY)
}

// ───────── 예약 메시지 · 리마인더 ─────────
const pendingScheduled = () => db.scheduled.filter((s) => !s.sentAt).sort((a, b) => a.sendAt - b.sendAt)
const ownScheduled = (id: string) => need(db.scheduled.find((s) => s.id === id), '예약 메시지를 찾을 수 없습니다')

/** 예약한 글을 지금 올린다 (서버의 sendScheduled) */
function sendScheduled(s: ScheduledMessage) {
  const m = postMessage({ channelId: s.channelId, userId: db.meId, text: s.text, parentId: s.parentId, fileIds: s.fileIds })
  s.sentAt = now()
  s.sentMessageId = m.id
  s.error = null
  publish('scheduled.changed', {})
  return m
}

const reminderDTO = (r: Reminder): Reminder => {
  const m = r.messageId ? findMessage(r.messageId) : undefined
  return { ...r, message: m && !m.deleted ? { id: m.id, channelId: m.channelId, userId: m.userId, text: m.text.slice(0, 300), parentId: m.parentId } : null }
}
const ownReminder = (id: string) => need(db.reminders.find((r) => r.id === id), '리마인더를 찾을 수 없습니다')

function createReminder(user: User, text: string, when: number, messageId?: string | null): Reminder {
  if (when < now() + 5_000) throw badRequest('알림 시각은 지금보다 뒤여야 합니다')
  if (messageId) {
    const m = need(findMessage(messageId))
    assertChannelRead(user, m.channelId)
    // 같은 메시지에 걸린 안 끝난 리마인더는 시각만 바꾼다
    const ex = db.reminders.find((r) => r.messageId === messageId && !r.doneAt)
    if (ex) {
      ex.remindAt = when
      ex.firedAt = null
      ex.text = text
      publish('reminders.changed', {})
      return ex
    }
  }
  const r: Reminder = { id: newId('rm_'), text, messageId: messageId ?? null, message: null, remindAt: when, createdAt: now(), firedAt: null, doneAt: null }
  db.reminders.push(r)
  publish('reminders.changed', {})
  return r
}

/** 때가 된 예약 메시지를 보내고 리마인더를 알린다 (서버에서는 주기 작업이 한다) */
function tick() {
  if (!db.loggedIn) return
  const t = now()
  let touched = false
  for (const s of db.scheduled) {
    if (s.sentAt || s.error || s.sendAt > t) continue
    try {
      sendScheduled(s)
    } catch (e: any) {
      s.error = e?.message ?? '보내지 못했습니다'
      publish('scheduled.changed', {})
    }
    touched = true
  }
  for (const r of db.reminders) {
    if (r.firedAt || r.doneAt || r.remindAt > t) continue
    r.firedAt = t
    const m = r.messageId ? findMessage(r.messageId) : undefined
    notifyMe({
      kind: 'reminder',
      title: tr('⏰ 리마인더'),
      body: r.text || (m ? plainText(m.text).slice(0, 140) : ''),
      link: m ? `/c/${m.channelId}${m.parentId ? `?thread=${m.parentId}` : `?m=${m.id}`}` : '/c/later',
    })
    publish('reminders.changed', {})
    touched = true
  }
  if (touched) save()
}

// ───────── 워크플로 ─────────
const chLabel = (id: string | null | undefined) => {
  const ch = id ? findChannel(id) : undefined
  return ch ? (ch.kind === 'public' || ch.kind === 'private' ? `#${ch.name}` : 'DM') : '알 수 없는 채널'
}

const workflowDTO = (w: DbRecord, user: User) => ({
  ...w,
  steps: (w.steps as DbRecord[]).map((s) => (s.type === 'http' && s.secret ? { ...s, secret: SECRET_MASK } : s)),
  canEdit: w.createdBy === user.id || isAdmin(user),
})
const getWorkflow = (id: string) => need(db.workflows.find((w) => w.id === id), '워크플로를 찾을 수 없습니다')
const assertEdit = (w: DbRecord, user: User) => {
  if (w.createdBy !== user.id && !isAdmin(user)) throw forbidden('만든 사람이나 관리자만 고칠 수 있습니다')
}

const TRIGGERS = ['message', 'reaction', 'member_joined', 'schedule', 'manual']
const STEPS = ['send_message', 'send_dm', 'reminder', 'list_item', 'http']

/** 서버의 bodySchema + validate: 만드는 사람이 실제로 할 수 있는 일만 워크플로로 만들 수 있다 */
function parseWorkflow(user: User, b: any) {
  const name = String(b?.name ?? '').trim()
  if (!name || name.length > 80) throw badRequest('이름을 적어 주세요')
  const t = b?.trigger
  if (!t || !TRIGGERS.includes(t.type)) throw badRequest('실행 조건을 골라 주세요')
  if ((t.type === 'message' || t.type === 'reaction' || t.type === 'member_joined') && !t.channelId) throw badRequest('채널을 골라 주세요')
  if (t.type === 'reaction' && !String(t.emoji ?? '').trim()) throw badRequest('이모지를 적어 주세요')
  if (t.type === 'schedule' && (!/^\d{1,2}:\d{2}$/.test(t.time ?? '') || !Array.isArray(t.days) || !t.days.length)) throw badRequest('요일과 시각을 정해 주세요')
  const steps: DbRecord[] = Array.isArray(b?.steps) ? b.steps : []
  if (!steps.length || steps.length > 10) throw badRequest('단계는 1~10개여야 합니다')
  if (t.channelId) assertChannelRead(user, t.channelId)
  for (const s of steps) {
    if (!STEPS.includes(s.type)) throw badRequest('알 수 없는 단계입니다')
    if (s.type === 'send_message' || s.type === 'list_item') {
      if (!s.channelId) throw badRequest('채널을 골라 주세요')
      assertChannelWrite(user, s.channelId)
    }
    if ((s.type === 'send_message' || s.type === 'send_dm' || s.type === 'reminder') && !String(s.text ?? '').trim()) throw badRequest('보낼 내용을 적어 주세요')
    if (s.type === 'list_item' && !String(s.title ?? '').trim()) throw badRequest('항목 제목을 적어 주세요')
    if (s.type === 'http' && !isAdmin(user)) throw forbidden('외부 URL 호출 단계는 관리자만 넣을 수 있습니다')
    if (s.type === 'reminder' && !parseWhen(String(s.when ?? ''))) throw badRequest(`리마인더 시각을 알아듣지 못했습니다: ${s.when}`)
    if (s.type === 'send_dm' && s.to !== 'trigger_user' && !findUser(s.to)) throw badRequest('DM 받을 사람이 없습니다')
  }
  if (t.type === 'schedule' && steps.some((s) => s.type === 'reminder' || (s.type === 'send_dm' && s.to === 'trigger_user')))
    throw badRequest('예약 실행에는 "실행한 사람"이 없어 그 사람에게 DM·리마인더를 보낼 수 없습니다')
  return { name, enabled: b.enabled !== false, trigger: t as DbRecord, steps }
}

interface RunCtx {
  userId: string | null
  channelId: string | null
  text: string
}

/** {{user}} 같은 자리표시자를 채운다 (서버의 fill) */
function fill(text: string, ctx: RunCtx) {
  const d = new Date()
  const vars: Record<string, string> = {
    user: ctx.userId ? `<@${ctx.userId}>` : '',
    user_name: findUser(ctx.userId)?.name ?? '',
    text: ctx.text,
    channel: chLabel(ctx.channelId),
    emoji: '',
    date: `${d.getMonth() + 1}월 ${d.getDate()}일`,
    time: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
    link: '',
  }
  return text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (all, k) => vars[k] ?? all)
}

function addListItem(channelId: string, o: { title: string; note?: string | null; assigneeId?: string | null; dueDate?: string | null; createdBy: string | null }): DbRecord {
  const position = Math.max(0, ...db.listItems.filter((i) => i.channelId === channelId).map((i) => i.position)) + 1
  const item: DbRecord = {
    id: newId('li_'),
    channelId,
    title: o.title.slice(0, 300),
    note: o.note ?? null,
    status: 'todo',
    assigneeId: o.assigneeId ?? null,
    dueDate: o.dueDate ?? null,
    position,
    createdBy: o.createdBy,
    createdAt: now(),
    updatedAt: now(),
    doneAt: null,
  }
  db.listItems.push(item)
  postMessage({ channelId, userId: o.createdBy ?? BOT_USER, text: tr('리스트에 “{title}” 항목을 추가했습니다.', { title: item.title }), kind: 'system' })
  publish('list.updated', { channelId })
  return item
}

/** 워크플로 한 번 실행 (서버의 runWorkflow). 외부 URL 호출은 데모에서 내보내지 않는다 */
function runWorkflow(w: DbRecord, ctx: RunCtx) {
  const log: string[] = []
  const run: DbRecord = { id: newId('wr_'), workflowId: w.id, startedAt: now(), finishedAt: null, status: 'running', log: null }
  db.workflowRuns.unshift(run)
  w.lastRunAt = now()
  w.runCount = (w.runCount ?? 0) + 1
  let status = 'ok'
  const meta = { botName: w.name, workflowId: w.id }
  try {
    for (const step of w.steps as DbRecord[]) {
      if (step.type === 'send_message') {
        postMessage({ channelId: step.channelId, userId: BOT_USER, text: fill(step.text, ctx), kind: 'bot', meta })
        log.push(`메시지 → ${chLabel(step.channelId)}`)
      } else if (step.type === 'send_dm') {
        const to = step.to === 'trigger_user' ? ctx.userId : step.to
        if (!to) {
          log.push('DM 받을 사람이 없어 건너뜀')
          continue
        }
        // 데모에서 보이는 대화는 내 것뿐이라, 나에게 오는 DM 만 실제로 올린다
        if (to === db.meId) {
          postMessage({ channelId: selfDm().id, userId: BOT_USER, text: fill(step.text, ctx), kind: 'bot', meta })
        }
        log.push(`DM → ${findUser(to)?.name ?? '알 수 없음'}`)
      } else if (step.type === 'reminder') {
        if (!ctx.userId) {
          log.push('리마인더 받을 사람이 없어 건너뜀')
          continue
        }
        const p = parseWhen(step.when)
        if (!p) throw new Error(`리마인더 시각을 알아듣지 못했습니다: ${step.when}`)
        db.reminders.push({ id: newId('rm_'), text: fill(step.text, ctx), messageId: null, message: null, remindAt: p.at, createdAt: now(), firedAt: null, doneAt: null })
        publish('reminders.changed', {})
        log.push(`리마인더 → ${findUser(ctx.userId)?.name ?? ''}`)
      } else if (step.type === 'list_item') {
        addListItem(step.channelId, { title: fill(step.title, ctx), assigneeId: step.assignToTrigger ? ctx.userId : null, createdBy: w.createdBy })
        log.push(`리스트 항목 → ${chLabel(step.channelId)}`)
      } else if (step.type === 'http') {
        log.push('외부 URL 호출은 데모에서 건너뜀')
      }
    }
  } catch (e: any) {
    status = 'error'
    log.push(`오류: ${e?.message ?? e}`)
  }
  run.finishedAt = now()
  run.status = status
  run.log = log.join('\n')
  // 실행 기록은 워크플로마다 최근 50개만
  const mine = db.workflowRuns.filter((r) => r.workflowId === w.id)
  if (mine.length > 50) db.workflowRuns = db.workflowRuns.filter((r) => r.workflowId !== w.id || mine.indexOf(r) < 50)
  return { status, log }
}

/** 나와의 대화 (봇이 나에게 DM 을 보낼 곳) */
function selfDm(): DbChannel {
  const had = db.channels.find((c) => c.dmKey === db.meId)
  if (had) return had
  const ch = getOrCreateDm([db.meId])
  publish('channel.joined', { channelId: ch.id })
  return ch
}

// ───────── 웹훅 ─────────
const hookUrl = (id: string) => `${shareOrigin()}/api/hooks/${id}/${newId('').padEnd(32, 'x')}`
const webhookDTO = (w: DbRecord) => ({ id: w.id, channelId: w.channelId, name: w.name, avatarUrl: w.avatarUrl ?? null, createdBy: w.createdBy ?? null, createdAt: w.createdAt, lastUsedAt: w.lastUsedAt ?? null, uses: w.uses ?? 0 })

function assertCanSeeHooks(user: User, channelId: string) {
  const ch = assertChannelRead(user, channelId)
  if (ch.kind === 'dm' || ch.kind === 'group') throw badRequest('DM 에는 웹훅을 만들 수 없습니다')
  if (user.role === 'guest') throw forbidden()
  if (!ch.members[user.id] && !isAdmin(user)) throw forbidden('채널 멤버만 웹훅을 관리할 수 있습니다')
  return ch
}
function manageableHook(user: User, id: string) {
  const w = need(db.webhooks.find((x) => x.id === id))
  const ch = assertCanSeeHooks(user, w.channelId)
  if (w.createdBy !== user.id && !isChannelAdmin(user, ch)) throw forbidden('웹훅을 만든 사람이나 채널 관리자만 바꿀 수 있습니다')
  return w
}
function parseAvatar(v: unknown): string | null | undefined {
  if (v === undefined) return undefined
  const s = String(v ?? '').trim()
  if (s && !/^https?:\/\//.test(s)) throw badRequest('이미지 주소는 http(s):// 로 시작해야 합니다')
  return s || null
}

// ───────── AI 요약 · 번역 (데모: 서버의 LLM 대신 대화에서 직접 엮는다) ─────────
function summarize(user: User, channelId: string, parentId?: string | null, hours = 24) {
  const ch = assertChannelRead(user, channelId)
  let rows = db.messages.filter((m) => m.channelId === channelId && !m.deleted)
  if (parentId) {
    const p = findMessage(parentId)
    if (!p || p.channelId !== channelId) throw badRequest('잘못된 스레드')
    rows = rows.filter((m) => m.id === parentId || m.parentId === parentId)
  } else rows = rows.filter((m) => m.kind !== 'system' && m.createdAt >= now() - hours * HOUR)
  rows = rows.filter((m) => m.text.trim()).sort((a, b) => a.createdAt - b.createdAt)
  if (!rows.length) return { text: tr('요약할 메시지가 없습니다.'), count: 0 }

  const name = (id: string) => findUser(id)?.name ?? tr('알 수 없음')
  const line = (m: (typeof rows)[number]) => `• ${name(m.userId)}: ${plainText(m.text).replace(/\s+/g, ' ').slice(0, 90)}`
  // 반응 · 답글이 많이 붙은 글, 그다음 긴 글 순으로 고른다
  const weight = (m: (typeof rows)[number]) => m.reactions.reduce((n, r) => n + r.users.length, 0) * 3 + m.replyCount * 4 + (m.pinned ? 6 : 0) + Math.min(m.text.length, 120) / 40
  const top = [...rows].sort((a, b) => weight(b) - weight(a)).slice(0, Math.min(5, rows.length)).sort((a, b) => a.createdAt - b.createdAt)
  const todo = rows.filter((m) => /하겠습니다|할게요|올릴게요|드리겠습니다|부탁드립니다|까지|\bI'll\b|\bplease\b|\bby (?:mon|tues|wednes|thurs|fri)day\b/i.test(m.text)).slice(-3)
  const open = rows.filter((m) => /\?\s*$|까요|나요\??$/.test(m.text.trim())).slice(-2)
  const people = [...new Set(rows.map((m) => name(m.userId)))]
  const where = isEn() ? (parentId ? 'this thread' : ch.kind === 'dm' || ch.kind === 'group' ? 'this conversation' : `#${ch.name}`) : parentId ? '스레드' : ch.kind === 'dm' || ch.kind === 'group' ? '대화' : `#${ch.name} 채널`
  const text = [
    tr('_데모: 실제 서버에서는 연결한 AI 가 요약합니다. 아래는 {where}의 글에서 골라 엮은 예시입니다._', { where }),
    '',
    `*${tr('핵심 내용')}*`,
    ...top.map(line),
    ...(todo.length ? ['', `*${tr('할 일')}*`, ...todo.map(line)] : []),
    ...(open.length ? ['', `*${tr('아직 열린 질문')}*`, ...open.map(line)] : []),
    '',
    tr('참여: {people}', { people: people.join(', ') }),
  ].join('\n')
  return { text, count: rows.length }
}

const LANG: Record<string, string> = { ko: '한국어', en: '영어', ja: '일본어', zh: '중국어(간체)', vi: '베트남어', es: '스페인어' }

export function registerProductivity() {
  seedOnce()
  window.setInterval(tick, 10_000)

  // ───────── 예약 전송 ─────────
  route('GET', '/scheduled', () => pendingScheduled())

  route('POST', '/scheduled', (c) => {
    const b = c.body ?? {}
    const text = String(b.text ?? '')
    const fileIds: string[] = Array.isArray(b.fileIds) ? b.fileIds : []
    assertCanPost(c.me, assertChannelWrite(c.me, String(b.channelId ?? '')), b.parentId)
    if (!text.trim() && !fileIds.length) throw badRequest('빈 메시지')
    if (typeof b.sendAt !== 'number') throw badRequest('예약 시각을 정해 주세요')
    if (b.sendAt < now() + 30_000) throw badRequest('예약 시각은 지금보다 뒤여야 합니다')
    if (b.sendAt > now() + 366 * DAY) throw badRequest('1년 안으로 예약하세요')
    for (const fid of fileIds) if (!findFile(fid)) throw forbidden('첨부할 수 없는 파일입니다')
    const s: ScheduledMessage = { id: newId('sm_'), channelId: b.channelId, parentId: b.parentId ?? null, text, fileIds, sendAt: b.sendAt, createdAt: now(), sentAt: null, sentMessageId: null, error: null }
    db.scheduled.push(s)
    publish('scheduled.changed', {})
    return s
  })

  route('PATCH', '/scheduled/:id', (c) => {
    const s = ownScheduled(c.params.id)
    if (s.sentAt) throw badRequest('이미 보낸 메시지입니다')
    const b = c.body ?? {}
    if (b.sendAt !== undefined && b.sendAt < now() + 30_000) throw badRequest('예약 시각은 지금보다 뒤여야 합니다')
    if (typeof b.text === 'string') s.text = b.text
    if (b.sendAt !== undefined) {
      s.sendAt = b.sendAt
      s.error = null
    }
    publish('scheduled.changed', {})
    return s
  })

  route('POST', '/scheduled/:id/send', (c) => {
    const s = ownScheduled(c.params.id)
    if (s.sentAt) throw badRequest('이미 보낸 메시지입니다')
    assertCanPost(c.me, assertChannelWrite(c.me, s.channelId), s.parentId)
    return messageDTO(sendScheduled(s))
  })

  route('DELETE', '/scheduled/:id', (c) => {
    const s = ownScheduled(c.params.id)
    db.scheduled = db.scheduled.filter((x) => x.id !== s.id || !!x.sentAt)
    publish('scheduled.changed', {})
    return { ok: true }
  })

  // ───────── 리마인더 / 나중에 ─────────
  route('GET', '/reminders', (c) => {
    const done = !!c.query.done && c.query.done !== '0' && c.query.done !== 'false'
    const rows = done
      ? db.reminders.filter((r) => r.doneAt).sort((a, b) => b.doneAt! - a.doneAt!).slice(0, 100)
      : db.reminders.filter((r) => !r.doneAt).sort((a, b) => a.remindAt - b.remindAt)
    return rows.map(reminderDTO)
  })

  route('POST', '/reminders', (c) => {
    const b = c.body ?? {}
    let when: number | undefined = typeof b.at === 'number' ? b.at : undefined
    let text = String(b.text ?? '')
    if (when === undefined) {
      const p = b.when ? parseWhen(String(b.when)) : null
      if (!p) throw badRequest('시각을 알아듣지 못했습니다. 예: "10분 뒤", "내일 오전 9시", "금요일 3시"')
      when = p.at
      if (!text) text = p.rest
    }
    if (!text && !b.messageId) throw badRequest('알림 내용을 적어 주세요')
    return reminderDTO(createReminder(c.me, text, when, b.messageId))
  })

  route('POST', '/reminders/parse', (c) => {
    const when = String(c.body?.when ?? '')
    return parseWhen(when) ?? { at: null, rest: when }
  })

  route('PATCH', '/reminders/:id', (c) => {
    const r = ownReminder(c.params.id)
    const b = c.body ?? {}
    if (b.at !== undefined && b.at < now() + 5_000) throw badRequest('알림 시각은 지금보다 뒤여야 합니다')
    if (b.done !== undefined) r.doneAt = b.done ? now() : null
    if (b.at !== undefined) {
      r.remindAt = b.at
      r.firedAt = null
    }
    if (typeof b.text === 'string') r.text = b.text
    publish('reminders.changed', {})
    return reminderDTO(r)
  })

  route('DELETE', '/reminders/:id', (c) => {
    const r = ownReminder(c.params.id)
    db.reminders = db.reminders.filter((x) => x.id !== r.id)
    publish('reminders.changed', {})
    return { ok: true }
  })

  // ───────── 캔버스 ─────────
  const canvasOf = (id: string) => {
    const cv = db.canvases[id]
    return { content: cv?.content ?? '', version: cv?.version ?? 0, updatedBy: cv?.updatedBy ?? null, updatedAt: cv?.updatedAt ?? null }
  }

  route('GET', '/channels/:id/canvas', (c) => {
    assertChannelRead(c.me, c.params.id)
    return canvasOf(c.params.id)
  })

  // 낙관적 동시 편집: baseVersion 이 지금 버전과 다르면 409 와 함께 최신 내용을 돌려준다
  route('PUT', '/channels/:id/canvas', (c) => {
    const id = c.params.id
    assertChannelWrite(c.me, id)
    const b = c.body ?? {}
    if (typeof b.content !== 'string' || b.content.length > 500_000) throw badRequest('내용이 너무 깁니다')
    const cur = canvasOf(id)
    if (b.baseVersion !== cur.version) {
      const error = '다른 사람이 먼저 고쳤습니다'
      throw new ApiError(409, error, { error, code: 'conflict', current: cur })
    }
    const next = cur.version + 1
    db.canvases[id] = { content: b.content, version: next, updatedBy: c.me.id, updatedAt: now() }
    publish('canvas.updated', { channelId: id, version: next, updatedBy: c.me.id })
    return { version: next, updatedAt: now() }
  })

  // ───────── 리스트 ─────────
  const parseItem = (b: any, partial: boolean) => {
    const out: DbRecord = {}
    if (b.title !== undefined || !partial) {
      const title = String(b.title ?? '').trim()
      if (!title || title.length > 300) throw badRequest('제목을 적어 주세요')
      out.title = title
    }
    if (b.note !== undefined) out.note = b.note === null ? null : String(b.note).slice(0, 5000)
    if (b.assigneeId !== undefined) out.assigneeId = b.assigneeId || null
    if (b.dueDate !== undefined) {
      if (b.dueDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(b.dueDate))) throw badRequest('날짜 형식이 올바르지 않습니다')
      out.dueDate = b.dueDate
    }
    return out
  }
  const getItem = (id: string) => need(db.listItems.find((i) => i.id === id))

  route('GET', '/channels/:id/list', (c) => {
    assertChannelRead(c.me, c.params.id)
    return db.listItems.filter((i) => i.channelId === c.params.id).sort((a, b) => Number(a.status === 'done') - Number(b.status === 'done') || a.position - b.position)
  })

  route('POST', '/channels/:id/list', (c) => {
    assertChannelWrite(c.me, c.params.id)
    const b = parseItem(c.body ?? {}, false)
    return addListItem(c.params.id, { title: b.title, note: b.note, assigneeId: b.assigneeId, dueDate: b.dueDate, createdBy: c.me.id })
  })

  route('PATCH', '/list/:itemId', (c) => {
    const item = getItem(c.params.itemId)
    assertChannelWrite(c.me, item.channelId)
    const b = c.body ?? {}
    if (b.status !== undefined && !['todo', 'doing', 'done'].includes(b.status)) throw badRequest('상태가 올바르지 않습니다')
    Object.assign(item, parseItem(b, true))
    if (b.status !== undefined) {
      item.status = b.status
      item.doneAt = b.status === 'done' ? (item.doneAt ?? now()) : null
    }
    if (typeof b.position === 'number') item.position = b.position
    item.updatedAt = now()
    publish('list.updated', { channelId: item.channelId })
    return item
  })

  route('DELETE', '/list/:itemId', (c) => {
    const item = getItem(c.params.itemId)
    assertChannelWrite(c.me, item.channelId)
    db.listItems = db.listItems.filter((i) => i.id !== item.id)
    publish('list.updated', { channelId: item.channelId })
    return { ok: true }
  })

  // ───────── 웹훅 (주소는 데모용이라 실제로 받지 않는다) ─────────
  route('GET', '/channels/:id/webhooks', (c) => {
    assertCanSeeHooks(c.me, c.params.id)
    return db.webhooks
      .filter((w) => w.channelId === c.params.id)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(webhookDTO)
  })

  route('POST', '/channels/:id/webhooks', (c) => {
    const ch = assertCanSeeHooks(c.me, c.params.id)
    if (ch.archived) throw badRequest('보관된 채널입니다')
    const name = String(c.body?.name ?? '').trim()
    if (!name || name.length > 80) throw badRequest('이름을 적어 주세요')
    const avatarUrl = parseAvatar(c.body?.avatarUrl) ?? null
    if (db.webhooks.filter((w) => w.channelId === ch.id).length >= 20) throw badRequest('채널 하나에 웹훅은 20개까지 만들 수 있습니다')
    const w: DbRecord = { id: newId('wh_'), channelId: ch.id, name, avatarUrl, createdBy: c.me.id, createdAt: now(), lastUsedAt: null, uses: 0 }
    db.webhooks.push(w)
    return { webhook: webhookDTO(w), url: hookUrl(w.id) }
  })

  route('PATCH', '/webhooks/:id', (c) => {
    const w = manageableHook(c.me, c.params.id)
    const b = c.body ?? {}
    if (b.name !== undefined) {
      const name = String(b.name).trim()
      if (!name || name.length > 80) throw badRequest('이름을 적어 주세요')
      w.name = name
    }
    const avatarUrl = parseAvatar(b.avatarUrl)
    if (avatarUrl !== undefined) w.avatarUrl = avatarUrl
    return webhookDTO(w)
  })

  route('POST', '/webhooks/:id/rotate', (c) => {
    const w = manageableHook(c.me, c.params.id)
    return { url: hookUrl(w.id) }
  })

  route('DELETE', '/webhooks/:id', (c) => {
    const w = manageableHook(c.me, c.params.id)
    db.webhooks = db.webhooks.filter((x) => x.id !== w.id)
    return { ok: true }
  })

  // ───────── 워크플로 ─────────
  route('GET', '/workflows', (c) => [...db.workflows].sort((a, b) => String(a.name).localeCompare(String(b.name), 'ko')).map((w) => workflowDTO(w, c.me)))

  route('POST', '/workflows', (c) => {
    const b = parseWorkflow(c.me, c.body)
    const w: DbRecord = {
      id: newId('wf_'),
      ...b,
      createdBy: c.me.id,
      createdAt: now(),
      updatedAt: now(),
      lastRunAt: null,
      runCount: 0,
      nextRunAt: b.trigger.type === 'schedule' ? nextScheduled(b.trigger as { time: string; days: number[] }) : null,
    }
    db.workflows.push(w)
    return workflowDTO(w, c.me)
  })

  route('PUT', '/workflows/:id', (c) => {
    const w = getWorkflow(c.params.id)
    assertEdit(w, c.me)
    const b = parseWorkflow(c.me, c.body)
    // 가려진 비밀값은 그대로 둔다
    b.steps = b.steps.map((s, i) => (s.type === 'http' && s.secret === SECRET_MASK ? { ...s, secret: w.steps[i]?.secret } : s))
    Object.assign(w, b, { updatedAt: now(), nextRunAt: b.trigger.type === 'schedule' ? nextScheduled(b.trigger as { time: string; days: number[] }) : null })
    return workflowDTO(w, c.me)
  })

  route('PATCH', '/workflows/:id', (c) => {
    const w = getWorkflow(c.params.id)
    assertEdit(w, c.me)
    if (typeof c.body?.enabled !== 'boolean') throw badRequest('켜기/끄기 값이 필요합니다')
    w.enabled = c.body.enabled
    w.updatedAt = now()
    return workflowDTO(w, c.me)
  })

  route('DELETE', '/workflows/:id', (c) => {
    const w = getWorkflow(c.params.id)
    assertEdit(w, c.me)
    db.workflowRuns = db.workflowRuns.filter((r) => r.workflowId !== w.id)
    db.workflows = db.workflows.filter((x) => x.id !== w.id)
    return { ok: true }
  })

  route('POST', '/workflows/:id/run', (c) => {
    const w = getWorkflow(c.params.id)
    const t = w.trigger as DbRecord
    if (t.type === 'manual' && t.channelId) assertChannelRead(c.me, t.channelId)
    else assertEdit(w, c.me) // 수동이 아닌 워크플로는 만든 사람만 시험 실행
    if (!w.enabled) throw badRequest('꺼진 워크플로입니다')
    const channelId = c.body?.channelId ?? t.channelId ?? null
    return runWorkflow(w, { userId: c.me.id, channelId, text: String(c.body?.text ?? '') })
  })

  route('GET', '/workflows/:id/runs', (c) => {
    const w = getWorkflow(c.params.id)
    assertEdit(w, c.me)
    return db.workflowRuns
      .filter((r) => r.workflowId === w.id)
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 50)
      .map((r) => ({ id: r.id, startedAt: r.startedAt, finishedAt: r.finishedAt, status: r.status, log: r.log }))
  })

  // ───────── AI 요약 · 번역 ─────────
  route('POST', '/ai/summarize', async (c) => {
    const b = c.body ?? {}
    const hours = Math.min(Math.max(Number(b.hours ?? 24) || 24, 1), 24 * 14)
    await new Promise((r) => setTimeout(r, 700))
    return summarize(c.me, String(b.channelId ?? ''), b.parentId, hours)
  })

  route('POST', '/ai/translate', async (c) => {
    const b = c.body ?? {}
    const m = findMessage(String(b.messageId ?? ''))
    if (!m || m.deleted) throw notFound()
    assertChannelRead(c.me, m.channelId)
    const lang = String(b.lang ?? 'ko')
    await new Promise((r) => setTimeout(r, 500))
    const original = plainText(m.text)
    // 번역기는 서버에 연결한 AI 가 맡는다. 데모에는 없으므로 무엇이 나오는 자리인지만 보여 준다
    const text = lang === 'ko' ? original : `(데모) 실제 서버에서는 이 자리에 ${LANG[lang] ?? lang} 번역이 나옵니다.\n${original}`
    return { text, lang }
  })

  // ───────── 슬래시 명령 ─────────
  route('POST', '/commands', async (c) => {
    const b = c.body ?? {}
    const channelId = String(b.channelId ?? '')
    const parentId: string | null = b.parentId ?? null
    const m = /^\/([a-z가-힣]+)(?:\s+([\s\S]*))?$/i.exec(String(b.text ?? '').trim())
    if (!m) throw badRequest('명령을 알아듣지 못했습니다')
    const cmd = m[1].toLowerCase()
    const arg = (m[2] ?? '').trim()
    const user = c.me
    const ch = assertChannelRead(user, channelId)
    const isDm = ch.kind === 'dm' || ch.kind === 'group'
    const post = (text: string, meta?: Record<string, unknown>) => {
      assertCanPost(user, assertChannelWrite(user, channelId), parentId)
      return { message: messageDTO(postMessage({ channelId, userId: user.id, text, parentId, meta })) }
    }
    const reply = (text: string, title?: string) => ({ ephemeral: text, title })

    switch (cmd) {
      case 'remind':
      case '리마인드':
      case '알림': {
        const body = arg.replace(/^(me|나|나에게|저)\s+/i, '')
        if (!body) return reply('사용법: /remind 10분 뒤 회의 준비  ·  /remind 내일 오전 9시 보고서 제출  ·  /remind 금요일 3시 배포')
        const p = parseWhen(body)
        if (!p) return reply('시각을 알아듣지 못했습니다. 예: "10분 뒤", "2시간 후", "내일 오전 9시", "금요일 3시", "15:30"')
        if (!p.rest) return reply('알림 내용도 적어 주세요. 예: /remind 10분 뒤 회의 준비')
        createReminder(user, p.rest, p.at)
        const when = new Intl.DateTimeFormat(isEn() ? 'en-US' : 'ko-KR', { month: 'long', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(p.at)
        return reply(`⏰ ${when}에 "${p.rest}" 알려 드릴게요.`)
      }
      case 'poll':
      case '투표': {
        let parts = arg.includes('|') ? arg.split('|') : [...arg.matchAll(/"([^"]+)"|“([^”]+)”/g)].map((x) => x[1] ?? x[2])
        parts = parts.map((s) => s.trim()).filter(Boolean)
        const multi = /(^|\s)--multi(\s|$)/.test(arg)
        const anonymous = /(^|\s)--anon(\s|$)/.test(arg)
        parts = parts.map((s) => s.replace(/--(multi|anon)/g, '').trim()).filter(Boolean)
        if (parts.length < 3) return reply('사용법: /poll 점심 뭐 먹을까요? | 김밥 | 국수 | 돈가스   (여러 개 고르기: --multi, 익명: --anon)')
        const [question, ...options] = parts
        if (options.length > 10) throw badRequest('보기는 2~10개여야 합니다')
        return post(`📊 *${question}*`, { poll: { question, options, multi, anonymous, counts: options.map(() => 0), voterCount: 0, voters: anonymous ? undefined : options.map(() => []) } })
      }
      case 'shrug':
        return post(`${arg ? arg + ' ' : ''}¯\\_(ツ)_/¯`)
      case 'me':
        if (!arg) return reply('사용법: /me 커피 사러 갑니다')
        return post(`_${arg}_`)
      case 'topic':
      case '주제': {
        if (isDm) return reply('DM 에는 주제를 둘 수 없습니다')
        if (!ch.members[user.id]) return reply('채널 멤버만 주제를 바꿀 수 있습니다')
        ch.topic = arg || null
        postMessage({ channelId, userId: user.id, text: `채널 주제를 "${arg}"(으)로 변경했습니다.`, kind: 'system' })
        publish('channel.updated', { id: channelId })
        return reply('주제를 바꿨습니다')
      }
      case 'invite':
      case '초대': {
        if (ch.kind === 'dm') return reply('1:1 DM 에는 초대할 수 없습니다')
        if (!ch.members[user.id]) return reply('채널 멤버만 초대할 수 있습니다')
        const ids = [...arg.matchAll(/<@([a-z0-9_]+)>/g)].map((x) => x[1])
        if (!ids.length) return reply('사용법: /invite @이름 @이름')
        let added = 0
        for (const id of ids) {
          const u = findUser(id)
          if (!u || !u.active || ch.members[id]) continue
          addMember(ch, id)
          postMessage({ channelId, userId: user.id, text: `<@${id}> 님을 초대했습니다.`, kind: 'system' })
          added++
        }
        return reply(added ? `${added}명을 초대했습니다` : '초대할 사람이 없습니다 (이미 멤버이거나 없는 사용자)')
      }
      case 'leave':
      case '나가기': {
        if (isDm) return reply('DM 은 나갈 수 없습니다')
        delete ch.members[user.id]
        postMessage({ channelId, userId: user.id, text: '채널에서 나갔습니다.', kind: 'system' })
        publish('channel.left', { channelId })
        return { ephemeral: `#${ch.name} 에서 나갔습니다`, navigate: '/c' }
      }
      case 'mute':
      case '음소거': {
        const mem = ch.members[user.id]
        if (!mem) return reply('멤버가 아닌 채널입니다')
        mem.muted = !mem.muted
        publish('channel.updated', { id: channelId })
        return reply(mem.muted ? '이 대화를 음소거했습니다' : '음소거를 풀었습니다')
      }
      case 'status':
      case '상태': {
        const clear = !arg || /^(clear|지우기|해제)$/.test(arg)
        if (clear) {
          user.statusEmoji = null
          user.statusText = null
        } else {
          const em = /^(\p{Extended_Pictographic}️?|:[a-z0-9_+-]+:)\s*/u.exec(arg)
          user.statusEmoji = em ? em[1] : '💬'
          user.statusText = arg.slice(em?.[0].length ?? 0) || null
        }
        user.statusExpiresAt = null
        publish('user.updated', userDTO(user))
        return reply(clear ? '상태를 지웠습니다' : `상태를 "${arg}"(으)로 바꿨습니다`)
      }
      case 'summary':
      case 'summarize':
      case '요약': {
        const h = /(\d+)\s*(시간|h|일|d)/i.exec(arg)
        const hours = h ? Number(h[1]) * (/일|d/i.test(h[2]) ? 24 : 1) : 24
        const r = summarize(user, channelId, parentId, Math.min(hours, 24 * 14))
        return reply(r.text, parentId ? '스레드 요약' : `최근 ${hours}시간 요약 · 메시지 ${r.count}개`)
      }
      case 'workflow':
      case '워크플로': {
        const usable = db.workflows.filter((w) => w.enabled && w.trigger?.type === 'manual' && (!w.trigger.channelId || w.trigger.channelId === channelId))
        if (!arg) return reply(usable.length ? `실행할 수 있는 워크플로: ${usable.map((w) => w.name).join(', ')}\n사용법: /workflow 이름` : '이 대화에서 실행할 수 있는 워크플로가 없습니다')
        const w = usable.find((x) => x.name === arg) ?? usable.find((x) => String(x.name).includes(arg))
        if (!w) return reply(`"${arg}" 워크플로가 없습니다`)
        const r = runWorkflow(w, { userId: user.id, channelId, text: '' })
        return reply(r.status === 'ok' ? `"${w.name}" 워크플로를 실행했습니다` : `"${w.name}" 실행 중 오류: ${r.log[r.log.length - 1] ?? ''}`)
      }
      case 'giphy':
        return reply('GIF 검색은 지원하지 않습니다. 이미지를 끌어다 놓아 올리세요.')
      default:
        return reply(`"/${cmd}" 은(는) 없는 명령입니다. /remind, /poll, /summary, /status, /topic, /invite, /mute, /leave, /me, /shrug, /workflow 를 쓸 수 있습니다.`)
    }
  })
}
