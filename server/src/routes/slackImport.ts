import type { FastifyInstance } from 'fastify'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { q, insert, parseJSON } from '../db'
import { audit, requireAdmin } from '../lib/auth'
import { badRequest, newId, notFound, now } from '../lib/util'
import { enqueue, registerJob } from '../lib/jobs'
import { abs, getFile } from '../services/storage'
import {
  createImportInvites,
  emptyProgress,
  ImportRow,
  inspectSlackZip,
  notifyImport,
  requestCancel,
  runSlackImport,
  SlackImportOptions,
} from '../services/slackImport'

/* 슬랙 마이그레이션: 워크스페이스 내보내기 ZIP 가져오기 (관리자 전용) */

const JOB = 'slack.import'
const jobKey = (id: string) => `${JOB}:${id}`

function importDTO(row: ImportRow, withLog = false) {
  const opts = parseJSON<Partial<SlackImportOptions>>(row.options, {})
  const f = opts.fileId ? getFile(opts.fileId) : undefined
  const by = row.created_by ? q.get<{ name: string }>('SELECT name FROM users WHERE id=?', [row.created_by]) : undefined
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    fileId: opts.fileId ?? null,
    fileName: f?.name ?? (row.source_path ? path.basename(row.source_path) : null),
    fileSize: f?.size ?? null,
    options: {
      downloadFiles: !!opts.downloadFiles,
      importDms: !!opts.importDms,
      channelFilter: opts.channelFilter ?? null,
      hasToken: !!opts.slackToken,
    },
    progress: parseJSON(row.progress, null),
    error: row.error,
    createdBy: row.created_by,
    createdByName: by?.name ?? null,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    ...(withLog ? { log: parseJSON(row.log, []) } : {}),
  }
}

function getImport(id: string) {
  const row = q.get<ImportRow>('SELECT * FROM imports WHERE id=?', [id])
  if (!row) throw notFound('가져오기 기록을 찾을 수 없습니다')
  return row
}

function zipFile(fileId: string) {
  const f = getFile(fileId)
  if (!f || f.trashed_at || f.is_dir) throw badRequest('업로드한 ZIP 파일을 찾을 수 없습니다')
  if (!/\.zip$/i.test(f.name) && f.mime !== 'application/zip') throw badRequest('ZIP 파일만 가져올 수 있습니다')
  if (!fs.existsSync(abs(f.path))) throw badRequest('ZIP 파일이 저장소에 없습니다')
  return f
}

const optionsSchema = z.object({
  downloadFiles: z.boolean().optional(),
  slackToken: z.string().trim().max(500).optional(),
  importDms: z.boolean().optional(),
  channelFilter: z.array(z.string().min(1).max(100)).max(5000).optional(),
})

