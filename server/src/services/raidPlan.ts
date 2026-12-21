import type { ConnectionKind } from './diskConnections'

/**
 * 연결된 디스크(개수·크기·SSD/HDD·어느 케이스에 꽂혔는지)를 보고 만들 수 있는 RAID 구성을 계산해
 * "안정성 / 속도 / 용량" 우선순위별로 줄 세운다. (순수 함수: 디스크를 건드리지 않는다)
 *
 * 만들 수 있는 것:
 *  - 디스크 1개: 그대로 포맷 (중복 없음)
 *  - macOS AppleRAID: 미러(RAID 1, 2~3중), 스트라이프(RAID 0), 연결(JBOD),
 *    RAID 10(미러 여러 개를 다시 스트라이프로 묶은 중첩 RAID, 미러 짝은 가능하면 서로 다른 케이스로)
 *  - OpenZFS RAID-Z1/Z2/Z3: 이레이저 코딩(패리티). 디스크 n 개 중 p 개가 고장 나도 버티고 n-p 개 용량을 쓴다.
 *    디스크가 많을수록 미러보다 용량 효율이 좋다. OpenZFS 를 설치해야 만들 수 있다.
 */

export type Priority = 'safety' | 'speed' | 'capacity'
export type Layout = 'single' | 'mirror' | 'stripe' | 'concat' | 'raid10' | 'raid10x3' | 'raidz1' | 'raidz2' | 'raidz3'
export type Engine = 'disk' | 'appleraid' | 'zfs'
export type TopLevel = 'mirror' | 'stripe' | 'concat'

export interface PlanDisk {
  id: string
  model: string
  size: number
  ssd: boolean
  bus: string
  group: string
  groupLabel: string
  groupKind: ConnectionKind
}

export interface Plan {
  id: Layout
  /** 누가 만드는가: 디스크 하나 포맷 / macOS AppleRAID / OpenZFS */
  engine: Engine
  /** RAID-Z 의 패리티 디스크 수 (zfs 만) */
  parity?: number
  /** 이 맥에서 지금 만들 수 없으면 이유 (OpenZFS 미설치 등) */
  unavailable?: string
  title: string
  summary: string
  /** 만들기 명세: level 로 legs 를 묶는다. leg 가 2개 이상의 디스크면 그 leg 는 미러 */
  level: TopLevel
  legs: string[][]
  unused: string[]
  capacity: number
  /** 쓰는 디스크 전체 용량 대비 실제 쓸 수 있는 비율 */
  efficiency: number
  /** 데이터를 잃지 않고 버티는 디스크 고장 수: 어떤 디스크가 고장 나도(guaranteed) / 운이 좋으면(best) */
  tolerance: { guaranteed: number; best: number }
  /** 케이스(연결) 하나가 통째로 빠져도 계속 동작하는지. 연결이 하나뿐이면 null */
  survivesGroupLoss: boolean | null
  /** 디스크 1개 대비 배수와 추정 최대 속도(MB/s), 병목 */
  speed: { factor: number; mbps: number; limitedBy: 'disks' | 'connection' }
  pros: string[]
  cons: string[]
  warnings: string[]
}

export interface PlanResult {
  disks: PlanDisk[]
  plans: Plan[]
  ranking: Record<Priority, Layout[]>
  /** 우선순위별: 중복 저장이 있는 구성 중 1순위 (1순위가 위험한 구성일 때 같이 보여준다) */
  bestSafe: Record<Priority, Layout | null>
  /** 이 디스크 개수에서 권장하는 구성과 이유 */
  recommended: { id: Layout; reason: string } | null
  notes: string[]
}

export interface PlanOptions {
  /** OpenZFS(zpool)가 설치돼 있는가 */
  zfs: boolean
}

/** 추정 속도 (보수적으로): HDD 180MB/s, SATA SSD 450MB/s */
const DISK_MBPS = (d: PlanDisk) => (d.ssd ? 450 : 180)
/** 연결 하나가 낼 수 있는 대역폭 (USB 는 5Gbps 기준으로 보수적으로 잡는다) */
const LINK_MBPS: Record<ConnectionKind, number> = { usb: 400, thunderbolt: 2500, internal: 3000, image: 3000, other: 1500 }
/** 1GbE 실사용 속도 */
export const NETWORK_MBPS = 115

const sum = (a: number[]) => a.reduce((x, y) => x + y, 0)
const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(a, b) * 0.02

