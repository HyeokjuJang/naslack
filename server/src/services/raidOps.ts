import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { config } from '../config'
import { getSetting, q, setSetting } from '../db'
import { enqueue, NoRetryError, registerJob } from '../lib/jobs'
import { broadcast } from '../lib/realtime'
import { badRequest, forbidden, HttpError, now } from '../lib/util'
import { run } from './ffmpeg'
import { DISK_ID_RE, DISKUTIL_BIN, shellQuote, wholeDiskOf } from './diskUtil'
import { DiskSnapshot, diskFingerprint, eraseRefusal, invalidateSnapshot, PhysicalDisk, physicalDisk, snapshot } from './diskInfo'
import { buildRaidArgv, buildSteps, displayArg, findZpool, legName, listAppleRaid, listZfs, RAID_OP_LABEL, RaidMember, RaidOpSpec, RaidSet, SET_REF, zpoolCreateArgs, zpoolNameError } from './raid'
import { capacityOf } from './raidPlan'
import { runHealthCheck } from './diskHealth'

/**
 * RAID 변경 작업 (diskutil appleRAID create/delete/add/repairMirror/remove).
 *  - prepareRaidOp(): 안전 검사 + 실행될 argv 계산 (dry run 은 여기서 끝)
 *  - submitRaidOp(): 확인 문자열 검사 후 'storage.raidop' 작업으로 실행
 *  - 작업 실행 직전 디스크 상태를 다시 검사하고, 디스크 지문이 바뀌었거나 재시작으로 재실행되는 경우 실행하지 않는다.
 */

export const UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/
/** RAID 세트 이름: 문자/숫자/공백/._- , '-' 로 시작 불가 */
export const RAID_NAME_RE = /^[\p{L}\p{N}_.][\p{L}\p{N} _.-]{0,47}$/u

/** 환경변수로 실제 디스크 변경 명령 실행을 막을 수 있다 (개발/테스트용) */
export const diskWritesDisabled = () => process.env.NASLACK_DISK_READONLY === '1'

const PROCESS_START = Date.now()

export interface OpTarget {
  id: string
  model: string
  size: number
  bus: string
  fingerprint: string
  volumes: string[]
}

export interface PreparedOp {
  spec: RaidOpSpec
  label: string
  argv: string[] // 실행 파일 포함 (첫 단계)
  /** 실행할 명령 전체 (단계별, 실행 파일 포함). '@set:이름' 은 실행 시점에 RAID 장치로 바뀐다 */
  steps: string[][]
  command: string
  confirmWith: string
  confirmHint: string
  targets: OpTarget[]
  warnings: string[]
  estimate: { capacity: number } | null
  set: { uuid: string; name: string; type: string; status: string } | null
  /**
   * ZFS 풀처럼 관리자 권한(sudo)이 필요한 작업: 서버가 스크립트를 써 두고, 관리자가 터미널에서 돌린다.
   * needsSudo 가 false 면(서버가 root 로 도는 경우) 작업 큐에서 바로 실행한다.
   */
  script: { path: string; content: string; needsSudo: boolean } | null
}

const conflict = (m: string) => new HttpError(409, m, 'conflict')

function target(d: PhysicalDisk): OpTarget {
  return {
    id: d.id,
    model: d.model,
    size: d.size,
    bus: d.bus,
    fingerprint: diskFingerprint(d),
    volumes: d.partitions.flatMap((p) => p.volumes.map((v) => v.name || v.id)),
  }
}

async function eraseTarget(id: string, snap: DiskSnapshot): Promise<PhysicalDisk> {
  if (!DISK_ID_RE.test(id)) throw badRequest(`잘못된 디스크 식별자입니다: ${id}`)
  if (wholeDiskOf(id) !== id) throw badRequest(`${id}: 파티션이 아닌 디스크 전체(예: ${wholeDiskOf(id)})를 선택하세요`)
  const d = await physicalDisk(id, snap)
  if (!d) throw badRequest(`${id}: 연결된 물리 디스크가 아닙니다`)
  const why = eraseRefusal(d, { allowRaidMember: false })
  if (why) throw forbidden(`${id} (${d.model}): ${why}`)
  return d
}

function findSet(uuid: string, snap: DiskSnapshot): RaidSet {
  if (!UUID_RE.test(uuid)) throw badRequest('잘못된 RAID 세트 UUID 입니다')
  const s = snap.raid.find((x) => x.uuid.toLowerCase() === uuid.toLowerCase())
  if (!s) throw new HttpError(404, 'RAID 세트를 찾을 수 없습니다', 'not_found')
  return s
}

/** 세트가 저장소 루트 / DB / 시스템을 담고 있는지 */
function setProtected(s: RaidSet, snap: DiskSnapshot): string | null {
  if (snap.storageRoot.raid.includes(s.uuid)) return '현재 NAS 저장 위치가 이 RAID 세트에 있습니다'
  if (snap.dataDir.raid.includes(s.uuid)) return 'NASlack 데이터베이스(데이터 폴더)가 이 RAID 세트에 있습니다'
  if (snap.boot.raid.includes(s.uuid) || snap.system.raid.includes(s.uuid)) return 'macOS 시스템/시동 볼륨이 이 RAID 세트에 있습니다'
  return null
}

