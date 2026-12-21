import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { q, update } from '../db'
import { audit, isAdmin, requireUser, type AuthUser } from '../lib/auth'
import { forbidden, notFound, now } from '../lib/util'
import { createMeeting, getMeeting, meetingDTO, MeetingRow } from '../services/meetings'
import { meetingAccessible, getFile } from '../services/storage'
import { closeRoom, getRoom, initSfu, liveRooms, registerSfuRpc, setRoomRecordMode } from '../services/sfu'
import { initRecorder, regenerateMinutes } from '../services/recorder'
import { applyMeetingRetention, deleteMeeting } from '../services/meetingRetention'
import { createMeetingLink, getMeetingLink, meetingLinkDTO, meetingVisitors, revokeMeetingLink, type MeetingLinkRow } from '../services/guestLinks'
import { baseUrl } from '../services/calendarSync'
import { registerJob, enqueue } from '../lib/jobs'
import { getOrCreateDm, notifyUser, postMessage } from '../services/chat'
import { assertChannelRead } from './channels'
import { queueIndex } from '../services/indexer'
import { llmEnabled, settings, sttEnabled } from '../services/settings'

const modes = z.enum(['none', 'minutes', 'audio', 'video'])
const canManage = (user: AuthUser, m: MeetingRow) => m.host_id === user.id || isAdmin(user)