/**
 * 디스크를 m 개씩 미러 묶음(leg)으로 나눈다.
 *  1) 같은 묶음의 디스크는 가능한 한 서로 다른 연결(케이스)에서 고른다 → 케이스 하나가 빠져도 묶음마다 하나는 남는다
 *  2) 그 안에서 SSD/HDD 종류가 같고 크기가 비슷한 디스크끼리 묶는다 → 용량 낭비를 줄인다
 * 남는 디스크(n % m)는 가장 작은 디스크(같으면 디스크가 많은 연결 쪽)에서 뺀다.
 */
export function makeLegs(disks: PlanDisk[], m: number): { legs: string[][]; unused: string[] } {
  const k = Math.floor(disks.length / m)
  if (k < 1) return { legs: [], unused: disks.map((d) => d.id) }
  const groupCount = (list: PlanDisk[]) => {
    const c = new Map<string, number>()
    for (const d of list) c.set(d.group, (c.get(d.group) ?? 0) + 1)
    return c
  }
  // 남길 디스크 고르기
  let pool = [...disks]
  const unused: string[] = []
  while (pool.length > k * m) {
    const gc = groupCount(pool)
    const minSize = Math.min(...pool.map((d) => d.size))
    const smallest = pool.filter((d) => near(d.size, minSize))
    smallest.sort((a, b) => (gc.get(b.group) ?? 0) - (gc.get(a.group) ?? 0) || a.size - b.size)
    const drop = smallest[0]
    unused.push(drop.id)
    pool = pool.filter((d) => d !== drop)
  }
  const legs: string[][] = []
  for (let i = 0; i < k; i++) {
    const gc = groupCount(pool)
    // 첫 디스크: 남은 디스크가 가장 많은 연결에서, 그중 가장 큰 것
    const first = [...pool].sort((a, b) => (gc.get(b.group) ?? 0) - (gc.get(a.group) ?? 0) || b.size - a.size)[0]
    const leg = [first]
    pool = pool.filter((d) => d !== first)
    while (leg.length < m) {
      const used = new Set(leg.map((d) => d.group))
      const gc2 = groupCount(pool)
      const others = pool.filter((d) => !used.has(d.group))
      const cands = others.length ? others : pool
      // 연결: 남은 디스크가 많은 쪽 우선 → 종류 같음 → 크기 차이 작음
      const dist = (d: PlanDisk) => (d.ssd !== first.ssd ? 1 : 0) + Math.abs(d.size - first.size) / Math.max(d.size, first.size, 1)
      const pick = [...cands].sort((a, b) => (gc2.get(b.group) ?? 0) - (gc2.get(a.group) ?? 0) || dist(a) - dist(b))[0]
      leg.push(pick)
      pool = pool.filter((d) => d !== pick)
    }
    legs.push(leg.map((d) => d.id))
  }
  return { legs, unused }
}

/** level 로 legs 를 묶었을 때 쓸 수 있는 용량 (AppleRAID: 미러=가장 작은 멤버, 스트라이프=가장 작은 멤버×개수, 연결=합) */
export function capacityOf(level: TopLevel, legs: string[][], sizeOf: (id: string) => number): number {
  const legCap = legs.map((l) => Math.min(...l.map(sizeOf)))
  if (!legCap.length) return 0
  if (level === 'mirror') return Math.min(...legCap)
  if (level === 'stripe') return Math.min(...legCap) * legCap.length
  return sum(legCap)
}

