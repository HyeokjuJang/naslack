import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { q } from '../db'
import { audit, requireAdmin } from '../lib/auth'
import { enqueue } from '../lib/jobs'
import { broadcast } from '../lib/realtime'
import { publicSettings, settings, updateSettings } from '../services/settings'
import { capabilities, ollamaStatus, probeCapabilities, pullModel } from '../services/embedding'
import { backfillEmbeddings, indexStats, reindexAll } from '../services/indexer'
import { diskUsage, scanStorage, storageRoot } from '../services/storage'
import { installWhisper, whisperAvailable } from '../services/transcribe'
import { chat } from '../services/llm'
import { run } from '../services/ffmpeg'
import { config } from '../config'
import { getMeetingLink, meetingLinkDTO, revokeMeetingLink, type MeetingLinkRow } from '../services/guestLinks'
import { baseUrl } from '../services/calendarSync'
import { now } from '../lib/util'

let pulling: { status: string; pct?: number; error?: string; done?: boolean } | null = null

export default async function adminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAdmin)

  app.get('/admin/settings', async () => publicSettings())
  app.put('/admin/settings', async (req) => {
    const before = settings()
    const next = updateSettings(req.body)
    audit(req.user.id, 'settings.update')
    if (JSON.stringify(before.labs) !== JSON.stringify(next.labs)) broadcast('labs.changed', next.labs)
    if (before.ai.model !== next.ai.model || before.ai.dims !== next.ai.dims || before.ai.ollamaUrl !== next.ai.ollamaUrl) {
      void probeCapabilities().then(() => broadcast('admin.ai', capabilities()))
    }
    return publicSettings()
  })

  // ───────── 외부로 나가는 링크 전체 (회의 외부 참가 링크 + 파일 공개 링크) ─────────
  app.get('/admin/external-links', async (req) => {
    const t = now()
    const meetingLinks = q
      .all<MeetingLinkRow & { meeting_title: string | null; creator_name: string | null }>(
        `SELECT l.*, m.title meeting_title, u.name creator_name FROM meeting_links l
           LEFT JOIN meetings m ON m.id=l.meeting_id LEFT JOIN users u ON u.id=l.created_by
          ORDER BY (l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at>?)) DESC, l.created_at DESC LIMIT 500`,
        [t],
      )
      .map((l) => ({ ...meetingLinkDTO(l), url: `${baseUrl(req)}/join/${l.token}` }))
    const fileLinks = q
      .all<{ token: string; file_id: string; created_by: string | null; created_at: number; expires_at: number | null; downloads: number; last_access_at: number | null; name: string | null; path: string | null; trashed_at: number | null; creator_name: string | null }>(
        `SELECT s.*, f.name, f.path, f.trashed_at, u.name creator_name FROM share_links s
           LEFT JOIN files f ON f.id=s.file_id LEFT JOIN users u ON u.id=s.created_by
          ORDER BY s.created_at DESC LIMIT 500`,
      )
      .map((l) => ({
        token: l.token,
        url: `${baseUrl(req)}/api/s/${l.token}`,
        fileId: l.file_id,
        fileName: l.name,
        filePath: l.path,
        createdBy: l.created_by,
        creatorName: l.creator_name,
        createdAt: l.created_at,
        expiresAt: l.expires_at,
        downloads: l.downloads,
        lastAccessAt: l.last_access_at,
        active: !!l.name && !l.trashed_at && (!l.expires_at || l.expires_at > t),
      }))
    return { meetingLinks, fileLinks, guestLinksEnabled: settings().meetings.allowGuestLinks }
  })
  app.delete('/admin/external-links/meeting/:token', async (req) => {
    const l = getMeetingLink((req.params as { token: string }).token)
    if (!l) return { ok: true }
    await revokeMeetingLink(l, req.user.id)
    return { ok: true }
  })
  app.delete('/admin/external-links/file/:token', async (req) => {
    const token = (req.params as { token: string }).token
    const l = q.get<{ file_id: string }>('SELECT file_id FROM share_links WHERE token=?', [token])
    q.run('DELETE FROM share_links WHERE token=?', [token])
    if (l) audit(req.user.id, 'file.link.revoke', l.file_id)
    return { ok: true }
  })

  // ───────── AI / 임베딩 ─────────
  app.get('/admin/ai/status', async () => {
    const [ollama, whisper] = await Promise.all([ollamaStatus(), whisperAvailable()])
    return { ollama, capabilities: capabilities(), index: indexStats(), whisper, pulling, model: settings().ai.model }
  })
  app.post('/admin/ai/probe', async () => probeCapabilities())
  // 받아쓰기(whisper.cpp) 설치·켜기. 진행 상황은 admin.whisper 로 알린다
  app.post('/admin/ai/whisper/install', async (req) => {
    audit(req.user.id, 'stt.install')
    return installWhisper((st) => broadcast('admin.whisper', st))
  })
  app.post('/admin/ai/pull', async () => {
    if (pulling && !pulling.done) return pulling
    pulling = { status: '시작' }
    pullModel((status, pct) => {
      pulling = { status, pct }
      broadcast('admin.pull', pulling)
    })
      .then(async () => {
        pulling = { status: '완료', pct: 1, done: true }
        broadcast('admin.pull', pulling)
        await probeCapabilities()
        backfillEmbeddings()
      })
      .catch((e) => {
        pulling = { status: '실패', error: e.message, done: true }
        broadcast('admin.pull', pulling)
      })
    return pulling
  })
  app.post('/admin/ai/reindex', async (req) => {
    const b = z.object({ mode: z.enum(['all', 'missing']).default('missing') }).parse(req.body ?? {})
    const n = b.mode === 'all' ? reindexAll() : backfillEmbeddings()
    audit(req.user.id, 'reindex', b.mode)
    return { queued: n }
  })
  app.post('/admin/llm/test', async () => {
    const t0 = Date.now()
    const text = await chat('간단히 답해라.', [{ role: 'user', content: '연결 테스트입니다. "OK" 라고만 답해주세요.' }], 20)
    return { ok: text !== null, text, ms: Date.now() - t0 }
  })

  // ───────── 작업 큐 ─────────
  app.get('/admin/jobs', async (req) => {
    const st = (req.query as any).status as string | undefined
    const rows = q.all(
      `SELECT id,type,payload,status,attempts,error,progress,created_at,started_at,finished_at FROM jobs
        ${st ? 'WHERE status=?' : ''} ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 WHEN 'error' THEN 2 ELSE 3 END, id DESC LIMIT 200`,
      st ? [st] : [],
    )
    const counts = q.all('SELECT type, status, count(*) n FROM jobs GROUP BY type, status')
    return { jobs: rows, counts }
  })
  app.post('/admin/jobs/:id/retry', async (req) => {
    q.run("UPDATE jobs SET status='queued', attempts=0, run_after=0, error=NULL WHERE id=?", [(req.params as any).id])
    return { ok: true }
  })
  app.delete('/admin/jobs', async () => {
    q.run("DELETE FROM jobs WHERE status IN ('done','error')")
    return { ok: true }
  })

  // ───────── 저장소 스캔 / 통계 ─────────
  app.post('/admin/storage/scan', async () => {
    enqueue('storage.scan', {}, { dedupeKey: 'storage.scan' })
    return { ok: true }
  })
  app.get('/admin/stats', async () => {
    const n = (sql: string) => q.get<{ n: number }>(sql)!.n
    return {
      users: n("SELECT count(*) n FROM users WHERE role<>'bot' AND active=1"),
      channels: n("SELECT count(*) n FROM channels WHERE kind IN ('public','private')"),
      messages: n('SELECT count(*) n FROM messages WHERE deleted=0'),
      files: n('SELECT count(*) n FROM files WHERE is_dir=0'),
      bytes: q.get<{ s: number }>('SELECT coalesce(sum(size),0) s FROM files WHERE is_dir=0')!.s,
      meetings: n('SELECT count(*) n FROM meetings'),
      disk: await diskUsage(),
      storageRoot: storageRoot(),
      index: indexStats(),
      server: { node: process.version, platform: process.platform, uptime: process.uptime(), lanIp: config.lanIp, port: config.port, rtc: config.rtc },
    }
  })

  app.get('/admin/system/tools', async () => {
    const check = async (cmd: string, args: string[]) => {
      const r = await run(cmd, args, { timeoutMs: 5000 }).catch(() => null)
      return r ? (r.stdout.toString() + r.stderr).split('\n')[0].slice(0, 120) : null
    }
    return {
      ffmpeg: await check('ffmpeg', ['-version']),
      ollama: await check('ollama', ['--version']),
      whisper: await check(settings().stt.whisperBin || 'whisper-cli', ['--help']),
      zpool: await check('zpool', ['version']),
    }
  })

  void scanStorage
}