/** 중첩 RAID: 멤버 자리에 하위 세트 UUID 가 있는 세트들 (RAID 10 의 미러들) */
export function childSets(s: RaidSet, snap: Pick<DiskSnapshot, 'raid'>): RaidSet[] {
  return [...s.members, ...s.spares]
    .filter((m) => !m.device && m.uuid)
    .map((m) => snap.raid.find((r) => r.uuid.toLowerCase() === m.uuid!.toLowerCase()))
    .filter(Boolean) as RaidSet[]
}
export function parentSet(s: RaidSet, snap: Pick<DiskSnapshot, 'raid'>): RaidSet | null {
  return snap.raid.find((p) => p.uuid !== s.uuid && childSets(p, snap).some((c) => c.uuid === s.uuid)) ?? null
}
function descendants(s: RaidSet, snap: DiskSnapshot, seen = new Set<string>()): RaidSet[] {
  const out: RaidSet[] = []
  for (const c of childSets(s, snap)) {
    if (seen.has(c.uuid)) continue
    seen.add(c.uuid)
    out.push(c, ...descendants(c, snap, seen))
  }
  return out
}

async function setMemberDisks(s: RaidSet, snap: DiskSnapshot): Promise<PhysicalDisk[]> {
  const all = [s, ...descendants(s, snap)].flatMap((x) => [...x.members, ...x.spares])
  const ids = [...new Set(all.map((m) => m.device && wholeDiskOf(m.device)).filter(Boolean) as string[])]
  return (await Promise.all(ids.map((id) => physicalDisk(id, snap)))).filter(Boolean) as PhysicalDisk[]
}