function evaluate(id: Layout, level: TopLevel, legs: string[][], unused: string[], disks: PlanDisk[]): Omit<Plan, 'title' | 'summary' | 'pros' | 'cons' | 'warnings'> {
  const by = new Map(disks.map((d) => [d.id, d]))
  const used = legs.flat().map((x) => by.get(x)!)
  const sizeOf = (x: string) => by.get(x)!.size
  // 최상위가 미러면 legs 전체가 하나의 미러 (leg 는 디스크 1개씩)
  const mirrors: string[][] = level === 'mirror' ? [legs.flat()] : legs.filter((l) => l.length > 1)
  const capacity = capacityOf(level, legs, sizeOf)
  const raw = sum(used.map((d) => d.size))
  const m = level === 'mirror' ? used.length : (legs[0]?.length ?? 1)
  const tolerance =
    level === 'mirror' ? { guaranteed: used.length - 1, best: used.length - 1 } : m > 1 ? { guaranteed: m - 1, best: (m - 1) * legs.length } : { guaranteed: 0, best: 0 }
  const groups = new Set(used.map((d) => d.group))
  let survivesGroupLoss: boolean | null = null
  if (groups.size >= 2) {
    survivesGroupLoss = [...groups].every((g) => {
      if (level !== 'mirror' && !mirrors.length) return false // 스트라이프/연결: 디스크 하나만 빠져도 멈춘다
      const units = level === 'mirror' ? mirrors : legs
      return units.every((u) => u.some((x) => by.get(x)!.group !== g))
    })
  }
  // 속도: 동시에 일하는 묶음 수 × 가장 느린 디스크, 연결 대역폭으로 제한 (쓰기 기준, 보수적)
  const slowest = Math.min(...used.map(DISK_MBPS))
  const parallel = level === 'stripe' ? legs.length : 1
  const byDisks = parallel * slowest
  let byLink = Infinity
  for (const g of groups) {
    const inG = used.filter((d) => d.group === g)
    const cap = LINK_MBPS[inG[0].groupKind]
    // 연결 g 에 실리는 쓰기 = 전체 속도 × (g 의 디스크 수 / 묶음 수) — 미러는 모든 멤버에 같이 쓴다
    const share = level === 'concat' ? 1 : level === 'mirror' ? inG.length : inG.length / legs.length
    byLink = Math.min(byLink, cap / share)
  }
  const mbps = Math.round(Math.min(byDisks, byLink))
  return {
    id,
    engine: id === 'single' ? 'disk' : 'appleraid',
    level,
    legs,
    unused,
    capacity,
    efficiency: raw ? capacity / raw : 0,
    tolerance,
    survivesGroupLoss,
    speed: { factor: Math.round((mbps / slowest) * 10) / 10, mbps, limitedBy: byLink < byDisks ? 'connection' : 'disks' },
  }
}

/**
 * RAID-Z(p): 디스크 n 개에 데이터와 패리티를 나눠 쓴다. 쓸 수 있는 용량은 (n-p) × 가장 작은 디스크.
 * 실제로는 ZFS 메타데이터·블록 정렬 때문에 몇 % 더 적다 (3% 를 뺀다).
 * 속도: 데이터 디스크 (n-p) 개가 동시에 일한다. 연결 하나에 실리는 양은 (그 연결의 디스크 수 / (n-p)) 배.
 */
function evaluateZ(p: 1 | 2 | 3, disks: PlanDisk[]): Omit<Plan, 'title' | 'summary' | 'pros' | 'cons' | 'warnings'> {
  const n = disks.length
  const data = n - p
  const minSize = Math.min(...disks.map((d) => d.size))
  const capacity = Math.floor(minSize * data * 0.97)
  const raw = sum(disks.map((d) => d.size))
  const groups = new Set(disks.map((d) => d.group))
  let survivesGroupLoss: boolean | null = null
  if (groups.size >= 2) survivesGroupLoss = [...groups].every((g) => disks.filter((d) => d.group === g).length <= p)
  const slowest = Math.min(...disks.map(DISK_MBPS))
  const byDisks = data * slowest
  let byLink = Infinity
  for (const g of groups) {
    const inG = disks.filter((d) => d.group === g)
    byLink = Math.min(byLink, LINK_MBPS[inG[0].groupKind] / (inG.length / data))
  }
  const mbps = Math.round(Math.min(byDisks, byLink))
  return {
    id: `raidz${p}` as Layout,
    engine: 'zfs',
    parity: p,
    level: 'stripe',
    legs: [disks.map((d) => d.id)],
    unused: [],
    capacity,
    efficiency: raw ? capacity / raw : 0,
    tolerance: { guaranteed: p, best: p },
    survivesGroupLoss,
    speed: { factor: Math.round((mbps / slowest) * 10) / 10, mbps, limitedBy: byLink < byDisks ? 'connection' : 'disks' },
  }
}

const TB = 1e12

/**
 * 디스크 개수별 권장 (같은 크기의 HDD 를 가정한 기본값. 실제 디스크에 맞춰 buildPlans 가 고른다)
 *  1개: 그대로 (중복 없음 → 백업 필수)
 *  2개: 미러
 *  3개: 3중 미러 — 아무 2개가 고장 나도 버틴다 (RAID-Z1 은 용량 67% 지만 1개만 버팀)
 *  4개~: OpenZFS 가 있으면 RAID-Z2 (아무 2개, 용량 50%→75%), 12개~ RAID-Z3
 *        없으면 AppleRAID: 4~5개 RAID 10(1개 확실), 6개~ RAID 10 3중 미러(아무 2개)
 */
