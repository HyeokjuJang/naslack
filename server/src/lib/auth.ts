import type { FastifyReply, FastifyRequest } from 'fastify'
import { q } from '../db'
import { HttpError, now, randomToken, sha256 } from './util'
import { agentUserFor, isAgentRequest } from './agent'

export const SESSION_COOKIE = 'nsid'
/** 계정 없는 외부 회의 참가자 세션 (직원 세션과 쿠키를 나눠 같은 브라우저에서도 섞이지 않게) */
export const VISITOR_COOKIE = 'nvid'
const SESSION_TTL = 1000 * 60 * 60 * 24 * 30
export const VISITOR_TTL = 1000 * 60 * 60 * 12

export interface AuthUser {
  id: string
  handle: string
  name: string
  email: string | null
  role: 'owner' | 'admin' | 'member' | 'guest' | 'bot' | 'visitor'
  timezone: string
}

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser
  }
}

export const SYSTEM_USER_ID = 'u_system'

export function createSession(userId: string, userAgent?: string, ttl = SESSION_TTL) {
  const token = randomToken()
  q.run('INSERT INTO sessions(token_hash,user_id,created_at,expires_at,user_agent) VALUES(?,?,?,?,?)', [
    sha256(token),
    userId,
    now(),
    now() + ttl,
    userAgent ?? null,
  ])
  return { token, maxAge: Math.floor(ttl / 1000) }
}

export function destroySession(token: string) {
  q.run('DELETE FROM sessions WHERE token_hash=?', [sha256(token)])
}

export function userFromToken(token: string | undefined): AuthUser | null {
  if (!token) return null
  const row = q.get<AuthUser & { expires_at: number; active: number }>(
    `SELECT u.id,u.handle,u.name,u.email,u.role,u.timezone,u.active,s.expires_at
       FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?`,
    [sha256(token)],
  )
  // 외부 참가자 세션은 일반 API 에 절대 통과시키지 않는다 (회의 하나의 시그널링만 허용)
  if (!row || row.expires_at < now() || !row.active || row.role === 'visitor') return null
  const { expires_at, active, ...user } = row
  return user
}

export interface Visitor {
  id: string
  name: string
  meetingId: string
  linkToken: string
  status: 'waiting' | 'admitted' | 'denied' | 'kicked'
}

/** 외부 참가자 세션 → 참가자 정보. 거절/강퇴되었거나 링크가 끊긴 경우 null */
export function visitorFromToken(token: string | undefined): Visitor | null {
  if (!token) return null
  const row = q.get<{ id: string; name: string; meeting_id: string; link_token: string; status: Visitor['status']; expires_at: number; role: string }>(
    `SELECT u.id, u.name, u.role, v.meeting_id, v.link_token, v.status, s.expires_at
       FROM sessions s JOIN users u ON u.id=s.user_id JOIN meeting_visitors v ON v.user_id=u.id
      WHERE s.token_hash=?`,
    [sha256(token)],
  )
  if (!row || row.role !== 'visitor' || row.expires_at < now() || row.status === 'denied' || row.status === 'kicked') return null
  return { id: row.id, name: row.name, meetingId: row.meeting_id, linkToken: row.link_token, status: row.status }
}

export function setVisitorCookie(reply: FastifyReply, token: string, maxAge: number) {
  reply.setCookie(VISITOR_COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', maxAge, secure: reply.request.protocol === 'https' })
}

export function setSessionCookie(reply: FastifyReply, token: string, maxAge: number) {
  reply.setCookie(SESSION_COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', maxAge, secure: reply.request.protocol === 'https' })
}

export async function requireUser(req: FastifyRequest) {
  // 세션 토큰을 Authorization: Bearer 로 보낸 요청(휴대폰 앱)은 그 토큰을 먼저 본다.
  // iOS 는 WebView 와 같이 쓰는 쿠키 보관함의 (지난) nsid 를 요청에 스스로 붙일 수 있어, 쿠키를 먼저 보면 엉뚱한 세션으로 401 이 난다.
  const bearer = req.headers.authorization?.startsWith('Bearer ') && !isAgentRequest(req) ? req.headers.authorization.slice(7) : undefined
  const viaBearer = bearer ? userFromToken(bearer) : null
  if (viaBearer) {
    req.user = viaBearer
    return
  }
  // Codex·Claude Code 연결 토큰: 허용 목록의 API 만 (lib/agent.ts)
  if (!req.cookies[SESSION_COOKIE] && isAgentRequest(req)) {
    req.user = agentUserFor(req)
    return
  }
  const user = userFromToken(req.cookies[SESSION_COOKIE])
  if (!user) throw new HttpError(401, '로그인이 필요합니다', 'unauthorized')
  req.user = user
}

export const isAdmin = (u: AuthUser) => u.role === 'owner' || u.role === 'admin'

export async function requireAdmin(req: FastifyRequest) {
  await requireUser(req)
  if (!isAdmin(req.user)) throw new HttpError(403, '관리자만 사용할 수 있습니다', 'forbidden')
}

export function audit(userId: string | null, action: string, target?: string, detail?: unknown) {
  q.run('INSERT INTO audit_log(user_id,action,target,detail,created_at) VALUES(?,?,?,?,?)', [
    userId,
    action,
    target ?? null,
    detail === undefined ? null : JSON.stringify(detail),
    now(),
  ])
}
