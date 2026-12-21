import type { FastifyInstance, FastifyRequest } from 'fastify'
import fs from 'node:fs'
import { z } from 'zod'
import { config } from '../config'
import { audit, requireAdmin } from '../lib/auth'
import { HttpError } from '../lib/util'
import { settings } from '../services/settings'
import { sharePoints, smbServiceOn, wholeDiskOf } from '../services/diskUtil'
import { DiskSnapshot, emptySnapshot, listPhysicalDisks, PhysicalDisk, snapshot, VolumeInfo, volumeOfPath, volumesOn } from '../services/diskInfo'
import { LOW_SPACE_PCT, latestHealth, runHealthCheck, startHealthMonitor } from '../services/diskHealth'
import { findZpool, listZfs, RAID_NOTE, RaidSet } from '../services/raid'
import { lastSnapshotRun, managedPools, snapshotNow, startZfsCare } from '../services/zfsCare'
import { activeRaidOp, childSets, diskWritesDisabled, parentSet, PreparedOp, prepareRaidOp, raidOpLogs, registerRaidJob, submitRaidOp, writeScript } from '../services/raidOps'
import { diskConnections } from '../services/diskConnections'
import { buildPlans, PlanDisk, raidGuide } from '../services/raidPlan'
import { applyRootChange, migrationStatus, registerMigrateJob } from '../services/diskMigrate'
import { backupStatus, runBackup } from '../services/backup'

/**
 * 관리자: 저장소 · 디스크 · RAID 관리 (/api/admin/storage/*)
 * 디스크를 바꾸는 요청은 모두 dryRun 을 지원하고, 실제 실행에는 confirm(세트 이름/디스크 식별자) 입력이 필요하다.
 */

/** 서버가 부팅할 때의 저장 위치 (설정이 바뀌면 재시작 필요 안내) */
const bootRoot = settings().storage.root

const boolish = z.preprocess(
  (v) => (v === 'true' || v === '1' || v === 1 ? true : v === 'false' || v === '0' || v === 0 || v === '' ? false : v),
  z.boolean(),
)
const confirmSchema = z.object({ confirm: z.string().max(200).optional(), dryRun: boolish.optional().default(false) })