/** 안전 검사 + argv 계산. 검사에 실패하면 HttpError 를 던진다. */
export async function prepareRaidOp(spec: RaidOpSpec, opts: { fresh?: boolean } = {}): Promise<PreparedOp> {
  const snap = await snapshot(opts.fresh)
  const warnings: string[] = []
  let targets: OpTarget[] = []
  let estimate: PreparedOp['estimate'] = null
  let confirmWith = ''
  let confirmHint = ''
  let set: RaidSet | null = null
  let steps: string[][] | null = null
  let script: PreparedOp['script'] = null

  switch (spec.op) {
    case 'single': {
      if (!RAID_NAME_RE.test(spec.name)) throw badRequest('볼륨 이름은 1~48자의 문자/숫자/공백/._- 만 쓸 수 있고 - 로 시작할 수 없습니다')
      const d = await eraseTarget(spec.disk, snap)
      targets = [target(d)]
      estimate = { capacity: d.size }
      warnings.push(`${d.id} (${d.model}) 의 모든 데이터가 지워집니다.`)
      if (targets[0].volumes.length) warnings.push(`삭제될 볼륨: ${targets[0].volumes.join(', ')}`)
      warnings.push('디스크 1개는 중복 저장이 없어 고장 나면 데이터를 잃습니다. 외장 디스크에 따로 백업하고, 나중에 디스크를 하나 더 붙여 미러로 바꾸세요.')
      if (spec.fs === 'ExFAT') warnings.push('ExFAT 은 저널링이 없어 정전 시 손상 위험이 있습니다. NAS 용으로는 APFS 또는 JHFS+ 를 권장합니다.')
      confirmWith = d.id
      confirmHint = `지워질 디스크 식별자 '${d.id}' 를 입력하세요`
      break
    }
    case 'zpool': {
      const nameErr = zpoolNameError(spec.name)
      if (nameErr) throw badRequest(nameErr)
      const p = spec.parity
      if (![1, 2, 3].includes(p)) throw badRequest('패리티는 1~3 개입니다')
      const ids = spec.disks
      if (ids.length < p + 2) throw badRequest(`RAID-Z${p} 는 디스크가 ${p + 2}개 이상 필요합니다`)
      if (ids.length > 16) throw badRequest('디스크는 16개까지 묶을 수 있습니다')
      if (new Set(ids).size !== ids.length) throw badRequest('같은 디스크를 두 번 선택했습니다')
      const zpool = await findZpool()
      if (!zpool) throw new HttpError(412, 'OpenZFS 가 설치되어 있지 않습니다. 관리 → 저장소 → RAID 의 OpenZFS 안내를 따라 먼저 설치하세요', 'zfs_missing')
      const zfs = await listZfs()
      if (zfs.pools.some((x) => x.name === spec.name)) throw conflict(`같은 이름의 ZFS 풀이 이미 있습니다: ${spec.name}`)
      if (fs.existsSync(`/Volumes/${spec.name}`)) throw conflict(`/Volumes/${spec.name} 이(가) 이미 있습니다. 다른 이름을 쓰세요`)
      const disks: PhysicalDisk[] = []
      for (const id of ids) disks.push(await eraseTarget(id, snap))
      targets = disks.map(target)
      const sizes = disks.map((d) => d.size)
      estimate = { capacity: Math.floor(Math.min(...sizes) * (ids.length - p) * 0.97) }
      warnings.push(`선택한 디스크 ${ids.join(', ')} 의 모든 데이터가 지워집니다.`)
      for (const t of targets) if (t.volumes.length) warnings.push(`${t.id} (${t.model}) 의 볼륨이 삭제됩니다: ${t.volumes.join(', ')}`)
      if (Math.max(...sizes) > Math.min(...sizes) * 1.05) warnings.push('디스크 용량이 서로 달라 가장 작은 디스크 기준으로 정해집니다.')
      if (p === 1 && Math.min(...sizes) >= 8e12 && !disks.some((d) => d.solidState))
        warnings.push('8TB 이상 HDD 의 RAID-Z1 은 복구 중에 디스크가 하나 더 고장 나면 데이터를 잃습니다. RAID-Z2 를 권장합니다.')
      warnings.push('ZFS 풀은 나중에 디스크를 하나씩 늘리기 어렵습니다. 처음부터 필요한 개수로 만드세요.')
      const needsSudo = process.getuid?.() !== 0
      const file = path.join(config.dataDir, 'zfs', `create-${spec.name}.sh`)
      script = { path: file, content: zpoolScript(spec, zpool, disks), needsSudo }
      steps = [['/bin/sh', file]]
      if (needsSudo) warnings.push('ZFS 풀은 관리자 권한이 있어야 만들 수 있습니다. 확인하면 스크립트를 저장하고, 터미널에 붙여 넣을 명령(sudo)을 알려 드립니다.')
      confirmWith = spec.name
      confirmHint = `풀 이름 '${spec.name}' 을(를) 입력하세요`
      break
    }
    case 'create': {
      if (!RAID_NAME_RE.test(spec.name)) throw badRequest('RAID 이름은 1~48자의 문자/숫자/공백/._- 만 쓸 수 있고 - 로 시작할 수 없습니다')
      if (snap.raid.some((s) => s.name === spec.name)) throw conflict(`같은 이름의 RAID 세트가 이미 있습니다: ${spec.name}`)
      const ids = spec.disks
      if (ids.length < 2) throw badRequest('디스크를 2개 이상 선택하세요')
      if (new Set(ids).size !== ids.length) throw badRequest('같은 디스크를 두 번 선택했습니다')
      const disks: PhysicalDisk[] = []
      for (const id of ids) disks.push(await eraseTarget(id, snap))
      targets = disks.map(target)
      const sizes = disks.map((d) => d.size)
      estimate = { capacity: spec.type === 'mirror' ? Math.min(...sizes) : sizes.reduce((a, b) => a + b, 0) }
      warnings.push(`선택한 디스크 ${ids.join(', ')} 의 모든 데이터가 지워집니다.`)
      for (const t of targets) if (t.volumes.length) warnings.push(`${t.id} (${t.model}) 의 볼륨이 삭제됩니다: ${t.volumes.join(', ')}`)
      if (spec.type === 'mirror' && Math.max(...sizes) > Math.min(...sizes) * 1.05)
        warnings.push('디스크 용량이 서로 달라 미러 용량은 가장 작은 디스크 기준으로 정해집니다.')
      if (spec.type === 'stripe') warnings.push('스트라이프(RAID 0)는 디스크 하나만 고장 나도 전체 데이터가 사라집니다. 반드시 별도 백업을 하세요.')
      if (spec.type === 'concat') warnings.push('연결(JBOD)은 중복 저장이 없어 디스크 하나가 고장 나면 데이터 일부 또는 전체를 잃을 수 있습니다.')
      if (spec.fs === 'ExFAT') warnings.push('ExFAT 은 저널링이 없어 정전 시 손상 위험이 있습니다. NAS 용으로는 APFS 또는 JHFS+ 를 권장합니다.')
      if (new Set(disks.map((d) => d.bus)).size > 1) warnings.push('서로 다른 연결 방식(USB/Thunderbolt 등)의 디스크를 섞으면 가장 느린 디스크 속도에 맞춰집니다.')
      confirmWith = spec.name
      confirmHint = `RAID 이름 '${spec.name}' 을(를) 입력하세요`
      break
    }
    case 'build': {
      if (!RAID_NAME_RE.test(spec.name)) throw badRequest('RAID 이름은 1~48자의 문자/숫자/공백/._- 만 쓸 수 있고 - 로 시작할 수 없습니다')
      const nested = spec.legs.some((l) => l.length > 1)
      if (!spec.legs.length || spec.legs.some((l) => !l.length)) throw badRequest('디스크 구성이 비어 있습니다')
      if (nested) {
        if (spec.name.length > 44) throw badRequest('RAID 이름은 44자 이하로 하세요 (하위 미러 이름 뒤에 -m1 등이 붙습니다)')
        if (spec.level === 'mirror') throw badRequest('미러 묶음을 다시 미러로 묶을 수 없습니다')
        if (spec.legs.length < 2) throw badRequest('미러 묶음이 2개 이상이어야 합니다')
        if (spec.legs.some((l) => l.length !== spec.legs[0].length || l.length < 2 || l.length > 4)) throw badRequest('미러 묶음은 모두 같은 개수(2~4개)의 디스크여야 합니다')
      } else if (spec.legs.length < 2) throw badRequest('디스크를 2개 이상 선택하세요')
      const ids = spec.legs.flat()
      if (ids.length > 16) throw badRequest('디스크는 16개까지 묶을 수 있습니다')
      if (new Set(ids).size !== ids.length) throw badRequest('같은 디스크를 두 번 선택했습니다')
      const names = [spec.name, ...(nested ? spec.legs.map((_, i) => legName(spec.name, i)) : [])]
      for (const nm of names) if (snap.raid.some((s) => s.name === nm)) throw conflict(`같은 이름의 RAID 세트가 이미 있습니다: ${nm}`)
      const disks: PhysicalDisk[] = []
      for (const id of ids) disks.push(await eraseTarget(id, snap))
      targets = disks.map(target)
      const sizeOf = (id: string) => disks.find((d) => d.id === id)!.size
      estimate = { capacity: capacityOf(spec.level, spec.legs, sizeOf) }
      warnings.push(`선택한 디스크 ${ids.join(', ')} 의 모든 데이터가 지워집니다.`)
      for (const t of targets) if (t.volumes.length) warnings.push(`${t.id} (${t.model}) 의 볼륨이 삭제됩니다: ${t.volumes.join(', ')}`)
      if (nested) {
        warnings.push(
          `먼저 미러 ${spec.legs.length}개(${names.slice(1).join(', ')})를 만들고, 그 미러들을 ${spec.level === 'stripe' ? '스트라이프' : '연결'}로 묶어 '${spec.name}' 을(를) 만듭니다. 모든 단계가 끝날 때까지 디스크를 분리하지 마세요.`,
        )
        for (const leg of spec.legs) {
          const sz = leg.map(sizeOf)
          if (Math.max(...sz) > Math.min(...sz) * 1.05) warnings.push(`미러 ${leg.join('+')} 는 디스크 크기가 달라 작은 디스크 크기에 맞춰집니다.`)
        }
      } else {
        const sizes = disks.map((d) => d.size)
        if (spec.level === 'mirror' && Math.max(...sizes) > Math.min(...sizes) * 1.05)
          warnings.push('디스크 용량이 서로 달라 미러 용량은 가장 작은 디스크 기준으로 정해집니다.')
        if (spec.level === 'stripe') warnings.push('스트라이프(RAID 0)는 디스크 하나만 고장 나도 전체 데이터가 사라집니다. 반드시 별도 백업을 하세요.')
        if (spec.level === 'concat') warnings.push('연결(JBOD)은 중복 저장이 없어 디스크 하나가 고장 나면 데이터 일부 또는 전체를 잃을 수 있습니다.')
      }
      if (spec.fs === 'ExFAT') warnings.push('ExFAT 은 저널링이 없어 정전 시 손상 위험이 있습니다. NAS 용으로는 APFS 또는 JHFS+ 를 권장합니다.')
      if (new Set(disks.map((d) => d.bus)).size > 1) warnings.push('서로 다른 연결 방식(USB/Thunderbolt 등)의 디스크를 섞으면 가장 느린 디스크 속도에 맞춰집니다.')
      steps = buildSteps(spec).map((a) => [DISKUTIL_BIN, ...a])
      confirmWith = spec.name
      confirmHint = `RAID 이름 '${spec.name}' 을(를) 입력하세요`
      break
    }
    case 'delete': {
      set = findSet(spec.uuid, snap)
      const parent = parentSet(set, snap)
      if (parent) throw forbidden(`이 세트는 RAID '${parent.name}' 의 구성원입니다. 상위 RAID '${parent.name}' 을(를) 삭제하면 함께 지워집니다`)
      const prot = setProtected(set, snap)
      if (prot) throw forbidden(`삭제할 수 없습니다: ${prot}`)
      const disks = await setMemberDisks(set, snap)
      for (const d of disks) {
        if (d.internal || d.isBoot || (d.virtual && !d.testImage)) throw forbidden(`${d.id} (${d.model}): 내장/시동/가상 디스크가 포함된 RAID 는 이 화면에서 삭제할 수 없습니다`)
        if (d.hasDataDir || d.hasStorageRoot) throw forbidden(`${d.id}: 저장 위치 또는 데이터베이스가 있는 디스크가 포함되어 있습니다`)
      }
      targets = disks.map(target)
      warnings.push(
        set.type === 'Stripe'
          ? '스트라이프 세트를 삭제하면 세트의 모든 데이터가 사라집니다.'
          : 'RAID 세트를 삭제합니다. diskutil 은 가능하면 구성 디스크를 일반 볼륨으로 되돌리지만 데이터가 사라질 수 있으니 먼저 백업하세요.',
      )
      const kids = descendants(set, snap)
      if (kids.length) {
        warnings.push(`하위 미러 ${kids.map((k) => k.name).join(', ')} 도 함께 삭제합니다.`)
        steps = [set, ...kids].map((x) => [DISKUTIL_BIN, 'appleRAID', 'delete', x.uuid])
      }
      confirmWith = set.name
      confirmHint = `RAID 이름 '${set.name}' 을(를) 입력하세요`
      break
    }
    case 'add': {
      set = findSet(spec.uuid, snap)
      if (spec.role === 'spare' && set.type !== 'Mirror') throw badRequest('스페어는 미러링(RAID 1) 세트에만 추가할 수 있습니다')
      if (spec.role === 'member' && set.type === 'Stripe') throw badRequest('스트라이프(RAID 0) 세트에는 멤버를 추가할 수 없습니다')
      const d = await eraseTarget(spec.disk, snap)
      targets = [target(d)]
      warnings.push(`${d.id} (${d.model}) 의 모든 데이터가 지워집니다.`)
      if (targets[0].volumes.length) warnings.push(`삭제될 볼륨: ${targets[0].volumes.join(', ')}`)
      if (set.type === 'Mirror' && spec.role === 'member') warnings.push('새 멤버로 데이터를 복제(재구축)하는 동안 RAID 속도가 느려집니다. 수 시간이 걸릴 수 있습니다.')
      if (set.type === 'Concat') warnings.push('연결(JBOD) 세트의 용량이 늘어납니다. 볼륨 크기를 늘리려면 별도로 크기 조정이 필요할 수 있습니다.')
      if (set.size && d.size < set.size / Math.max(1, set.members.length) && set.type === 'Mirror') warnings.push('추가할 디스크가 기존 멤버보다 작으면 실패할 수 있습니다.')
      confirmWith = d.id
      confirmHint = `지워질 디스크 식별자 '${d.id}' 를 입력하세요`
      break
    }
    case 'repair': {
      set = findSet(spec.uuid, snap)
      if (set.type !== 'Mirror') throw badRequest('미러 복구는 미러링(RAID 1) 세트에서만 할 수 있습니다')
      const d = await eraseTarget(spec.disk, snap)
      targets = [target(d)]
      if (/^online$/i.test(set.status)) warnings.push('이 세트는 현재 정상(Online) 상태입니다. 고장 난 멤버가 없다면 복구가 필요하지 않습니다.')
      warnings.push(`${d.id} (${d.model}) 의 모든 데이터가 지워지고 고장 난 멤버를 대신합니다.`)
      if (targets[0].volumes.length) warnings.push(`삭제될 볼륨: ${targets[0].volumes.join(', ')}`)
      warnings.push('재구축이 끝날 때까지 수 시간이 걸릴 수 있으며, 그동안 디스크를 분리하지 마세요.')
      confirmWith = d.id
      confirmHint = `지워질 디스크 식별자 '${d.id}' 를 입력하세요`
      break
    }
    case 'remove': {
      set = findSet(spec.uuid, snap)
      const all: RaidMember[] = [...set.members, ...set.spares]
      const key = spec.disk
      const m = all.find((x) => x.device === key || (x.uuid && x.uuid.toLowerCase() === key.toLowerCase()))
      if (!m) throw badRequest(`${key} 는 이 RAID 세트의 멤버/스페어가 아닙니다`)
      if (m.role === 'member') {
        if (set.type === 'Stripe') throw badRequest('스트라이프(RAID 0) 세트에서는 멤버를 제거할 수 없습니다')
        if (set.type === 'Concat') throw forbidden('연결(JBOD) 세트에서 멤버를 제거하면 데이터가 손상됩니다')
        const online = set.members.filter((x) => /^online$/i.test(x.status))
        if (/^online$/i.test(m.status) && online.length <= 1) throw forbidden('마지막 정상(Online) 멤버는 제거할 수 없습니다')
        const prot = setProtected(set, snap)
        if (prot && /^(online|rebuilding)$/i.test(m.status))
          throw forbidden(`${prot}. 정상 멤버는 제거할 수 없고, 고장(Failed/Offline) 멤버나 스페어만 제거할 수 있습니다`)
      }
      if (m.device) {
        const d = await physicalDisk(wholeDiskOf(m.device), snap)
        if (d && (d.internal || d.isBoot || (d.virtual && !d.testImage))) throw forbidden(`${d.id}: 내장/시동/가상 디스크는 이 화면에서 다룰 수 없습니다`)
        if (d) targets = [target(d)]
      }
      warnings.push(
        m.role === 'spare' ? '스페어를 세트에서 뺍니다.' : '멤버를 세트에서 빼면 미러의 중복 저장 수가 줄어듭니다. 남은 멤버가 하나면 디스크 고장 시 데이터를 잃습니다.',
      )
      const id = m.device ?? m.uuid ?? key
      spec.disk = id
      confirmWith = id
      confirmHint = `제거할 멤버 '${id}' 를 입력하세요`
      break
    }
  }
  if (set && spec.op !== 'create' && spec.op !== 'build' && spec.op !== 'single' && spec.op !== 'zpool') spec.name = set.name
  const allSteps = steps ?? [[DISKUTIL_BIN, ...buildRaidArgv(spec)]]
  return {
    spec,
    label: RAID_OP_LABEL[spec.op],
    argv: allSteps[0],
    steps: allSteps,
    command: script ? script.content : allSteps.map((a) => shellQuote(a.map(displayArg))).join('\n'),
    confirmWith,
    confirmHint,
    targets,
    warnings,
    estimate,
    set: set ? { uuid: set.uuid, name: set.name, type: set.type, status: set.status } : null,
    script,
  }
}

