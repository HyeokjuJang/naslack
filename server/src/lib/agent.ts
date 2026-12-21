import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { q } from '../db'
import type { AuthUser } from './auth'
import { forbidden, HttpError, now, sha256 } from './util'

/** Codex·Claude Code 연결 토큰 (nsa_…) 인증과 권한 범위 */
export const AGENT_IDLE_TIMEOUT = 30 * 86400_000
export const agentScope = z.enum([
  'read', 'post', 'edit', 'artifactRead', 'artifactEdit',
  'calendar:read', 'calendar:write',
  'projects:read', 'projects:write',
  'goals:read', 'goals:write',
  'canvas:read', 'canvas:write',
])
export type AgentScope = z.infer<typeof agentScope>
export interface AgentGrant { user: AuthUser; channels: string[]; scopes: AgentScope[] }
/** 채널 목록의 '*' 는 참여 중인 모든 채널 (나중에 들어가는 채널 포함). 참여 여부는 각 라우트가 따로 확인한다 */
export const ALL_CHANNELS = '*'
export const allowsChannel = (channels: string[], id: string) => channels.includes(ALL_CHANNELS) || channels.includes(id)

const uses = new WeakMap<FastifyRequest, { hash: string; usedAt: number }>()

export const isAgentRequest = (req: FastifyRequest) => !!req.headers.authorization?.startsWith('Bearer nsa_')

export function authorizeAgent(req: FastifyRequest): AgentGrant {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer nsa_')) throw new HttpError(401, '연결 토큰이 필요합니다')
  const hash = sha256(header.slice(7))
  const usedAt = now()
  const row = q.get<AuthUser & { channels: string; scopes: string }>(
    `SELECT u.id,u.name,u.email,u.handle,u.role,u.timezone,k.channels,k.scopes
     FROM agent_connections k JOIN users u ON u.id=k.user_id
     WHERE k.hash=? AND k.expires>? AND u.active=1 AND u.role IN ('member','admin','owner')`,
    [hash, usedAt],
  )
  if (!row) throw new HttpError(401, '만료되었거나 해제된 연결입니다')
  uses.set(req, { hash, usedAt })
  const { channels, scopes, ...user } = row
  return { user, channels: JSON.parse(channels), scopes: JSON.parse(scopes) }
}

type Rule = { scope: AgentScope | AgentScope[]; channel?: (req: FastifyRequest) => string | undefined }
const channelParam = (req: FastifyRequest) => (req.params as { id?: string }).id
const listItemChannel = (req: FastifyRequest) =>
  q.get<{ channel_id: string }>('SELECT channel_id FROM list_items WHERE id=?', [(req.params as { itemId: string }).itemId])?.channel_id
const anyAreaRead: AgentScope[] = ['calendar:read', 'calendar:write', 'projects:read', 'projects:write', 'goals:read', 'goals:write', 'canvas:read', 'canvas:write']

/** 연결 토큰으로 부를 수 있는 기존 API. 삭제·설정 변경은 넣지 않는다. */
const routes: Record<string, Rule> = {
  'GET /users': { scope: anyAreaRead },

  'GET /calendars': { scope: ['calendar:read', 'calendar:write'] },
  'GET /events': { scope: ['calendar:read', 'calendar:write'] },
  'GET /events/:id': { scope: ['calendar:read', 'calendar:write'] },
  'POST /events': { scope: 'calendar:write' },
  'PATCH /events/:id': { scope: 'calendar:write' },
  'POST /events/:id/respond': { scope: 'calendar:write' },

  'GET /projects': { scope: ['projects:read', 'projects:write'] },
  'GET /projects/:id': { scope: ['projects:read', 'projects:write'] },
  'GET /projects/:id/tasks': { scope: ['projects:read', 'projects:write'] },
  'GET /tasks/mine': { scope: ['projects:read', 'projects:write'] },
  'GET /tasks/:id': { scope: ['projects:read', 'projects:write'] },
  'POST /projects': { scope: 'projects:write' },
  'POST /projects/:id/tasks': { scope: 'projects:write' },
  'PATCH /tasks/:id': { scope: 'projects:write' },
  'POST /tasks/:id/comments': { scope: 'projects:write' },

  'GET /goals': { scope: ['goals:read', 'goals:write'] },
  'GET /goals/calendar': { scope: ['goals:read', 'goals:write'] },
  'GET /goals/boards': { scope: ['goals:read', 'goals:write'] },
  'GET /channels/:id/goals': { scope: ['goals:read', 'goals:write'], channel: channelParam },
  'POST /goals': { scope: 'goals:write' },
  'PATCH /goals/:id': { scope: 'goals:write' },
  'PUT /goals/:id/occurrence': { scope: 'goals:write' },
  'POST /goals/boards': { scope: 'goals:write' },
  'PATCH /goals/boards/:id': { scope: 'goals:write' },

  'GET /channels/:id/canvas': { scope: ['canvas:read', 'canvas:write'], channel: channelParam },
  'GET /channels/:id/list': { scope: ['canvas:read', 'canvas:write'], channel: channelParam },
  'PUT /channels/:id/canvas': { scope: 'canvas:write', channel: channelParam },
  'POST /channels/:id/list': { scope: 'canvas:write', channel: channelParam },
  'PATCH /list/:itemId': { scope: 'canvas:write', channel: listItemChannel },
}

/** requireUser 에서 nsa_ 토큰일 때: 허용 목록의 경로·권한·채널만 통과 */
export function agentUserFor(req: FastifyRequest): AuthUser {
  const path = (req.routeOptions.url ?? '').replace(/^\/api(?=\/)/, '')
  const grant = authorizeAgent(req)
  const rule = routes[`${req.method} ${path}`]
  if (!rule) throw forbidden('연결 토큰으로 사용할 수 없는 기능입니다')
  const need = Array.isArray(rule.scope) ? rule.scope : [rule.scope]
  if (!need.some(s => grant.scopes.includes(s))) throw forbidden('연결에 이 작업 권한이 없습니다')
  if (rule.channel) {
    const channel = rule.channel(req)
    if (channel && !allowsChannel(grant.channels, channel)) throw forbidden('연결에 허용되지 않은 채널입니다')
    // '모든 채널' 연결도 공개 채널 전체가 아니라 내가 참여 중인 채널만
    if (channel && !q.get(`SELECT 1 FROM channel_members m JOIN channels c ON c.id=m.channel_id
      WHERE m.channel_id=? AND m.user_id=? AND c.archived=0 AND c.kind IN ('public','private')`, [channel, grant.user.id]))
      throw forbidden('참여 중인 채널이 아닙니다')
  }
  return grant.user
}

/** 성공한 요청마다 만료를 30일 뒤로 미루고, 응답을 캐시하지 않게 한다 */
export function agentHooks(app: FastifyInstance) {
  app.addHook('onSend', async (req, reply, payload) => {
    const use = uses.get(req)
    if (!use) return payload
    reply.header('Cache-Control', 'no-store')
    if (reply.statusCode >= 200 && reply.statusCode < 300)
      q.run('UPDATE agent_connections SET expires=max(expires, ?) WHERE hash=? AND expires>?',
        [use.usedAt + AGENT_IDLE_TIMEOUT, use.hash, use.usedAt])
    return payload
  })
}
