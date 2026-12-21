import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { config } from '../config'
import { getSetting, q, setSetting } from '../db'
import { enqueue, NoRetryError, registerJob } from '../lib/jobs'
import { broadcast } from '../lib/realtime'
import { badRequest, HttpError, now } from '../lib/util'
import { audit } from '../lib/auth'
import { run } from './ffmpeg'
import { settings, updateSettings } from './settings'
import { botDm } from './chat'
import { storageRoot } from './storage'
import { nearestExisting, shellQuote, statfsSafe } from './diskUtil'
import { DiskSnapshot, PathVolume, snapshot, volumeOfPath } from './diskInfo'

/**
 * 저장 위치(storage root) 변경 + 기존 파일 이전.
 *  - 이전(migrate)을 켜면: 먼저 rsync 로 복사 → 차이분 한 번 더 복사 → 그 다음에 설정을 새 위치로 바꾼다.
 *    (설정은 즉시 반영되는 값이라, 복사 전에 바꾸면 주기 스캔이 "사라진 파일"로 판단해 목록을 지울 수 있다)
 *  - 원본은 읽기만 하고 지우지 않는다.
 */

export interface RootChangeInput {
  path: string
  migrate: boolean
  dryRun?: boolean
  allowBootVolume?: boolean
  allowEmptyTarget?: boolean
}

export interface RootPlan {
  from: string
  to: string
  exists: boolean
  empty: boolean
  volume: PathVolume
  warnings: string[]
  emptyTarget: boolean // 이전 없이 바꾸는데 새 위치에 기존 파일이 없음
  estimateBytes: number
  copyCommand: string | null
}

const SPACE_DIRS = ['users', 'shared', 'channels', 'meetings', 'imports']
const FORBIDDEN_PREFIXES = ['/System', '/usr', '/bin', '/sbin', '/etc', '/var', '/private/var', '/private/etc', '/dev', '/Library', '/Applications', '/cores']

const isInside = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith('/') ? parent : parent + '/')

export const migrationStatus = () => getSetting<MigrationStatus | null>('storage.migration', null)

export interface MigrationStatus {
  jobId: number
  from: string
  to: string
  status: 'queued' | 'running' | 'done' | 'error'
  phase: string
  pct: number
  files: number
  bytes: number
  copied: number
  switched: boolean
  error: string | null
  userId: string
  startedAt: number
  finishedAt: number | null
  tool: string | null
}

function migrationActive() {
  return q.get<{ id: number }>("SELECT id FROM jobs WHERE type='storage.migrate' AND status IN ('queued','running') LIMIT 1")?.id ?? null
}

async function writeTest(dir: string): Promise<string | null> {
  const f = path.join(dir, `.naslack-write-test-${process.pid}-${Math.random().toString(36).slice(2)}`)
  try {
    await fsp.writeFile(f, 'ok')
    await fsp.rm(f, { force: true })
    return null
  } catch (e: any) {
    return e?.code ?? String(e)
  }
}

