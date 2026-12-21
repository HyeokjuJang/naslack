/**
 * 회의 (server/src/routes/meetings.ts, guests.ts 와 같은 응답 모양)
 * 맡은 경로: /meetings*, /meetings/:id/links*, /join/:token
 * 실제 중계(mediasoup)는 없다. 회의 방은 DemoMeetingRoom.tsx 가 그리고, 들어오고 나갈 때 아래 enterMeeting · leaveMeeting 을 부른다.
 */
import { shareOrigin } from '../../lib/runtime'
import type { Meeting, MeetingLink } from '../../lib/types'
import { assertChannelRead, getOrCreateDm, notifyMe, postMessage } from '../chat'
import { db, findUser, need, save } from '../db'
import { tr } from '../../lib/i18n'
import { route } from '../router'
import { publish, rpc } from '../rt'
import { DAY, badRequest, demoUnavailable, forbidden, newId, notFound, now } from '../util'

const MODES = ['none', 'minutes', 'audio', 'video']
const isAdmin = (u: { role: string }) => u.role === 'owner' || u.role === 'admin'

const getMeeting = (id: string) => db.meetings.find((m) => m.id === id)
const live = (m: Meeting) => m.status === 'live'
const peers = (m: Meeting) => (live(m) ? m.participants.filter((p) => !p.leftAt).length : 0)

/** 서버의 meetingDTO: 전사본 · 회의록 · 처리 기록은 full 일 때만 싣는다 */
function meetingDTO(m: Meeting, full = false) {
  const { transcript, minutes, processLog, ...rest } = m
  return {
    ...rest,
    participants: m.participants.map((p) => {
      const u = findUser(p.userId)
      return { userId: p.userId, joinedAt: p.joinedAt, leftAt: p.leftAt, name: u?.name ?? p.name ?? '참가자', visitor: !!p.visitor }
    }),
    keepForever: !!m.keepForever,
    mediaPurgedAt: m.mediaPurgedAt ?? null,
    purgeAt: m.purgeAt ?? { video: null, audio: null, all: null },
    ...(full ? { transcript: transcript ?? [], minutes: minutes ?? null, processLog: processLog ?? null } : {}),
  }
}

const listDTO = (m: Meeting) => ({ ...meetingDTO(m), live: live(m), peers: peers(m) })
const meetingFiles = (id: string) =>
  db.files
    .filter((f) => f.space === 'meeting' && f.spaceId === id && !f.isDir && !f.trashedAt)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((f) => ({ id: f.id, name: f.name, kind: f.kind, size: f.size, mime: f.mime }))

/** 회의가 바뀌었다고 알린다 (목록 · 상세 · 메시지 속 회의 카드가 다시 읽는다) */
const changed = (m: Meeting) => publish('meeting.updated', listDTO(m))

