import crypto from 'node:crypto'
import dns from 'node:dns/promises'
import net from 'node:net'
import { insert, q, parseJSON } from '../db'
import { SYSTEM_USER_ID } from '../lib/auth'
import { bus } from '../lib/events'
import { newId, now, TZ } from '../lib/util'
import { botDm, postMessage } from './chat'
import { parseWhen, zoned } from './reminders'

/**
 * 워크플로: 트리거 하나 → 단계 여러 개.
 * 트리거: message(채널에 글, 낱말 포함 조건) · reaction(이모지 반응) · member_joined(채널 참여) · schedule(요일·시각) · manual(/workflow 이름)
 * 단계: send_message · send_dm · reminder · list_item · http(외부 URL 호출, 응답 text 는 채널에 올림)
 * 변수: {{user}} {{user_name}} {{text}} {{channel}} {{emoji}} {{date}} {{time}} {{link}}
 */
export type Trigger =
  | { type: 'message'; channelId: string; contains?: string }
  | { type: 'reaction'; channelId: string; emoji: string }
  | { type: 'member_joined'; channelId: string }
  | { type: 'schedule'; time: string; days: number[] }
  | { type: 'manual'; channelId?: string | null }

export type Step =
  | { type: 'send_message'; channelId: string; text: string; inThread?: boolean }
  | { type: 'send_dm'; to: 'trigger_user' | string; text: string }
  | { type: 'reminder'; when: string; text: string }
  | { type: 'list_item'; channelId: string; title: string; assignToTrigger?: boolean }
  | { type: 'http'; url: string; secret?: string; postReply?: boolean }

export interface WorkflowRow {
  id: string
  name: string
  enabled: number
  trigger: string
  steps: string
  created_by: string | null
  created_at: number
  updated_at: number
  last_run_at: number | null
  run_count: number
  next_run_at: number | null
}

export interface Ctx {
  userId: string | null
  channelId: string | null
  messageId: string | null
  parentId: string | null
  text: string
  emoji: string
}

const userName = (id: string | null) => (id ? (q.get<{ name: string }>('SELECT name FROM users WHERE id=?', [id])?.name ?? '') : '')
const channelName = (id: string | null) => {
  const c = id ? q.get<{ name: string | null; kind: string }>('SELECT name, kind FROM channels WHERE id=?', [id]) : null
  return c ? (c.kind === 'public' || c.kind === 'private' ? `#${c.name}` : 'DM') : ''
}

export function fill(tpl: string, ctx: Ctx) {
  const d = new Date()
  const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('ko-KR', { timeZone: TZ, ...o }).format(d)
  const vars: Record<string, string> = {
    user: ctx.userId ? `<@${ctx.userId}>` : '',
    user_name: userName(ctx.userId),
    text: ctx.text,
    channel: ctx.channelId ? `<#${ctx.channelId}|${channelName(ctx.channelId).replace(/^#/, '')}>` : '',
    emoji: ctx.emoji,
    date: fmt({ year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' }),
    time: fmt({ hour: 'numeric', minute: '2-digit' }),
    link: ctx.channelId && ctx.messageId ? `/c/${ctx.channelId}?m=${ctx.messageId}` : '',
  }
  return tpl.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (w, k) => vars[k] ?? w)
}

// ───────── 외부 URL 호출 (사내망 주소는 막는다) ─────────
function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224
  }
  const v = ip.toLowerCase()
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7))
  return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v)
}
async function assertPublicUrl(raw: string) {
  const u = new URL(raw)
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('http(s) 주소만 호출할 수 있습니다')
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost')) throw new Error('사내망 주소는 호출할 수 없습니다')
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true })
  if (addrs.some((a) => isPrivateIp(a.address))) throw new Error('사내망 주소는 호출할 수 없습니다')
}

