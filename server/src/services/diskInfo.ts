import fs from 'node:fs'
import path from 'node:path'
import { config } from '../config'
import { settings } from './settings'
import { dfPath, diskutilPlist, MountEntry, mountTable, plistToJson, statfsSafe, stripDev, wholeDiskOf } from './diskUtil'
import { run } from './ffmpeg'
import { listAppleRaid, RaidSet } from './raid'

/**
 * 물리 디스크 / 볼륨 / RAID 구성 스냅샷 (읽기 전용).
 * 경로 → 볼륨 → (APFS 컨테이너 / RAID 세트) → 물리 디스크 를 따라가며
 * 부팅 디스크, 저장소 루트, DB 위치가 어느 물리 디스크에 있는지 판단한다.
 */

export interface DiskSnapshot {
  takenAt: number
  entries: Map<string, any> // diskutil list 의 AllDisksAndPartitions (whole disk 단위)
  physical: string[] // 물리 디스크 (diskutil list physical)
  info: Map<string, any> // 물리 디스크별 diskutil info
  mounts: MountEntry[]
  raid: RaidSet[]
  boot: Resolved // "/" + /System/Volumes/Data
  system: Resolved
  storageRoot: Resolved & { path: string; mountPoint: string | null; device: string | null }
  dataDir: Resolved & { path: string }
  /** 개발/테스트용으로 실제 디스크처럼 다루는 디스크 이미지 (NASLACK_TEST_IMAGE_DIR) */
  testImages: string[]
  errors: string[]
}

export interface Resolved {
  disks: string[] // 물리 디스크 식별자
  raid: string[] // 거쳐 간 RAID 세트 UUID
}

let cache: { at: number; p: Promise<DiskSnapshot> } | null = null

export function invalidateSnapshot() {
  cache = null
}

/** 테스트 전용 (NASLACK_DISK_TEST=1): 가짜 디스크 구성을 주입해 안전 검사/명령 생성을 시험한다 */
let testSnap: DiskSnapshot | null = null
export function injectSnapshotForTest(s: DiskSnapshot | null) {
  if (process.env.NASLACK_DISK_TEST !== '1') throw new Error('injectSnapshotForTest 는 NASLACK_DISK_TEST=1 에서만 쓸 수 있습니다')
  testSnap = s
}

/** 5초 캐시 */
export function snapshot(fresh = false): Promise<DiskSnapshot> {
  if (testSnap) return Promise.resolve(testSnap)
  if (!fresh && cache && Date.now() - cache.at < 5000) return cache.p
  const p = takeSnapshot()
  cache = { at: Date.now(), p }
  p.catch(() => {
    if (cache?.p === p) cache = null
  })
  return p
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let i = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++
        out[idx] = await fn(items[idx])
      }
    }),
  )
  return out
}

