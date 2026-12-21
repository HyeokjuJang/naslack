import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { q } from '../db'
import { isAdmin, requireAdmin, requireUser } from '../lib/auth'
import { forbidden, notFound } from '../lib/util'
import { settings } from '../services/settings'
import { type ApiKeyRow, apiKeyDTO, bucketsForUser, canUseApiKeys, createApiKey, revokeApiKey, s3Endpoint } from '../services/apiKeys'

/** S3 호환 API 키: 내 키 관리 (/api/keys) + 관리자 전체 보기 (/api/admin/api-keys) */
export default async function apiKeyRoutes(app: FastifyInstance) {
  app.register(async (r) => {
    r.addHook('preHandler', requireUser)

    r.get('/keys', async (req) => {
      const u = req.user
      const rows = q.all<ApiKeyRow>('SELECT * FROM api_keys WHERE user_id=? ORDER BY revoked_at IS NOT NULL, created_at DESC', [u.id])
      return {
        enabled: settings().api.s3Enabled,
        allowed: canUseApiKeys(u),
        endpoint: s3Endpoint(),
        region: 'us-east-1',
        buckets: bucketsForUser(u).map((b) => ({ name: b.name, label: b.label, kind: b.kind })),
        keys: rows.map(apiKeyDTO),
      }
    })

    r.post('/keys', async (req) => {
      const b = z
        .object({
          name: z.string().trim().min(1).max(60),
          permission: z.enum(['read', 'write']),
          buckets: z.array(z.string()).max(200).nullable().default(null),
          days: z.number().int().min(1).max(3650).nullable().default(null),
        })
        .parse(req.body ?? {})
      return createApiKey(req.user, b)
    })

    r.delete('/keys/:id', async (req) => {
      const id = (req.params as any).id as string
      const k = q.get<ApiKeyRow>('SELECT * FROM api_keys WHERE id=?', [id])
      if (!k) throw notFound()
      if (k.user_id !== req.user.id && !isAdmin(req.user)) throw forbidden()
      return apiKeyDTO(revokeApiKey(id, req.user)!)
    })
  })

  app.register(async (r) => {
    r.addHook('preHandler', requireAdmin)
    r.get('/admin/api-keys', async () => {
      const rows = q.all<ApiKeyRow & { owner_name: string | null; owner_handle: string | null }>(
        `SELECT k.*, u.name AS owner_name, u.handle AS owner_handle FROM api_keys k LEFT JOIN users u ON u.id=k.user_id
          ORDER BY k.revoked_at IS NOT NULL, coalesce(k.last_used_at, k.created_at) DESC LIMIT 1000`,
      )
      return { enabled: settings().api.s3Enabled, endpoint: s3Endpoint(), keys: rows.map(apiKeyDTO) }
    })
    r.delete('/admin/api-keys/:id', async (req) => {
      const k = revokeApiKey((req.params as any).id, req.user)
      if (!k) throw notFound()
      return apiKeyDTO(k)
    })
  })
}
