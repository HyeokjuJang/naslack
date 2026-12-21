import path from 'node:path'
import { run } from './ffmpeg'
import { diskutilPlist, diskutilText, stripDev } from './diskUtil'

/**
 * AppleRAID (diskutil appleRAID) / OpenZFS (zpool) 상태 조회와 명령 생성.
 * macOS AppleRAID 는 미러(RAID 1), 스트라이프(RAID 0), 연결(JBOD/Concat)만 지원한다.
 * 패리티 RAID(RAID 5/6, RAID-Z)는 OpenZFS 를 설치하면 이 화면에서 풀 상태를 볼 수 있다.
 */

export type RaidLevel = 'Mirror' | 'Stripe' | 'Concat' | string

export interface RaidMember {
  device: string | null
  uuid: string | null
  status: string // Online | Offline | Failed | Rebuilding | Spare | Missing/Damaged ...
  statusText: string
  progress: number | null // 재구축 진행률 0~100
  size: number | null
  role: 'member' | 'spare'
}

export interface RaidSet {
  uuid: string
  name: string
  type: RaidLevel
  status: string // Online | Degraded | Offline ...
  size: number | null
  deviceNode: string | null
  rebuild: string | null // Automatic | Manual
  chunkSize: number | null
  content: string | null
  members: RaidMember[]
  spares: RaidMember[]
  rebuildProgress: number | null
}

export const RAID_NOTE =
  'macOS 기본 RAID(AppleRAID)는 미러링(RAID 1), RAID 10, 스트라이프(RAID 0), 연결(JBOD)만 만들 수 있습니다. ' +
  '디스크가 4개 이상이면 이레이저 코딩(RAID-Z2)이 같은 안전성에 용량을 더 씁니다. OpenZFS 를 설치하면 "새 RAID 만들기"에서 고를 수 있습니다.'

const pick = (o: any, ...keys: string[]) => {
  if (!o || typeof o !== 'object') return undefined
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]
  return undefined
}
const num = (v: any): number | null => (v === undefined || v === null || v === '' || isNaN(Number(v)) ? null : Number(v))

export function normLevel(v: any): RaidLevel {
  const s = String(v ?? '')
  if (/mirror|raid\s*1\b/i.test(s)) return 'Mirror'
  if (/stripe|raid\s*0\b/i.test(s)) return 'Stripe'
  if (/concat|jbod/i.test(s)) return 'Concat'
  return s || 'Unknown'
}

/** "Rebuilding (45% complete)", "45% (Rebuilding)", "Online" → { status, progress } */
export function parseMemberStatus(raw: any): { status: string; progress: number | null } {
  const s = String(raw ?? '').trim()
  const pct = s.match(/(\d+(?:\.\d+)?)\s*%/)
  if (/rebuild/i.test(s) || (pct && !/online/i.test(s))) return { status: 'Rebuilding', progress: pct ? Math.min(100, Number(pct[1])) : null }
  if (/missing|damaged/i.test(s)) return { status: 'Missing/Damaged', progress: null }
  const word = s.match(/[A-Za-z]+/)?.[0]
  return { status: word ? word[0].toUpperCase() + word.slice(1) : 'Unknown', progress: null }
}

function progressFrom(o: any): number | null {
  const v = num(pick(o, 'RebuildProgress', 'Progress', 'PercentComplete', 'AppleRAIDRebuildProgress', 'RAIDMemberRebuildProgress'))
  if (v === null) return null
  return v > 0 && v <= 1 && !Number.isInteger(v) ? Math.round(v * 1000) / 10 : Math.min(100, v)
}