export function recommend(n: number, zfs: boolean): { id: Layout; reason: string } | null {
  if (n < 1) return null
  if (n === 1) return { id: 'single', reason: '디스크가 1개면 중복 저장을 할 수 없습니다. 디스크를 하나 더 붙이면 미러로 바꿀 수 있고, 그때까지는 외장 디스크에 따로 백업하세요.' }
  if (n === 2) return { id: 'mirror', reason: '2개는 미러가 가장 좋습니다. 하나가 고장 나도 나머지 하나로 계속 씁니다.' }
  if (n === 3) return { id: 'mirror', reason: '3개는 3중 미러를 권합니다. 아무 디스크 2개가 고장 나도 버팁니다. 용량이 더 필요하면 RAID-Z1(용량 67%, 1개 고장까지)도 고를 수 있습니다.' }
  if (zfs) {
    if (n >= 12) return { id: 'raidz3', reason: `${n}개면 RAID-Z3 를 권합니다. 디스크가 많으면 복구하는 동안 또 고장 날 확률이 커서 패리티를 3개 둡니다.` }
    return {
      id: 'raidz2',
      reason: `${n === 4 ? '4개부터는' : `${n}개면`} 이레이저 코딩(RAID-Z2)이 가장 좋습니다. 아무 디스크 2개가 고장 나도 버티면서 용량은 약 ${Math.round(((n - 2) / n) * 100)}% 를 씁니다 (3중 미러는 33%).`,
    }
  }
  if (n >= 6)
    return {
      id: 'raid10x3',
      reason: `macOS 기본 RAID 로는 3중 미러 RAID 10 이 아무 2개 고장을 버티는 유일한 구성입니다. OpenZFS 를 설치하면 같은 안전성에 용량 ${Math.round(((n - 2) / n) * 100)}% 인 RAID-Z2 를 쓸 수 있습니다.`,
    }
  return {
    id: 'raid10',
    reason: `macOS 기본 RAID 로는 RAID 10 이 가장 좋습니다(1개 고장 확실, 운 좋으면 2개). OpenZFS 를 설치하면 아무 2개 고장을 버티는 RAID-Z2(용량 ${Math.round(((n - 2) / n) * 100)}%)를 쓸 수 있습니다.`,
  }
}

const pct = (x: number) => `${Math.round(x * 100)}%`

