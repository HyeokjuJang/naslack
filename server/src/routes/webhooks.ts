import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { q } from '../db'
import { AuthUser, SYSTEM_USER_ID, audit, isAdmin, requireUser } from '../lib/auth'
import { config } from '../config'
import { badRequest, forbidden, HttpError, notFound } from '../lib/util'
import { messageDTO, postMessage } from '../services/chat'
import { unfurlMessage } from '../services/unfurl'
import {
  createWebhook,
  getWebhook,
  listWebhooks,
  markUsed,
  parsePayload,
  rotateWebhookToken,
  takeRate,
  verifyWebhook,
  webhookDTO,
  WebhookRow,
} from '../services/webhooks'
import { assertChannelRead, getChannel, isMember } from './channels'

/** 외부에서 쓸 주소: PUBLIC_URL 이 있으면 그것, 없으면 지금 접속한 주소 */
function baseUrl(req: FastifyRequest) {
  if (config.publicUrl) return config.publicUrl.replace(/\/+$/, '')
  return `${req.protocol}://${req.host}`
}
const hookUrl = (req: FastifyRequest, id: string, token: string) => `${baseUrl(req)}/api/hooks/${id}/${token}`

/** 웹훅을 볼 수 있는 사람: 그 채널 멤버(게스트 제외) */
function assertCanSee(user: AuthUser, channelId: string) {
  const ch = assertChannelRead(user, channelId)
  if (ch.kind === 'dm' || ch.kind === 'group') throw badRequest('DM 에는 웹훅을 만들 수 없습니다')
  if (user.role === 'guest') throw forbidden()
  if (!isMember(channelId, user.id) && !isAdmin(user)) throw forbidden('채널 멤버만 웹훅을 관리할 수 있습니다')
  return ch
}

/** 고치거나 지울 수 있는 사람: 만든 사람, 채널 관리자, 전체 관리자 */
function assertCanManage(user: AuthUser, w: WebhookRow) {
  assertCanSee(user, w.channel_id)
  if (w.created_by === user.id || isAdmin(user)) return
  const role = q.get<{ role: string }>('SELECT role FROM channel_members WHERE channel_id=? AND user_id=?', [w.channel_id, user.id])?.role
  if (role !== 'admin') throw forbidden('웹훅을 만든 사람이나 채널 관리자만 바꿀 수 있습니다')
}