function parseMember(m: any, role: 'member' | 'spare'): RaidMember {
  if (typeof m === 'string') {
    return { device: /^disk/.test(m) ? m : null, uuid: /^disk/.test(m) ? null : m, status: 'Unknown', statusText: '', progress: null, size: null, role }
  }
  const rawStatus = pick(m, 'MemberStatus', 'Status', 'RAIDMemberStatus', 'AppleRAIDMemberStatus') ?? ''
  const st = parseMemberStatus(rawStatus)
  const isSpare = role === 'spare' || /spare/i.test(String(rawStatus))
  return {
    device: stripDev(pick(m, 'BSD Name', 'BSDName', 'DeviceNode', 'Device Node', 'DeviceIdentifier', 'DevNode')),
    uuid: pick(m, 'AppleRAIDMemberUUID', 'MemberUUID', 'RAIDMemberUUID', 'UUID') ?? null,
    status: isSpare && st.status !== 'Failed' && st.status !== 'Rebuilding' ? 'Spare' : st.status,
    statusText: String(rawStatus),
    progress: st.progress ?? progressFrom(m),
    size: num(pick(m, 'Size', 'MemberSize')),
    role: isSpare ? 'spare' : 'member',
  }
}

/** `diskutil appleRAID list -plist` (JSON 변환 후) → RaidSet[] */
export function parseAppleRaidPlist(j: any): RaidSet[] {
  const sets: any[] = Array.isArray(j) ? j : (pick(j, 'AppleRAIDSets', 'RAIDSets', 'Sets') ?? [])
  if (!Array.isArray(sets)) return []
  return sets.map((s) => {
    const all = (pick(s, 'Members', 'RAIDSetMembers', 'AppleRAIDMembers') ?? []) as any[]
    const sp = (pick(s, 'Spares', 'RAIDSetSpares', 'AppleRAIDSpares') ?? []) as any[]
    const parsed = [...all.map((m) => parseMember(m, 'member')), ...sp.map((m) => parseMember(m, 'spare'))]
    const members = parsed.filter((m) => m.role === 'member')
    const spares = parsed.filter((m) => m.role === 'spare')
    const set: RaidSet = {
      uuid: String(pick(s, 'AppleRAIDSetUUID', 'RAIDSetUUID', 'SetUUID', 'UUID', 'Unique ID') ?? ''),
      name: String(pick(s, 'Name', 'SetName', 'RAIDSetName', 'AppleRAIDSetName') ?? ''),
      type: normLevel(pick(s, 'Level', 'RAIDSetLevelType', 'LevelType', 'Type')),
      status: String(pick(s, 'Status', 'RAIDSetStatus', 'SetStatus') ?? 'Unknown'),
      size: num(pick(s, 'Size', 'RAIDSetSize')),
      deviceNode: stripDev(pick(s, 'BSD Name', 'BSDName', 'DeviceNode', 'Device Node', 'DeviceIdentifier', 'RAIDSetDeviceNode')),
      rebuild: pick(s, 'Rebuild', 'RebuildMode', 'AutoRebuild') !== undefined ? String(pick(s, 'Rebuild', 'RebuildMode', 'AutoRebuild')) : null,
      chunkSize: num(pick(s, 'ChunkSize', 'RAIDSetChunkSize')),
      content: pick(s, 'Content', 'ContentHint') ?? null,
      members,
      spares,
      rebuildProgress: null,
    }
    set.rebuildProgress = rebuildProgressOf(set) ?? progressFrom(s)
    return set
  })
}

function rebuildProgressOf(s: RaidSet): number | null {
  const ps = s.members.filter((m) => m.status === 'Rebuilding' && m.progress !== null).map((m) => m.progress!)
  return ps.length ? Math.min(...ps) : null
}