export function buildPlans(disks: PlanDisk[], opts: PlanOptions = { zfs: false }): PlanResult {
  const n = disks.length
  const plans: Plan[] = []
  const single = disks.map((d) => [d.id])
  const sizes = disks.map((d) => d.size)
  const sameSize = sizes.every((s) => near(s, sizes[0]))
  const groups = new Set(disks.map((d) => d.group))
  const mixedType = disks.some((d) => d.ssd) && disks.some((d) => !d.ssd)

  const add = (p: ReturnType<typeof evaluate>, title: string, summary: string) => {
    const pros: string[] = []
    const cons: string[] = []
    const warnings: string[] = []
    if (p.tolerance.guaranteed === 0) cons.push('디스크 하나만 고장 나도 전체 데이터를 잃습니다')
    else if (p.tolerance.best > p.tolerance.guaranteed)
      pros.push(`디스크 ${p.tolerance.guaranteed}개가 고장 나도 안전하고, 서로 다른 묶음이면 최대 ${p.tolerance.best}개까지 버팁니다`)
    else pros.push(`디스크 ${p.tolerance.guaranteed}개가 고장 나도 데이터가 안전합니다`)
    if (p.survivesGroupLoss === true) pros.push('케이스(연결) 하나가 통째로 빠져도 계속 동작합니다')
    if (p.survivesGroupLoss === false && p.tolerance.guaranteed > 0) cons.push('케이스(연결) 하나가 빠지면 멈춥니다. 미러 짝을 다른 케이스에 나눠 넣을 수 없는 구성입니다')
    if (p.efficiency < 0.5 - 0.01) cons.push(`전체 용량의 ${pct(p.efficiency)}만 쓸 수 있습니다`)
    if (p.unused.length) warnings.push(`${p.unused.join(', ')} 는 이 구성에 쓰지 않습니다. 고장 대비 예비 디스크로 보관하세요`)
    if (p.speed.limitedBy === 'connection') warnings.push('연결(USB 등) 대역폭이 디스크보다 먼저 막힙니다')
    if (p.level === 'stripe' && !sameSize && p.tolerance.guaranteed === 0) warnings.push('크기가 다른 디스크는 가장 작은 디스크 크기만큼만 씁니다')
    if (p.engine === 'zfs') {
      pros.push('이레이저 코딩: 데이터와 패리티를 모든 디스크에 나눠 써서 미러보다 용량을 많이 씁니다')
      pros.push('파일이 조용히 깨지는 것(비트 로트)을 검사로 찾아 고치고, 스냅샷으로 지운 파일·랜섬웨어를 되돌릴 수 있습니다')
      if (!sameSize) warnings.push('크기가 다른 디스크는 가장 작은 디스크 크기만큼만 씁니다')
      const big = Math.min(...disks.map((d) => d.size)) >= 8 * TB
      if (p.parity === 1 && big && !disks.some((d) => d.ssd)) warnings.push('8TB 이상 HDD 는 복구에 하루 넘게 걸려, 그동안 하나 더 고장 나면 데이터를 잃습니다. RAID-Z2 를 권합니다')
      cons.push('디스크를 나중에 하나씩 늘리기 어렵습니다. 처음부터 필요한 개수로 만드세요')
    }
    const unavailable = p.engine === 'zfs' && !opts.zfs ? 'OpenZFS 가 설치되어 있지 않습니다' : undefined
    plans.push({ ...p, title, summary, pros, cons, warnings, ...(unavailable ? { unavailable } : {}) })
  }

  if (n === 1) {
    const r = evaluate('single', 'concat', single, [], disks)
    add(r, '디스크 1개 그대로', '디스크 하나를 포맷해 그대로 씁니다. 중복 저장이 없습니다.')
  }

  if (n >= 2 && n <= 3) {
    add(evaluate('mirror', 'mirror', single, [], disks), n === 2 ? '미러링 (RAID 1)' : '3중 미러링 (RAID 1)', `${n}개 디스크에 같은 데이터를 똑같이 저장합니다.`)
  }
  if (n >= 4) {
    const r = makeLegs(disks, 2)
    add(evaluate('raid10', 'stripe', r.legs, r.unused, disks), 'RAID 10', `디스크 2개씩 미러 ${r.legs.length}쌍을 만들고, 그 미러들을 스트라이프로 묶습니다.`)
  }
  if (n >= 6) {
    const r = makeLegs(disks, 3)
    add(evaluate('raid10x3', 'stripe', r.legs, r.unused, disks), 'RAID 10 (3중 미러)', `디스크 3개씩 미러 ${r.legs.length}묶음을 만들고, 그 미러들을 스트라이프로 묶습니다.`)
  }
  // 이레이저 코딩 (OpenZFS RAID-Z). 패리티보다 데이터 디스크가 적으면 미러보다 나을 게 없어 뺀다
  if (n >= 3) add(evaluateZ(1, disks), 'RAID-Z1 (이레이저 코딩, 패리티 1)', `${n}개 디스크에 데이터와 패리티를 나눠 씁니다. 1개가 고장 나도 버팁니다.`)
  if (n >= 4) add(evaluateZ(2, disks), 'RAID-Z2 (이레이저 코딩, 패리티 2)', `${n}개 디스크에 데이터와 패리티 2개를 나눠 씁니다. 아무 디스크 2개가 고장 나도 버팁니다.`)
  if (n >= 6) add(evaluateZ(3, disks), 'RAID-Z3 (이레이저 코딩, 패리티 3)', `${n}개 디스크에 데이터와 패리티 3개를 나눠 씁니다. 아무 디스크 3개가 고장 나도 버팁니다.`)
  if (n >= 2) {
    add(evaluate('stripe', 'stripe', single, [], disks), '스트라이프 (RAID 0)', `${n}개 디스크에 데이터를 나눠 동시에 읽고 씁니다.`)
    const concat = evaluate('concat', 'concat', single, [], disks)
    const stripeCap = plans.find((p) => p.id === 'stripe')!.capacity
    if (concat.capacity > stripeCap * 1.02) add(concat, '연결 (JBOD)', '디스크를 이어 붙여 모든 용량을 하나로 씁니다.')
  }

  // 우선순위별 순서
  const safety = (p: Plan) => p.tolerance.guaranteed * 100 + (p.survivesGroupLoss ? 50 : 0) + p.tolerance.best
  const order = (cmp: (a: Plan, b: Plan) => number) => [...plans].sort((a, b) => Number(!!a.unavailable) - Number(!!b.unavailable) || cmp(a, b)).map((p) => p.id)
  const ranking: Record<Priority, Layout[]> = {
    safety: order((a, b) => safety(b) - safety(a) || b.capacity - a.capacity || b.speed.mbps - a.speed.mbps),
    speed: order((a, b) => b.speed.mbps - a.speed.mbps || safety(b) - safety(a) || b.capacity - a.capacity),
    capacity: order((a, b) => b.capacity - a.capacity || safety(b) - safety(a) || b.speed.mbps - a.speed.mbps),
  }
  const byId = new Map(plans.map((p) => [p.id, p]))
  const bestSafe = Object.fromEntries(
    (Object.keys(ranking) as Priority[]).map((k) => [k, ranking[k].find((id) => byId.get(id)!.tolerance.guaranteed > 0 && !byId.get(id)!.unavailable) ?? null]),
  ) as Record<Priority, Layout | null>

  const notes: string[] = []
  if (n >= 2 && groups.size === 1)
    notes.push('선택한 디스크가 모두 같은 연결(케이스/케이블)에 있습니다. 케이블이 빠지거나 케이스 전원이 나가면 어떤 구성이든 RAID 전체가 멈춥니다. 케이스 2개에 나눠 넣으면 RAID 10 이 케이스 하나가 빠져도 계속 동작합니다.')
  if (mixedType) notes.push('SSD 와 HDD 가 섞여 있습니다. 함께 묶으면 HDD 속도에 맞춰지므로 SSD 끼리, HDD 끼리 따로 만드는 것을 권장합니다.')
  if (!sameSize) notes.push('디스크 크기가 서로 다릅니다. 미러와 스트라이프는 작은 디스크 크기에 맞춰집니다.')
  if (disks.some((d) => d.groupKind === 'usb'))
    notes.push('USB 케이스에 든 디스크는 맥이 고장 징후(SMART)를 읽지 못하는 경우가 많습니다. 미러가 있는 구성을 쓰고, 중요한 자료는 따로 백업하세요.')
  if (n >= 4 && !opts.zfs)
    notes.push('이레이저 코딩(RAID-Z)은 OpenZFS 를 설치하면 만들 수 있습니다. 설치 전에는 macOS 기본 RAID(미러·RAID 10)만 만들 수 있습니다.')

  const rec = recommend(n, opts.zfs)
  const recommended = rec && byId.has(rec.id) ? rec : null
  return { disks, plans, ranking, bestSafe, recommended, notes }
}

