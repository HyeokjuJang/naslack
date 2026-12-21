import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { insert, q, parseJSON, update } from '../db'
import { AuthUser, isAdmin, requireUser } from '../lib/auth'
import { badRequest, forbidden, newId, notFound, now } from '../lib/util'
import { broadcast, sendToChannel, sendToUser } from '../lib/realtime'
import { addMember, getMessage, messageDTO, MessageRow, postMessage } from '../services/chat'
import { canRead, getFile } from '../services/storage'
import { chat } from '../services/llm'
import { llmEnabled } from '../services/settings'
import { parseWhen, reminderDTO, ReminderRow, ScheduledRow, sendScheduled } from '../services/reminders'
import { unfurlMessage } from '../services/unfurl'
import { assertCanPost, assertChannelRead, assertChannelWrite, isMember } from './channels'
import { userDTO } from './auth'

/** 메신저 2차: 예약 전송, 리마인더, 슬래시 명령, 투표, AI 요약·번역 */
export default async function productivityRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser)

  // ───────── 예약 전송 ─────────
  const scheduledDTO = (r: ScheduledRow) => ({
    id: r.id,
    channelId: r.channel_id,
    parentId: r.parent_id,
    text: r.text,
    fileIds: parseJSON<string[]>(r.file_ids, []),
    sendAt: r.send_at,
    createdAt: r.created_at,
    sentAt: r.sent_at,
    sentMessageId: r.sent_message_id,
    error: r.error,
  })
  const ownScheduled = (id: string, userId: string) => {
    const r = q.get<ScheduledRow>('SELECT * FROM scheduled_messages WHERE id=? AND user_id=?', [id, userId])
    if (!r) throw notFound('예약 메시지를 찾을 수 없습니다')
    return r
  }
  const checkFiles = (user: AuthUser, ids?: string[]) => {
    for (const fid of ids ?? []) {
      const f = getFile(fid)
      if (!f || !canRead(user, f)) throw forbidden('첨부할 수 없는 파일입니다')
    }
  }

  app.get('/scheduled', async (req) =>
    q.all<ScheduledRow>('SELECT * FROM scheduled_messages WHERE user_id=? AND sent_at IS NULL ORDER BY send_at', [req.user.id]).map(scheduledDTO),
  )

  app.post('/scheduled', async (req) => {
    const b = z
      .object({ channelId: z.string(), parentId: z.string().nullable().optional(), text: z.string().max(40000).default(''), fileIds: z.array(z.string()).optional(), sendAt: z.number() })
      .parse(req.body)
    assertCanPost(req.user, assertChannelWrite(req.user, b.channelId), b.parentId)
    if (!b.text.trim() && !b.fileIds?.length) throw badRequest('빈 메시지')
    if (b.sendAt < now() + 30_000) throw badRequest('예약 시각은 지금보다 뒤여야 합니다')
    if (b.sendAt > now() + 366 * 86400_000) throw badRequest('1년 안으로 예약하세요')
    checkFiles(req.user, b.fileIds)
    const id = newId('sm_')
    insert('scheduled_messages', {
      id,
      user_id: req.user.id,
      channel_id: b.channelId,
      parent_id: b.parentId ?? null,
      text: b.text,
      file_ids: b.fileIds?.length ? b.fileIds : null,
      send_at: b.sendAt,
      created_at: now(),
    })
    sendToUser(req.user.id, 'scheduled.changed', {})
    return scheduledDTO(ownScheduled(id, req.user.id))
  })

  app.patch('/scheduled/:id', async (req) => {
    const r = ownScheduled((req.params as { id: string }).id, req.user.id)
    if (r.sent_at) throw badRequest('이미 보낸 메시지입니다')
    const b = z.object({ text: z.string().max(40000).optional(), sendAt: z.number().optional() }).parse(req.body)
    if (b.sendAt !== undefined && b.sendAt < now() + 30_000) throw badRequest('예약 시각은 지금보다 뒤여야 합니다')
    update('scheduled_messages', { id: r.id }, { text: b.text, send_at: b.sendAt, error: b.sendAt !== undefined ? null : undefined })
    sendToUser(req.user.id, 'scheduled.changed', {})
    return scheduledDTO(ownScheduled(r.id, req.user.id))
  })

  app.post('/scheduled/:id/send', async (req) => {
    const r = ownScheduled((req.params as { id: string }).id, req.user.id)
    if (r.sent_at) throw badRequest('이미 보낸 메시지입니다')
    assertCanPost(req.user, assertChannelWrite(req.user, r.channel_id), r.parent_id)
    const m = sendScheduled({ ...r, error: null })
    return m ? messageDTO(m) : { ok: false }
  })

  app.delete('/scheduled/:id', async (req) => {
    const r = ownScheduled((req.params as { id: string }).id, req.user.id)
    q.run('DELETE FROM scheduled_messages WHERE id=? AND sent_at IS NULL', [r.id])
    sendToUser(req.user.id, 'scheduled.changed', {})
    return { ok: true }
  })

  // ───────── 리마인더 / 나중에 ─────────
  const ownReminder = (id: string, userId: string) => {
    const r = q.get<ReminderRow>('SELECT * FROM reminders WHERE id=? AND user_id=?', [id, userId])
    if (!r) throw notFound('리마인더를 찾을 수 없습니다')
    return r
  }
  const createReminder = (user: AuthUser, text: string, at: number, messageId?: string | null) => {
    if (at < now() + 5_000) throw badRequest('알림 시각은 지금보다 뒤여야 합니다')
    if (messageId) {
      const m = getMessage(messageId)
      if (!m) throw notFound()
      assertChannelRead(user, m.channel_id)
      // 같은 메시지에 걸린 안 끝난 리마인더는 시각만 바꾼다
      const ex = q.get<{ id: string }>('SELECT id FROM reminders WHERE user_id=? AND message_id=? AND done_at IS NULL', [user.id, messageId])
      if (ex) {
        q.run('UPDATE reminders SET remind_at=?, fired_at=NULL, text=? WHERE id=?', [at, text, ex.id])
        sendToUser(user.id, 'reminders.changed', {})
        return ex.id
      }
    }
    const id = newId('rm_')
    insert('reminders', { id, user_id: user.id, text, message_id: messageId ?? null, remind_at: at, created_at: now() })
    sendToUser(user.id, 'reminders.changed', {})
    return id
  }

  app.get('/reminders', async (req) => {
    const qs = z.object({ done: z.coerce.boolean().optional() }).parse(req.query)
    const rows = qs.done
      ? q.all<ReminderRow>('SELECT * FROM reminders WHERE user_id=? AND done_at IS NOT NULL ORDER BY done_at DESC LIMIT 100', [req.user.id])
      : q.all<ReminderRow>('SELECT * FROM reminders WHERE user_id=? AND done_at IS NULL ORDER BY remind_at', [req.user.id])
    return rows.map(reminderDTO)
  })

  app.post('/reminders', async (req) => {
    const b = z
      .object({ text: z.string().max(2000).default(''), at: z.number().optional(), when: z.string().optional(), messageId: z.string().nullable().optional() })
      .parse(req.body)
    let at = b.at
    let text = b.text
    if (at === undefined) {
      const p = b.when ? parseWhen(b.when, req.user.timezone) : null
      if (!p) throw badRequest('시각을 알아듣지 못했습니다. 예: "10분 뒤", "내일 오전 9시", "금요일 3시"')
      at = p.at
      if (!text) text = p.rest
    }
    if (!text && !b.messageId) throw badRequest('알림 내용을 적어 주세요')
    const id = createReminder(req.user, text, at, b.messageId)
    return reminderDTO(ownReminder(id, req.user.id))
  })

  app.patch('/reminders/:id', async (req) => {
    const r = ownReminder((req.params as { id: string }).id, req.user.id)
    const b = z.object({ done: z.boolean().optional(), at: z.number().optional(), text: z.string().max(2000).optional() }).parse(req.body)
    if (b.at !== undefined && b.at < now() + 5_000) throw badRequest('알림 시각은 지금보다 뒤여야 합니다')
    update('reminders', { id: r.id }, {
      done_at: b.done === undefined ? undefined : b.done ? now() : null,
      remind_at: b.at,
      fired_at: b.at !== undefined ? null : undefined,
      text: b.text,
    })
    sendToUser(req.user.id, 'reminders.changed', {})
    return reminderDTO(ownReminder(r.id, req.user.id))
  })

  app.delete('/reminders/:id', async (req) => {
    const r = ownReminder((req.params as { id: string }).id, req.user.id)
    q.run('DELETE FROM reminders WHERE id=?', [r.id])
    sendToUser(req.user.id, 'reminders.changed', {})
    return { ok: true }
  })

  app.post('/reminders/parse', async (req) => {
    const b = z.object({ when: z.string() }).parse(req.body)
    const p = parseWhen(b.when, req.user.timezone)
    return p ?? { at: null, rest: b.when }
  })

  // ───────── 투표 ─────────
  const pollState = (m: MessageRow) => {
    const meta = parseJSON<Record<string, any>>(m.meta, {})
    if (!meta.poll) throw badRequest('투표가 아닙니다')
    return meta
  }
  /** 표를 다시 세어 meta.poll 에 반영하고 message.updated 를 보낸다 */
  const refreshPoll = (messageId: string) => {
    const m = getMessage(messageId)!
    const meta = pollState(m)
    const votes = q.all<{ user_id: string; option_idx: number }>('SELECT user_id, option_idx FROM poll_votes WHERE message_id=? ORDER BY created_at', [messageId])
    const n = meta.poll.options.length
    meta.poll.counts = Array.from({ length: n }, (_, i) => votes.filter((v) => v.option_idx === i).length)
    meta.poll.voterCount = new Set(votes.map((v) => v.user_id)).size
    meta.poll.voters = meta.poll.anonymous ? undefined : Array.from({ length: n }, (_, i) => votes.filter((v) => v.option_idx === i).map((v) => v.user_id))
    q.run('UPDATE messages SET meta=? WHERE id=?', [JSON.stringify(meta), messageId])
    sendToChannel(m.channel_id, 'message.updated', messageDTO(getMessage(messageId)!))
  }

  const createPoll = (user: AuthUser, channelId: string, question: string, options: string[], multi: boolean, anonymous: boolean, parentId?: string | null) => {
    const opts = options.map((o) => o.trim()).filter(Boolean)
    if (!question.trim()) throw badRequest('질문을 적어 주세요')
    if (opts.length < 2 || opts.length > 10) throw badRequest('보기는 2~10개여야 합니다')
    assertCanPost(user, assertChannelWrite(user, channelId), parentId)
    return postMessage({
      channelId,
      userId: user.id,
      parentId: parentId ?? null,
      text: `📊 *${question.trim()}*`,
      meta: { poll: { question: question.trim(), options: opts, multi, anonymous, counts: opts.map(() => 0), voterCount: 0, voters: anonymous ? undefined : opts.map(() => []) } },
    })
  }

  app.post('/polls', async (req) => {
    const b = z
      .object({
        channelId: z.string(),
        parentId: z.string().nullable().optional(),
        question: z.string().max(300),
        options: z.array(z.string().max(120)).min(2).max(10),
        multi: z.boolean().default(false),
        anonymous: z.boolean().default(false),
      })
      .parse(req.body)
    return messageDTO(createPoll(req.user, b.channelId, b.question, b.options, b.multi, b.anonymous, b.parentId))
  })

  app.post('/messages/:id/vote', async (req) => {
    const m = getMessage((req.params as { id: string }).id)
    if (!m || m.deleted) throw notFound()
    assertChannelWrite(req.user, m.channel_id)
    const meta = pollState(m)
    if (meta.poll.closed) throw badRequest('마감된 투표입니다')
    const b = z.object({ option: z.number().int().min(0) }).parse(req.body)
    if (b.option >= meta.poll.options.length) throw badRequest('없는 보기입니다')
    q.tx(() => {
      const had = q.get('SELECT 1 FROM poll_votes WHERE message_id=? AND user_id=? AND option_idx=?', [m.id, req.user.id, b.option])
      if (!meta.poll.multi) q.run('DELETE FROM poll_votes WHERE message_id=? AND user_id=?', [m.id, req.user.id])
      if (had) q.run('DELETE FROM poll_votes WHERE message_id=? AND user_id=? AND option_idx=?', [m.id, req.user.id, b.option])
      else q.run('INSERT INTO poll_votes(message_id,user_id,option_idx,created_at) VALUES(?,?,?,?)', [m.id, req.user.id, b.option, now()])
    })
    refreshPoll(m.id)
    return { mine: q.all<{ option_idx: number }>('SELECT option_idx FROM poll_votes WHERE message_id=? AND user_id=?', [m.id, req.user.id]).map((r) => r.option_idx) }
  })

  app.get('/messages/:id/vote', async (req) => {
    const m = getMessage((req.params as { id: string }).id)
    if (!m) throw notFound()
    assertChannelRead(req.user, m.channel_id)
    return { mine: q.all<{ option_idx: number }>('SELECT option_idx FROM poll_votes WHERE message_id=? AND user_id=?', [m.id, req.user.id]).map((r) => r.option_idx) }
  })

  app.post('/messages/:id/poll/close', async (req) => {
    const m = getMessage((req.params as { id: string }).id)
    if (!m) throw notFound()
    if (m.user_id !== req.user.id && !isAdmin(req.user)) throw forbidden('투표를 만든 사람만 마감할 수 있습니다')
    const meta = pollState(m)
    meta.poll.closed = !meta.poll.closed
    q.run('UPDATE messages SET meta=? WHERE id=?', [JSON.stringify(meta), m.id])
    refreshPoll(m.id)
    return { ok: true }
  })

  // ───────── AI 요약·번역 ─────────
  const needLlm = () => {
    if (!llmEnabled()) throw badRequest('AI(LLM)가 연결되지 않았습니다. 관리 → 설정에서 LLM 을 연결하세요')
  }
  const userName = (id: string) => q.get<{ name: string }>('SELECT name FROM users WHERE id=?', [id])?.name ?? '알 수 없음'
  const plain = (t: string) =>
    t
      .replace(/<@([a-z0-9_]+)(\|[^>]*)?>/g, (_, id) => '@' + userName(id))
      .replace(/<#[a-z0-9_]+\|([^>]+)>/g, '#$1')
      .replace(/<!subteam\^[a-z0-9_]+(\|([^>]+))?>/g, (_, __, h) => '@' + (h ?? '그룹'))
      .replace(/<!(channel|here|everyone)>/g, '@$1')
      .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)')
      .replace(/<(https?:[^>]+)>/g, '$1')

  const summarize = async (user: AuthUser, channelId: string, parentId?: string | null, hours = 24) => {
    needLlm()
    const ch = assertChannelRead(user, channelId)
    let rows: MessageRow[]
    if (parentId) {
      const p = getMessage(parentId)
      if (!p || p.channel_id !== channelId) throw badRequest('잘못된 스레드')
      rows = [p, ...q.all<MessageRow>('SELECT * FROM messages WHERE parent_id=? AND deleted=0 ORDER BY created_at', [parentId])]
    } else {
      rows = q
        .all<MessageRow>(
          "SELECT * FROM messages WHERE channel_id=? AND deleted=0 AND kind<>'system' AND created_at>=? ORDER BY created_at DESC LIMIT 400",
          [channelId, now() - hours * 3600_000],
        )
        .reverse()
    }
    rows = rows.filter((m) => m.text.trim())
    if (!rows.length) return { text: '요약할 메시지가 없습니다.', count: 0 }
    const fmt = new Intl.DateTimeFormat('ko-KR', { timeZone: user.timezone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    let transcript = rows.map((m) => `[${fmt.format(m.created_at)}] ${userName(m.user_id)}${m.parent_id && !parentId ? ' (스레드 답글)' : ''}: ${plain(m.text)}`).join('\n')
    if (transcript.length > 60_000) transcript = transcript.slice(-60_000)
    const where = parentId ? '스레드' : ch.kind === 'dm' || ch.kind === 'group' ? '대화' : `#${ch.name} 채널`
    const text = await chat(
      '당신은 사내 메신저의 대화를 요약하는 도우미입니다. 한국어로, 짧은 문장과 글머리표로 씁니다. 대화에 없는 내용은 지어내지 않습니다.',
      [
        {
          role: 'user',
          content: `다음은 ${where}의 메시지입니다${parentId ? '' : ` (최근 ${hours}시간)`}. 아래 형식으로 요약하세요.\n\n*핵심 내용* (3~7개)\n*결정된 것*\n*할 일* (담당자가 있으면 이름과 함께)\n*아직 열린 질문*\n\n해당 항목이 없으면 그 제목은 빼세요.\n\n---\n${transcript}`,
        },
      ],
      1500,
    )
    return { text: text ?? '요약하지 못했습니다.', count: rows.length }
  }

  app.post('/ai/summarize', async (req) => {
    const b = z.object({ channelId: z.string(), parentId: z.string().nullable().optional(), hours: z.number().min(1).max(24 * 14).default(24) }).parse(req.body)
    return summarize(req.user, b.channelId, b.parentId, b.hours)
  })

  app.post('/ai/translate', async (req) => {
    needLlm()
    const b = z.object({ messageId: z.string(), lang: z.string().max(20).default('ko') }).parse(req.body)
    const m = getMessage(b.messageId)
    if (!m || m.deleted) throw notFound()
    assertChannelRead(req.user, m.channel_id)
    const LANG: Record<string, string> = { ko: '한국어', en: '영어', ja: '일본어', zh: '중국어(간체)', vi: '베트남어', es: '스페인어' }
    const target = LANG[b.lang] ?? b.lang
    const text = await chat(
      `당신은 번역가입니다. 사용자가 준 메시지를 ${target}로 자연스럽게 번역합니다. 번역문만 출력하세요. 이미 ${target}이면 그대로 돌려주세요. *굵게*, _기울임_, \`코드\` 같은 서식 기호는 유지합니다.`,
      [{ role: 'user', content: plain(m.text) }],
      2000,
    )
    return { text: text?.trim() ?? '', lang: b.lang }
  })

  // ───────── 슬래시 명령 ─────────
  app.post('/commands', async (req) => {
    const b = z.object({ channelId: z.string(), parentId: z.string().nullable().optional(), text: z.string().max(40000) }).parse(req.body)
    const m = /^\/([a-z가-힣]+)(?:\s+([\s\S]*))?$/i.exec(b.text.trim())
    if (!m) throw badRequest('명령을 알아듣지 못했습니다')
    const cmd = m[1].toLowerCase()
    const arg = (m[2] ?? '').trim()
    const user = req.user
    const ch = assertChannelRead(user, b.channelId)
    const isDm = ch.kind === 'dm' || ch.kind === 'group'
    const post = (text: string, meta?: Record<string, unknown>) => {
      assertCanPost(user, assertChannelWrite(user, b.channelId), b.parentId)
      const msg = postMessage({ channelId: b.channelId, userId: user.id, text, parentId: b.parentId ?? null, meta })
      void unfurlMessage(msg.id)
      return { message: messageDTO(msg) }
    }
    const reply = (text: string, title?: string) => ({ ephemeral: text, title })

    switch (cmd) {
      case 'remind':
      case '리마인드':
      case '알림': {
        const body = arg.replace(/^(me|나|나에게|저)\s+/i, '')
        if (!body) return reply('사용법: /remind 10분 뒤 회의 준비  ·  /remind 내일 오전 9시 보고서 제출  ·  /remind 금요일 3시 배포')
        const p = parseWhen(body, user.timezone)
        if (!p) return reply('시각을 알아듣지 못했습니다. 예: "10분 뒤", "2시간 후", "내일 오전 9시", "금요일 3시", "15:30"')
        if (!p.rest) return reply('알림 내용도 적어 주세요. 예: /remind 10분 뒤 회의 준비')
        createReminder(user, p.rest, p.at)
        const when = new Intl.DateTimeFormat('ko-KR', { timeZone: user.timezone, month: 'long', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(p.at)
        return reply(`⏰ ${when}에 "${p.rest}" 알려 드릴게요.`)
      }
      case 'poll':
      case '투표': {
        // /poll 질문 | 보기1 | 보기2   또는   /poll "질문" "보기1" "보기2"
        let parts = arg.includes('|') ? arg.split('|') : [...arg.matchAll(/"([^"]+)"|“([^”]+)”/g)].map((x) => x[1] ?? x[2])
        parts = parts.map((s) => s.trim()).filter(Boolean)
        const flags = { multi: /(^|\s)--multi(\s|$)/.test(arg), anonymous: /(^|\s)--anon(\s|$)/.test(arg) }
        parts = parts.map((s) => s.replace(/--(multi|anon)/g, '').trim()).filter(Boolean)
        if (parts.length < 3) return reply('사용법: /poll 점심 뭐 먹을까요? | 김밥 | 국수 | 돈가스   (여러 개 고르기: --multi, 익명: --anon)')
        return { message: messageDTO(createPoll(user, b.channelId, parts[0], parts.slice(1), flags.multi, flags.anonymous, b.parentId)) }
      }
      case 'shrug':
        return post(`${arg ? arg + ' ' : ''}¯\\_(ツ)_/¯`)
      case 'me':
        if (!arg) return reply('사용법: /me 커피 사러 갑니다')
        return post(`_${arg}_`)
      case 'topic':
      case '주제': {
        if (isDm) return reply('DM 에는 주제를 둘 수 없습니다')
        if (!isMember(b.channelId, user.id)) return reply('채널 멤버만 주제를 바꿀 수 있습니다')
        update('channels', { id: b.channelId }, { topic: arg || null })
        postMessage({ channelId: b.channelId, userId: user.id, text: `채널 주제를 "${arg}"(으)로 변경했습니다.`, kind: 'system' })
        sendToChannel(b.channelId, 'channel.updated', { id: b.channelId })
        return reply('주제를 바꿨습니다')
      }
      case 'invite':
      case '초대': {
        if (ch.kind === 'dm') return reply('1:1 DM 에는 초대할 수 없습니다')
        if (!isMember(b.channelId, user.id)) return reply('채널 멤버만 초대할 수 있습니다')
        const ids = [...arg.matchAll(/<@([a-z0-9_]+)>/g)].map((x) => x[1])
        if (!ids.length) return reply('사용법: /invite @이름 @이름')
        const added: string[] = []
        for (const id of ids) {
          const u = q.get<{ id: string; role: string; active: number }>('SELECT id, role, active FROM users WHERE id=?', [id])
          if (!u || !u.active || u.role === 'bot' || u.role === 'visitor' || isMember(b.channelId, id)) continue
          addMember(b.channelId, id)
          postMessage({ channelId: b.channelId, userId: user.id, text: `<@${id}> 님을 초대했습니다.`, kind: 'system' })
          added.push(id)
        }
        return reply(added.length ? `${added.length}명을 초대했습니다` : '초대할 사람이 없습니다 (이미 멤버이거나 없는 사용자)')
      }
      case 'leave':
      case '나가기': {
        if (isDm) return reply('DM 은 나갈 수 없습니다')
        q.run('DELETE FROM channel_members WHERE channel_id=? AND user_id=?', [b.channelId, user.id])
        postMessage({ channelId: b.channelId, userId: user.id, text: '채널에서 나갔습니다.', kind: 'system' })
        sendToUser(user.id, 'channel.left', { channelId: b.channelId })
        return { ephemeral: `#${ch.name} 에서 나갔습니다`, navigate: '/c' }
      }
      case 'mute':
      case '음소거': {
        const cur = q.get<{ muted: number }>('SELECT muted FROM channel_members WHERE channel_id=? AND user_id=?', [b.channelId, user.id])
        if (!cur) return reply('멤버가 아닌 채널입니다')
        q.run('UPDATE channel_members SET muted=? WHERE channel_id=? AND user_id=?', [cur.muted ? 0 : 1, b.channelId, user.id])
        sendToUser(user.id, 'channel.updated', { id: b.channelId })
        return reply(cur.muted ? '음소거를 풀었습니다' : '이 대화를 음소거했습니다')
      }
      case 'status':
      case '상태': {
        if (!arg || /^(clear|지우기|해제)$/.test(arg)) {
          q.run('UPDATE users SET status_emoji=NULL, status_text=NULL, status_expires_at=NULL WHERE id=?', [user.id])
        } else {
          const em = /^(\p{Extended_Pictographic}️?|:[a-z0-9_+-]+:)\s*/u.exec(arg)
          q.run('UPDATE users SET status_emoji=?, status_text=?, status_expires_at=NULL WHERE id=?', [em ? em[1] : '💬', arg.slice(em?.[0].length ?? 0) || null, user.id])
        }
        broadcast('user.updated', userDTO(q.get('SELECT * FROM users WHERE id=?', [user.id])))
        return reply(arg && !/^(clear|지우기|해제)$/.test(arg) ? `상태를 "${arg}"(으)로 바꿨습니다` : '상태를 지웠습니다')
      }
      case 'summary':
      case 'summarize':
      case '요약': {
        const h = /(\d+)\s*(시간|h|일|d)/i.exec(arg)
        const hours = h ? Number(h[1]) * (/일|d/i.test(h[2]) ? 24 : 1) : 24
        const r = await summarize(user, b.channelId, b.parentId, Math.min(hours, 24 * 14))
        return reply(r.text, b.parentId ? '스레드 요약' : `최근 ${hours}시간 요약 · 메시지 ${r.count}개`)
      }
      case 'workflow':
      case '워크플로': {
        const { runWorkflow } = await import('../services/workflows')
        const list = q.all<any>("SELECT * FROM workflows WHERE enabled=1 AND json_extract(trigger,'$.type')='manual'")
        const usable = list.filter((w) => {
          const cid = JSON.parse(w.trigger).channelId
          return !cid || cid === b.channelId
        })
        if (!arg) return reply(usable.length ? `실행할 수 있는 워크플로: ${usable.map((w) => w.name).join(', ')}\n사용법: /workflow 이름` : '이 대화에서 실행할 수 있는 워크플로가 없습니다')
        const w = usable.find((x) => x.name === arg) ?? usable.find((x) => x.name.includes(arg))
        if (!w) return reply(`"${arg}" 워크플로가 없습니다`)
        const r = await runWorkflow(w, { userId: user.id, channelId: b.channelId, messageId: null, parentId: b.parentId ?? null, text: '', emoji: '' })
        return reply(r.status === 'ok' ? `"${w.name}" 워크플로를 실행했습니다` : `"${w.name}" 실행 중 오류: ${r.log[r.log.length - 1] ?? ''}`)
      }
      case 'giphy':
        return reply('GIF 검색은 지원하지 않습니다. 이미지를 끌어다 놓아 올리세요.')
      default:
        return reply(`"/${cmd}" 은(는) 없는 명령입니다. /remind, /poll, /summary, /status, /topic, /invite, /mute, /leave, /me, /shrug, /workflow 를 쓸 수 있습니다.`)
    }
  })
}