export async function planRootChange(input: RootChangeInput, snap?: DiskSnapshot): Promise<RootPlan> {
  const raw = input.path.trim()
  if (!raw.startsWith('/')) throw badRequest('절대 경로(/ 로 시작)를 입력하세요. 예: /Volumes/NAS/naslack')
  const to = path.resolve(raw)
  // 원본은 '지금 실제로 쓰고 있는' 위치 (설정만 바뀌고 재시작 전일 수 있음)
  const from = path.resolve(storageRoot())
  if (to === from) throw badRequest('현재 저장 위치와 같습니다')
  if (to === path.resolve(settings().storage.root)) throw badRequest('이미 이 위치로 변경되어 재시작을 기다리고 있습니다')
  if (to === '/' || to === '/Volumes' || FORBIDDEN_PREFIXES.some((p) => isInside(to, p)))
    throw badRequest('시스템 폴더에는 저장할 수 없습니다. 외장 디스크(/Volumes/<디스크 이름>/...) 아래 폴더를 지정하세요')
  if (isInside(to, from)) throw badRequest('새 위치가 현재 저장 위치 안에 있습니다')
  if (isInside(from, to)) throw badRequest('현재 저장 위치가 새 위치 안에 포함됩니다. 다른 폴더를 지정하세요')
  if (to === path.resolve(config.dataDir)) throw badRequest('NASlack 데이터 폴더 자체는 저장 위치로 쓸 수 없습니다')
  const vm = to.match(/^\/Volumes\/([^/]+)/)
  if (vm && !fs.existsSync(`/Volumes/${vm[1]}`)) throw badRequest(`디스크 /Volumes/${vm[1]} 가 연결(마운트)되어 있지 않습니다`)

  const warnings: string[] = []
  const exists = fs.existsSync(to)
  let empty = true
  if (exists) {
    const st = await fsp.stat(to)
    if (!st.isDirectory()) throw badRequest('해당 경로는 폴더가 아닙니다')
    const err = await writeTest(to)
    if (err) throw badRequest(`새 위치에 쓸 수 없습니다 (${err}). 폴더 권한을 확인하세요`)
    const entries = (await fsp.readdir(to)).filter((n) => !n.startsWith('.'))
    empty = entries.length === 0
    if (!empty && input.migrate) warnings.push('새 위치가 비어 있지 않습니다. 같은 이름의 파일은 현재 저장 위치의 파일로 덮어씁니다.')
  } else {
    const parent = nearestExisting(to)
    if (!(await fsp.stat(parent)).isDirectory()) throw badRequest(`${parent} 는 폴더가 아닙니다`)
    try {
      await fsp.access(parent, fs.constants.W_OK)
    } catch {
      throw badRequest(`${parent} 에 폴더를 만들 권한이 없습니다`)
    }
  }

  snap ??= await snapshot()
  const volume = await volumeOfPath(to, snap)
  if (volume.onBootVolume && !input.allowBootVolume)
    throw new HttpError(400, '새 위치가 macOS 시동 디스크(내장 디스크)에 있습니다. 외장 디스크/RAID 를 권장합니다. 그래도 사용하려면 "시동 디스크 허용"을 선택하세요', 'boot_volume')
  if (volume.onBootVolume) warnings.push('시동 디스크에 저장하면 macOS 와 공간을 나눠 쓰고, 디스크 고장 시 시스템과 데이터를 함께 잃을 수 있습니다.')
  if (volume.fsType && /exfat|msdos/i.test(volume.fsType)) warnings.push(`${volume.fsType} 파일시스템은 권한/저널링을 지원하지 않아 NAS 용으로 권장하지 않습니다 (APFS 권장).`)
  if (volume.fsType && /smbfs|nfs|afpfs|webdav/i.test(volume.fsType)) warnings.push('네트워크 공유 폴더는 저장 위치로 권장하지 않습니다 (속도/안정성).')
  if (volume.raid.some((r) => !/^online$/i.test(r.status))) warnings.push('새 위치의 RAID 세트가 정상(Online) 상태가 아닙니다.')

  const estimateBytes = q.get<{ s: number }>('SELECT coalesce(sum(size),0) s FROM files WHERE is_dir=0')?.s ?? 0
  const fileCount = q.get<{ n: number }>('SELECT count(*) n FROM files WHERE is_dir=0')?.n ?? 0
  if (input.migrate && volume.free !== null && volume.free < estimateBytes * 1.05)
    throw badRequest(`새 위치의 여유 공간(${Math.round(volume.free / 1e9)}GB)이 기존 파일 크기(약 ${Math.round(estimateBytes / 1e9)}GB)보다 작습니다`)

  let emptyTarget = false
  if (!input.migrate && fileCount > 0) {
    const has = exists && SPACE_DIRS.some((d) => fs.existsSync(path.join(to, d)))
    if (!has) {
      emptyTarget = true
      warnings.push(`새 위치에 기존 파일이 없습니다. 이전하지 않으면 등록된 파일 ${fileCount}개가 다음 스캔에서 목록에서 사라집니다 (원본 파일은 현재 위치에 그대로 남음).`)
    }
  }
  const tool = input.migrate ? await findCopyTool() : null
  return {
    from,
    to,
    exists,
    empty,
    volume,
    warnings,
    emptyTarget,
    estimateBytes,
    copyCommand: tool ? shellQuote(copyArgv(tool, from, to)) : null,
  }
}