export interface GuideRow {
  disks: number
  recommended: Layout
  title: string
  reason: string
  tolerance: number
  efficiency: number
  /** 같은 개수에서 고를 수 있는 다른 중복 저장 구성 */
  alternatives: { id: Layout; title: string; tolerance: number; efficiency: number; unavailable?: string }[]
}

/** 디스크 1~8개 권장 표 (같은 크기 HDD, 케이스 1개 가정) */
export function raidGuide(zfs: boolean, max = 8): GuideRow[] {
  const rows: GuideRow[] = []
  for (let n = 1; n <= max; n++) {
    const disks: PlanDisk[] = Array.from({ length: n }, (_, i) => ({ id: `d${i + 1}`, model: '', size: 1e12, ssd: false, bus: 'USB', group: 'case', groupLabel: '케이스', groupKind: 'usb' }))
    const r = buildPlans(disks, { zfs })
    const rec = r.plans.find((p) => p.id === r.recommended?.id)
    if (!rec || !r.recommended) continue
    rows.push({
      disks: n,
      recommended: rec.id,
      title: rec.title,
      reason: r.recommended.reason,
      tolerance: rec.tolerance.guaranteed,
      efficiency: rec.efficiency,
      alternatives: r.ranking.safety
        .map((id) => r.plans.find((p) => p.id === id)!)
        .filter((p) => p.id !== rec.id && p.tolerance.guaranteed > 0)
        .map((p) => ({ id: p.id, title: p.title, tolerance: p.tolerance.guaranteed, efficiency: p.efficiency, ...(p.unavailable ? { unavailable: p.unavailable } : {}) })),
    })
  }
  return rows
}
