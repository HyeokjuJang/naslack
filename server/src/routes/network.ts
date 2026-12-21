import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { audit, requireAdmin } from '../lib/auth'
import { badRequest } from '../lib/util'
import { updateSettings } from '../services/settings'
import { detectPublicIp, networkInfo } from '../services/network'
import { refreshRtcAddresses } from '../services/sfu'

/** 관리자: 외부 접속(공유기 설정) 안내용 네트워크 정보와 회의 공인 IP 설정 */
export default async function networkRoutes(app: FastifyInstance) {
  app.register(async (r) => {
    r.addHook('preHandler', requireAdmin)
    r.get('/admin/network', async () => networkInfo())
    r.get('/admin/network/public-ip', async () => ({ ip: await detectPublicIp() }))
    /** 회사 밖 접속 방식 (처음 설정 화면과 외부 접속 화면에서 고름) */
    r.put('/admin/network/mode', async (req) => {
      const b = z.object({ mode: z.enum(['local', 'router', 'tunnel', 'tailscale']) }).parse(req.body ?? {})
      updateSettings({ network: { mode: b.mode } })
      audit(req.user.id, 'settings.network.mode', b.mode)
      return { mode: b.mode }
    })
    r.put('/admin/network/public-ip', async (req) => {
      const b = z.object({ value: z.string().trim().max(45) }).parse(req.body ?? {})
      const v = b.value
      if (v && v !== 'auto' && !/^(\d{1,3}\.){3}\d{1,3}$/.test(v)) throw badRequest('공인 IP 는 1.2.3.4 형식이거나 auto 여야 합니다')
      updateSettings({ network: { publicIp: v } })
      audit(req.user.id, 'settings.network.publicIp', v || '(없음)')
      return refreshRtcAddresses()
    })
  })
}