/** `diskutil appleRAID list` 텍스트 출력 파서 (plist 에 진행률이 없을 때 보완용) */
export function parseAppleRaidText(text: string): RaidSet[] {
  const out: RaidSet[] = []
  const chunks = text.split(/^=+\s*$/m)
  for (const chunk of chunks) {
    const kv = (k: string) => chunk.match(new RegExp(`^\\s*${k}:[ \\t]*(.+)$`, 'mi'))?.[1]?.trim()
    const uuid = kv('Unique ID')
    const name = kv('Name')
    if (!uuid && !name) continue
    const sizeRaw = kv('Size')
    const members: RaidMember[] = []
    const spares: RaidMember[] = []
    for (const line of chunk.split('\n')) {
      const m = line.match(/^\s*(\d+|-)\s+(\S+)\s+([0-9A-Fa-f]{8}-[0-9A-Fa-f-]{27,})\s+(.+?)\s+(\d+)\s*$/)
      if (!m) continue
      const st = parseMemberStatus(m[4])
      const spare = /spare/i.test(m[4]) || (m[1] === '-' && !/rebuild/i.test(m[4]))
      const mem: RaidMember = {
        device: /^disk/.test(m[2]) ? m[2] : null,
        uuid: m[3],
        status: spare && st.status !== 'Failed' ? 'Spare' : st.status,
        statusText: m[4],
        progress: st.progress,
        size: Number(m[5]),
        role: spare ? 'spare' : 'member',
      }
      ;(spare ? spares : members).push(mem)
    }
    const set: RaidSet = {
      uuid: uuid ?? '',
      name: name ?? '',
      type: normLevel(kv('Type')),
      status: kv('Status') ?? 'Unknown',
      size: num(sizeRaw?.match(/\((\d+) Bytes\)/)?.[1]),
      deviceNode: stripDev(kv('Device Node')),
      rebuild: kv('Rebuild') ?? null,
      chunkSize: null,
      content: null,
      members,
      spares,
      rebuildProgress: null,
    }
    set.rebuildProgress = rebuildProgressOf(set)
    out.push(set)
  }
  return out
}

/** plist 결과에 텍스트 결과의 진행률/장치명을 보완 */
export function mergeRaid(plistSets: RaidSet[], textSets: RaidSet[]): RaidSet[] {
  if (!plistSets.length) return textSets
  for (const s of plistSets) {
    const t = textSets.find((x) => (s.uuid && x.uuid === s.uuid) || (!s.uuid && x.name === s.name))
    if (!t) continue
    s.deviceNode ??= t.deviceNode
    s.size ??= t.size
    for (const m of [...s.members, ...s.spares]) {
      const tm = [...t.members, ...t.spares].find((x) => (m.uuid && x.uuid === m.uuid) || (m.device && x.device === m.device))
      if (!tm) continue
      m.device ??= tm.device
      if (m.progress === null && tm.progress !== null) {
        m.progress = tm.progress
        if (m.status === 'Unknown' || m.status === 'Online') m.status = tm.status
      }
      if (m.status === 'Unknown') m.status = tm.status
    }
    s.rebuildProgress = rebuildProgressOf(s) ?? s.rebuildProgress
  }
  return plistSets
}

/** 현재 AppleRAID 세트 목록 */
export async function listAppleRaid(): Promise<RaidSet[]> {
  const [pl, tx] = await Promise.all([
    diskutilPlist(['appleRAID', 'list', '-plist']).catch(() => null),
    diskutilText(['appleRAID', 'list']).catch(() => ''),
  ])
  const a = pl ? parseAppleRaidPlist(pl) : []
  const b = tx ? parseAppleRaidText(tx) : []
  return mergeRaid(a, b).map(normalizeStatus)
}

/**
 * RAID 10 안의 미러는 디스크 하나가 빠지면 남은 디스크로 계속 동작하는데도 AppleRAID 가 'Offline' 으로 보고한다.
 * 정상 멤버가 하나라도 있는 미러는 '성능 저하(Degraded)' 로 바로잡는다.
 */
export function normalizeStatus(s: RaidSet): RaidSet {
  // 빠진 멤버는 plist 에 장치도 상태도 없이 UUID 만 남는다
  const fix = (m: RaidMember): RaidMember => (!m.device && m.status === 'Unknown' ? { ...m, status: 'Missing/Damaged' } : m)
  const out: RaidSet = {
    ...s,
    // 하위 미러처럼 장치가 없으면 diskutil 이 '-' 로 표시한다
    deviceNode: s.deviceNode && /^disk\d+/.test(s.deviceNode) ? s.deviceNode : null,
    members: s.members.map(fix),
    spares: s.spares.map(fix),
  }
  if (out.type === 'Mirror' && /^offline$/i.test(out.status) && out.members.some((m) => /^online$/i.test(m.status))) out.status = 'Degraded'
  return out
}

export const raidSetOk = (s: RaidSet) => /^online$/i.test(s.status)
export const memberBad = (m: RaidMember) => /failed|offline|missing|damaged/i.test(m.status)

