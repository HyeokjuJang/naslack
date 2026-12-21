import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import Database from 'better-sqlite3'
import { config } from '../config'
import { db, getSetting, setSetting } from '../db'
import { settings } from './settings'
import { storageRoot } from './storage'

/**
 * 데이터베이스 자동 백업.
 * DB(naslack.db)는 데이터 폴더(기본: 맥미니 내장 디스크)에 있고 저장 위치를 RAID 로 바꿔도 따라가지 않는다.
 * 그래서 매일 정해진 시각에 DB 를 저장 위치(RAID) 아래 .naslack/backups 로 복사해 둔다.
 *  - SQLite 온라인 백업 API 를 써서 서버가 도는 중에도 일관된 사본을 만든다 (WAL 포함)
 *  - API 키를 푸는 secret.key, 커스텀 이모지, HTTPS 인증서도 함께 복사한다 (복원에 필요)
 *  - 다 만든 뒤에 폴더 이름을 바꿔서, 중간에 끊긴 백업이 완성본처럼 보이지 않게 한다
 */
const NAME = /^\d{4}-\d{2}-\d{2}_\d{6}(-\d+)?$/
const EXTRA = ['secret.key', 'emoji', 'tls'] // 데이터 폴더에서 함께 복사할 것

export interface BackupResult {
  at: number
  ok: boolean
  name?: string
  bytes?: number
  ms?: number
  error?: string
  reason?: string
}

export function backupDir() {
  const custom = settings().backup.dir.trim()
  return custom ? path.resolve(custom) : path.join(storageRoot(), '.naslack', 'backups')
}

const pad = (n: number) => String(n).padStart(2, '0')
function stamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

async function dirSize(p: string): Promise<number> {
  const st = await fsp.stat(p).catch(() => null)
  if (!st) return 0
  if (!st.isDirectory()) return st.size
  let n = 0
  for (const e of await fsp.readdir(p)) n += await dirSize(path.join(p, e))
  return n
}

export function lastBackup(): BackupResult | null {
  return getSetting<BackupResult | null>('backup.last', null)
}
export function lastSuccess(): BackupResult | null {
  return getSetting<BackupResult | null>('backup.lastOk', null)
}

let running: Promise<BackupResult> | null = null
export function backupRunning() {
  return !!running
}

export function runBackup(reason = 'manual'): Promise<BackupResult> {
  if (running) return running
  running = doBackup(reason).finally(() => {
    running = null
  })
  return running
}

async function doBackup(reason: string): Promise<BackupResult> {
  const t0 = Date.now()
  const base = backupDir()
  let name = stamp()
  for (let i = 2; fs.existsSync(path.join(base, name)) || fs.existsSync(path.join(base, `${name}.partial`)); i++) name = `${stamp()}-${i}`
  const work = path.join(base, `${name}.partial`)
  let result: BackupResult
  try {
    await fsp.mkdir(work, { recursive: true, mode: 0o700 })
    // 백업에는 모든 대화·비밀번호 해시가 들어 있으므로 서버 계정만 읽게 한다
    await fsp.chmod(base, 0o700).catch(() => {})
    const dbFile = path.join(work, 'naslack.db')
    await db.backup(dbFile)
    // 사본을 파일 하나로 만들고(-wal/-shm 없이) 멀쩡한지 확인
    const check = new Database(dbFile)
    try {
      check.pragma('journal_mode = DELETE')
      const r = check.pragma('quick_check', { simple: true })
      if (r !== 'ok') throw new Error(`백업 사본 검사 실패: ${r}`)
    } finally {
      check.close()
    }
    for (const e of EXTRA) {
      const src = path.join(config.dataDir, e)
      if (fs.existsSync(src)) await fsp.cp(src, path.join(work, e), { recursive: true })
    }
    const final = path.join(base, name)
    await fsp.rename(work, final)
    result = { at: Date.now(), ok: true, name, bytes: await dirSize(final), ms: Date.now() - t0, reason }
    setSetting('backup.lastOk', result)
    await prune(base)
  } catch (e: any) {
    await fsp.rm(work, { recursive: true, force: true }).catch(() => {})
    result = { at: Date.now(), ok: false, error: e?.message ?? String(e), ms: Date.now() - t0, reason }
    console.error('[backup] 실패:', result.error)
  }
  setSetting('backup.last', result)
  return result
}

/** 오래된 백업 정리: 최근 keep 개만 남기고, 하루 넘게 남은 미완성(.partial) 폴더도 지운다 */
async function prune(base: string) {
  const keep = Math.max(1, settings().backup.keep)
  const entries = await fsp.readdir(base, { withFileTypes: true }).catch(() => [])
  const done = entries
    .filter((e) => e.isDirectory() && NAME.test(e.name))
    .map((e) => e.name)
    .sort()
    .reverse()
  for (const old of done.slice(keep)) await fsp.rm(path.join(base, old), { recursive: true, force: true })
  for (const e of entries) {
    if (!e.name.endsWith('.partial')) continue
    const st = await fsp.stat(path.join(base, e.name)).catch(() => null)
    if (st && Date.now() - st.mtimeMs > 86400_000) await fsp.rm(path.join(base, e.name), { recursive: true, force: true })
  }
}

export async function listBackups() {
  const base = backupDir()
  const entries = await fsp.readdir(base, { withFileTypes: true }).catch(() => [])
  const out: { name: string; path: string; bytes: number; at: number }[] = []
  for (const e of entries) {
    if (!e.isDirectory() || !NAME.test(e.name)) continue
    const p = path.join(base, e.name)
    const st = await fsp.stat(path.join(p, 'naslack.db')).catch(() => null)
    out.push({ name: e.name, path: p, bytes: await dirSize(p), at: st?.mtimeMs ?? 0 })
  }
  return out.sort((a, b) => b.name.localeCompare(a.name))
}

/** 경로가 있는 장치 번호 (아직 없는 경로면 가장 가까운 상위 폴더) */
function deviceOf(p: string) {
  let cur = path.resolve(p)
  for (;;) {
    try {
      return fs.statSync(cur).dev
    } catch {
      const up = path.dirname(cur)
      if (up === cur) return -1
      cur = up
    }
  }
}

export async function backupStatus() {
  const dir = backupDir()
  return {
    settings: settings().backup,
    dir,
    dataDir: config.dataDir,
    /** 백업이 DB 와 같은 디스크에 있으면 디스크 고장 때 함께 잃는다 */
    sameDisk: deviceOf(dir) === deviceOf(config.dataDir),
    running: backupRunning(),
    last: lastBackup(),
    lastOk: lastSuccess(),
    list: await listBackups(),
  }
}

/**
 * 매일 정해진 시각(기본 새벽 3시)에 백업한다.
 * 그 시각에 맥미니가 꺼져 있었으면, 켜진 뒤 마지막 성공이 26시간을 넘었을 때 바로 한 번 한다.
 */
export function startBackupSchedule() {
  const tick = () => {
    const b = settings().backup
    if (!b.enabled || running) return
    const ok = lastSuccess()
    const age = ok ? Date.now() - ok.at : Infinity
    const due = (new Date().getHours() === b.hour && age > 20 * 3600_000) || age > 26 * 3600_000
    if (due) void runBackup('schedule')
  }
  setTimeout(tick, 5 * 60_000) // 시작 직후 색인 작업과 겹치지 않게 조금 기다린다
  setInterval(tick, 10 * 60_000)
}