const isInside = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith('/') ? parent : parent + '/')
const real = (p: string) => {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

async function snap(fresh = false): Promise<DiskSnapshot> {
  return snapshot(fresh).catch((e) => emptySnapshot(`디스크 정보를 읽지 못했습니다: ${e?.message ?? e}`))
}

/** RAID 세트(장치) 위의 볼륨 */
async function setVolumes(s: RaidSet, sn: DiskSnapshot): Promise<VolumeInfo[]> {
  if (!s.deviceNode) return []
  const r = await volumesOn(s.deviceNode, sn)
  if (r.volumes.length) return r.volumes
  const parts = (sn.entries.get(s.deviceNode)?.Partitions ?? []) as any[]
  const out: VolumeInfo[] = []
  for (const p of parts) out.push(...(await volumesOn(p.DeviceIdentifier, sn)).volumes)
  return out
}

/** 저장 위치 후보: 외장 디스크/RAID 에 마운트된 /Volumes/* 볼륨 */
async function rootSuggestions(sn: DiskSnapshot, disks: PhysicalDisk[]) {
  const out: { path: string; mountPoint: string; name: string; free: number | null; total: number | null; kind: 'raid' | 'external' | 'zfs'; detail: string }[] = []
  for (const s of sn.raid) {
    for (const v of await setVolumes(s, sn)) {
      if (v.mountPoint?.startsWith('/Volumes/'))
        out.push({ path: `${v.mountPoint}/naslack`, mountPoint: v.mountPoint, name: v.name || s.name, free: v.free, total: v.total, kind: 'raid', detail: `RAID ${s.type} · ${s.status}` })
    }
  }
  for (const d of disks) {
    if (d.internal || d.virtual) continue
    for (const p of d.partitions) {
      for (const v of p.volumes) {
        if (v.mountPoint?.startsWith('/Volumes/') && !out.some((o) => o.mountPoint === v.mountPoint))
          out.push({ path: `${v.mountPoint}/naslack`, mountPoint: v.mountPoint, name: v.name, free: v.free, total: v.total, kind: 'external', detail: `${d.model} · ${d.bus}` })
      }
    }
  }
  return out
}

function publicPrep(p: PreparedOp) {
  return {
    op: p.spec.op,
    label: p.label,
    argv: p.argv,
    command: p.command,
    confirmWith: p.confirmWith,
    confirmHint: p.confirmHint,
    targets: p.targets,
    warnings: p.warnings,
    estimate: p.estimate,
    set: p.set,
    script: p.script ? { path: p.script.path, needsSudo: p.script.needsSudo } : null,
  }
}

/** dryRun 이면 명령만 돌려주고, 아니면 확인 문자열을 검사한 뒤 작업으로 실행 */
function finish(req: FastifyRequest, prep: PreparedOp, b: { confirm?: string; dryRun: boolean }) {
  if (b.dryRun) return { dryRun: true, diskWritesDisabled: diskWritesDisabled(), ...publicPrep(prep) }
  if ((b.confirm ?? '').trim() !== prep.confirmWith) throw new HttpError(400, `확인 문자열이 일치하지 않습니다. ${prep.confirmHint}`, 'confirm_mismatch')
  if (prep.script) {
    if (diskWritesDisabled()) throw new HttpError(403, '이 서버는 디스크 변경 명령이 비활성화되어 있습니다 (NASLACK_DISK_READONLY=1)', 'forbidden')
    writeScript(prep)
    // 관리자 권한이 필요하면 서버는 스크립트만 써 두고, 관리자가 터미널에서 sudo 로 돌린다
    if (prep.script.needsSudo) {
      audit(req.user.id, `storage.raid.${prep.spec.op}.script`, prep.confirmWith, { path: prep.script.path, targets: prep.targets.map((t) => `${t.id} ${t.model}`) })
      return { dryRun: false, manual: { path: prep.script.path, run: `sudo sh '${prep.script.path}'` }, ...publicPrep(prep) }
    }
  }
  const jobId = submitRaidOp(prep, req.user.id)
  audit(req.user.id, `storage.raid.${prep.spec.op}`, prep.set?.uuid ?? prep.confirmWith, { argv: prep.argv, jobId, targets: prep.targets.map((t) => `${t.id} ${t.model}`) })
  return { dryRun: false, jobId, ...publicPrep(prep) }
}

const input = (req: FastifyRequest) => ({ ...((req.query as object) ?? {}), ...(((req.body as object) ?? {}) as object) })

export default async function storageAdminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAdmin)

  // ───────── DB 백업 ─────────
  app.get('/admin/backups', async () => backupStatus())
  app.post('/admin/backups', async (req) => {
    const r = await runBackup('manual')
    audit(req.user.id, 'backup.run', r.name, { ok: r.ok, error: r.error })
    if (!r.ok) throw new HttpError(500, `백업 실패: ${r.error}`)
    return r
  })

  // ───────── 개요 ─────────
  app.get('/admin/storage/overview', async () => {
    const sn = await snap()
    const root = settings().storage.root
    const [vol, shares, smbOn] = await Promise.all([volumeOfPath(root, sn), sharePoints(), smbServiceOn()])
    const realRoot = real(root)
    const covering = shares.shares.find((s) => s.smb?.shared && isInside(realRoot, real(s.path))) ?? null
    const warnings: { code: string; level: 'error' | 'warning' | 'info'; text: string }[] = []
    if (bootRoot !== root)
      warnings.push({ code: 'restart', level: 'warning', text: `저장 위치 설정이 바뀌었습니다 (${bootRoot} → ${root}). 서버를 재시작하세요.` })
    if (!fs.existsSync(root)) warnings.push({ code: 'missing', level: 'error', text: '저장 위치 폴더가 없습니다. 외장 디스크가 분리되었는지 확인하세요.' })
    if (vol.onBootVolume)
      warnings.push({ code: 'boot_volume', level: 'warning', text: '저장 위치가 macOS 시동 디스크(내장 SSD)에 있습니다. 외장 디스크나 RAID 볼륨으로 옮기는 것을 권장합니다.' })
    if (vol.raid.some((r) => !/^online$/i.test(r.status))) warnings.push({ code: 'raid_bad', level: 'error', text: '저장 위치의 RAID 세트가 정상 상태가 아닙니다.' })
    if (vol.total && vol.free !== null && (vol.free / vol.total) * 100 < LOW_SPACE_PCT)
      warnings.push({ code: 'low_space', level: 'warning', text: `여유 공간이 ${LOW_SPACE_PCT}% 미만입니다.` })
    if (!covering) warnings.push({ code: 'not_shared', level: 'info', text: '저장 위치가 SMB 로 공유되고 있지 않습니다. PC 에서 바로 파일을 넣으려면 파일 공유를 켜세요.' })
    else if (smbOn === false) warnings.push({ code: 'smb_off', level: 'warning', text: '공유 폴더는 등록되어 있지만 파일 공유(SMB) 서비스가 꺼져 있습니다.' })
    return {
      root: {
        path: root,
        activePath: bootRoot,
        restartRequired: bootRoot !== root,
        exists: fs.existsSync(root),
        volume: vol,
      },
      smb: {
        serviceOn: smbOn,
        shares: shares.shares,
        error: shares.error ?? null,
        coversRoot: !!covering && smbOn !== false,
        share: covering,
        url: covering?.smb ? `smb://${config.lanIp}/${encodeURIComponent(covering.smb.name)}` : null,
      },
      warnings,
      health: latestHealth(),
      migration: migrationStatus(),
      activeRaidOp: activeRaidOp(),
      diskWritesDisabled: diskWritesDisabled(),
      lanIp: config.lanIp,
      platform: process.platform,
      errors: sn.errors,
    }
  })

  // ───────── 물리 디스크 ─────────
  app.get('/admin/storage/disks', async (req) => {
    const sn = await snap((req.query as any)?.fresh === '1')
    const disks = await listPhysicalDisks(sn)
    return {
      disks,
      storageRoot: sn.storageRoot,
      bootDisks: sn.boot.disks,
      suggestions: await rootSuggestions(sn, disks),
      takenAt: sn.takenAt,
      errors: sn.errors,
    }
  })

  // ───────── RAID ─────────
  app.get('/admin/storage/raid', async (req) => {
    const sn = await snap((req.query as any)?.fresh === '1')
    const appleRaid = await Promise.all(
      sn.raid.map(async (s) => {
        const volumes = await setVolumes(s, sn)
        const diskOf = (dev: string | null) => {
          if (!dev) return null
          const inf = sn.info.get(wholeDiskOf(dev))
          return inf ? { id: wholeDiskOf(dev), model: String(inf.MediaName || inf.IORegistryEntryName || ''), size: Number(inf.Size ?? 0), bus: String(inf.BusProtocol ?? '') } : null
        }
        return {
          ...s,
          members: s.members.map((m) => ({ ...m, disk: diskOf(m.device) })),
          spares: s.spares.map((m) => ({ ...m, disk: diskOf(m.device) })),
          volumes,
          mountPoint: volumes.find((v) => v.mountPoint)?.mountPoint ?? null,
          hasStorageRoot: sn.storageRoot.raid.includes(s.uuid),
          hasDataDir: sn.dataDir.raid.includes(s.uuid),
          // 중첩 RAID (RAID 10): 이 세트를 품은 상위 세트 / 이 세트의 하위 미러
          parentUuid: parentSet(s, sn)?.uuid ?? null,
          childUuids: childSets(s, sn).map((c) => c.uuid),
        }
      }),
    )
    const zfs = await listZfs()
    const managed = zfs.available ? await managedPools() : []
    return {
      appleRaid,
      zfs: {
        available: zfs.available,
        bin: zfs.bin,
        pools: zfs.pools.map((p) => ({ ...p, managed: managed.includes(p.name) })),
        error: zfs.error ?? null,
        snapshots: { keep: settings().storage.zfsSnapshotKeep, last: lastSnapshotRun() },
      },
      note: RAID_NOTE,
      ops: raidOpLogs().slice(0, 10),
      activeOp: activeRaidOp(),
      diskWritesDisabled: diskWritesDisabled(),
      errors: sn.errors,
    }
  })

  app.get('/admin/storage/raid/ops', async () => ({ ops: raidOpLogs(), activeOp: activeRaidOp() }))

  app.post('/admin/storage/raid', async (req) => {
    const b = confirmSchema
      .extend({
        name: z.string().trim().min(1).max(48),
        type: z.enum(['mirror', 'stripe', 'concat']),
        fs: z.enum(['APFS', 'JHFS+', 'ExFAT']).default('APFS'),
        disks: z.array(z.string().trim()).min(2).max(12),
      })
      .parse(req.body ?? {})
    const prep = await prepareRaidOp({ op: 'create', type: b.type, name: b.name, fs: b.fs, disks: b.disks })
    return finish(req, prep, b)
  })

  // ───────── RAID 추천 구성 ─────────
  /** 디스크별 연결(케이스/케이블) 추정 */
  app.get('/admin/storage/connections', async (req) => {
    const map = await diskConnections((req.query as any)?.fresh === '1')
    return { connections: Object.fromEntries(map) }
  })

  /** 고른 디스크로 만들 수 있는 구성과 우선순위(안정성/속도/용량)별 순서 */
  app.post('/admin/storage/raid/plans', async (req) => {
    const b = z
      .object({
        disks: z.array(z.string().trim()).min(1).max(16),
        // 관리자가 고친 연결 묶음: 디스크 → 묶음 이름 (예: '케이스 A')
        groups: z.record(z.string(), z.string().trim().min(1).max(60)).optional(),
      })
      .parse(req.body ?? {})
    const sn = await snap()
    const [all, conns] = await Promise.all([listPhysicalDisks(sn), diskConnections()])
    const picked: PlanDisk[] = []
    for (const id of new Set(b.disks)) {
      const d = all.find((x) => x.id === id)
      if (!d) throw new HttpError(400, `${id}: 연결된 디스크가 아닙니다`, 'bad_request')
      if (!d.eligibleForRaid) throw new HttpError(400, `${id} (${d.model}): ${d.ineligibleReason}`, 'bad_request')
      const c = conns.get(id) ?? { key: `other:${d.bus}`, label: d.bus || '알 수 없는 연결', kind: 'other' as const }
      const override = b.groups?.[id]
      picked.push({ id, model: d.model, size: d.size, ssd: d.solidState, bus: d.bus, group: override ? `user:${override}` : c.key, groupLabel: override ?? c.label, groupKind: c.kind })
    }
    return buildPlans(picked, { zfs: !!(await findZpool()) })
  })

  /** 디스크 개수(1~8)별 권장 구성 표 (같은 크기 디스크 가정) */
  app.get('/admin/storage/raid/guide', async () => ({ zfs: !!(await findZpool()), rows: raidGuide(!!(await findZpool())) }))

  /** 디스크 1개 그대로 포맷 */
  app.post('/admin/storage/raid/single', async (req) => {
    const b = confirmSchema
      .extend({ name: z.string().trim().min(1).max(48), fs: z.enum(['APFS', 'JHFS+', 'ExFAT']).default('APFS'), disk: z.string().trim().min(1) })
      .parse(req.body ?? {})
    const prep = await prepareRaidOp({ op: 'single', name: b.name, fs: b.fs, disk: b.disk })
    return finish(req, prep, b)
  })

  /** OpenZFS RAID-Z(이레이저 코딩) 풀 */
  app.post('/admin/storage/raid/zpool', async (req) => {
    const b = confirmSchema
      .extend({ name: z.string().trim().min(1).max(48), parity: z.coerce.number().int().min(1).max(3), disks: z.array(z.string().trim()).min(3).max(16) })
      .parse(req.body ?? {})
    const prep = await prepareRaidOp({ op: 'zpool', name: b.name, parity: b.parity as 1 | 2 | 3, disks: b.disks })
    return finish(req, prep, b)
  })

  /** 지금 스냅샷 (NASlack 이 만든 ZFS 풀) */
  app.post('/admin/storage/zfs/snapshot', async (req) => {
    const r = await snapshotNow()
    audit(req.user.id, 'storage.zfs.snapshot', r.made.join(','), { ok: r.ok, error: r.error })
    if (!r.ok) throw new HttpError(500, `스냅샷 실패: ${r.error}`)
    return r
  })

  app.post('/admin/storage/raid/build', async (req) => {
    const b = confirmSchema
      .extend({
        name: z.string().trim().min(1).max(48),
        fs: z.enum(['APFS', 'JHFS+', 'ExFAT']).default('APFS'),
        level: z.enum(['mirror', 'stripe', 'concat']),
        legs: z.array(z.array(z.string().trim()).min(1).max(4)).min(1).max(16),
      })
      .parse(req.body ?? {})
    const prep = await prepareRaidOp({ op: 'build', name: b.name, fs: b.fs, level: b.level, legs: b.legs })
    return finish(req, prep, b)
  })

  app.delete('/admin/storage/raid/:uuid', async (req) => {
    const b = confirmSchema.parse(input(req))
    const prep = await prepareRaidOp({ op: 'delete', uuid: (req.params as any).uuid })
    return finish(req, prep, b)
  })

  app.post('/admin/storage/raid/:uuid/members', async (req) => {
    const b = confirmSchema.extend({ disk: z.string().trim().min(1), role: z.enum(['member', 'spare']).default('member') }).parse(req.body ?? {})
    const prep = await prepareRaidOp({ op: 'add', uuid: (req.params as any).uuid, disk: b.disk, role: b.role })
    return finish(req, prep, b)
  })

  app.post('/admin/storage/raid/:uuid/repair', async (req) => {
    const b = confirmSchema.extend({ disk: z.string().trim().min(1) }).parse(req.body ?? {})
    const prep = await prepareRaidOp({ op: 'repair', uuid: (req.params as any).uuid, disk: b.disk })
    return finish(req, prep, b)
  })

  app.delete('/admin/storage/raid/:uuid/members/:disk', async (req) => {
    const b = confirmSchema.parse(input(req))
    const { uuid, disk } = req.params as { uuid: string; disk: string }
    const prep = await prepareRaidOp({ op: 'remove', uuid, disk })
    return finish(req, prep, b)
  })

  // ───────── 저장 위치 ─────────
  app.put('/admin/storage/root', async (req) => {
    const b = z
      .object({
        path: z.string().trim().min(1).max(1024),
        migrate: boolish.default(false),
        dryRun: boolish.optional().default(false),
        allowBootVolume: boolish.optional().default(false),
        allowEmptyTarget: boolish.optional().default(false),
      })
      .parse(req.body ?? {})
    return applyRootChange(b, req.user.id)
  })

  app.get('/admin/storage/migration', async () => ({ migration: migrationStatus() }))

  // ───────── 상태 감시 ─────────
  app.get('/admin/storage/health', async () => ({ health: latestHealth() }))
  app.post('/admin/storage/health/check', async () => ({ health: await runHealthCheck('manual') }))
}

export function initStorageMonitor() {
  registerRaidJob()
  registerMigrateJob()
  startHealthMonitor()
  startZfsCare()
}