// ───────── OpenZFS ─────────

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
  state: string | null
  status: string | null
  action: string | null
  scan: string | null
  errors: string | null
  vdevs: ZfsVdev[]
}

const ZPOOL_CANDIDATES = ['/usr/local/zfs/bin/zpool', '/usr/local/bin/zpool', '/opt/homebrew/bin/zpool', '/opt/local/sbin/zpool', '/usr/sbin/zpool', 'zpool']
let zpoolCache: { at: number; bin: string | null } | null = null

export async function findZpool(): Promise<string | null> {
  if (zpoolCache && Date.now() - zpoolCache.at < 10 * 60_000) return zpoolCache.bin
  let bin: string | null = null
  for (const c of ZPOOL_CANDIDATES) {
    const r = await run(c, ['list', '-H', '-o', 'name'], { timeoutMs: 10_000 }).catch(() => null)
    if (r && (r.code === 0 || /no pools available/i.test(r.stderr + r.stdout.toString()))) {
      // 스크립트(sudo)와 launchd 는 PATH 가 달라서 전체 경로가 필요하다
      bin = c.includes('/') ? c : ((await run('/usr/bin/which', [c], { timeoutMs: 5000 }).catch(() => null))?.stdout.toString().trim() || c)
      break
    }
  }
  zpoolCache = { at: Date.now(), bin }
  return bin
}

export function parseZpoolList(text: string): Pick<ZfsPool, 'name' | 'size' | 'alloc' | 'free' | 'capacity' | 'fragmentation' | 'health'>[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [name, size, alloc, free, cap, frag, health] = l.split('\t')
      return { name, size: num(size), alloc: num(alloc), free: num(free), capacity: num(cap?.replace('%', '')), fragmentation: num(frag?.replace('%', '')), health: health ?? 'UNKNOWN' }
    })
}

export function parseZpoolStatus(text: string): Record<string, Omit<ZfsPool, 'size' | 'alloc' | 'free' | 'capacity' | 'fragmentation' | 'health' | 'mountPoint'>> {
  const out: Record<string, any> = {}
  for (const block of text.split(/^(?=\s*pool:)/m)) {
    const name = block.match(/^\s*pool:\s*(.+)$/m)?.[1]?.trim()
    if (!name) continue
    const field = (k: string) => {
      const m = block.match(new RegExp(`^\\s*${k}:\\s*([\\s\\S]*?)(?=^\\s*[a-z]+:|$(?![\\s\\S]))`, 'm'))
      return m ? m[1].replace(/\s+/g, ' ').trim() || null : null
    }
    const cfg = block.match(/^\s*config:\s*\n([\s\S]*?)(?=^\s*errors:|$(?![\s\S]))/m)?.[1] ?? ''
    const root: ZfsVdev = { name: '', state: null, read: null, write: null, cksum: null, note: null, children: [] }
    const stack: { indent: number; node: ZfsVdev }[] = [{ indent: -1, node: root }]
    for (const raw of cfg.split('\n')) {
      if (!raw.trim()) continue
      const line = raw.replace(/^\t/, '')
      const indent = line.match(/^ */)![0].length
      const parts = line.trim().split(/\s+/)
      if (parts[0] === 'NAME' && parts[1] === 'STATE') continue
      const node: ZfsVdev = {
        name: parts[0],
        state: parts[1] ?? null,
        read: parts[2] ?? null,
        write: parts[3] ?? null,
        cksum: parts[4] ?? null,
        note: parts.slice(5).join(' ') || null,
        children: [],
      }
      while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop()
      stack[stack.length - 1].node.children.push(node)
      stack.push({ indent, node })
    }
    // 최상위: 풀 이름 노드 + logs/cache/spares 등
    const top = root.children
    const poolNode = top.find((n) => n.name === name)
    const vdevs = [...(poolNode?.children ?? []), ...top.filter((n) => n !== poolNode)]
    out[name] = {
      name,
      state: field('state'),
      status: field('status'),
      action: field('action'),
      scan: field('scan'),
      errors: field('errors'),
      vdevs,
    }
  }
  return out
}