async function callHttp(step: Extract<Step, { type: 'http' }>, wf: WorkflowRow, ctx: Ctx, log: string[]) {
  await assertPublicUrl(step.url)
  const body = JSON.stringify({
    workflow: { id: wf.id, name: wf.name },
    trigger: { user_id: ctx.userId, user_name: userName(ctx.userId), channel_id: ctx.channelId, channel: channelName(ctx.channelId), message_id: ctx.messageId, text: ctx.text, emoji: ctx.emoji },
    ts: Date.now(),
  })
  const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'NASlack-Workflow/1.0' }
  if (step.secret) {
    const t = String(Math.floor(Date.now() / 1000))
    headers['x-naslack-timestamp'] = t
    headers['x-naslack-signature'] = 'v0=' + crypto.createHmac('sha256', step.secret).update(`v0:${t}:${body}`).digest('hex')
  }
  const res = await fetch(step.url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(10_000) })
  log.push(`HTTP ${res.status} ${step.url}`)
  if (!res.ok) throw new Error(`외부 호출 실패 (${res.status})`)
  if (step.postReply && ctx.channelId) {
    const j = (await res.json().catch(() => null)) as { text?: string } | null
    if (j?.text) postMessage({ channelId: ctx.channelId, userId: SYSTEM_USER_ID, text: String(j.text).slice(0, 40000), kind: 'bot', parentId: ctx.parentId, meta: { botName: wf.name, workflowId: wf.id } })
  }
}

// ───────── 실행 ─────────
let depth = 0
export async function runWorkflow(wf: WorkflowRow, ctx: Ctx) {
  if (depth > 2) return { status: 'error', log: ['워크플로가 너무 깊게 이어져 멈췄습니다'] } // 끝없이 부르지 않게
  depth++
  const runId = newId('wr_')
  const log: string[] = []
  insert('workflow_runs', { id: runId, workflow_id: wf.id, started_at: now(), status: 'running' })
  q.run('UPDATE workflows SET last_run_at=?, run_count=run_count+1 WHERE id=?', [now(), wf.id])
  let status = 'ok'
  try {
    for (const step of parseJSON<Step[]>(wf.steps, [])) {
      const meta = { botName: wf.name, workflowId: wf.id }
      if (step.type === 'send_message') {
        const m = postMessage({ channelId: step.channelId, userId: SYSTEM_USER_ID, text: fill(step.text, ctx), kind: 'bot', meta, parentId: step.inThread && step.channelId === ctx.channelId ? (ctx.parentId ?? ctx.messageId) : null })
        log.push(`메시지 → ${channelName(step.channelId)} (${m.id})`)
      } else if (step.type === 'send_dm') {
        const to = step.to === 'trigger_user' ? ctx.userId : step.to
        if (!to) {
          log.push('DM 받을 사람이 없어 건너뜀')
          continue
        }
        botDm(to, fill(step.text, ctx), meta)
        log.push(`DM → ${userName(to)}`)
      } else if (step.type === 'reminder') {
        if (!ctx.userId) {
          log.push('리마인더 받을 사람이 없어 건너뜀')
          continue
        }
        const p = parseWhen(step.when)
        if (!p) throw new Error(`리마인더 시각을 알아듣지 못했습니다: ${step.when}`)
        insert('reminders', { id: newId('rm_'), user_id: ctx.userId, text: fill(step.text, ctx), message_id: ctx.messageId, remind_at: p.at, created_at: now() })
        log.push(`리마인더 → ${userName(ctx.userId)}`)
      } else if (step.type === 'list_item') {
        const { addListItem } = await import('../routes/canvas')
        addListItem(step.channelId, { title: fill(step.title, ctx), assigneeId: step.assignToTrigger ? ctx.userId : null, createdBy: wf.created_by })
        log.push(`리스트 항목 → ${channelName(step.channelId)}`)
      } else if (step.type === 'http') {
        await callHttp(step, wf, ctx, log)
      }
    }
  } catch (e: any) {
    status = 'error'
    log.push(`오류: ${e?.message ?? e}`)
  } finally {
    depth--
    q.run('UPDATE workflow_runs SET finished_at=?, status=?, log=? WHERE id=?', [now(), status, log.join('\n'), runId])
    // 실행 기록은 워크플로마다 최근 50개만
    q.run('DELETE FROM workflow_runs WHERE workflow_id=? AND id NOT IN (SELECT id FROM workflow_runs WHERE workflow_id=? ORDER BY started_at DESC LIMIT 50)', [wf.id, wf.id])
  }
  return { status, log }
}

