import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import multipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import websocket from '@fastify/websocket'
import fs from 'node:fs'
import path from 'node:path'
import { ZodError } from 'zod'
import { config } from './config'
import { q } from './db'
import { HttpError } from './lib/util'
import { attachClient, setChannelGuard } from './lib/realtime'
import { SESSION_COOKIE, VISITOR_COOKIE, userFromToken, visitorFromToken, type AuthUser } from './lib/auth'
import { registerJob, startJobRunner, stopJobRunner, enqueue } from './lib/jobs'
import { startHttpRedirect, tlsOptions, watchTls } from './lib/tls'
import { settings } from './services/settings'
import { ensureSystemUser } from './services/chat'
import { initIndexer, backfillEmbeddings } from './services/indexer'
import { initMedia } from './services/media'
import { probeCapabilities, capabilities } from './services/embedding'
import { FileRow, channelAccessible, getFile, purgeFile, scanStorage, storageRoot } from './services/storage'

import authRoutes, { authStatus } from './routes/auth'
import artifactRoutes from './routes/artifacts'
import agentConnections from './routes/agentConnections'
import { agentHooks } from './lib/agent'
import channelRoutes from './routes/channels'
import fileRoutes from './routes/files'
import searchRoutes from './routes/search'
import adminRoutes from './routes/admin'
import meetingRoutes, { initMeetings } from './routes/meetings'
import goalRoutes from './routes/goals'
import calendarRoutes, { initCalendar } from './routes/calendar'
import projectRoutes from './routes/projects'
import attendanceRoutes from './routes/attendance'
import storageAdminRoutes, { initStorageMonitor } from './routes/storageAdmin'
import updateRoutes from './routes/update'
import { finishPendingUpdate, startUpdateSchedule } from './services/updater'
import slackImportRoutes, { initSlackImport } from './routes/slackImport'
import guestRoutes from './routes/guests'
import apiKeyRoutes from './routes/apiKeys'
import messagingRoutes, { startStatusExpiry } from './routes/messaging'
import productivityRoutes from './routes/productivity'
import groupRoutes from './routes/groups'
import securityRoutes from './routes/security'
import complianceRoutes, { startRetention } from './routes/compliance'
import canvasRoutes from './routes/canvas'
import workflowRoutes from './routes/workflows'
import { startWorkflows } from './services/workflows'
import { startReminderTicker } from './services/reminders'
import pushRoutes, { appPushCodeRoutes, appStatusRoutes, manifest } from './routes/push'
import networkRoutes from './routes/network'
import webhookRoutes from './routes/webhooks'
import { cleanupS3Uploads, startS3Server } from './s3/server'
import { startBackupSchedule } from './services/backup'
import { autoSetupStt } from './services/transcribe'

