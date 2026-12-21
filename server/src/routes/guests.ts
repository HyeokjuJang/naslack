import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { q, insert } from '../db'
import { audit, createSession, setVisitorCookie, visitorFromToken, VISITOR_COOKIE, VISITOR_TTL } from '../lib/auth'
import { badRequest, newId, notFound, now, pickColor, randomToken } from '../lib/util'
import { getMeeting } from '../services/meetings'
import { getMeetingLink, linkUsable } from '../services/guestLinks'
import { settings } from '../services/settings'

/**
 * 계정 없는 외부인의 회의 참가 (로그인 불필요).
 *  GET  /join/:token  회의 제목·기록 방식 확인 (+ 이미 이름을 넣었으면 그 정보)
 *  POST /join/:token  이름을 넣고 외부 참가자 세션(nvid 쿠키, 12시간)을 받는다
 * 이 세션은 일반 API 에는 통과되지 않고, 그 회의 하나의 시그널링(WebSocket rtc.*)만 쓸 수 있다.
 */
export default async function guestRoutes(app: FastifyInstance) {
  const load = (token: string) => {
    const l = getMeetingLink(token)
    if (!linkUsable(l)) throw notFound('만료되었거나 취소된 링크입니다')
    const m = getMeeting(l.meeting_id)
    if (!m) throw notFound('회의를 찾을 수 없습니다')
    return { l, m }
  }

  app.get('/join/:token', async (req) => {
    const { l, m } = load((req.params as { token: string }).token)
    const host = q.get<{ name: string }>('SELECT name FROM users WHERE id=?', [m.host_id])
    const me = visitorFromToken(req.cookies[VISITOR_COOKIE])
    return {
      workspace: settings().workspace.name,
      meeting: { id: m.id, title: m.title, recordMode: m.record_mode, status: m.status, hostName: host?.name ?? null },
      requireApproval: !!l.require_approval,
      me: me && me.meetingId === m.id ? { id: me.id, name: me.name, role: 'visitor' as const } : null,
    }
  })

  app.post('/join/:token', async (req, reply) => {
    const { l, m } = load((req.params as { token: string }).token)
    const name = z
      .object({ name: z.string().trim().min(1, '이름을 입력하세요').max(40) })
      .parse(req.body ?? {})
      .name.replace(/[\u0000-\u001f]/g, '')
    // 같은 브라우저에서 다시 들어오면 기존 참가자 정보를 이어 쓴다 (이름만 바꿈)
    const cur = visitorFromToken(req.cookies[VISITOR_COOKIE])
    if (cur && cur.meetingId === m.id && cur.linkToken === l.token) {
      q.run('UPDATE users SET name=? WHERE id=?', [name, cur.id])
      return { me: { id: cur.id, name, role: 'visitor' as const }, meetingId: m.id }
    }
    // 링크 하나로 동시에 들어올 수 있는 인원 제한 (무차별 생성 방지)
    const active = q.get<{ n: number }>(
      "SELECT count(*) n FROM meeting_visitors WHERE link_token=? AND status IN ('waiting','admitted') AND created_at>?",
      [l.token, now() - VISITOR_TTL],
    )!.n
    if (active >= 50) throw badRequest('이 링크로 참가할 수 있는 인원(50명)을 넘었습니다')

    const id = newId('v_')
    insert('users', {
      id,
      email: null,
      handle: `visitor-${randomToken(9).toLowerCase()}`,
      name,
      password_hash: null,
      role: 'visitor',
      title: '외부 참가자',
      avatar_color: pickColor(id),
      active: 0, // 사내 사용자 목록·근태·캘린더 등에 나타나지 않게
      created_at: now(),
    })
    insert('meeting_visitors', { user_id: id, meeting_id: m.id, link_token: l.token, status: l.require_approval ? 'waiting' : 'admitted', ip: req.ip, created_at: now() })
    q.run('UPDATE meeting_links SET uses=uses+1, last_used_at=? WHERE token=?', [now(), l.token])
    const s = createSession(id, req.headers['user-agent'], VISITOR_TTL)
    setVisitorCookie(reply, s.token, s.maxAge)
    audit(null, 'meeting.guest.join', m.id, { visitor: id, name, ip: req.ip })
    return { me: { id, name, role: 'visitor' as const }, meetingId: m.id }
  })
}