/** 스크립트를 디스크에 쓴다 (관리자가 sudo 로 돌리거나, 서버가 root 면 작업이 돌린다) */
export function writeScript(prep: PreparedOp) {
  if (!prep.script) return
  fs.mkdirSync(path.dirname(prep.script.path), { recursive: true })
  fs.writeFileSync(prep.script.path, prep.script.content, { mode: 0o755 })
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * RAID-Z 풀 만들기 스크립트. 관리자가 터미널에서 sudo 로 돌린다.
 *  1) 디스크 번호가 그 사이 바뀌지 않았는지 용량으로 확인
 *  2) 디스크의 볼륨을 내리고 풀을 만든다
 *  3) NASlack(사용자 계정)이 쓰고 스냅샷을 만들 수 있게 권한을 준다
 *  4) 매주 일요일 새벽 4시 전체 검사(scrub)를 등록한다
 */
export function zpoolScript(spec: { name: string; parity: 1 | 2 | 3; disks: string[] }, zpool: string, disks: Pick<PhysicalDisk, 'id' | 'size' | 'model'>[]): string {
  const zfsBin = zpool.includes('/') ? path.join(path.dirname(zpool), 'zfs') : 'zfs'
  const owner = os.userInfo().username
  const label = `com.naslack.zfs-scrub.${spec.name}`
  const stamp = new Date().toLocaleString('ko-KR', { hour12: false })
  const lines = [
    '#!/bin/sh',
    `# NASlack: ZFS 풀 '${spec.name}' 만들기 — RAID-Z${spec.parity}(이레이저 코딩), 디스크 ${disks.length}개, 아무 디스크 ${spec.parity}개 고장까지 버팀`,
    `# 만든 때: ${stamp}`,
    '# 선택한 디스크의 모든 데이터가 지워집니다.',
    'set -eu',
    `ZPOOL=${sq(zpool)}`,
    `ZFS=${sq(zfsBin)}`,
    `POOL=${sq(spec.name)}`,
    `OWNER=${sq(owner)}`,
    '',
    'if [ "$(id -u)" != 0 ]; then echo "관리자 권한이 필요합니다: sudo sh $0"; exit 1; fi',
    'if "$ZPOOL" list -H -o name "$POOL" >/dev/null 2>&1; then echo "같은 이름의 풀이 이미 있습니다: $POOL"; exit 1; fi',
    '',
    '# 1) 요청 때와 같은 디스크인지 확인 (디스크 번호는 다시 꽂거나 재시동하면 바뀔 수 있다)',
    'check() {',
    '  size=$(diskutil info "$1" 2>/dev/null | sed -n \'s/.*Disk Size:.*(\\([0-9]*\\) Bytes).*/\\1/p\' | head -1)',
    '  if [ "$size" != "$2" ]; then echo "$1 이(가) 요청 때와 다릅니다 (요청 용량 $2, 지금 ${size:-없음}). 아무것도 바꾸지 않고 멈춥니다."; exit 1; fi',
    '}',
    ...disks.map((d) => `check ${d.id} ${d.size}   # ${d.model.replace(/[\n\r]/g, ' ')}`),
    '',
    '# 2) 디스크의 볼륨을 내리고 풀을 만든다',
    `for d in ${spec.disks.join(' ')}; do diskutil unmountDisk force "$d" >/dev/null 2>&1 || true; done`,
    `"$ZPOOL" ${zpoolCreateArgs(spec).map((a) => (a === spec.name ? '"$POOL"' : /^[A-Za-z0-9_.=:/-]+$/.test(a) ? a : sq(a))).join(' ')}`,
    '',
    '# 3) NASlack(사용자 계정)이 파일을 쓰고 매일 스냅샷을 만들 수 있게',
    'chown "$OWNER" "/Volumes/$POOL"',
    '"$ZFS" allow -u "$OWNER" snapshot,destroy,mount,hold,release "$POOL"',
    '',
    '# 4) 매주 일요일 새벽 4시 전체 검사(scrub): 조용히 깨진 블록을 찾아 패리티로 고친다',
    `PLIST=/Library/LaunchDaemons/${label}.plist`,
    'cat > "$PLIST" <<PLIST_END',
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `  <key>Label</key><string>${label}</string>`,
    '  <key>ProgramArguments</key><array><string>$ZPOOL</string><string>scrub</string><string>$POOL</string></array>',
    '  <key>StartCalendarInterval</key><dict><key>Weekday</key><integer>0</integer><key>Hour</key><integer>4</integer><key>Minute</key><integer>0</integer></dict>',
    '</dict></plist>',
    'PLIST_END',
    'chmod 644 "$PLIST"',
    'launchctl bootout system "$PLIST" 2>/dev/null || true',
    'launchctl bootstrap system "$PLIST"',
    '',
    '"$ZPOOL" status "$POOL"',
    'echo',
    'echo "완료: /Volumes/$POOL — NASlack 관리 화면을 새로 고치면 풀이 보입니다."',
    '',
  ]
  return lines.join('\n')
}