async function takeSnapshot(): Promise<DiskSnapshot> {
  const errors: string[] = []
  const [all, phys, mounts, raid] = await Promise.all([
    diskutilPlist(['list', '-plist']),
    diskutilPlist(['list', '-plist', 'physical']).catch((e) => {
      errors.push(String(e.message ?? e))
      return null
    }),
    mountTable().catch(() => [] as MountEntry[]),
    listAppleRaid().catch((e) => {
      errors.push(String(e.message ?? e))
      return [] as RaidSet[]
    }),
  ])
  const entries = new Map<string, any>()
  for (const e of (all?.AllDisksAndPartitions ?? []) as any[]) entries.set(e.DeviceIdentifier, e)
  const raidNodes = new Set(raid.map((r) => r.deviceNode).filter(Boolean) as string[])
  let physical: string[] = (phys?.WholeDisks ?? []) as string[]
  const info = new Map<string, any>()
  // physical 목록을 못 얻으면 info 로 판별
  const candidates = physical.length ? physical : ((all?.WholeDisks ?? []) as string[])
  const infos = await mapLimit(candidates, 6, (id) => diskutilPlist(['info', '-plist', id]).catch(() => null))
  candidates.forEach((id, i) => infos[i] && info.set(id, infos[i]))
  if (!physical.length) {
    physical = candidates.filter((id) => {
      const inf = info.get(id)
      return inf && inf.BusProtocol !== 'Disk Image' && inf.VirtualOrPhysical !== 'Virtual' && !inf.RAIDMaster && !entries.get(id)?.APFSPhysicalStores
    })
  }
  physical = physical.filter((id) => !raidNodes.has(id))
  const testImages = (await testImageDisks().catch(() => [] as string[])).filter((id) => !raidNodes.has(id))
  for (const id of testImages) {
    if (physical.includes(id)) continue
    const inf = await diskutilPlist(['info', '-plist', id]).catch(() => null)
    if (!inf) continue
    info.set(id, inf)
    physical.push(id)
  }

  const snap: DiskSnapshot = {
    takenAt: Date.now(),
    entries,
    physical,
    info,
    mounts,
    raid,
    boot: { disks: [], raid: [] },
    system: { disks: [], raid: [] },
    storageRoot: { path: settings().storage.root, mountPoint: null, device: null, disks: [], raid: [] },
    dataDir: { path: config.dataDir, disks: [], raid: [] },
    testImages,
    errors,
  }
  const devOfMount = (mp: string) => mounts.find((m) => m.mountPoint === mp)?.device
  const rootDev = stripDev(devOfMount('/'))
  const dataDev = stripDev(devOfMount('/System/Volumes/Data'))
  snap.boot = mergeResolved([rootDev, dataDev].filter(Boolean).map((d) => resolvePhysical(d!, snap)))
  snap.system = mergeResolved(
    mounts.filter((m) => m.mountPoint === '/' || m.mountPoint.startsWith('/System/Volumes/')).map((m) => resolvePhysical(stripDev(m.device) ?? '', snap)),
  )
  const sr = await dfPath(snap.storageRoot.path)
  if (sr) {
    snap.storageRoot.mountPoint = sr.mountPoint
    snap.storageRoot.device = sr.device.startsWith('/dev/') ? stripDev(sr.device) : null
    if (snap.storageRoot.device) Object.assign(snap.storageRoot, resolvePhysical(snap.storageRoot.device, snap))
  }
  const dd = await dfPath(config.dataDir)
  if (dd?.device.startsWith('/dev/')) Object.assign(snap.dataDir, resolvePhysical(stripDev(dd.device)!, snap))
  return snap
}

/** diskutil 을 쓸 수 없을 때 (macOS 가 아니거나 실패) 쓰는 빈 스냅샷 */
export function emptySnapshot(error: string): DiskSnapshot {
  return {
    takenAt: Date.now(),
    entries: new Map(),
    physical: [],
    info: new Map(),
    mounts: [],
    raid: [],
    boot: { disks: [], raid: [] },
    system: { disks: [], raid: [] },
    storageRoot: { path: settings().storage.root, mountPoint: null, device: null, disks: [], raid: [] },
    dataDir: { path: config.dataDir, disks: [], raid: [] },
    testImages: [],
    errors: [error],
  }
}

function mergeResolved(list: Resolved[]): Resolved {
  return { disks: [...new Set(list.flatMap((r) => r.disks))], raid: [...new Set(list.flatMap((r) => r.raid))] }
}

/** 장치(볼륨/파티션/컨테이너/RAID 세트) → 물리 디스크 */
export function resolvePhysical(dev: string, snap: Pick<DiskSnapshot, 'entries' | 'physical' | 'raid'>): Resolved {
  const disks = new Set<string>()
  const raid = new Set<string>()
  const seen = new Set<string>()
  // 중첩 RAID(예: 미러 여러 개를 묶은 스트라이프)는 멤버가 장치 대신 하위 세트 UUID 로 표시된다
  const visitSet = (set: RaidSet) => {
    if (raid.has(set.uuid)) return
    raid.add(set.uuid)
    for (const m of [...set.members, ...set.spares]) {
      const child = !m.device && m.uuid ? snap.raid.find((r) => r.uuid.toLowerCase() === m.uuid!.toLowerCase()) : undefined
      if (child) visitSet(child)
      else visit(m.device)
    }
  }
  const visit = (id: string | null | undefined) => {
    if (!id || seen.has(id)) return
    seen.add(id)
    const whole = wholeDiskOf(id)
    const set = snap.raid.find((r) => r.deviceNode === whole)
    if (set) return visitSet(set)
    if (snap.physical.includes(whole)) {
      disks.add(whole)
      return
    }
    const entry = snap.entries.get(whole)
    for (const st of (entry?.APFSPhysicalStores ?? []) as any[]) visit(st.DeviceIdentifier)
  }
  visit(dev)
  return { disks: [...disks], raid: [...raid] }
}

// ───────── 볼륨 ─────────

export interface VolumeInfo {
  id: string
  name: string
  mountPoint: string | null
  fsType: string | null
  size: number
  total: number | null
  used: number | null
  free: number | null
  apfs: boolean
  system: boolean
}