export default async function meetingRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser)

  app.get('/meetings', async (req) => {
    const scope = (req.query as any).scope ?? 'all'
    const rows = q.all<MeetingRow>(
      `SELECT * FROM meetings WHERE ${scope === 'live' ? "status='live' AND" : scope === 'upcoming' ? "status='scheduled' AND" : scope === 'past' ? "status IN ('ended','processing') AND" : ''} 1=1
        ORDER BY coalesce(started_at, scheduled_at, created_at) DESC LIMIT 300`,
    )
    return rows.filter((m) => meetingAccessible(req.user, m.id) || isAdmin(req.user)).map((m) => ({ ...meetingDTO(m), live: !!getRoom(m.id), peers: getRoom(m.id)?.peers.size ?? 0 }))
  })

  app.get('/meetings/capabilities', async () => ({ stt: sttEnabled(), llm: llmEnabled() }))

  app.post('/meetings', async (req) => {
    if (req.user.role === 'guest') throw forbidden()
    const b = z
      .object({
        title: z.string().min(1).max(200).default('회의'),
        channelId: z.string().nullable().optional(),
        recordMode: modes.optional(),
        scheduledAt: z.number().nullable().optional(),
        inviteUserIds: z.array(z.string()).optional(),
      })
      .parse(req.body)
    let channelId = b.channelId ?? null
    if (channelId) assertChannelRead(req.user, channelId)
    else if (b.inviteUserIds?.length) channelId = getOrCreateDm([req.user.id, ...b.inviteUserIds])
    const m = createMeeting({ title: b.title, hostId: req.user.id, channelId, recordMode: b.recordMode, scheduledAt: b.scheduledAt })
    if (channelId) {
      const msg = postMessage({
        channelId,
        userId: req.user.id,
        text: b.scheduledAt ? `📅 회의를 예약했습니다: *${m.title}*` : `🎥 회의를 시작합니다: *${m.title}*`,
        meta: { meetingId: m.id, card: 'meeting' },
      })
      update('meetings', { id: m.id }, { message_id: msg.id })
    }
    for (const u of b.inviteUserIds ?? [])
      if (u !== req.user.id) notifyUser(u, { kind: 'meeting', title: `${req.user.name} 님이 회의에 초대했습니다`, body: m.title, link: `/meet/${m.id}` })
    return meetingDTO(getMeeting(m.id)!)
  })

  app.get('/meetings/:id', async (req) => {
    const m = getMeeting((req.params as any).id)
    if (!m) throw notFound('회의를 찾을 수 없습니다')
    const can = meetingAccessible(req.user, m.id) || isAdmin(req.user)
    if (!can && req.user.role === 'guest') throw forbidden()
    const room = getRoom(m.id)
    const files = q
      .all<{ id: string }>("SELECT id FROM files WHERE space='meeting' AND space_id=? AND is_dir=0 AND trashed_at IS NULL ORDER BY created_at", [m.id])
      .map((r) => getFile(r.id)!)
      .map((f) => ({ id: f.id, name: f.name, kind: f.kind, size: f.size, mime: f.mime }))
    return { ...meetingDTO(m, can), live: !!room, peers: room?.peers.size ?? 0, files, canManage: m.host_id === req.user.id || isAdmin(req.user) }
  })

  app.patch('/meetings/:id', async (req) => {
    const m = getMeeting((req.params as any).id)
    if (!m) throw notFound()
    if (!canManage(req.user, m)) throw forbidden('호스트만 수정할 수 있습니다')
    const b = z
      .object({ title: z.string().min(1).optional(), recordMode: modes.optional(), minutes: z.string().optional(), scheduledAt: z.number().nullable().optional(), keepForever: z.boolean().optional() })
      .parse(req.body)
    update('meetings', { id: m.id }, { title: b.title, minutes: b.minutes, scheduled_at: b.scheduledAt, keep_forever: b.keepForever === undefined ? undefined : b.keepForever ? 1 : 0 })
    if (b.keepForever !== undefined) audit(req.user.id, b.keepForever ? 'meeting.keep' : 'meeting.unkeep', m.id)
    if (b.recordMode && b.recordMode !== m.record_mode) await setRoomRecordMode(m.id, b.recordMode)
    if (b.minutes !== undefined || b.title) queueIndex('meeting', m.id)
    return meetingDTO(getMeeting(m.id)!, true)
  })

  app.post('/meetings/:id/end', async (req) => {
    const m = getMeeting((req.params as any).id)
    if (!m) throw notFound()
    if (m.host_id !== req.user.id && !isAdmin(req.user)) throw forbidden('호스트만 종료할 수 있습니다')
    await closeRoom(m.id)
    return meetingDTO(getMeeting(m.id)!)
  })

  app.post('/meetings/:id/minutes', async (req) => {
    const m = getMeeting((req.params as any).id)
    if (!m) throw notFound()
    if (!meetingAccessible(req.user, m.id) && !isAdmin(req.user)) throw forbidden()
    const minutes = await regenerateMinutes(m.id)
    return { minutes }
  })

  app.delete('/meetings/:id', async (req) => {
    const m = getMeeting((req.params as any).id)
    if (!m) throw notFound()
    if (!canManage(req.user, m)) throw forbidden()
    await deleteMeeting(m)
    audit(req.user.id, 'meeting.delete', m.id, { title: m.title })
    return { ok: true }
  })

  // ───────── 외부인 참가 링크 (계정 없이 /join/<token> 으로 입장) ─────────
  const meetingForLinks = (req: { user: AuthUser; params: unknown }) => {
    const m = getMeeting((req.params as { id: string }).id)
    if (!m) throw notFound('회의를 찾을 수 없습니다')
    if (!canManage(req.user, m)) throw forbidden('호스트나 관리자만 외부 참가 링크를 관리할 수 있습니다')
    return m
  }
  const withUrl = (req: Parameters<typeof baseUrl>[0], l: MeetingLinkRow) => ({ ...meetingLinkDTO(l), url: `${baseUrl(req)}/join/${l.token}` })

  app.get('/meetings/:id/links', async (req) => {
    const m = meetingForLinks(req)
    const links = q.all<MeetingLinkRow>('SELECT * FROM meeting_links WHERE meeting_id=? ORDER BY created_at DESC', [m.id])
    return { enabled: settings().meetings.allowGuestLinks, links: links.map((l) => withUrl(req, l)), visitors: meetingVisitors(m.id) }
  })
  app.post('/meetings/:id/links', async (req) => {
    const m = meetingForLinks(req)
    if (!settings().meetings.allowGuestLinks) throw forbidden('관리자가 외부 참가 링크를 꺼 두었습니다')
    const b = z.object({ days: z.number().int().min(1).max(90).default(7), requireApproval: z.boolean().default(true) }).parse(req.body ?? {})
    return withUrl(req, createMeetingLink(m.id, req.user.id, b))
  })
  app.delete('/meetings/:id/links/:token', async (req) => {
    const m = meetingForLinks(req)
    const l = getMeetingLink((req.params as { token: string }).token)
    if (!l || l.meeting_id !== m.id) throw notFound()
    await revokeMeetingLink(l, req.user.id)
    return { ok: true }
  })

  // 보관 기간 정리 지금 실행 (관리자)
  app.post('/admin/meetings/retention/run', async (req) => {
    if (!isAdmin(req.user)) throw forbidden()
    return applyMeetingRetention()
  })

  app.get('/admin/meetings/live', async (req) => {
    if (!isAdmin(req.user)) throw forbidden()
    return liveRooms()
  })
  void now
}

export function initMeetings() {
  registerSfuRpc()
  initRecorder()
  // 보관 기간 정리: 부팅 5분 뒤 한 번, 이후 6시간마다
  registerJob('meetings.retention', async (_p, ctx) => {
    await applyMeetingRetention(ctx.log)
  })
  const schedule = () => enqueue('meetings.retention', {}, { dedupeKey: 'meetings.retention' })
  setTimeout(schedule, 5 * 60_000).unref()
  setInterval(schedule, 6 * 3600_000).unref()
  initSfu().catch((e) => console.error('미디어 서버(mediasoup) 시작 실패 — 화상회의 비활성화:', e?.message))
}