const enabled = () => q.all<WorkflowRow>('SELECT * FROM workflows WHERE enabled=1')
const trig = (w: WorkflowRow) => parseJSON<Trigger>(w.trigger, { type: 'manual' })

/** 다음 예약 실행 시각 */
export function nextScheduled(t: Extract<Trigger, { type: 'schedule' }>, from = now(), tz = TZ): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t.time)
  if (!m || !t.days.length) return null
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' })
  for (let i = 0; i < 8; i++) {
    const p = Object.fromEntries(fmt.formatToParts(new Date(from + i * 86400_000)).map((x) => [x.type, x.value]))
    const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday)
    if (!t.days.includes(wd)) continue
    const at = zoned(+p.year, +p.month, +p.day, +m[1], +m[2], tz)
    if (at > from) return at
  }
  return null
}

export function startWorkflows() {
  bus.on('message.posted', (e: { messageId: string; channelId: string; userId: string; parentId: string | null; kind: string; text: string }) => {
    if (e.kind !== 'user' || e.userId === SYSTEM_USER_ID) return // 봇·시스템 글로는 돌리지 않는다 (무한 반복 방지)
    for (const w of enabled()) {
      const t = trig(w)
      if (t.type !== 'message' || t.channelId !== e.channelId) continue
      if (t.contains && !e.text.toLowerCase().includes(t.contains.toLowerCase())) continue
      void runWorkflow(w, { userId: e.userId, channelId: e.channelId, messageId: e.messageId, parentId: e.parentId, text: e.text, emoji: '' })
    }
  })
  bus.on('reaction.added', (e: { messageId: string; channelId: string; userId: string; emoji: string }) => {
    for (const w of enabled()) {
      const t = trig(w)
      if (t.type !== 'reaction' || t.channelId !== e.channelId || t.emoji !== e.emoji) continue
      const m = q.get<{ text: string; parent_id: string | null }>('SELECT text, parent_id FROM messages WHERE id=?', [e.messageId])
      void runWorkflow(w, { userId: e.userId, channelId: e.channelId, messageId: e.messageId, parentId: m?.parent_id ?? null, text: m?.text ?? '', emoji: e.emoji })
    }
  })
  bus.on('member.joined', (e: { channelId: string; userId: string }) => {
    for (const w of enabled()) {
      const t = trig(w)
      if (t.type !== 'member_joined' || t.channelId !== e.channelId) continue
      void runWorkflow(w, { userId: e.userId, channelId: e.channelId, messageId: null, parentId: null, text: '', emoji: '' })
    }
  })
  // 예약 트리거
  const tick = () => {
    for (const w of enabled()) {
      const t = trig(w)
      if (t.type !== 'schedule') continue
      if (!w.next_run_at) {
        q.run('UPDATE workflows SET next_run_at=? WHERE id=?', [nextScheduled(t), w.id])
        continue
      }
      if (w.next_run_at > now()) continue
      q.run('UPDATE workflows SET next_run_at=? WHERE id=?', [nextScheduled(t, now() + 1000), w.id])
      // 15분 넘게 밀린 실행(서버가 꺼져 있던 동안)은 건너뛴다
      if (now() - w.next_run_at < 15 * 60_000) void runWorkflow(w, { userId: null, channelId: null, messageId: null, parentId: null, text: '', emoji: '' })
    }
  }
  setInterval(() => {
    try {
      tick()
    } catch (e) {
      console.error('[workflows]', e)
    }
  }, 20_000)
}