// ───────── 작업 기록 ─────────

export interface RaidOpLog {
  jobId: number
  op: RaidOpSpec['op']
  label: string
  command: string
  argv: string[]
  status: 'queued' | 'running' | 'done' | 'error'
  output: string
  code: number | null
  error: string | null
  userId: string
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
}

const LOG_KEY = 'storage.raidops'
export const raidOpLogs = () => getSetting<RaidOpLog[]>(LOG_KEY, [])
function saveLog(entry: RaidOpLog) {
  const list = raidOpLogs().filter((x) => x.jobId !== entry.jobId)
  list.unshift({ ...entry, output: entry.output.slice(-20_000) })
  setSetting(LOG_KEY, list.slice(0, 20))
  broadcast('storage.raidop', { ...entry, output: entry.output.slice(-8000) })
}

export function activeRaidOp(): number | null {
  return q.get<{ id: number }>("SELECT id FROM jobs WHERE type='storage.raidop' AND status IN ('queued','running') ORDER BY id LIMIT 1")?.id ?? null
}

interface RaidJobPayload {
  spec: RaidOpSpec
  argv: string[]
  steps?: string[][]
  fingerprints: Record<string, string>
  userId: string
  requestedAt: number
}

/** 확인 후 작업 큐에 넣는다 (호출자가 confirm 을 검사한 뒤) */
export function submitRaidOp(prep: PreparedOp, userId: string): number {
  if (diskWritesDisabled()) throw forbidden('이 서버는 디스크 변경 명령이 비활성화되어 있습니다 (NASLACK_DISK_READONLY=1)')
  const busy = activeRaidOp()
  if (busy) throw conflict(`다른 RAID 작업(#${busy})이 진행 중입니다. 끝난 뒤 다시 시도하세요`)
  const payload: RaidJobPayload = {
    spec: prep.spec,
    argv: prep.argv,
    steps: prep.steps,
    fingerprints: Object.fromEntries(prep.targets.map((t) => [t.id, t.fingerprint])),
    userId,
    requestedAt: now(),
  }
  const jobId = enqueue('storage.raidop', payload)
  saveLog({
    jobId,
    op: prep.spec.op,
    label: prep.label,
    command: prep.command,
    argv: prep.argv,
    status: 'queued',
    output: '',
    code: null,
    error: null,
    userId,
    createdAt: now(),
    startedAt: null,
    finishedAt: null,
  })
  return jobId
}