/** 저장 위치 변경 실행. 이전이면 작업을 큐에 넣고, 아니면 바로 설정을 바꾼다. */
export async function applyRootChange(input: RootChangeInput, userId: string) {
  if (migrationActive()) throw new HttpError(409, '저장 위치 이전 작업이 이미 진행 중입니다', 'conflict')
  const plan = await planRootChange(input)
  if (input.dryRun) return { dryRun: true, restartRequired: true, ...plan }
  if (plan.emptyTarget && !input.allowEmptyTarget)
    throw new HttpError(400, '새 위치에 기존 파일이 없습니다. "파일 이전"을 켜거나, 비어 있어도 진행하려면 확인란을 선택하세요', 'empty_target')
  await fsp.mkdir(plan.to, { recursive: true })
  const err = await writeTest(plan.to)
  if (err) throw badRequest(`새 위치에 쓸 수 없습니다 (${err})`)
  if (!input.migrate) {
    updateSettings({ storage: { root: plan.to } })
    audit(userId, 'storage.root.change', plan.to, { from: plan.from, migrate: false })
    return { ok: true, restartRequired: true, switched: true, from: plan.from, to: plan.to, warnings: plan.warnings }
  }
  const jobId = enqueue('storage.migrate', { from: plan.from, to: plan.to, userId })
  const st: MigrationStatus = {
    jobId,
    from: plan.from,
    to: plan.to,
    status: 'queued',
    phase: '대기 중',
    pct: 0,
    files: 0,
    bytes: 0,
    copied: 0,
    switched: false,
    error: null,
    userId,
    startedAt: now(),
    finishedAt: null,
    tool: null,
  }
  setSetting('storage.migration', st)
  audit(userId, 'storage.root.migrate', plan.to, { from: plan.from, jobId })
  return { ok: true, restartRequired: true, switched: false, jobId, from: plan.from, to: plan.to, warnings: plan.warnings }
}

// ───────── 복사 도구 ─────────

interface CopyTool {
  kind: 'rsync3' | 'rsync' | 'ditto'
  bin: string
}

let toolCache: CopyTool | null = null
export async function findCopyTool(): Promise<CopyTool> {
  if (toolCache) return toolCache
  for (const c of ['/opt/homebrew/bin/rsync', '/usr/local/bin/rsync', '/usr/bin/rsync']) {
    if (!fs.existsSync(c)) continue
    const r = await run(c, ['--version'], { timeoutMs: 5000 }).catch(() => null)
    const out = (r?.stdout.toString() ?? '') + (r?.stderr ?? '')
    if (!out) continue
    toolCache = { kind: /version 3\.\d/.test(out) && !/openrsync/i.test(out) ? 'rsync3' : 'rsync', bin: c }
    return toolCache
  }
  toolCache = { kind: 'ditto', bin: '/usr/bin/ditto' }
  return toolCache
}

function copyArgv(t: CopyTool, from: string, to: string): string[] {
  const src = from.endsWith('/') ? from : from + '/'
  const dst = to.endsWith('/') ? to : to + '/'
  if (t.kind === 'rsync3') return [t.bin, '-a', '--info=progress2', '--no-inc-recursive', '--exclude=/.naslack/tmp/', src, dst]
  if (t.kind === 'rsync') return [t.bin, '-a', '-v', '--exclude=/.naslack/tmp/', src, dst]
  return [t.bin, from, to]
}

