import type { FastifyInstance } from 'fastify'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { config } from '../config'
import { q, parseJSON } from '../db'
import { audit, requireAdmin } from '../lib/auth'
import { newId, notFound, now } from '../lib/util'
import { removeFromIndex } from '../services/indexer'
import { settings } from '../services/settings'

// ───────── 메시지 보관 기간 ─────────
/**
 * 보관 기간이 지난 메시지를 지운다. 채널 설정(retention_days)이 있으면 그것을, 없으면 전사 설정(채널/DM)을 따른다.
 * 스레드는 부모가 지워지면 답글도 함께 지운다. 첨부 파일은 드라이브에 남는다 (파일 보관은 드라이브·휴지통 정책을 따름).
 */
export function purgeExpiredMessages(log: (s: string) => void = () => {}) {
  const s = settings().retention
  const channels = q.all<{ id: string; kind: string; name: string | null; retention_days: number | null }>('SELECT id, kind, name, retention_days FROM channels')
  let total = 0
  for (const ch of channels) {
    const days = ch.retention_days ?? (ch.kind === 'dm' || ch.kind === 'group' ? s.dmDays : s.channelDays)
    if (!days || days <= 0) continue
    const cutoff = now() - days * 86400_000
    for (;;) {
      const ids = q
        .all<{ id: string }>(
          `SELECT id FROM messages WHERE channel_id=? AND (created_at<? OR parent_id IN (SELECT id FROM messages WHERE channel_id=? AND parent_id IS NULL AND created_at<?)) LIMIT 500`,
          [ch.id, cutoff, ch.id, cutoff],
        )
        .map((r) => r.id)
      if (!ids.length) break
      const ph = ids.map(() => '?').join(',')
      q.tx(() => {
        q.run(`DELETE FROM reactions WHERE message_id IN (${ph})`, ids)
        q.run(`DELETE FROM saved_items WHERE message_id IN (${ph})`, ids)
        q.run(`DELETE FROM poll_votes WHERE message_id IN (${ph})`, ids)
        q.run(`UPDATE reminders SET message_id=NULL WHERE message_id IN (${ph})`, ids)
        q.run(`UPDATE files SET message_id=NULL WHERE message_id IN (${ph})`, ids)
        q.run(`DELETE FROM messages WHERE id IN (${ph})`, ids)
      })
      for (const id of ids) removeFromIndex('message', id)
      total += ids.length
    }
    // 남은 부모 글의 답글 수를 다시 센다
    q.run(
      `UPDATE messages SET reply_count=(SELECT count(*) FROM messages r WHERE r.parent_id=messages.id AND r.deleted=0)
        WHERE channel_id=? AND parent_id IS NULL AND reply_count>0`,
      [ch.id],
    )
  }
  if (total) {
    log(`보관 기간이 지난 메시지 ${total}개를 지웠습니다`)
    audit(null, 'retention.purge', undefined, { messages: total })
  }
  return total
}

export function startRetention() {
  const tick = () => {
    try {
      purgeExpiredMessages()
    } catch (e) {
      console.error('[retention]', e)
    }
  }
  setTimeout(tick, 60_000)
  return setInterval(tick, 6 * 3600_000)
}

// ───────── 데이터 내보내기 (슬랙 내보내기와 같은 구조) ─────────
const EXPORT_DIR = path.join(config.dataDir, 'exports')
interface ExportJob {
  id: string
  scope: 'public' | 'all'
  status: 'running' | 'done' | 'error'
  createdAt: number
  createdBy: string
  finishedAt?: number
  size?: number
  error?: string
  messages?: number
}
const jobs = new Map<string, ExportJob>()

function loadJobs() {
  try {
    for (const j of JSON.parse(fs.readFileSync(path.join(EXPORT_DIR, 'index.json'), 'utf8')) as ExportJob[]) jobs.set(j.id, j)
  } catch {
    /* 처음 */
  }
}
function saveJobs() {
  fs.mkdirSync(EXPORT_DIR, { recursive: true })
  fs.writeFileSync(path.join(EXPORT_DIR, 'index.json'), JSON.stringify([...jobs.values()].filter((j) => j.status !== 'running')))
}

