import { q } from '../db'
import { now } from './util'
import { broadcast } from './realtime'

/**
 * SQLite 기반 영속 작업 큐. 서버를 재시작해도 남은 작업을 이어서 처리한다.
 * 타입별 동시 실행 수를 제한한다 (예: 인코딩 1개, 임베딩 2개).
 */
export interface JobContext {
  id: number
  progress(p: number): void
  log(msg: string): void
}
type Handler = (payload: any, ctx: JobContext) => Promise<void>

const handlers = new Map<string, { fn: Handler; concurrency: number; maxAttempts: number }>()
const running = new Map<string, number>()
let timer: NodeJS.Timeout | null = null

export function registerJob(type: string, fn: Handler, opts: { concurrency?: number; maxAttempts?: number } = {}) {
  handlers.set(type, { fn, concurrency: opts.concurrency ?? 1, maxAttempts: opts.maxAttempts ?? 3 })
}

export function enqueue(type: string, payload: unknown, opts: { dedupeKey?: string; delayMs?: number } = {}) {
  if (opts.dedupeKey) {
    const existing = q.get<{ id: number }>("SELECT id FROM jobs WHERE dedupe_key=? AND status='queued'", [opts.dedupeKey])
    if (existing) return existing.id
  }
  const r = q.run('INSERT INTO jobs(type,payload,dedupe_key,created_at,run_after) VALUES(?,?,?,?,?)', [
    type,
    JSON.stringify(payload),
    opts.dedupeKey ?? null,
    now(),
    now() + (opts.delayMs ?? 0),
  ])
  setImmediate(tick)
  return Number(r.lastInsertRowid)
}

async function runJob(job: { id: number; type: string; payload: string; attempts: number }) {
  const h = handlers.get(job.type)!
  running.set(job.type, (running.get(job.type) ?? 0) + 1)
  q.run("UPDATE jobs SET status='running', started_at=?, attempts=attempts+1 WHERE id=?", [now(), job.id])
  let lastProgressAt = 0
  const ctx: JobContext = {
    id: job.id,
    progress(p) {
      const t = now()
      if (t - lastProgressAt < 500 && p < 1) return
      lastProgressAt = t
      q.run('UPDATE jobs SET progress=? WHERE id=?', [p, job.id])
      broadcast('job.progress', { id: job.id, type: job.type, progress: p })
    },
    log(msg) {
      console.log(`[job ${job.id} ${job.type}] ${msg}`)
    },
  }
  try {
    await h.fn(JSON.parse(job.payload), ctx)
    q.run("UPDATE jobs SET status='done', finished_at=?, progress=1, error=NULL WHERE id=?", [now(), job.id])
  } catch (e: any) {
    const msg = e?.stack ?? String(e)
    console.error(`[job ${job.id} ${job.type}] 실패:`, e?.message ?? e)
    const retry = job.attempts + 1 < h.maxAttempts && !e?.noRetry
    q.run('UPDATE jobs SET status=?, error=?, finished_at=?, run_after=? WHERE id=?', [
      retry ? 'queued' : 'error',
      msg.slice(0, 4000),
      now(),
      now() + 2 ** (job.attempts + 1) * 5000,
      job.id,
    ])
  } finally {
    running.set(job.type, (running.get(job.type) ?? 1) - 1)
    setImmediate(tick)
  }
}

function tick() {
  for (const [type, h] of handlers) {
    const free = h.concurrency - (running.get(type) ?? 0)
    if (free <= 0) continue
    const jobs = q.all<{ id: number; type: string; payload: string; attempts: number }>(
      "SELECT id,type,payload,attempts FROM jobs WHERE status='queued' AND type=? AND run_after<=? ORDER BY id LIMIT ?",
      [type, now(), free],
    )
    for (const j of jobs) {
      q.run("UPDATE jobs SET status='running' WHERE id=?", [j.id])
      void runJob(j)
    }
  }
}

export function startJobRunner() {
  q.run("UPDATE jobs SET status='queued' WHERE status='running'")
  // 오래된 완료 작업 정리 (7일)
  q.run("DELETE FROM jobs WHERE status='done' AND finished_at < ?", [now() - 7 * 86400_000])
  timer = setInterval(tick, 1000)
  tick()
}
export function stopJobRunner() {
  if (timer) clearInterval(timer)
}

export class NoRetryError extends Error {
  noRetry = true
}