// ───────── 회의록 만들기 (서버는 LLM 을 쓰고, 데모는 전사본에서 간단히 엮는다) ─────────
function buildMinutes(m: Meeting): string {
  const lines = m.transcript ?? []
  const names = [...new Set(lines.map((l) => l.name))]
  const picks = lines.filter((l) => l.text.length > 18).slice(0, 5)
  const todo = lines.filter((l) => (/(올리|맡|확인하|정리하|해 두|줄여 두|요청하|반영하|보|넣어 두)겠습니다/.test(l.text) && !/시작하겠습니다|말씀드리겠습니다/.test(l.text)) || /\bI'll (?!start)/.test(l.text)).slice(0, 4)
  return [
    `# ${m.title}`,
    '',
    `## ${tr('요약')}`,
    tr('{names} 님이 이야기한 내용을 정리했습니다. (데모: 예시 회의록입니다)', { names: names.join(', ') }),
    '',
    `## ${tr('핵심 내용')}`,
    ...picks.map((l) => `- ${l.name}: ${l.text}`),
    ...(todo.length ? ['', `## ${tr('할 일')}`, ...todo.map((l) => `- [ ] ${l.name}: ${l.text}`)] : []),
    '',
  ].join('\n')
}

// ───────── 데모 회의 방이 쓰는 동작 ─────────
/** 내가 회의에 들어간다: 예정이거나 끝난 회의면 다시 진행 중으로 바꾼다 */
export function enterMeeting(id: string): Meeting | null {
  const m = getMeeting(id)
  if (!m) return null
  const t = now()
  if (m.status !== 'live') {
    m.status = 'live'
    m.startedAt = t
    m.endedAt = null
    // 다시 연 회의: 지난 참석자는 나간 것으로 둔다
    for (const p of m.participants) p.leftAt = p.leftAt ?? t
  }
  const mine = m.participants.find((p) => p.userId === db.meId)
  if (mine) mine.leftAt = null
  else m.participants.push({ userId: db.meId, joinedAt: t, leftAt: null })
  changed(m)
  save()
  return m
}

/** 예시 참가자가 회의에 들어와 있게 한다 (참석자 목록 · 인원 수에 보이도록) */
export function addParticipants(id: string, userIds: string[]) {
  const m = getMeeting(id)
  if (!m) return
  const t = now()
  for (const userId of userIds) {
    const p = m.participants.find((x) => x.userId === userId)
    if (p) p.leftAt = null
    else m.participants.push({ userId, joinedAt: t, leftAt: null })
  }
  changed(m)
  save()
}

/**
 * 내가 회의에서 나온다. 데모에서는 내가 나오면 회의도 끝난다: 방에서 오간 말을 전사본으로 남기고 회의록을 만든다.
 * spoken 의 at 은 말한 시각(ms)이다.
 */
export function leaveMeeting(id: string, spoken: { at: number; userId: string; text: string }[] = []) {
  const m = getMeeting(id)
  if (!m) return
  const t = now()
  const start = m.startedAt ?? t
  for (const p of m.participants) p.leftAt = p.leftAt ?? t
  m.status = 'ended'
  m.endedAt = t
  if (m.recordMode !== 'none') {
    const added = spoken.map((s) => {
      const sec = Math.max(0, Math.round((s.at - start) / 1000))
      return { start: sec, end: sec + Math.max(3, Math.round(s.text.length / 7)), userId: s.userId, name: findUser(s.userId)?.name ?? tr('참가자'), text: s.text }
    })
    // 이미 전사본이 있는 회의(다시 연 회의)는 그대로 두고, 새로 나눈 말이 있으면 그것으로 바꾼다
    if (added.length || !m.transcript?.length) m.transcript = added
    if (added.length && db.ext.meetingMinutes) delete db.ext.meetingMinutes[m.id]
    if (m.transcript.length && (added.length || !m.minutes)) m.minutes = buildMinutes(m)
    m.processLog = m.transcript.length ? tr('화자 {n}명 전사 완료 ({lines}문장)\n회의록 요약 완료 (데모)', { n: new Set(m.transcript.map((l) => l.userId)).size, lines: m.transcript.length }) : null
  }
  changed(m)
  if (m.minutes && m.recordMode !== 'none') notifyMe({ kind: 'meeting', title: tr('회의록이 준비되었습니다'), body: m.title, link: `/meetings/${m.id}` })
  save()
}

// ───────── 외부 참가 링크 ─────────
const linkDTO = (l: MeetingLink): MeetingLink => ({
  ...l,
  path: `/join/${l.token}`,
  // 데모 주소라는 것이 보이게 한다 (실제로 열리지 않는다)
  url: `${shareOrigin()}/join/${l.token}`,
  meetingTitle: getMeeting(l.meetingId)?.title,
  creatorName: findUser(l.createdBy)?.name,
  active: !l.revokedAt && (!l.expiresAt || l.expiresAt > now()),
})
const usableLink = (token: string) => {
  const l = db.meetingLinks.find((x) => x.token === token)
  if (!l || l.revokedAt || (l.expiresAt && l.expiresAt <= now())) throw notFound('만료되었거나 취소된 링크입니다')
  return { l, m: need(getMeeting(l.meetingId), '회의를 찾을 수 없습니다') }
}

export function registerMeetings() {
  route('GET', '/meetings', (c) => {
    const scope = c.query.scope ?? 'all'
    return db.meetings
      .filter((m) => (scope === 'live' ? m.status === 'live' : scope === 'upcoming' ? m.status === 'scheduled' : scope === 'past' ? m.status === 'ended' || m.status === 'processing' : true))
      .sort((a, b) => (b.startedAt ?? b.scheduledAt ?? b.createdAt) - (a.startedAt ?? a.scheduledAt ?? a.createdAt))
      .slice(0, 300)
      .map(listDTO)
  })

  // 데모에서는 음성 인식 · AI 요약이 켜진 것처럼 보여 준다 (회의록은 예시로 만든다)
  route('GET', '/meetings/capabilities', () => ({ stt: true, llm: true }))

  route('POST', '/meetings', (c) => {
    const b = c.body ?? {}
    const title = String(b.title ?? tr('회의')).trim().slice(0, 200) || tr('회의')
    if (b.recordMode != null && !MODES.includes(b.recordMode)) throw badRequest('기록 방식이 올바르지 않습니다')
    const invite: string[] = Array.isArray(b.inviteUserIds) ? b.inviteUserIds.filter((u: string) => findUser(u)) : []
    let channelId: string | null = b.channelId ?? null
    if (channelId) assertChannelRead(c.me, channelId)
    else if (invite.length) channelId = getOrCreateDm([c.me.id, ...invite]).id
    const m: Meeting = {
      id: newId('mt_'),
      title,
      channelId,
      messageId: null,
      hostId: c.me.id,
      recordMode: b.recordMode ?? 'minutes',
      status: 'scheduled',
      scheduledAt: typeof b.scheduledAt === 'number' ? b.scheduledAt : null,
      startedAt: null,
      endedAt: null,
      transcript: [],
      minutes: null,
      recordingFileId: null,
      audioFileId: null,
      participants: [],
      error: null,
      processLog: null,
      createdAt: now(),
      keepForever: false,
      mediaPurgedAt: null,
      purgeAt: { video: null, audio: null, all: null },
    }
    db.meetings.push(m)
    if (channelId) {
      const msg = postMessage({
        channelId,
        userId: c.me.id,
        text: m.scheduledAt ? tr('📅 회의를 예약했습니다: *{title}*', { title: m.title }) : tr('🎥 회의를 시작합니다: *{title}*', { title: m.title }),
        meta: { meetingId: m.id, card: 'meeting' },
      })
      m.messageId = msg.id
    }
    changed(m)
    return meetingDTO(m)
  })

  route('GET', '/meetings/:id', (c) => {
    const m = need(getMeeting(c.params.id), '회의를 찾을 수 없습니다')
    return { ...meetingDTO(m, true), live: live(m), peers: peers(m), files: meetingFiles(m.id), canManage: m.hostId === c.me.id || isAdmin(c.me) }
  })

  route('PATCH', '/meetings/:id', (c) => {
    const m = need(getMeeting(c.params.id))
    const b = c.body ?? {}
    // 서버는 호스트 · 관리자만 받는다. 데모 계정은 구성원이고 예시 회의 대부분의 호스트가 아니어서,
    // 회의록을 고쳐 보는 흐름이 막히지 않도록 참가한 회의의 회의록 수정만은 받는다 (제목 · 기록 방식 등은 그대로 호스트만).
    const minutesOnly = Object.keys(b).every((k) => k === 'minutes') && typeof b.minutes === 'string' && m.participants.some((p) => p.userId === c.me.id)
    if (m.hostId !== c.me.id && !isAdmin(c.me) && !minutesOnly) throw forbidden('호스트만 수정할 수 있습니다')
    if (b.recordMode !== undefined && !MODES.includes(b.recordMode)) throw badRequest('기록 방식이 올바르지 않습니다')
    if (typeof b.title === 'string' && b.title.trim()) m.title = b.title.trim()
    if (typeof b.minutes === 'string') m.minutes = b.minutes
    if (b.scheduledAt !== undefined) m.scheduledAt = b.scheduledAt
    if (b.keepForever !== undefined) m.keepForever = !!b.keepForever
    if (b.recordMode) m.recordMode = b.recordMode
    changed(m)
    return meetingDTO(m, true)
  })

  route('POST', '/meetings/:id/end', (c) => {
    const m = need(getMeeting(c.params.id))
    if (m.hostId !== c.me.id && !isAdmin(c.me)) throw forbidden('호스트만 종료할 수 있습니다')
    if (m.status === 'live') leaveMeeting(m.id)
    return meetingDTO(m)
  })

  route('POST', '/meetings/:id/minutes', async (c) => {
    const m = need(getMeeting(c.params.id))
    if (!m.transcript?.length) throw badRequest('전사본이 없어 회의록을 만들 수 없습니다')
    // 서버에서 요약하는 데 걸리는 시간만큼 기다린다
    await new Promise((r) => setTimeout(r, 900))
    // 처음부터 있던 회의는 원래 회의록으로, 데모 방에서 새로 한 회의는 전사본에서 다시 엮는다
    m.minutes = (db.ext.meetingMinutes?.[m.id] as string | undefined) ?? buildMinutes(m)
    changed(m)
    return { minutes: m.minutes }
  })

  route('DELETE', '/meetings/:id', (c) => {
    const m = need(getMeeting(c.params.id))
    if (m.hostId !== c.me.id && !isAdmin(c.me)) throw forbidden()
    db.meetings = db.meetings.filter((x) => x.id !== m.id)
    db.meetingLinks = db.meetingLinks.filter((l) => l.meetingId !== m.id)
    for (const f of db.files.filter((x) => x.space === 'meeting' && x.spaceId === m.id)) delete db.fileSrc[f.id]
    db.files = db.files.filter((f) => !(f.space === 'meeting' && f.spaceId === m.id))
    publish('meeting.updated', { id: m.id, deleted: true })
    return { ok: true }
  })

  // ───────── 외부인 참가 링크 ─────────
  const meetingForLinks = (c: { params: Record<string, string>; me: { id: string; role: string } }) => {
    const m = need(getMeeting(c.params.id), '회의를 찾을 수 없습니다')
    if (m.hostId !== c.me.id && !isAdmin(c.me)) throw forbidden('호스트나 관리자만 외부 참가 링크를 관리할 수 있습니다')
    return m
  }

  route('GET', '/meetings/:id/links', (c) => {
    const m = meetingForLinks(c)
    return {
      enabled: true,
      links: db.meetingLinks
        .filter((l) => l.meetingId === m.id)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(linkDTO),
      visitors: [],
    }
  })

  route('POST', '/meetings/:id/links', (c) => {
    const m = meetingForLinks(c)
    const days = Number(c.body?.days ?? 7)
    if (!Number.isInteger(days) || days < 1 || days > 90) throw badRequest('유효 기간은 1~90일이어야 합니다')
    const token = newId('').slice(0, 15) + 'demo'
    const l: MeetingLink = {
      token,
      path: `/join/${token}`,
      url: '',
      meetingId: m.id,
      createdBy: c.me.id,
      createdAt: now(),
      expiresAt: now() + days * DAY,
      revokedAt: null,
      requireApproval: c.body?.requireApproval !== false,
      uses: 0,
      lastUsedAt: null,
      active: true,
    }
    db.meetingLinks.push(l)
    return linkDTO(l)
  })

  route('DELETE', '/meetings/:id/links/:token', (c) => {
    const m = meetingForLinks(c)
    const l = db.meetingLinks.find((x) => x.token === c.params.token && x.meetingId === m.id)
    if (!l) throw notFound()
    l.revokedAt = l.revokedAt ?? now()
    l.active = false
    return { ok: true }
  })

  // 계정 없는 외부인의 참가 화면 (/join/<token>). 데모 주소는 밖에서 열리지 않으므로 정보만 보여 준다
  route(
    'GET',
    '/join/:token',
    (c) => {
      const { l, m } = usableLink(c.params.token)
      return {
        workspace: db.workspace.name,
        meeting: { id: m.id, title: m.title, recordMode: m.recordMode, status: m.status, hostName: findUser(m.hostId)?.name ?? null },
        requireApproval: l.requireApproval,
        me: null,
      }
    },
    { public: true },
  )
  route(
    'POST',
    '/join/:token',
    (c) => {
      usableLink(c.params.token)
      throw demoUnavailable()
    },
    { public: true },
  )

  // ───────── 회의 시그널링 ─────────
  // 데모 회의 방은 중계 서버 없이 화면 안에서만 움직이므로 받을 일이 없다. 실제 회의 방 코드가 불려도 멈추지 않게 빈 응답을 둔다.
  const none = () => ({})
  rpc('rtc.join', none)
  rpc('rtc.leave', none)
  rpc('rtc.end', none)
  rpc('rtc.chat', none)
  rpc('rtc.admit', none)
  rpc('rtc.kick', none)
  rpc('rtc.setMuted', none)
  rpc('rtc.setRecordMode', none)
  rpc('rtc.createTransport', none)
  rpc('rtc.connectTransport', none)
  rpc('rtc.produce', none)
  rpc('rtc.closeProducer', none)
  rpc('rtc.consume', none)
  rpc('rtc.resumeConsumer', none)
}
