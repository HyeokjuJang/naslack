/**
 * Codex · Claude Code 연결 (server/src/routes/agentConnections.ts 의 /agent-connections* 와 같은 응답 모양 · 오류 문구)
 * 자료: db.ext.agentConnections (seed/artifacts.ts 가 연결 하나를 넣는다).
 * 새 연결은 만들지 않는다: 설정 코드를 AI 에 붙여 넣어도 데모에는 닿을 서버가 없다 (API 키 발급과 같은 처리).
 */
import type { User } from '../../lib/types'
import { assertChannelRead } from '../chat'
import { db } from '../db'
import { route } from '../router'
import { badRequest, demoUnavailable, forbidden, notFound, now } from '../util'

export interface DbAgentConnection {
  id: string
  userId: string
  name: string
  channels: string[]
  scopes: string[]
  expires: number
  pending: boolean
}

const ALL_CHANNELS = '*'
/** server/src/lib/agent.ts 의 agentScope */
const SCOPES = ['read', 'post', 'edit', 'artifactRead', 'artifactEdit', 'calendar:read', 'calendar:write', 'projects:read', 'projects:write', 'goals:read', 'goals:write', 'canvas:read', 'canvas:write']
const CHANNEL_SCOPES = new Set(['read', 'post', 'edit', 'artifactRead', 'artifactEdit', 'canvas:read', 'canvas:write'])

const all = (): DbAgentConnection[] => (db.ext.agentConnections ??= [])

function member(u: User) {
  if (!['member', 'admin', 'owner'].includes(u.role)) throw forbidden()
}

/** 이름 · 채널 · 권한 검사 ('*' 는 단독으로만) */
function grant(user: User, body: any) {
  const name = typeof body?.name === 'string' ? body.name.trim() : ''
  const channels: string[] = Array.isArray(body?.channels) ? body.channels : []
  const scopes: string[] = Array.isArray(body?.scopes) ? body.scopes : []
  if (!name || name.length > 60) throw badRequest('연결 이름을 1~60자로 입력하세요')
  if (channels.length > 100 || channels.some((id) => typeof id !== 'string' || !id)) throw badRequest('채널이 올바르지 않습니다')
  if (!scopes.length || scopes.some((s) => !SCOPES.includes(s))) throw badRequest('권한을 하나 이상 선택하세요')
  if (channels.includes(ALL_CHANNELS) && channels.length > 1) throw badRequest('모든 채널을 고르면 다른 채널은 고를 수 없습니다')
  if (scopes.some((s) => CHANNEL_SCOPES.has(s)) && !channels.length) throw badRequest('채널 권한에는 채널을 하나 이상 골라야 합니다')
  for (const id of channels) {
    if (id === ALL_CHANNELS) continue
    const ch = assertChannelRead(user, id)
    if (ch.archived || !['public', 'private'].includes(ch.kind) || !ch.members[user.id]) throw forbidden()
  }
  return { name, channels, scopes: [...new Set(scopes)] }
}

export function registerAgentConnections() {
  route('GET', '/agent-connections', (c) => {
    member(c.me)
    return all()
      .filter((k) => k.userId === c.me.id && k.expires > now())
      .sort((a, b) => b.expires - a.expires)
      .map(({ userId: _, ...k }) => k)
  })
  route('POST', '/agent-connections', (c) => {
    member(c.me)
    grant(c.me, c.body)
    throw demoUnavailable()
  })
  route('PATCH', '/agent-connections/:id', (c) => {
    member(c.me)
    const k = all().find((x) => x.id === c.params.id && x.userId === c.me.id && x.expires > now())
    if (!k) throw notFound()
    Object.assign(k, grant(c.me, c.body))
    return { ok: true }
  })
  route('DELETE', '/agent-connections/:id', (c) => {
    member(c.me)
    const list = all()
    const i = list.findIndex((x) => x.id === c.params.id && x.userId === c.me.id)
    if (i < 0) throw notFound()
    list.splice(i, 1)
    return { ok: true }
  })
}