export interface PartitionInfo {
  id: string
  content: string
  size: number
  name: string | null
  raid: { uuid: string; name: string; role: 'member' | 'spare'; status: string } | null
  apfsContainer: string | null
  volumes: VolumeInfo[]
}

const isSystemMount = (mp: string | null) => !!mp && (mp === '/' || mp.startsWith('/System/Volumes/'))

async function volumeFrom(v: any, snap: DiskSnapshot, apfs: boolean): Promise<VolumeInfo> {
  const id = v.DeviceIdentifier as string
  const mnt = snap.mounts.find((m) => stripDev(m.device) === id)
  const mountPoint = mnt?.mountPoint ?? v.MountPoint ?? null
  const st = mountPoint ? await statfsSafe(mountPoint) : null
  const size = Number(v.Size ?? 0)
  const used = st ? st.used : v.CapacityInUse !== undefined ? Number(v.CapacityInUse) : null
  return {
    id,
    name: v.VolumeName ?? '',
    mountPoint,
    fsType: mnt?.fsType ?? (apfs ? 'apfs' : null),
    size,
    total: st?.total ?? (size || null),
    used: apfs && st ? Number(v.CapacityInUse ?? st.used) : used,
    free: st?.free ?? null,
    apfs,
    system: isSystemMount(mountPoint) || !!v.OSInternal,
  }
}

/** 장치(파티션 또는 RAID 세트 디스크) 위의 볼륨들 */
export async function volumesOn(dev: string, snap: DiskSnapshot): Promise<{ volumes: VolumeInfo[]; apfsContainer: string | null }> {
  // APFS 컨테이너의 물리 저장소인지
  for (const [cid, e] of snap.entries) {
    if (((e.APFSPhysicalStores ?? []) as any[]).some((s) => s.DeviceIdentifier === dev)) {
      const vols = await Promise.all(((e.APFSVolumes ?? []) as any[]).map((v) => volumeFrom(v, snap, true)))
      // 시동 볼륨이 있는 컨테이너의 마운트 안 된 볼륨(봉인된 시스템 볼륨, Recovery 등)도 시스템으로 표시
      if (vols.some((v) => v.mountPoint === '/')) for (const v of vols) if (!v.mountPoint) v.system = true
      return { volumes: vols, apfsContainer: cid }
    }
  }
  // 파티션 자체가 볼륨 (HFS+/ExFAT 등)
  const whole = snap.entries.get(wholeDiskOf(dev))
  const part =
    whole?.DeviceIdentifier === dev ? whole : ((whole?.Partitions ?? []) as any[]).find((p) => p.DeviceIdentifier === dev)
  if (part && (part.MountPoint || part.VolumeName || snap.mounts.some((m) => stripDev(m.device) === dev))) {
    return { volumes: [await volumeFrom(part, snap, false)], apfsContainer: null }
  }
  return { volumes: [], apfsContainer: null }
}

// ───────── 물리 디스크 ─────────

export interface PhysicalDisk {
  id: string
  node: string
  model: string
  size: number
  bus: string
  internal: boolean
  external: boolean
  removable: boolean
  ejectable: boolean
  solidState: boolean
  virtual: boolean
  /** NASLACK_TEST_IMAGE_DIR 안의 테스트용 디스크 이미지 */
  testImage: boolean
  smart: string
  smartOk: boolean | null
  smartDetail: { temperatureC?: number; percentUsed?: number; powerOnHours?: number; mediaErrors?: number } | null
  scheme: string | null
  partitions: PartitionInfo[]
  raidMemberOf: { uuid: string; name: string; role: 'member' | 'spare'; status: string; type: string }[]
  isBoot: boolean
  hasSystem: boolean
  hasStorageRoot: boolean
  hasDataDir: boolean
  eligibleForRaid: boolean
  ineligibleReason: string | null
}

export function smartOk(s: string | undefined | null): boolean | null {
  if (!s || /not supported|unknown/i.test(s)) return null
  return /^verified$/i.test(s)
}

function raidMembership(id: string, snap: DiskSnapshot) {
  const out: PhysicalDisk['raidMemberOf'] = []
  for (const s of snap.raid) {
    for (const m of [...s.members, ...s.spares]) {
      if (m.device && wholeDiskOf(m.device) === id) out.push({ uuid: s.uuid, name: s.name, role: m.role, status: m.status, type: s.type })
    }
  }
  return out
}