async function runExport(job: ExportJob) {
  const work = path.join(EXPORT_DIR, job.id)
  await fsp.mkdir(work, { recursive: true })
  try {
    const users = q.all<any>("SELECT id, handle, name, email, role, title, department, active, created_at FROM users WHERE role<>'visitor'")
    await fsp.writeFile(
      path.join(work, 'users.json'),
      JSON.stringify(
        users.map((u) => ({ id: u.id, name: u.handle, real_name: u.name, profile: { email: u.email, title: u.title, department: u.department }, is_admin: ['owner', 'admin'].includes(u.role), deleted: !u.active, created: Math.floor(u.created_at / 1000) })),
        null,
        2,
      ),
    )
    const kinds = job.scope === 'all' ? ['public', 'private', 'dm', 'group'] : ['public']
    const chans = q.all<any>(`SELECT * FROM channels WHERE kind IN (${kinds.map(() => '?').join(',')})`, kinds)
    const members = (id: string) => q.all<{ user_id: string }>('SELECT user_id FROM channel_members WHERE channel_id=?', [id]).map((r) => r.user_id)
    const meta = (kind: string) =>
      chans
        .filter((c) => c.kind === kind)
        .map((c) => ({ id: c.id, name: c.name ?? c.id, created: Math.floor(c.created_at / 1000), creator: c.created_by, is_archived: !!c.archived, members: members(c.id), topic: { value: c.topic ?? '' }, purpose: { value: c.description ?? '' } }))
    await fsp.writeFile(path.join(work, 'channels.json'), JSON.stringify(meta('public'), null, 2))
    if (job.scope === 'all') {
      await fsp.writeFile(path.join(work, 'groups.json'), JSON.stringify(meta('private'), null, 2))
      await fsp.writeFile(path.join(work, 'dms.json'), JSON.stringify(meta('dm'), null, 2))
      await fsp.writeFile(path.join(work, 'mpims.json'), JSON.stringify(meta('group'), null, 2))
    }
    let count = 0
    const ts = (ms: number) => (ms / 1000).toFixed(6)
    for (const c of chans) {
      const dir = path.join(work, (c.name ?? c.id).replace(/[\/\\:]/g, '_'))
      await fsp.mkdir(dir, { recursive: true })
      const byDay = new Map<string, any[]>()
      const rows = q.all<any>('SELECT * FROM messages WHERE channel_id=? AND deleted=0 ORDER BY created_at', [c.id])
      const tsOf = new Map(rows.map((m) => [m.id, ts(m.created_at)]))
      for (const m of rows) {
        const metaObj = parseJSON<Record<string, any>>(m.meta, {})
        const reactions = q.all<{ emoji: string; user_id: string }>('SELECT emoji, user_id FROM reactions WHERE message_id=?', [m.id])
        const grouped: Record<string, string[]> = {}
        for (const r of reactions) (grouped[r.emoji] ??= []).push(r.user_id)
        const files = (metaObj.files ?? []).map((fid: string) => q.get<any>('SELECT id, name, mime, size, path FROM files WHERE id=?', [fid])).filter(Boolean)
        const day = new Date(m.created_at + 9 * 3600_000).toISOString().slice(0, 10)
        const list = byDay.get(day) ?? []
        list.push({
          type: 'message',
          subtype: m.kind === 'system' ? 'channel_join' : m.kind === 'bot' ? 'bot_message' : undefined,
          user: m.user_id,
          text: m.text,
          ts: ts(m.created_at),
          thread_ts: m.parent_id ? tsOf.get(m.parent_id) : m.reply_count ? ts(m.created_at) : undefined,
          reply_count: m.reply_count || undefined,
          edited: m.edited_at ? { ts: ts(m.edited_at) } : undefined,
          reactions: Object.keys(grouped).length ? Object.entries(grouped).map(([name, users]) => ({ name, users, count: users.length })) : undefined,
          files: files.length ? files.map((f: any) => ({ id: f.id, name: f.name, mimetype: f.mime, size: f.size, naslack_path: f.path })) : undefined,
          username: metaObj.botName,
        })
        byDay.set(day, list)
        count++
      }
      for (const [day, list] of byDay) await fsp.writeFile(path.join(dir, `${day}.json`), JSON.stringify(list, null, 2))
    }
    const zipPath = path.join(EXPORT_DIR, `${job.id}.zip`)
    await new Promise<void>((resolve, reject) => {
      const p = spawn('zip', ['-r', '-q', zipPath, '.'], { cwd: work })
      p.on('error', reject)
      p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`zip 종료 코드 ${code}`))))
    })
    job.status = 'done'
    job.size = (await fsp.stat(zipPath)).size
    job.messages = count
  } catch (e: any) {
    job.status = 'error'
    job.error = String(e?.message ?? e)
  } finally {
    job.finishedAt = now()
    await fsp.rm(work, { recursive: true, force: true })
    saveJobs()
  }
}