async function main() {
  const https = tlsOptions()
  const port = https ? Number(process.env.HTTPS_PORT ?? 8443) : config.port
  const app = Fastify({
    ...(https ? { https } : {}),
    logger: { level: process.env.LOG_LEVEL ?? 'warn' },
    bodyLimit: 10 * 1024 * 1024,
    trustProxy: true,
  })

  await app.register(cookie)
  await app.register(multipart, { limits: { fileSize: 2 * 1024 ** 3, files: 50 } })
  await app.register(fastifyStatic, { root: storageRoot(), serve: false })
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } })

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code })
    if (err instanceof ZodError) return reply.status(400).send({ error: '입력값이 올바르지 않습니다', issues: err.issues })
    const status = (err as any).statusCode ?? 500
    if (status >= 500) req.log.error(err)
    if (status >= 500) console.error(err)
    return reply.status(status).send({ error: err.message })
  })

  // ───────── 실시간 (WebSocket) ─────────
  app.get('/ws', { websocket: true }, (socket, req) => {
    // 외부 회의 참가자 (계정 없음): 자기 회의의 시그널링만
    if ((req.query as { as?: string })?.as === 'visitor') {
      const v = visitorFromToken(req.cookies[VISITOR_COOKIE])
      if (!v) {
        socket.close(4401, 'unauthorized')
        return
      }
      attachClient(socket, v.id, { visitorMeetingId: v.meetingId })
      return
    }
    const user = userFromToken(req.cookies[SESSION_COOKIE])
    if (!user) {
      socket.close(4401, 'unauthorized')
      return
    }
    attachClient(socket, user.id)
  })

  // ───────── API ─────────
  agentHooks(app)
  await app.register(
    async (api) => {
      await api.register(authRoutes)
      await api.register(channelRoutes)
      await api.register(agentConnections)
      await api.register(artifactRoutes)
      await api.register(fileRoutes)
      await api.register(searchRoutes)
      await api.register(adminRoutes)
      await api.register(meetingRoutes)
      await api.register(calendarRoutes)
      await api.register(goalRoutes)
      await api.register(projectRoutes)
      await api.register(attendanceRoutes)
      await api.register(storageAdminRoutes)
      await api.register(updateRoutes)
      await api.register(slackImportRoutes)
      await api.register(guestRoutes)
      await api.register(apiKeyRoutes)
      await api.register(messagingRoutes)
      await api.register(productivityRoutes)
      await api.register(groupRoutes)
      await api.register(securityRoutes)
      await api.register(complianceRoutes)
      await api.register(canvasRoutes)
      await api.register(workflowRoutes)
      await api.register(pushRoutes)
      await api.register(appStatusRoutes)
      await api.register(appPushCodeRoutes)
      await api.register(networkRoutes)
      await api.register(webhookRoutes)
      api.get('/health', async () => ({ ok: true, time: Date.now() }))
      // 앱(데스크톱·모바일)이 서버 주소를 확인할 때 부른다. 로그인 전에 보이는 정보만 담는다.
      // 정확한 버전은 넣지 않는다 (호환 여부는 appBridge 로 본다). 앱은 브라우저를 거치지 않고 직접 부르므로 다른 출처에서 읽게 열어 두지도 않는다
      // appBridge 2: 휴대폰 앱이 웹 화면 하나만 끼워 넣을 수 있다 (web/src/lib/runtime.ts isEmbedded). 1 이하 서버는 웹 전체를 그려 버린다
      api.get('/app-info', async (_req, reply) => {
        const st = authStatus()
        reply.header('cache-control', 'no-store')
        return { app: 'naslack', workspaceName: st.workspaceName, needsSetup: st.needsSetup, sso: !!st.sso, passwordLogin: st.passwordLogin, appBridge: 2 }
      })
    },
    { prefix: '/api' },
  )

  // ───────── 웹 클라이언트 (빌드 결과) ─────────
  // 설치형 웹앱 정보 (워크스페이스 이름이 앱 이름)
  app.get('/manifest.webmanifest', async (_req, reply) => reply.type('application/manifest+json').header('cache-control', 'no-cache').send(manifest()))
  if (fs.existsSync(config.webDist)) {
    await app.register(fastifyStatic, {
      root: config.webDist,
      prefix: '/',
      decorateReply: false,
      wildcard: false,
      // 빌드 자산은 파일 이름에 해시가 들어 있어 바뀌지 않는다. index.html 과 그 밖의 파일은 그대로 둔다.
      // 설치 경로에 assets 라는 폴더가 있어도 걸리지 않게 웹 폴더 기준 경로로 본다
      setHeaders: (res, filePath) => {
        if (path.relative(config.webDist, filePath).startsWith(`assets${path.sep}`)) res.header('cache-control', 'public, max-age=31536000, immutable')
      },
    })
    // 실행 중에 웹을 다시 빌드해도 새 index.html(새 자산 해시)을 내보내도록 변경 시각을 보고 다시 읽는다
    const indexPath = path.join(config.webDist, 'index.html')
    let indexCache = { mtime: 0, html: '' }
    const indexHtml = () => {
      const m = fs.statSync(indexPath).mtimeMs
      if (m !== indexCache.mtime) indexCache = { mtime: m, html: fs.readFileSync(indexPath, 'utf8') }
      return indexCache.html
    }
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || req.url.startsWith('/ws')) return reply.status(404).send({ error: 'not found' })
      // 정적 파일 요청이면 404, 아니면 SPA
      const p = path.join(config.webDist, decodeURIComponent(req.url.split('?')[0]))
      if (p.startsWith(config.webDist) && fs.existsSync(p) && fs.statSync(p).isFile()) {
        // 서버가 켜진 뒤에 새로 빌드된 자산도 같은 캐시 정책으로 내보낸다
        const rel = path.relative(config.webDist, p)
        return rel.startsWith(`assets${path.sep}`) ? reply.sendFile(rel, config.webDist, { maxAge: 31536000_000, immutable: true }) : reply.sendFile(rel, config.webDist)
      }
      return reply.type('text/html').send(indexHtml())
    })
  }

  // ───────── 백그라운드 ─────────
  setChannelGuard((userId, channelId) => {
    const u = q.get<AuthUser & { active: number }>('SELECT id, handle, name, email, role, timezone, active FROM users WHERE id=?', [userId])
    return !!u && !!u.active && u.role !== 'visitor' && channelAccessible(u, channelId)
  })
  ensureSystemUser()
  initIndexer()
  initMedia()
  initMeetings()
  initCalendar()
  initStorageMonitor()
  initSlackImport()
  startStatusExpiry()
  startReminderTicker()
  startRetention()
  startBackupSchedule()
  startUpdateSchedule()
  void autoSetupStt().catch((e) => console.warn('[stt] 자동 설정 실패:', e?.message))
  startWorkflows()
  registerJob('storage.scan', async (_p, ctx) => {
    await scanStorage(ctx.log)
  })
  registerJob('storage.purgeTrash', async (p: { cutoff: number }) => {
    for (const f of q.all<FileRow>('SELECT * FROM files WHERE trashed_at IS NOT NULL AND trashed_at<?', [p.cutoff])) {
      if (getFile(f.id)) await purgeFile(f)
    }
  })
  startJobRunner()

  // 임베딩 모델 상태 확인 (꺼져 있으면 주기적으로 재시도, 복구되면 밀린 임베딩 처리)
  const probe = async () => {
    const caps = await probeCapabilities().catch(() => capabilities())
    if (caps.text) {
      const n = backfillEmbeddings()
      if (n) console.log(`[ai] 임베딩 모델 연결됨 → 밀린 ${n}건 색인`)
    }
  }
  void probe()
  setInterval(() => {
    if (!capabilities().text) void probe()
  }, 60_000)
  // NAS 외부 변경(SMB/Finder) 주기 스캔
  setInterval(() => enqueue('storage.scan', {}, { dedupeKey: 'storage.scan' }), Math.max(1, settings().storage.scanIntervalMin) * 60_000)
  // S3 API: 오래된 미완료 멀티파트 업로드 정리
  setInterval(() => cleanupS3Uploads(), 6 * 3600_000)
  setTimeout(() => cleanupS3Uploads(), 60_000)
  // 휴지통 정리
  setInterval(
    () => {
      const cutoff = Date.now() - settings().storage.trashDays * 86400_000
      const n = q.get<{ n: number }>('SELECT count(*) n FROM files WHERE trashed_at IS NOT NULL AND trashed_at<?', [cutoff])!.n
      if (n) enqueue('storage.purgeTrash', { cutoff })
    },
    6 * 3600_000,
  )

  let s3: ReturnType<typeof startS3Server> = null
  // launchd/Ctrl+C 종료 시 정리 (진행 중이던 회의는 다음 부팅 때 자동으로 후처리된다)
  let closing = false
  const shutdown = async (sig: string) => {
    if (closing) return
    closing = true
    console.log(`\n  ${sig} 수신 — 종료합니다`)
    stopJobRunner()
    setTimeout(() => process.exit(0), 5000).unref()
    await app.close().catch(() => {})
    s3?.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))

  await app.listen({ port, host: config.host })
  finishPendingUpdate() // 업데이트 뒤 처음 켜진 거라면 성공으로 기록 (naslack-run.sh 의 되돌리기 감시도 멈춘다)
  s3 = startS3Server(https)
  if (https) watchTls([app.server, s3])
  const scheme = https ? 'https' : 'http'
  if (https) startHttpRedirect(config.port, port)
  console.log(`\n  NASlack 실행 중 → ${scheme}://localhost:${port}  (LAN: ${scheme}://${config.lanIp}:${port})`)
  if (!https) console.log('  ※ 다른 PC 에서 화상회의(카메라/마이크)를 쓰려면 HTTPS=1 로 실행하세요 (브라우저 보안 정책)')
  console.log(`  데이터: ${config.dataDir}`)
  console.log(`  저장소: ${settings().storage.root}`)
  console.log(`  화상회의 RTC: ${config.rtc.announcedIp}:${config.rtc.port} (UDP/TCP)\n`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