export function registerRaidJob() {
  registerJob(
    'storage.raidop',
    async (p: RaidJobPayload, ctx) => {
      const log = raidOpLogs().find((x) => x.jobId === ctx.id) ?? {
        jobId: ctx.id,
        op: p.spec.op,
        label: RAID_OP_LABEL[p.spec.op],
        command: p.argv.join(' '),
        argv: p.argv,
        status: 'queued' as const,
        output: '',
        code: null,
        error: null,
        userId: p.userId,
        createdAt: p.requestedAt,
        startedAt: null,
        finishedAt: null,
      }
      const fail = (msg: string): never => {
        saveLog({ ...log, status: 'error', error: msg, finishedAt: now() })
        throw new NoRetryError(msg)
      }
      // 1) 서버 재시작 등으로 다시 실행되는 경우 절대 재실행하지 않는다
      const row = q.get<{ attempts: number }>('SELECT attempts FROM jobs WHERE id=?', [ctx.id])
      if ((row?.attempts ?? 1) > 1) fail('중단된 RAID 작업은 자동으로 다시 실행하지 않습니다. 디스크 상태를 확인한 뒤 다시 요청하세요.')
      if (p.requestedAt < PROCESS_START) fail('서버 재시작 전에 요청된 RAID 작업은 실행하지 않습니다. 디스크 상태를 확인한 뒤 다시 요청하세요.')
      if (now() - p.requestedAt > 10 * 60_000) fail('요청 후 10분이 지나 실행하지 않았습니다. 다시 요청하세요.')
      if (diskWritesDisabled()) fail('디스크 변경 명령이 비활성화되어 있습니다 (NASLACK_DISK_READONLY=1)')
      if (process.env.NASLACK_DISK_TEST === '1') fail('테스트 모드(NASLACK_DISK_TEST=1)에서는 디스크 명령을 실행하지 않습니다')
      // 2) 실행 직전 다시 검사 (디스크 번호가 바뀌었을 수 있음)
      let prep: PreparedOp
      try {
        invalidateSnapshot()
        prep = await prepareRaidOp(JSON.parse(JSON.stringify(p.spec)), { fresh: true })
      } catch (e: any) {
        return fail(`실행 직전 안전 검사 실패: ${e?.message ?? e}`)
      }
      const planned = p.steps ?? [p.argv]
      if (JSON.stringify(prep.steps) !== JSON.stringify(planned)) fail('실행 직전 명령이 달라졌습니다 (디스크 구성이 바뀜). 다시 요청하세요.')
      for (const t of prep.targets) {
        if (p.fingerprints[t.id] && p.fingerprints[t.id] !== t.fingerprint) fail(`${t.id} 디스크가 요청 때와 다릅니다 (모델/용량 변경). 다시 요청하세요.`)
      }
      // 3) 실행 (여러 단계면 순서대로, 하나라도 실패하면 멈춘다)
      let output = ''
      let lastSent = 0
      const entry: RaidOpLog = { ...log, status: 'running', startedAt: now() }
      saveLog(entry)
      const push = (s: string) => {
        output += s
        if (now() - lastSent > 300) {
          lastSent = now()
          broadcast('storage.raidop', { ...entry, output: output.slice(-8000) })
        }
      }
      const made: string[] = []
      for (let i = 0; i < planned.length; i++) {
        let argv: string[]
        try {
          argv = await resolveSetRefs(planned[i])
        } catch (e: any) {
          return failAfter(entry, output, made, `${i + 1}단계 준비 실패: ${e?.message ?? e}`)
        }
        const cmd = shellQuote(argv)
        ctx.log(`실행 (${i + 1}/${planned.length}): ${cmd}`)
        push(`${planned.length > 1 ? `[${i + 1}/${planned.length}] ` : ''}$ ${cmd}\n`)
        const r = await run(argv[0], argv.slice(1), { onStdout: push }).catch((e) => ({ code: -1, stdout: Buffer.from(''), stderr: String(e?.message ?? e) }))
        if (!output.endsWith('\n')) output += '\n'
        if (r.stderr) output += `${r.stderr}\n`
        invalidateSnapshot()
        if (r.code !== 0) return failAfter(entry, output, made, `diskutil 종료 코드 ${r.code}${planned.length > 1 ? ` (${i + 1}/${planned.length}단계)` : ''}`)
        if (argv[1] === 'appleRAID' && argv[2] === 'create') made.push(argv[4])
      }
      const done: RaidOpLog = { ...entry, output, code: 0, status: 'done', error: null, finishedAt: now() }
      saveLog(done)
      void runHealthCheck('raidop').catch(() => {})
    },
    { concurrency: 1, maxAttempts: 1 },
  )
}

