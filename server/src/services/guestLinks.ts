import { q, insert } from '../db'
import { audit } from '../lib/auth'
import { now, randomToken } from '../lib/util'
import { settings } from './settings'
import { kickVisitors } from './sfu'

/** 계정 없는 외부인이 회의에 들어오는 링크 (/join/<token>) */
export interface MeetingLinkRow {
  token: string
  meeting_id: string
  created_by: string | null
  created_at: number
  expires_at: number | null
  revoked_at: number | null
  require_approval: number
  uses: number
  last_used_at: number | null
}

export const getMeetingLink = (token: string) => q.get<MeetingLinkRow>('SELECT * FROM meeting_links WHERE token=?', [token])

export const linkUsable = (l: MeetingLinkRow | undefined): l is MeetingLinkRow =>
  !!l && settings().meetings.allowGuestLinks && !l.revoked_at && (!l.expires_at || l.expires_at > now())

export function meetingLinkDTO(l: MeetingLinkRow & { creator_name?: string | null; meeting_title?: string | null }) {
  return {
    token: l.token,
    path: `/join/${l.token}`,
    meetingId: l.meeting_id,
    meetingTitle: l.meeting_title ?? undefined,
    createdBy: l.created_by,
    creatorName: l.creator_name ?? undefined,
    createdAt: l.created_at,
    expiresAt: l.expires_at,
    revokedAt: l.revoked_at,
    requireApproval: !!l.require_approval,
    uses: l.uses,
    lastUsedAt: l.last_used_at,
    active: !l.revoked_at && (!l.expires_at || l.expires_at > now()),
  }
}

export function createMeetingLink(meetingId: string, userId: string, o: { days: number; requireApproval: boolean }) {
  const token = randomToken(15)
  insert('meeting_links', {
    token,
    meeting_id: meetingId,
    created_by: userId,
    created_at: now(),
    expires_at: now() + o.days * 86400_000,
    require_approval: o.requireApproval ? 1 : 0,
  })
  audit(userId, 'meeting.link.create', meetingId, { days: o.days, requireApproval: o.requireApproval })
  return getMeetingLink(token)!
}

/** 링크 취소: 새로 들어올 수 없게 하고, 이 링크로 들어온 외부인을 회의·대기실에서 내보낸다 */
export async function revokeMeetingLink(l: MeetingLinkRow, byUserId: string) {
  if (!l.revoked_at) q.run('UPDATE meeting_links SET revoked_at=? WHERE token=?', [now(), l.token])
  const visitors = q.all<{ user_id: string }>("SELECT user_id FROM meeting_visitors WHERE link_token=? AND status IN ('waiting','admitted')", [l.token]).map((r) => r.user_id)
  await kickVisitors(l.meeting_id, visitors)
  if (visitors.length) {
    q.run(`UPDATE meeting_visitors SET status='kicked' WHERE user_id IN (SELECT value FROM json_each(?))`, [JSON.stringify(visitors)])
    q.run(`DELETE FROM sessions WHERE user_id IN (SELECT value FROM json_each(?))`, [JSON.stringify(visitors)])
  }
  audit(byUserId, 'meeting.link.revoke', l.meeting_id, { token: l.token.slice(0, 6), kicked: visitors.length })
}

/** 회의의 외부 참가자 목록 (호스트가 누가 들어왔는지 확인) */
export const meetingVisitors = (meetingId: string) =>
  q
    .all<{ user_id: string; name: string; status: string; created_at: number; link_token: string; ip: string | null }>(
      `SELECT v.user_id, u.name, v.status, v.created_at, v.link_token, v.ip FROM meeting_visitors v JOIN users u ON u.id=v.user_id
        WHERE v.meeting_id=? ORDER BY v.created_at DESC LIMIT 200`,
      [meetingId],
    )
    .map((v) => ({ userId: v.user_id, name: v.name, status: v.status, joinedAt: v.created_at, linkToken: v.link_token, ip: v.ip }))
