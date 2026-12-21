import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { requireUser } from '../lib/auth'
import { answer, search } from '../services/search'
import { badRequest } from '../lib/util'
import { imageToJpeg } from '../services/ffmpeg'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { tmpDir } from '../services/storage'
import { newId } from '../lib/util'

const listParam = z
  .string()
  .optional()
  .transform((s) => (s ? s.split(',').filter(Boolean) : undefined))

export default async function searchRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser)

  app.get('/search', async (req) => {
    const qs = z
      .object({
        q: z.string().default(''),
        types: listParam,
        modality: z.enum(['text', 'image', 'audio']).optional(),
        fileKind: z.string().optional(),
        channelId: z.string().optional(),
        authorId: z.string().optional(),
        from: z.coerce.number().optional(),
        to: z.coerce.number().optional(),
        limit: z.coerce.number().optional(),
      })
      .parse(req.query)
    if (!qs.q.trim()) return { results: [], vectorUsed: false }
    const t0 = Date.now()
    const r = await search(req.user, qs)
    return { ...r, tookMs: Date.now() - t0 }
  })

  // 이미지로 검색 (비슷한 사진/영상 장면 찾기)
  app.post('/search/image', async (req) => {
    const part = await req.file()
    if (!part) throw badRequest('이미지가 필요합니다')
    const tmp = path.join(tmpDir(), newId('q_'))
    await pipeline(part.file, fs.createWriteStream(tmp))
    try {
      const jpg = await imageToJpeg(tmp, 896)
      const text = (part.fields as any)?.q?.value as string | undefined
      const t0 = Date.now()
      const r = await search(req.user, { q: text ?? '', imageB64: jpg.toString('base64'), limit: 40 })
      return { ...r, tookMs: Date.now() - t0 }
    } finally {
      await fsp.rm(tmp, { force: true })
    }
  })

  app.post('/search/answer', async (req) => {
    const b = z.object({ q: z.string().min(1) }).parse(req.body)
    return answer(req.user, b.q)
  })
}