/** 실패 기록. 여러 단계 중간에 실패하면 이미 만들어진 세트를 알려준다 */
function failAfter(entry: RaidOpLog, output: string, made: string[], msg: string): never {
  const error = made.length ? `${msg}. 이미 만들어진 세트: ${made.join(', ')} — RAID 화면에서 삭제한 뒤 다시 시도하세요` : msg
  saveLog({ ...entry, output, code: null, status: 'error', error, finishedAt: now() })
  void runHealthCheck('raidop').catch(() => {})
  throw new NoRetryError(error)
}

/** '@set:이름' → 그 RAID 세트의 장치 (방금 만든 세트가 나타날 때까지 잠깐 기다린다) */
async function resolveSetRefs(argv: string[]): Promise<string[]> {
  if (!argv.some((a) => a.startsWith(SET_REF))) return argv
  for (let attempt = 0; attempt < 10; attempt++) {
    const sets = await listAppleRaid()
    const out: string[] = []
    let missing: string | null = null
    for (const a of argv) {
      if (!a.startsWith(SET_REF)) {
        out.push(a)
        continue
      }
      const name = a.slice(SET_REF.length)
      const s = sets.find((x) => x.name === name)
      if (!s?.deviceNode || !DISK_ID_RE.test(s.deviceNode)) {
        missing = name
        break
      }
      out.push(s.deviceNode)
    }
    if (!missing) return out
    if (attempt === 9) throw new Error(`RAID 세트 '${missing}' 의 장치를 찾지 못했습니다`)
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error('unreachable')
}
