import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { audit, requireAdmin } from '../lib/auth'
import { HttpError } from '../lib/util'
import { settings, updateSettings } from '../services/settings'
import {
  DEFAULT_UPDATE_URL,
  applyState,
  applyUpdate,
  blockers,
  checkForUpdate,
  currentVersion,
  lastApply,
  lastCheck,
  license,
  licenseText,
  setLicense,
  underLaunchd,
} from '../services/updater'

/** 관리자 > 업데이트 */
export default async function updateRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAdmin)

  app.get('/admin/update', async () => ({
    current: currentVersion(),
    license: license(),
    hasLicense: !!licenseText(),
    settings: settings().update,
    defaultUrl: DEFAULT_UPDATE_URL,
    lastCheck: lastCheck(),
    last: lastApply(),
    supervised: underLaunchd(),
    blocker: blockers(),
    ...applyState(),
  }))

  app.post('/admin/update/check', async () => checkForUpdate())

  app.post('/admin/update/apply', async (req) => {
    const why = blockers()
    if (why) throw new HttpError(409, why)
    audit(req.user.id, 'update.apply', currentVersion())
    void applyUpdate() // 오래 걸리므로 기다리지 않는다. 화면은 GET 으로 진행 상황을 읽는다
    return { started: true }
  })

  app.put('/admin/update/license', async (req) => {
    const { license: text } = z.object({ license: z.string().max(4000) }).parse(req.body)
    try {
      const lic = setLicense(text)
      audit(req.user.id, 'update.license', lic?.id ?? '(삭제)')
      return { license: lic }
    } catch (e: any) {
      throw new HttpError(400, e.message)
    }
  })

  app.put('/admin/update/settings', async (req) => {
    const b = z.object({ autoCheck: z.boolean(), autoInstall: z.boolean(), hour: z.number().int().min(0).max(23), url: z.string().max(300) }).parse(req.body)
    if (b.url && !/^https:\/\//.test(b.url)) throw new HttpError(400, '업데이트 서버 주소는 https:// 로 시작해야 합니다')
    updateSettings({ update: b })
    audit(req.user.id, 'update.settings', undefined, b)
    return settings().update
  })
}