export async function listZfs(): Promise<{ available: boolean; bin: string | null; pools: ZfsPool[]; error?: string }> {
  const bin = await findZpool()
  if (!bin) return { available: false, bin: null, pools: [] }
  try {
    const l = await run(bin, ['list', '-H', '-p', '-o', 'name,size,allocated,free,capacity,fragmentation,health'], { timeoutMs: 20_000 })
    const list = parseZpoolList(l.stdout.toString())
    if (!list.length) return { available: true, bin, pools: [] }
    const st = await run(bin, ['status'], { timeoutMs: 20_000 })
    const status = parseZpoolStatus(st.stdout.toString())
    const zfsBin = bin.includes('/') ? path.join(path.dirname(bin), 'zfs') : 'zfs'
    const mounts: Record<string, string> = {}
    const zl = await run(zfsBin, ['list', '-H', '-o', 'name,mountpoint', '-d', '0'], { timeoutMs: 20_000 }).catch(() => null)
    for (const line of zl?.stdout.toString().split('\n') ?? []) {
      const [n, mp] = line.split('\t')
      if (n && mp && mp.startsWith('/')) mounts[n] = mp
    }
    const pools: ZfsPool[] = list.map((p) => ({
      ...p,
      mountPoint: mounts[p.name] ?? null,
      state: status[p.name]?.state ?? null,
      status: status[p.name]?.status ?? null,
      action: status[p.name]?.action ?? null,
      scan: status[p.name]?.scan ?? null,
      errors: status[p.name]?.errors ?? null,
      vdevs: status[p.name]?.vdevs ?? [],
    }))
    return { available: true, bin, pools }
  } catch (e: any) {
    return { available: true, bin, pools: [], error: e?.message ?? String(e) }
  }
}

// ───────── 변경 명령 (argv 생성만. 실행은 raidOps.ts) ─────────

export type RaidFs = 'APFS' | 'JHFS+' | 'ExFAT'

export type RaidOpSpec =
  | { op: 'create'; type: 'mirror' | 'stripe' | 'concat'; name: string; fs: RaidFs; disks: string[] }
  /** 추천 구성 만들기: legs 를 level 로 묶는다. leg 가 디스크 2개 이상이면 먼저 미러로 만든다 (RAID 10 등) */
  | { op: 'build'; name: string; fs: RaidFs; level: 'mirror' | 'stripe' | 'concat'; legs: string[][] }
  /** 디스크 1개를 그대로 포맷 */
  | { op: 'single'; name: string; fs: RaidFs; disk: string }
  /** OpenZFS RAID-Z(이레이저 코딩) 풀 만들기. 관리자 권한이 필요해서 스크립트로 만들어 터미널에서 sudo 로 돌린다 */
  | { op: 'zpool'; name: string; parity: 1 | 2 | 3; disks: string[] }
  | { op: 'delete'; uuid: string; name?: string }
  | { op: 'add'; uuid: string; name?: string; disk: string; role: 'member' | 'spare' }
  | { op: 'repair'; uuid: string; name?: string; disk: string }
  | { op: 'remove'; uuid: string; name?: string; disk: string }

/** diskutil 인자 (실행 파일 제외) */
export function buildRaidArgv(op: RaidOpSpec): string[] {
  switch (op.op) {
    case 'create':
      return ['appleRAID', 'create', op.type, op.name, op.fs, ...op.disks]
    case 'build':
      return buildSteps(op)[0]
    case 'single':
      return ['eraseDisk', op.fs, op.name, 'GPT', op.disk]
    case 'zpool':
      return zpoolCreateArgs(op)
    case 'delete':
      return ['appleRAID', 'delete', op.uuid]
    case 'add':
      return ['appleRAID', 'add', op.role, op.disk, op.uuid]
    case 'repair':
      return ['appleRAID', 'repairMirror', op.uuid, op.disk]
    case 'remove':
      return ['appleRAID', 'remove', op.disk, op.uuid]
  }
}