export async function physicalDisk(id: string, snap: DiskSnapshot): Promise<PhysicalDisk | null> {
  if (!snap.physical.includes(id)) return null
  const inf = snap.info.get(id) ?? {}
  const entry = snap.entries.get(id) ?? {}
  const partitions: PartitionInfo[] = []
  const parts: any[] = entry.Partitions?.length ? entry.Partitions : [entry]
  for (const p of parts) {
    if (!p?.DeviceIdentifier) continue
    const pid = p.DeviceIdentifier as string
    let raid: PartitionInfo['raid'] = null
    for (const s of snap.raid) {
      const m = [...s.members, ...s.spares].find((x) => x.device === pid)
      if (m) raid = { uuid: s.uuid, name: s.name, role: m.role, status: m.status }
    }
    const { volumes, apfsContainer } = raid ? { volumes: [], apfsContainer: null } : await volumesOn(pid, snap)
    if (p === entry && !volumes.length && !raid) continue
    partitions.push({ id: pid, content: p.Content ?? '', size: Number(p.Size ?? 0), name: p.VolumeName ?? null, raid, apfsContainer, volumes })
  }
  const smart = String(inf.SMARTStatus ?? 'Unknown')
  const sd = inf.SMARTDeviceSpecificKeysMayVaryNotGuaranteed
  const internal = inf.Internal === true
  const d: PhysicalDisk = {
    id,
    node: `/dev/${id}`,
    model: String(inf.MediaName || inf.IORegistryEntryName || '알 수 없는 디스크').replace(/ Media$/, ''),
    size: Number(inf.Size ?? inf.TotalSize ?? entry.Size ?? 0),
    bus: String(inf.BusProtocol ?? 'Unknown'),
    internal,
    external: !internal,
    removable: !!(inf.Removable || inf.RemovableMedia),
    ejectable: !!inf.Ejectable,
    solidState: !!inf.SolidState,
    virtual: inf.BusProtocol === 'Disk Image' || inf.VirtualOrPhysical === 'Virtual',
    testImage: snap.testImages.includes(id),
    smart,
    smartOk: smartOk(smart),
    smartDetail: sd
      ? {
          temperatureC: typeof sd.TEMPERATURE === 'number' ? Math.round(sd.TEMPERATURE - 273) : undefined,
          percentUsed: sd.PERCENTAGE_USED,
          powerOnHours: sd.POWER_ON_HOURS_0,
          mediaErrors: sd.MEDIA_ERRORS_0,
        }
      : null,
    scheme: entry.Content ?? null,
    partitions,
    raidMemberOf: raidMembership(id, snap),
    isBoot: snap.boot.disks.includes(id),
    hasSystem: snap.system.disks.includes(id) || partitions.some((p) => p.volumes.some((v) => isSystemMount(v.mountPoint))),
    hasStorageRoot: snap.storageRoot.disks.includes(id),
    hasDataDir: snap.dataDir.disks.includes(id),
    eligibleForRaid: false,
    ineligibleReason: null,
  }
  d.ineligibleReason = eraseRefusal(d, { allowRaidMember: false })
  d.eligibleForRaid = !d.ineligibleReason
  return d
}

export async function listPhysicalDisks(snap: DiskSnapshot): Promise<PhysicalDisk[]> {
  const out = await Promise.all(snap.physical.map((id) => physicalDisk(id, snap)))
  return out.filter(Boolean) as PhysicalDisk[]
}

/**
 * 디스크를 지우거나(RAID 생성/추가/복구) RAID 구성에서 빼는 작업을 거부해야 하는 이유. 없으면 null.
 * 내장 디스크, 부팅 디스크, macOS 시스템 볼륨, 현재 저장소 루트, NASlack DB 가 있는 디스크는 항상 거부.
 */
export function eraseRefusal(d: PhysicalDisk, opts: { allowRaidMember: boolean }): string | null {
  if (d.virtual && !d.testImage) return '디스크 이미지/가상 디스크는 사용할 수 없습니다'
  if (d.internal) return '내장 디스크는 사용할 수 없습니다'
  if (d.isBoot) return '현재 시동(부팅) 디스크입니다'
  if (d.hasSystem) return 'macOS 시스템 볼륨이 있는 디스크입니다'
  if (d.hasStorageRoot) return '현재 NAS 저장 위치가 있는 디스크입니다'
  if (d.hasDataDir) return 'NASlack 데이터베이스(데이터 폴더)가 있는 디스크입니다'
  if (!opts.allowRaidMember && d.raidMemberOf.length) return `이미 RAID 세트 '${d.raidMemberOf[0].name}' 의 구성원입니다`
  // OpenZFS 풀의 디스크는 'ZFS' 파티션(6A898CC3-1DD2-11B2-99A6-080020736631)으로 보인다
  if (d.partitions.some((p) => /zfs|6A898CC3-1DD2-11B2-99A6-080020736631/i.test(p.content))) return '이미 ZFS 풀에 들어 있는 디스크입니다'
  return null
}

