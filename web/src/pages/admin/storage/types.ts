/** /api/admin/storage/* 응답 타입 */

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

export interface RootSuggestion {
  path: string
  mountPoint: string
  name: string
  free: number | null
  total: number | null
  kind: 'raid' | 'external' | 'zfs'
  detail: string
}

export interface DisksResponse {
  disks: PhysicalDisk[]
  storageRoot: { path: string; mountPoint: string | null; device: string | null; disks: string[]; raid: string[] }
  bootDisks: string[]
  suggestions: RootSuggestion[]
  takenAt: number
  errors: string[]
}

export interface RaidMember {
  device: string | null
  uuid: string | null
  status: string
  statusText: string
  progress: number | null
  size: number | null
  role: 'member' | 'spare'
  disk: { id: string; model: string; size: number; bus: string } | null
}

export interface RaidSet {
  uuid: string
  name: string
  type: string
  status: string
  size: number | null
  deviceNode: string | null
  rebuild: string | null
  members: RaidMember[]
  spares: RaidMember[]
  rebuildProgress: number | null
  volumes: VolumeInfo[]
  mountPoint: string | null
  hasStorageRoot: boolean
  hasDataDir: boolean
  /** 중첩 RAID (RAID 10): 이 세트를 품은 상위 세트 / 이 세트의 하위 미러 */
  parentUuid: string | null
  childUuids: string[]
}

export interface ZfsVdev {
  name: string
  state: string | null
  read: string | null
  write: string | null
  cksum: string | null
  note: string | null
  children: ZfsVdev[]
}

export interface ZfsPool {
  name: string
  size: number | null
  alloc: number | null
  free: number | null
  capacity: number | null
  fragmentation: number | null
  health: string
  mountPoint: string | null
  status: string | null
  action: string | null
  scan: string | null
  errors: string | null
  vdevs: ZfsVdev[]
  /** NASlack 이 만든 풀 (매일 스냅샷 대상) */
  managed?: boolean
}

export interface SnapshotResult {
  at: number
  ok: boolean
  made: string[]
  pruned: string[]
  error?: string
}

export interface RaidOpLog {
  jobId: number
  op: 'create' | 'build' | 'single' | 'zpool' | 'delete' | 'add' | 'repair' | 'remove'
  label: string
  command: string
  status: 'queued' | 'running' | 'done' | 'error'
  output: string
  code: number | null
  error: string | null
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
}

export interface RaidResponse {
  appleRaid: RaidSet[]
  zfs: {
    available: boolean
    bin: string | null
    pools: ZfsPool[]
    error: string | null
    snapshots?: { keep: number; last: SnapshotResult | null }
  }
  note: string
  ops: RaidOpLog[]
  activeOp: number | null
  diskWritesDisabled: boolean
  errors: string[]
}

export interface OpTarget {
  id: string
  model: string
  size: number
  bus: string
  volumes: string[]
}

export interface PreparedOp {
  dryRun: boolean
  jobId?: number
  op: RaidOpLog['op']
  label: string
  argv: string[]
  command: string
  confirmWith: string
  confirmHint: string
  targets: OpTarget[]
  warnings: string[]
  estimate: { capacity: number } | null
  set: { uuid: string; name: string; type: string; status: string } | null
  diskWritesDisabled?: boolean
  /** 관리자 권한이 필요한 작업(ZFS 풀): 서버가 써 둔 스크립트 */
  script?: { path: string; needsSudo: boolean } | null
  /** 확인 후: 관리자가 터미널에서 직접 돌릴 명령 */
  manual?: { path: string; run: string }
}

export interface HealthIssue {
  key: string
  level: 'error' | 'warning'
  title: string
  body: string
}

export interface StorageHealth {
  checkedAt: number
  durationMs: number
  trigger: string
  status: 'ok' | 'warning' | 'error'
  root: { path: string; total: number; free: number; freePct: number; low: boolean } | null
  raid: { uuid: string; name: string; type: string; status: string; rebuildProgress: number | null; members: { device: string | null; status: string; progress: number | null; role: string }[] }[]
  zfs: { name: string; health: string }[]
  disks: { id: string; model: string; bus: string; smart: string; smartOk: boolean | null }[]
  issues: HealthIssue[]
  errors: string[]
}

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
  startedAt: number
  finishedAt: number | null
  tool: string | null
}

export interface PathVolume {
  path: string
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
  bus: string | null
}

export interface SharePoint {
  name: string
  path: string
  smb: { shared: boolean; name: string; guest: boolean; readOnly: boolean } | null
}

export interface Overview {
  root: { path: string; activePath: string; restartRequired: boolean; exists: boolean; volume: PathVolume }
  smb: { serviceOn: boolean | null; shares: SharePoint[]; error: string | null; coversRoot: boolean; share: SharePoint | null; url: string | null }
  warnings: { code: string; level: 'error' | 'warning' | 'info'; text: string }[]
  health: StorageHealth | null
  migration: MigrationStatus | null
  activeRaidOp: number | null
  diskWritesDisabled: boolean
  lanIp: string
  platform: string
  errors: string[]
}

export interface RootPlan {
  dryRun?: boolean
  ok?: boolean
  from: string
  to: string
  exists?: boolean
  empty?: boolean
  volume?: PathVolume
  warnings: string[]
  emptyTarget?: boolean
  estimateBytes?: number
  copyCommand?: string | null
  restartRequired: boolean
  switched?: boolean
  jobId?: number
}