const avatarSchema = z
  .string()
  .trim()
  .max(1000)
  .refine((s) => !s || /^https?:\/\//.test(s), '이미지 주소는 http(s):// 로 시작해야 합니다')
  .transform((s) => s || null)
  .nullable()
  .optional()

export default async function webhookRoutes(app: FastifyInstance) {
  // ───────── 관리 (로그인 필요) ─────────
  await app.register(async (r) => {
    r.addHook('preHandler', requireUser)

    r.get('/channels/:id/webhooks', async (req) => {
      const { id } = req.params as { id: string }
      assertCanSee(req.user, id)
      return listWebhooks(id).map(webhookDTO)
    })

    r.post('/channels/:id/webhooks', async (req) => {
      const { id } = req.params as { id: string }
      const ch = assertCanSee(req.user, id)
      if (ch.archived) throw badRequest('보관된 채널입니다')
      const b = z.object({ name: z.string().trim().min(1).max(80), avatarUrl: avatarSchema }).parse(req.body)
      if (listWebhooks(id).length >= 20) throw badRequest('채널 하나에 웹훅은 20개까지 만들 수 있습니다')
      const { row, token } = createWebhook({ channelId: id, name: b.name, avatarUrl: b.avatarUrl, createdBy: req.user.id })
      audit(req.user.id, 'webhook.create', row.id, { channelId: id, name: b.name })
      return { webhook: webhookDTO(row), url: hookUrl(req, row.id, token) }
    })

    r.patch('/webhooks/:id', async (req) => {
      const w = getWebhook((req.params as { id: string }).id)
      if (!w) throw notFound()
      assertCanManage(req.user, w)
      const b = z.object({ name: z.string().trim().min(1).max(80).optional(), avatarUrl: avatarSchema }).parse(req.body)
      if (b.name !== undefined) q.run('UPDATE channel_webhooks SET name=? WHERE id=?', [b.name, w.id])
      if (b.avatarUrl !== undefined) q.run('UPDATE channel_webhooks SET avatar_url=? WHERE id=?', [b.avatarUrl, w.id])
      return webhookDTO(getWebhook(w.id)!)
    })

    r.post('/webhooks/:id/rotate', async (req) => {
      const w = getWebhook((req.params as { id: string }).id)
      if (!w) throw notFound()
      assertCanManage(req.user, w)
      const token = rotateWebhookToken(w.id)
      audit(req.user.id, 'webhook.rotate', w.id)
      return { url: hookUrl(req, w.id, token) }
    })

    r.delete('/webhooks/:id', async (req) => {
      const w = getWebhook((req.params as { id: string }).id)
      if (!w) throw notFound()
      assertCanManage(req.user, w)
      q.run('DELETE FROM channel_webhooks WHERE id=?', [w.id])
      audit(req.user.id, 'webhook.delete', w.id, { channelId: w.channel_id, name: w.name })
      return { ok: true }
    })
  })

  // ───────── 받기 (토큰만으로, 로그인 없음) ─────────
  await app.register(async (r) => {
    // 슬랙 옛 방식: application/x-www-form-urlencoded 의 payload=<JSON>
    r.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
      try {
        const payload = new URLSearchParams(body as string).get('payload')
        done(null, payload ? JSON.parse(payload) : {})
      } catch {
        done(new HttpError(400, 'payload 가 올바른 JSON 이 아닙니다'), undefined)
      }
    })
    // content-type 을 빼먹고 보내는 도구가 많아 글자로 받아 JSON 으로 읽어 본다
    r.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, body, done) => {
      try {
        done(null, JSON.parse(body as string))
      } catch {
        done(null, { content: body })
      }
    })

    r.post('/hooks/:id/:token', { bodyLimit: 256 * 1024 }, async (req, reply) => {
      const { id, token } = req.params as { id: string; token: string }
      const w = verifyWebhook(id, token)
      if (!w) throw new HttpError(404, '알 수 없는 웹훅입니다', 'unknown_webhook')
      const ch = getChannel(w.channel_id)
      if (!ch) throw new HttpError(404, '채널이 없습니다', 'unknown_channel')
      if (ch.archived) throw new HttpError(410, '보관된 채널입니다', 'channel_archived')
      const wait = takeRate(w.id)
      if (wait !== null) {
        reply.header('retry-after', Math.ceil(wait / 1000))
        return reply.status(429).send({ error: '너무 자주 보냈습니다', retry_after: wait / 1000 })
      }
      const p = parsePayload(req.body)
      if (!p) throw new HttpError(400, '보낼 내용이 없습니다 (content, embeds, text, attachments, blocks 중 하나)', 'empty_message')
      const m = postMessage({
        channelId: w.channel_id,
        userId: SYSTEM_USER_ID,
        text: p.text,
        kind: 'bot',
        meta: { webhookId: w.id, botName: p.username ?? w.name, botAvatar: p.avatarUrl ?? w.avatar_url ?? undefined },
      })
      markUsed(w.id)
      void unfurlMessage(m.id)
      // 디스코드: 기본 204, ?wait=true 면 만든 메시지. 슬랙: 200 "ok"
      if (p.format === 'slack') return reply.type('text/plain').send('ok')
      if ((req.query as { wait?: string }).wait === 'true') return messageDTO(m)
      return reply.status(204).send()
    })

    // 디스코드처럼 GET 으로 웹훅 정보 확인 (연결 테스트용)
    r.get('/hooks/:id/:token', async (req) => {
      const { id, token } = req.params as { id: string; token: string }
      const w = verifyWebhook(id, token)
      if (!w) throw new HttpError(404, '알 수 없는 웹훅입니다', 'unknown_webhook')
      return { id: w.id, name: w.name, avatar_url: w.avatar_url, channel_id: w.channel_id, channel_name: getChannel(w.channel_id)?.name ?? null }
    })
  })
}