async function measure(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0
  let bytes = 0
  const walk = async (d: string, rel: string) => {
    let ents: fs.Dirent[]
    try {
      ents = await fsp.readdir(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (r === '.naslack/tmp') continue
      const p = path.join(d, e.name)
      files++
      if (e.isDirectory()) await walk(p, r)
      else if (e.isFile()) bytes += (await fsp.lstat(p).catch(() => null))?.size ?? 0
    }
  }
  await walk(dir, '')
  return { files, bytes }
}

export function registerMigrateJob() {
  registerJob(
    'storage.migrate',
    async (p: { from: string; to: string; userId: string }, ctx) => {
      const prev = migrationStatus()
      let st: MigrationStatus = {
        ...(prev && prev.jobId === ctx.id ? prev : ({} as MigrationStatus)),
        jobId: ctx.id,
        from: p.from,
        to: p.to,
        userId: p.userId,
        status: 'running',
        phase: '파일 수 계산 중',
        pct: 0,
        files: 0,
        bytes: 0,
        copied: 0,
        switched: false,
        error: null,
        startedAt: now(),
        finishedAt: null,
        tool: null,
      }
      let lastSave = 0
      const update = (patch: Partial<MigrationStatus>, force = false) => {
        st = { ...st, ...patch }
        const t = now()
        if (force || t - lastSave > 1000) {
          lastSave = t
          setSetting('storage.migration', st)
          broadcast('storage.migrate', st)
        }
      }
      const fail = (msg: string): never => {
        update({ status: 'error', error: msg, finishedAt: now(), phase: '실패' }, true)
        throw new NoRetryError(msg)
      }
      update({}, true)
      if (!fs.existsSync(p.from)) fail(`원본 위치가 없습니다: ${p.from}`)
      await fsp.mkdir(p.to, { recursive: true }).catch((e) => fail(`새 위치를 만들 수 없습니다: ${e.message}`))
      const m = await measure(p.from)
      update({ files: m.files, bytes: m.bytes, phase: '여유 공간 확인' }, true)
      const free = (await statfsSafe(p.to))?.free ?? null
      if (free !== null && free < m.bytes * 1.02) fail(`새 위치의 여유 공간이 부족합니다 (필요 ${m.bytes} B, 여유 ${free} B)`)

      const tool = await findCopyTool()
      update({ tool: tool.kind, phase: '복사 중' }, true)
      const copyOnce = async (label: string, weight: [number, number]) => {
        const argv = copyArgv(tool, p.from, p.to)
        ctx.log(`${label}: ${shellQuote(argv)}`)
        let lines = 0
        let buf = ''
        const r = await run(argv[0], argv.slice(1), {
          onStdout: (s) => {
            buf += s
            const parts = buf.split(/[\r\n]/)
            buf = parts.pop() ?? ''
            for (const line of parts) {
              if (!line.trim() || /^(Transfer starting|sent \d|total size|building file list|receiving|delta-transmission)/i.test(line.trim())) continue
              let frac: number | null = null
              if (tool.kind === 'rsync3') {
                const mm = line.match(/\s(\d{1,3})%\s/)
                if (mm) frac = Number(mm[1]) / 100
              } else {
                lines++
                frac = m.files ? Math.min(1, lines / m.files) : null
              }
              if (frac !== null) {
                const pct = weight[0] + (weight[1] - weight[0]) * frac
                ctx.progress(pct)
                // 2차(차이분) 복사에서는 복사 항목 수를 덮어쓰지 않는다
                update({ pct: Math.round(pct * 1000) / 10, ...(weight[0] === 0 ? { copied: tool.kind === 'rsync3' ? Math.round(m.files * frac) : Math.min(lines, m.files) } : {}) })
              }
            }
          },
        })
        // rsync 24 = 복사 중 원본 파일이 사라짐 (사용 중인 서버에서는 정상적으로 생길 수 있음)
        if (r.code !== 0 && !(tool.kind !== 'ditto' && r.code === 24)) fail(`${label} 실패 (code ${r.code}): ${r.stderr.slice(-800)}`)
      }
      await copyOnce('1차 복사', [0, 0.9])
      update({ phase: '차이분 복사 (복사 중 바뀐 파일)' }, true)
      await copyOnce('2차 복사', [0.9, 0.98])

      // 설정 전환 (그 사이 다른 위치로 바뀌었으면 전환하지 않음)
      update({ phase: '저장 위치 전환' }, true)
      let switched = false
      if (path.resolve(settings().storage.root) === path.resolve(p.from)) {
        updateSettings({ storage: { root: p.to } })
        switched = true
        audit(p.userId, 'storage.root.change', p.to, { from: p.from, migrate: true, jobId: ctx.id })
      }
      update({ status: 'done', phase: switched ? '완료 — 서버를 재시작하세요' : '복사 완료 (저장 위치는 바뀌지 않음)', pct: 100, switched, finishedAt: now() }, true)
      ctx.progress(1)
      try {
        botDm(
          p.userId,
          switched
            ? `[저장소] 저장 위치 이전이 끝났습니다.\n${p.from} → ${p.to}\n서버를 재시작하면 새 위치로 완전히 전환됩니다. 원본 폴더는 그대로 남아 있으니 확인 후 직접 정리하세요.`
            : `[저장소] 파일 복사가 끝났지만, 그 사이 저장 위치 설정이 바뀌어 전환하지 않았습니다. (${p.to})`,
        )
      } catch {}
    },
    { concurrency: 1, maxAttempts: 1 },
  )
}