/** 디스크 지문 (식별자가 바뀌었는지 실행 직전에 확인) */
export const diskFingerprint = (d: Pick<PhysicalDisk, 'model' | 'size' | 'bus'>) => `${d.model}|${d.size}|${d.bus}`

// ───────── 경로 → 볼륨 ─────────

export interface PathVolume {
  path: string
  existing: string
  device: string | null
  mountPoint: string | null
  fsType: string | null
  volumeName: string | null
  total: number | null
  free: number | null
  disks: string[]
  raid: { uuid: string; name: string; type: string; status: string }[]
  internal: boolean | null
  external: boolean
  onBootVolume: boolean
  onSystemVolume: boolean
  bus: string | null
}

export async function volumeOfPath(p: string, snap: DiskSnapshot): Promise<PathVolume> {
  const df = await dfPath(p)
  const device = df?.device.startsWith('/dev/') ? stripDev(df.device) : null
  const r = device ? resolvePhysical(device, snap) : { disks: [], raid: [] }
  const mnt = df ? snap.mounts.find((m) => m.mountPoint === df.mountPoint) : undefined
  let volumeName: string | null = null
  if (device) {
    const inf = await diskutilPlist(['info', '-plist', device]).catch(() => null)
    volumeName = inf?.VolumeName || null
  }
  const st = df ? await statfsSafe(df.mountPoint) : null
  const infos = r.disks.map((d) => snap.info.get(d)).filter(Boolean)
  const internal = infos.length ? infos.some((i) => i.Internal === true) : null
  let existing = p
  while (!fs.existsSync(existing) && existing !== '/') existing = path.dirname(existing)
  return {
    path: p,
    existing,
    device,
    mountPoint: df?.mountPoint ?? null,
    fsType: mnt?.fsType ?? null,
    volumeName,
    total: st?.total ?? df?.total ?? null,
    free: st?.free ?? df?.free ?? null,
    disks: r.disks,
    raid: r.raid.map((u) => snap.raid.find((s) => s.uuid === u)!).filter(Boolean).map((s) => ({ uuid: s.uuid, name: s.name, type: s.type, status: s.status })),
    internal,
    external: internal === false,
    onBootVolume: r.disks.some((d) => snap.boot.disks.includes(d)) || (!!df && ['/', '/System/Volumes/Data'].includes(df.mountPoint)),
    onSystemVolume: !!df && isSystemMount(df.mountPoint),
    bus: infos[0]?.BusProtocol ?? null,
  }
}

/**
 * 개발/테스트 전용: NASLACK_TEST_IMAGE_DIR 폴더 안의 디스크 이미지(hdiutil attach -nomount)를
 * 외장 디스크처럼 다뤄 RAID 만들기·복구를 실제 디스크 없이 시험한다. 이 폴더 밖의 이미지는 절대 포함하지 않는다.
 */
async function testImageDisks(): Promise<string[]> {
  const dir = process.env.NASLACK_TEST_IMAGE_DIR
  if (!dir || !path.isAbsolute(dir)) return []
  const base = fs.realpathSync(dir) + path.sep
  const r = await run('/usr/bin/hdiutil', ['info', '-plist'], { timeoutMs: 15_000 })
  if (r.code !== 0) return []
  const j = await plistToJson<any>(r.stdout)
  const out: string[] = []
  for (const img of (j?.images ?? []) as any[]) {
    let p = String(img?.['image-path'] ?? '')
    try {
      p = fs.realpathSync(p)
    } catch {
      continue
    }
    if (!p.startsWith(base)) continue
    // 첫 번째 디스크가 이미지 자체. 그 뒤 항목은 이미지 위에 만들어진 RAID/APFS 장치라 제외한다
    for (const e of (img?.['system-entities'] ?? []) as any[]) {
      const dev = stripDev(String(e?.['dev-entry'] ?? ''))
      if (dev && /^disk\d+$/.test(dev)) {
        out.push(dev)
        break
      }
    }
  }
  return out
}
