import type { FastifyInstance } from 'fastify'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config'
import { z } from 'zod'
import { q } from '../db'
import { audit, requireAdmin, requireUser } from '../lib/auth'
import { badRequest, now } from '../lib/util'
import { settings } from '../services/settings'
import { type PushSubRow, deviceDTO, getPrefs, saveSubscription, sendTestPush, setPrefs, validEndpoint, vapid } from '../services/push'
import { appDeviceDTO, appDevicesOf, appPushStatus, deleteAppDevice, normalizeDeviceKey, pushCodeText, relayUrl, saveAppDevice, setPushCode, validToken } from '../services/appPush'


/** 설치형 웹앱: 푸시 구독/설정 (/api/push/*) */
export default async function pushRoutes(app: FastifyInstance) {
  app.register(async (r) => {
    r.addHook('preHandler', requireUser)

    r.get('/push/config', async (req) => {
      const devices = q.all<PushSubRow>('SELECT * FROM push_subscriptions WHERE user_id=? ORDER BY created_at DESC', [req.user.id])
      return {
        enabled: settings().push.enabled,
        publicKey: vapid().publicKey,
        prefs: getPrefs(req.user.id),
        devices: devices.map(deviceDTO),
        appDevices: appDevicesOf(req.user.id).map(appDeviceDTO),
        appPush: await appPushStatus(),
      }
    })

    // 네이티브 앱 (iOS/Android) 기기 등록: 중계 서버를 거쳐 APNs/FCM 으로 받는다
    r.post('/push/app-devices', async (req) => {
      const b = z
        .object({
          provider: z.enum(['apns', 'fcm']),
          token: z.string().min(20).max(4096),
          key: z.string().min(43).max(64),
          platform: z.enum(['ios', 'android']),
          env: z.enum(['production', 'sandbox']).default('production'),
          appVersion: z.string().max(40).nullish(),
          label: z.string().max(80).nullish(),
        })
        .parse(req.body ?? {})
      if (!validToken(b.provider, b.token)) throw badRequest('푸시 토큰 형식이 올바르지 않습니다')
      const key = normalizeDeviceKey(b.key)
      if (!key) throw badRequest('기기 키는 32바이트 base64url 이어야 합니다')
      // 앱이 접속한 서버 주소 → 알림 평문의 o (앱이 어느 서버 알림인지 알아본다)
      const id = saveAppDevice(req.user.id, { ...b, key }, `${req.protocol}://${req.host}`)
      return { id }
    })

    r.delete('/push/app-devices/:id', async (req) => {
      deleteAppDevice(req.user.id, String((req.params as any).id))
      return { ok: true }
    })

    r.post('/push/subscribe', async (req) => {
      const b = z
        .object({
          subscription: z.object({ endpoint: z.string().url().max(2000), keys: z.object({ p256dh: z.string().min(20).max(200), auth: z.string().min(8).max(100) }) }),
          label: z.string().max(80).optional(),
        })
        .parse(req.body ?? {})
      if (!settings().push.enabled) throw badRequest('관리자가 푸시 알림을 꺼 두었습니다')
      if (!validEndpoint(b.subscription.endpoint)) throw badRequest('알 수 없는 푸시 서비스 주소입니다')
      const id = saveSubscription(req.user.id, b.subscription, b.label ?? null)
      return { id }
    })

    r.post('/push/unsubscribe', async (req) => {
      const b = z.object({ endpoint: z.string().max(2000) }).parse(req.body ?? {})
      q.run('DELETE FROM push_subscriptions WHERE endpoint=? AND user_id=?', [b.endpoint, req.user.id])
      return { ok: true }
    })

    r.delete('/push/devices/:id', async (req) => {
      q.run('DELETE FROM push_subscriptions WHERE id=? AND user_id=?', [(req.params as any).id, req.user.id])
      return { ok: true }
    })

    r.put('/push/prefs', async (req) => {
      const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      const b = z
        .object({
          categories: z.object({ messages: z.boolean(), meetings: z.boolean(), work: z.boolean(), system: z.boolean() }),
          preview: z.boolean(),
          skipWhenActive: z.boolean(),
          quiet: z.object({ enabled: z.boolean(), start: hhmm, end: hhmm, weekends: z.boolean() }),
          snoozeUntil: z.number().int().nullable(),
        })
        .parse(req.body ?? {})
      if (b.snoozeUntil && b.snoozeUntil < now()) b.snoozeUntil = null
      if (b.snoozeUntil && b.snoozeUntil > now() + 7 * 86400_000) throw badRequest('일시 중지는 7일까지 할 수 있습니다')
      setPrefs(req.user.id, b)
      return getPrefs(req.user.id)
    })

    r.post('/push/test', async (req) => ({ results: await sendTestPush(req.user.id) }))
  })
}