export default async function slackImportRoutes(app: FastifyInstance) {
  app.register(async (r) => {
    r.addHook('preHandler', requireAdmin)

    // ZIP 내용 미리보기 (채널 선택용)
    r.post('/admin/import/slack/inspect', async (req) => {
      const b = z.object({ fileId: z.string() }).parse(req.body)
      const f = zipFile(b.fileId)
      return inspectSlackZip(abs(f.path))
    })

    // 가져오기 시작
    r.post('/admin/import/slack', async (req) => {
      const b = z.object({ fileId: z.string(), options: optionsSchema.optional() }).parse(req.body)
      const f = zipFile(b.fileId)
      const o = b.options ?? {}
      const options: SlackImportOptions = {
        fileId: f.id,
        downloadFiles: o.downloadFiles ?? true,
        importDms: o.importDms ?? false,
        slackToken: o.slackToken || undefined,
        channelFilter: o.channelFilter, // undefined = 전체
      }
      const busy = q.get<{ id: string }>("SELECT id FROM imports WHERE kind='slack' AND status IN ('queued','running')")
      if (busy) throw badRequest('이미 진행 중인 가져오기가 있습니다. 끝난 뒤 다시 시도하세요.')
      const id = newId('imp_')
      insert('imports', {
        id,
        kind: 'slack',
        status: 'queued',
        source_path: f.path,
        options: JSON.stringify(options),
        progress: JSON.stringify(emptyProgress()),
        log: JSON.stringify([{ t: now(), level: 'info', text: `가져오기 대기 중 (${f.name})` }]),
        created_by: req.user.id,
        created_at: now(),
      })
      enqueue(JOB, { importId: id }, { dedupeKey: jobKey(id) })
      audit(req.user.id, 'import.slack.start', id, { fileId: f.id, downloadFiles: options.downloadFiles, importDms: options.importDms, channels: options.channelFilter?.length ?? 'all' })
      return importDTO(getImport(id), true)
    })

    r.get('/admin/imports', async () => q.all<ImportRow>('SELECT * FROM imports ORDER BY created_at DESC LIMIT 100').map((row) => importDTO(row)))

    r.get('/admin/imports/:id', async (req) => importDTO(getImport((req.params as { id: string }).id), true))

    r.post('/admin/imports/:id/cancel', async (req) => {
      const row = getImport((req.params as { id: string }).id)
      if (row.status === 'queued') {
        q.run("UPDATE imports SET status='cancelled', finished_at=? WHERE id=?", [now(), row.id])
        q.run("UPDATE jobs SET status='done', finished_at=? WHERE dedupe_key=? AND status='queued'", [now(), jobKey(row.id)])
        const p = { ...parseJSON(row.progress, emptyProgress()), stage: 'cancelled' }
        q.run('UPDATE imports SET progress=? WHERE id=?', [JSON.stringify(p), row.id])
        notifyImport(row.id, p, 'cancelled')
      } else if (row.status === 'running') {
        requestCancel(row.id)
        const p = { ...parseJSON(row.progress, emptyProgress()), cancelRequested: true }
        q.run('UPDATE imports SET progress=? WHERE id=?', [JSON.stringify(p), row.id])
        notifyImport(row.id, p, 'running')
      } else {
        throw badRequest('진행 중인 가져오기가 아닙니다')
      }
      audit(req.user.id, 'import.slack.cancel', row.id)
      return importDTO(getImport(row.id), true)
    })

    // 같은 ZIP 으로 다시 실행 (이미 가져온 항목은 건너뜀 / 실패한 첨부 재시도)
    r.post('/admin/imports/:id/rerun', async (req) => {
      const row = getImport((req.params as { id: string }).id)
      if (row.status === 'queued' || row.status === 'running') throw badRequest('이미 진행 중입니다')
      if (q.get("SELECT 1 FROM imports WHERE kind='slack' AND status IN ('queued','running')")) throw badRequest('다른 가져오기가 진행 중입니다')
      if (!row.source_path || !fs.existsSync(abs(row.source_path))) throw badRequest('원본 ZIP 파일이 더 이상 없습니다')
      const b = optionsSchema.parse(req.body ?? {})
      const prev = parseJSON<SlackImportOptions>(row.options, { downloadFiles: true, importDms: false })
      const options: SlackImportOptions = {
        ...prev,
        downloadFiles: b.downloadFiles ?? prev.downloadFiles,
        importDms: b.importDms ?? prev.importDms,
        channelFilter: b.channelFilter !== undefined ? b.channelFilter : prev.channelFilter,
        slackToken: b.slackToken || undefined,
      }
      q.run("UPDATE imports SET status='queued', error=NULL, finished_at=NULL, options=?, progress=? WHERE id=?", [
        JSON.stringify(options),
        JSON.stringify(emptyProgress()),
        row.id,
      ])
      enqueue(JOB, { importId: row.id }, { dedupeKey: jobKey(row.id) })
      notifyImport(row.id, emptyProgress(), 'queued')
      audit(req.user.id, 'import.slack.rerun', row.id)
      return importDTO(getImport(row.id), true)
    })

    // 가져온 사용자에게 보낼 가입(계정 연결) 초대 링크
    r.post('/admin/import/slack/:id/invites', async (req) => {
      getImport((req.params as { id: string }).id)
      const b = z.object({ days: z.number().int().min(1).max(90).optional() }).parse(req.body ?? {})
      const list = createImportInvites(req.user.id, b.days ?? 14)
      audit(req.user.id, 'import.slack.invites', (req.params as { id: string }).id, { count: list.length })
      return list
    })
  })
}

export function initSlackImport() {
  registerJob(JOB, async (p: { importId: string }) => runSlackImport(p.importId), { concurrency: 1, maxAttempts: 1 })
  // 서버가 꺼질 때 진행 중이던 가져오기: 작업 큐에 남아 있으면 재시작 후 이어서(멱등) 실행되고, 없으면 오류로 표시
  for (const row of q.all<{ id: string }>("SELECT id FROM imports WHERE kind='slack' AND status IN ('queued','running')")) {
    const job = q.get("SELECT 1 FROM jobs WHERE type=? AND dedupe_key=? AND status IN ('queued','running')", [JOB, jobKey(row.id)])
    if (!job) q.run("UPDATE imports SET status='error', error=?, finished_at=? WHERE id=?", ['서버가 재시작되어 중단되었습니다. 다시 실행해 주세요.', now(), row.id])
  }
}