export default async function complianceRoutes(app: FastifyInstance) {
  loadJobs()

  app.post('/admin/retention/run', { preHandler: requireAdmin }, async (req) => {
    const n = purgeExpiredMessages()
    audit(req.user.id, 'retention.run', undefined, { messages: n })
    return { deleted: n }
  })

  // 지금 설정으로 지워질 메시지 수 (저장 전에 미리 보기)
  app.post('/admin/retention/preview', { preHandler: requireAdmin }, async (req) => {
    const b = z.object({ channelDays: z.number().int().min(0), dmDays: z.number().int().min(0) }).parse(req.body)
    const count = (kinds: string[], days: number) =>
      days > 0
        ? q.get<{ n: number }>(
            `SELECT count(*) n FROM messages m JOIN channels c ON c.id=m.channel_id WHERE c.retention_days IS NULL AND c.kind IN (${kinds.map(() => '?').join(',')}) AND m.created_at<?`,
            [...kinds, now() - days * 86400_000],
          )!.n
        : 0
    return { channels: count(['public', 'private'], b.channelDays), dms: count(['dm', 'group'], b.dmDays) }
  })

  app.get('/admin/exports', { preHandler: requireAdmin }, async () => [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt))

  app.post('/admin/exports', { preHandler: requireAdmin }, async (req) => {
    const b = z.object({ scope: z.enum(['public', 'all']).default('public') }).parse(req.body ?? {})
    if ([...jobs.values()].some((j) => j.status === 'running')) return { error: '이미 내보내는 중입니다' }
    const job: ExportJob = { id: newId('x_'), scope: b.scope, status: 'running', createdAt: now(), createdBy: req.user.id }
    jobs.set(job.id, job)
    audit(req.user.id, 'export.start', job.id, { scope: b.scope })
    void runExport(job)
    return job
  })

  app.get('/admin/exports/:id/download', { preHandler: requireAdmin }, async (req, reply) => {
    const job = jobs.get((req.params as { id: string }).id)
    if (!job || job.status !== 'done') throw notFound()
    audit(req.user.id, 'export.download', job.id, { scope: job.scope })
    reply.header('content-disposition', `attachment; filename="naslack-export-${new Date(job.createdAt).toISOString().slice(0, 10)}${job.scope === 'all' ? '-all' : ''}.zip"`)
    reply.type('application/zip')
    return reply.send(fs.createReadStream(path.join(EXPORT_DIR, `${job.id}.zip`)))
  })

  app.delete('/admin/exports/:id', { preHandler: requireAdmin }, async (req) => {
    const job = jobs.get((req.params as { id: string }).id)
    if (!job) throw notFound()
    jobs.delete(job.id)
    await fsp.rm(path.join(EXPORT_DIR, `${job.id}.zip`), { force: true })
    saveJobs()
    return { ok: true }
  })
}