/** 관리자: 공식 앱 알림 활성화 코드 (앱 안 결제로 받은 NSP-…) */
export async function appPushCodeRoutes(app: FastifyInstance) {
  app.register(async (r) => {
    r.addHook('preHandler', requireAdmin)
    const view = async () => {
      const code = pushCodeText()
      return {
        // 코드는 비밀번호처럼 다룬다: 끝 4자리만 보여 준다
        code: code ? `NSP-••••-••••-••••-${code.slice(-4)}` : null,
        relayUrl: relayUrl(),
        custom: !!settings().push.relayUrl,
        status: await appPushStatus(),
      }
    }
    r.get('/admin/push/code', view)
    r.put('/admin/push/code', async (req) => {
      const { code } = z.object({ code: z.string().max(100) }).parse(req.body ?? {})
      let saved: string
      try {
        saved = setPushCode(code)
      } catch (e: any) {
        throw badRequest(e.message)
      }
      audit(req.user.id, 'push.code', saved ? `…${saved.slice(-4)}` : '(삭제)')
      return view()
    })
  })
}

/** 관리자: 앱 설치·푸시가 되려면 필요한 HTTPS 인증서 상태 */
export async function appStatusRoutes(app: FastifyInstance) {
  app.register(async (r) => {
    r.addHook('preHandler', requireAdmin)
    r.get('/admin/app-status', async () => {
      const custom = process.env.TLS_CERT
      const httpsOn = !!custom || process.env.HTTPS === '1' || process.env.HTTPS === 'true'
      const certPath = custom || (httpsOn ? path.join(config.dataDir, 'tls', 'cert.pem') : null)
      let cert: { subject: string; issuer: string; names: string[]; validTo: number; selfSigned: boolean } | null = null
      let certError: string | null = null
      if (certPath) {
        try {
          const x = new crypto.X509Certificate(fs.readFileSync(certPath))
          cert = {
            subject: x.subject.replace(/\n/g, ', '),
            issuer: x.issuer.replace(/\n/g, ', '),
            names: (x.subjectAltName ?? '').split(',').map((v) => v.trim().replace(/^(DNS|IP Address):/, '')).filter(Boolean),
            validTo: Date.parse(x.validTo),
            selfSigned: x.issuer === x.subject,
          }
        } catch (e: any) {
          certError = String(e?.message ?? e)
        }
      }
      // 웹 푸시 구독 + 앱 기기
      const devices = q.get<{ n: number; u: number }>(
        'SELECT count(*) n, count(DISTINCT user_id) u FROM (SELECT user_id FROM push_subscriptions UNION ALL SELECT user_id FROM push_devices)',
      )!
      return {
        https: httpsOn,
        mode: !httpsOn ? 'none' : custom ? 'custom' : 'self-signed',
        certPath,
        cert,
        certError,
        publicUrl: config.publicUrl || null,
        lanIp: config.lanIp,
        httpsPort: Number(process.env.HTTPS_PORT ?? 8443),
        port: config.port,
        push: { enabled: settings().push.enabled, devices: devices.n, users: devices.u },
      }
    })
  })
}

/** 홈 화면에 추가할 때 쓰는 앱 정보 (워크스페이스 이름이 앱 이름이 된다) */
export function manifest() {
  const name = settings().workspace.name || 'NASlack'
  return {
    name,
    short_name: name.length > 12 ? name.slice(0, 12) : name,
    description: `${name} 메신저 · 드라이브 · 화상회의`,
    id: '/',
    start_url: '/c',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: '#1f1a3d',
    theme_color: '#1f1a3d',
    lang: 'ko',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
    shortcuts: [
      { name: '메시지', url: '/c', icons: [{ src: '/icon-192.png', sizes: '192x192' }] },
      { name: '드라이브', url: '/drive', icons: [{ src: '/icon-192.png', sizes: '192x192' }] },
      { name: '회의', url: '/meetings', icons: [{ src: '/icon-192.png', sizes: '192x192' }] },
    ],
  }
}