export const RAID_OP_LABEL: Record<RaidOpSpec['op'], string> = {
  create: 'RAID 만들기',
  build: 'RAID 구성 만들기',
  single: '디스크 포맷',
  zpool: 'ZFS 풀 만들기',
  delete: 'RAID 삭제',
  add: '멤버/스페어 추가',
  repair: '미러 복구',
  remove: '멤버 제거',
}

// ───────── 여러 단계 작업 (중첩 RAID) ─────────

/** 실행 시점에 RAID 세트 이름 → 장치(diskN)로 바뀌는 자리 표시. 세트 이름은 '@' 로 시작할 수 없어 겹치지 않는다 */
export const SET_REF = '@set:'
export const setRef = (name: string) => `${SET_REF}${name}`

/** 하위 미러 이름: "<이름>-m1", "<이름>-m2" ... */
export const legName = (name: string, i: number) => `${name}-m${i + 1}`

/** build 명세 → diskutil 인자 목록 (실행 파일 제외, 단계별) */
export function buildSteps(op: Extract<RaidOpSpec, { op: 'build' }>): string[][] {
  const nested = op.legs.some((l) => l.length > 1)
  const steps: string[][] = []
  if (!nested) {
    steps.push(['appleRAID', 'create', op.level, op.name, op.fs, ...op.legs.flat()])
    // 미러는 빠졌던 디스크가 돌아오면 자동으로 다시 맞추도록 (기본값은 수동)
    if (op.level === 'mirror') steps.push(['appleRAID', 'update', 'AutoRebuild', '1', setRef(op.name)])
    return steps
  }
  op.legs.forEach((leg, i) => {
    // 하위 미러는 곧 다시 포맷되므로 빠른 JHFS+ 로 만든다
    steps.push(['appleRAID', 'create', 'mirror', legName(op.name, i), 'JHFS+', ...leg])
    steps.push(['appleRAID', 'update', 'AutoRebuild', '1', setRef(legName(op.name, i))])
  })
  steps.push(['appleRAID', 'create', op.level, op.name, op.fs, ...op.legs.map((_, i) => setRef(legName(op.name, i)))])
  return steps
}

/** 화면 표시용: '@set:NAS-m1' → '<NAS-m1>' */
export const displayArg = (a: string) => (a.startsWith(SET_REF) ? `<${a.slice(SET_REF.length)}>` : a)

// ───────── OpenZFS 풀 만들기 ─────────

/** 풀 이름: 영문으로 시작, 영문·숫자·_.- (ZFS 규칙). mirror/raidz/spare/log 등 예약어와 c0 같은 이름은 안 된다 */
export const ZPOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/
export function zpoolNameError(name: string): string | null {
  if (!ZPOOL_NAME_RE.test(name)) return 'ZFS 풀 이름은 영문으로 시작하고 영문·숫자·_.- 만 쓸 수 있습니다 (최대 48자)'
  if (/^(mirror|raidz|draid|spare|log|cache|special|dedup)/i.test(name) || /^c[0-9]/.test(name)) return `'${name}' 은(는) ZFS 가 예약한 이름이라 쓸 수 없습니다`
  return null
}

/**
 * zpool create 인자 (실행 파일 제외).
 *  - ashift=12: 4K 섹터 디스크에 맞춘다 (요즘 HDD/SSD 대부분. 나중에 바꿀 수 없다)
 *  - lz4 압축, atime 끔: 속도 손해 없이 공간·쓰기를 줄인다
 *  - 대소문자 무시·NFD 정규화: macOS 파일 이름 규칙(Finder·SMB)과 맞춘다
 *  - naslack:managed=on: NASlack 이 스냅샷을 관리하는 풀 표시
 */
export function zpoolCreateArgs(op: { name: string; parity: 1 | 2 | 3; disks: string[] }): string[] {
  return [
    'create',
    '-f',
    '-o', 'ashift=12',
    '-O', 'compression=lz4',
    '-O', 'atime=off',
    '-O', 'casesensitivity=insensitive',
    '-O', 'normalization=formD',
    '-O', 'utf8only=on',
    '-O', 'naslack:managed=on',
    '-m', `/Volumes/${op.name}`,
    op.name,
    `raidz${op.parity}`,
    ...op.disks,
  ]
}
