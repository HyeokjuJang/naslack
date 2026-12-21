import { useEffect, useMemo, useState } from 'react'
import { CheckCircle2, Gauge, HardDrive, HardDriveDownload, ShieldCheck, Sparkles, Terminal, Zap } from 'lucide-react'
import { api } from '../../../lib/api'
import { cx, fmtSize } from '../../../lib/format'
import { Badge, Button, Field, Input, Modal, Select, Spinner } from '../../../components/ui'
import type { PhysicalDisk, PreparedOp, RaidResponse } from './types'
import { busLabel, Callout, CommandBox, errMsg } from './common'
import { OpFlow } from './OpFlow'

type Fs = 'APFS' | 'JHFS+' | 'ExFAT'
type Priority = 'safety' | 'speed' | 'capacity'
type View = 'recommended' | Priority
type Layout = 'single' | 'mirror' | 'stripe' | 'concat' | 'raid10' | 'raid10x3' | 'raidz1' | 'raidz2' | 'raidz3'

interface Connection {
  key: string
  label: string
  kind: 'usb' | 'thunderbolt' | 'internal' | 'image' | 'other'
}
interface PlanDisk {
  id: string
  model: string
  size: number
  ssd: boolean
  group: string
  groupLabel: string
}
interface Plan {
  id: Layout
  engine: 'disk' | 'appleraid' | 'zfs'
  parity?: number
  unavailable?: string
  title: string
  summary: string
  level: 'mirror' | 'stripe' | 'concat'
  legs: string[][]
  unused: string[]
  capacity: number
  efficiency: number
  tolerance: { guaranteed: number; best: number }
  survivesGroupLoss: boolean | null
  speed: { factor: number; mbps: number; limitedBy: 'disks' | 'connection' }
  pros: string[]
  cons: string[]
  warnings: string[]
}
interface PlanResult {
  disks: PlanDisk[]
  plans: Plan[]
  ranking: Record<Priority, Layout[]>
  bestSafe: Record<Priority, Layout | null>
  recommended: { id: Layout; reason: string } | null
  notes: string[]
}

const PRIORITIES: { v: View; label: string; icon: React.ReactNode; desc: string }[] = [
  { v: 'recommended', label: '권장', icon: <Sparkles className="w-4 h-4" />, desc: '이 디스크 개수에서 가장 균형 좋은 구성을 먼저 보여 줍니다.' },
  { v: 'safety', label: '안정성 우선', icon: <ShieldCheck className="w-4 h-4" />, desc: '디스크나 케이스가 고장 나도 데이터를 지키는 구성부터 보여 줍니다.' },
  { v: 'speed', label: '속도 우선', icon: <Zap className="w-4 h-4" />, desc: '읽고 쓰는 속도가 빠른 구성부터 보여 줍니다.' },
  { v: 'capacity', label: '용량 우선', icon: <HardDriveDownload className="w-4 h-4" />, desc: '쓸 수 있는 용량이 큰 구성부터 보여 줍니다.' },
]

const FS_OPTIONS: { v: Fs; label: string }[] = [
  { v: 'APFS', label: 'APFS — 최신 macOS 기본 (SSD 에 적합)' },
  { v: 'JHFS+', label: 'Mac OS 확장 (저널링) — HDD 에 적합' },
  { v: 'ExFAT', label: 'ExFAT — Windows 호환 (NAS 용 비권장)' },
]

/** 직접 고를 수 있는 묶음 이름 (자동 판별이 틀렸을 때) */
const MANUAL_GROUPS = ['케이스 A', '케이스 B', '케이스 C', '케이스 D']

/** ZFS 풀 이름 규칙 (영문으로 시작, 영문·숫자·_.-) */
const ZPOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/
const VOLUME_NAME_RE = /^[\p{L}\p{N}_.][\p{L}\p{N} _.-]{0,47}$/u

/** 1GbE 실사용 속도 */
const NETWORK_MBPS = 115

export function RaidWizard({ open, onClose, disks, onStarted }: { open: boolean; onClose: () => void; disks: PhysicalDisk[]; onStarted: (r: PreparedOp) => void }) {
  const [step, setStep] = useState<0 | 1 | 2 | 3>(0)
  const [manual, setManual] = useState<{ path: string; run: string; pool: string } | null>(null)
  const [sel, setSel] = useState<string[]>([])
  const [conns, setConns] = useState<Record<string, Connection> | null>(null)
  const [groups, setGroups] = useState<Record<string, string>>({})
  const [priority, setPriority] = useState<View>('recommended')
  const [result, setResult] = useState<PlanResult | null>(null)
  const [planErr, setPlanErr] = useState<string | null>(null)
  const [chosen, setChosen] = useState<Layout | null>(null)
  const [fs, setFs] = useState<Fs>('APFS')
  const [name, setName] = useState('NAS')
  const eligible = disks.filter((d) => d.eligibleForRaid)
  const others = disks.filter((d) => !d.eligibleForRaid)

  useEffect(() => {
    if (!open) return
    setConns(null)
    api
      .get<{ connections: Record<string, Connection> }>('/admin/storage/connections?fresh=1')
      .then((r) => setConns(r.connections))
      .catch(() => setConns({}))
  }, [open])

  const labelOf = (id: string) => groups[id] ?? conns?.[id]?.label ?? '알 수 없는 연결'
  const groupChoices = useMemo(() => {
    const auto = [...new Set(eligible.map((d) => conns?.[d.id]?.label).filter(Boolean) as string[])]
    return [...auto, ...MANUAL_GROUPS.filter((g) => !auto.includes(g))]
  }, [eligible, conns])

  const close = () => {
    setStep(0)
    setSel([])
    setGroups({})
    setResult(null)
    setChosen(null)
    setManual(null)
    onClose()
  }
  const toggle = (id: string) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]))

  const loadPlans = async () => {
    setStep(1)
    setResult(null)
    setPlanErr(null)
    try {
      // 자동 판별과 다르게 고친 디스크만 보낸다
      const overrides = Object.fromEntries(sel.filter((id) => groups[id] && groups[id] !== conns?.[id]?.label).map((id) => [id, groups[id]]))
      const r = await api.post<PlanResult>('/admin/storage/raid/plans', { disks: sel, groups: overrides })
      setResult(r)
      setChosen(orderOf(r, priority).find((p) => !p.unavailable)?.id ?? null)
      // HDD 만 고르면 HFS+ 가 무난하고, SSD 가 있으면 APFS
      setFs(r.disks.every((d) => !d.ssd) ? 'JHFS+' : 'APFS')
    } catch (e) {
      setPlanErr(errMsg(e))
    }
  }

  const changePriority = (p: View) => {
    setPriority(p)
    if (result) setChosen(orderOf(result, p).find((x) => !x.unavailable)?.id ?? null)
  }

  const plan = result?.plans.find((p) => p.id === chosen) ?? null
  const ordered = result ? orderOf(result, priority) : []
  const top = ordered.find((p) => !p.unavailable)
  const safePick = result?.bestSafe[priority === 'recommended' ? 'safety' : priority] ?? null
  const isZfs = plan?.engine === 'zfs'
  const nameOk = isZfs ? ZPOOL_NAME_RE.test(name.trim()) : VOLUME_NAME_RE.test(name.trim())

  const runOp = (dryRun: boolean, confirm?: string) => {
    if (!plan) throw new Error('구성을 고르세요')
    const nm = name.trim()
    if (plan.engine === 'disk') return api.post<PreparedOp>('/admin/storage/raid/single', { name: nm, fs, disk: plan.legs[0][0], dryRun, confirm })
    if (plan.engine === 'zfs') return api.post<PreparedOp>('/admin/storage/raid/zpool', { name: nm, parity: plan.parity, disks: plan.legs.flat(), dryRun, confirm })
    return api.post<PreparedOp>('/admin/storage/raid/build', { name: nm, fs, level: plan.level, legs: plan.legs, dryRun, confirm })
  }

  return (
    <Modal open={open} onClose={close} title="새 RAID 만들기" width="max-w-3xl">
      {step === 0 && (
        <div className="space-y-4">
          <Callout level="error">
            <b>선택한 디스크의 모든 데이터가 지워집니다.</b> 필요한 파일은 먼저 다른 곳에 백업하세요.
          </Callout>
          <div className="text-sm text-slate-600">
            쓸 외장 디스크를 고르세요. 1개면 그대로 포맷하고, 2개부터는 개수에 맞는 RAID 를 권해 드립니다(4개부터는 이레이저 코딩 RAID-Z). 디스크가 어느 케이스(케이블)에 연결됐는지는 자동으로 알아내며, 틀리면 직접 고칠 수 있습니다. 같은 케이스에 든 디스크는 같은 이름으로 두세요.
          </div>
          {eligible.length === 0 && <Callout level="warning">사용할 수 있는 외장 디스크가 없습니다. 디스크를 연결한 뒤 새로 고치세요.</Callout>}
          <div className="space-y-2">
            {eligible.map((d) => {
              const on = sel.includes(d.id)
              return (
                <div key={d.id} className={cx('flex flex-wrap items-center gap-3 border rounded-lg px-3 py-2.5', on ? 'border-indigo-400 bg-indigo-50/50' : 'border-slate-200')}>
                  <label className="flex items-center gap-3 min-w-0 flex-1 cursor-pointer">
                    <input type="checkbox" checked={on} onChange={() => toggle(d.id)} />
                    <HardDrive className="w-5 h-5 text-indigo-500 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-slate-900 flex items-center gap-1.5">
                        {d.model} <Badge color={d.solidState ? 'sky' : 'slate'}>{d.solidState ? 'SSD' : 'HDD'}</Badge>
                      </div>
                      <div className="text-xs text-slate-500">
                        <span className="font-mono">{d.id}</span> · {fmtSize(d.size)} · {busLabel(d.bus)}
                        {d.partitions.some((p) => p.volumes.length) && (
                          <span className="text-rose-600"> · 지워질 볼륨: {d.partitions.flatMap((p) => p.volumes.map((v) => v.name || v.id)).join(', ')}</span>
                        )}
                      </div>
                    </div>
                  </label>
                  <div className="flex items-center gap-1.5 text-xs text-slate-500">
                    연결
                    {conns === null ? (
                      <Spinner className="w-4 h-4" />
                    ) : (
                      <Select className="!py-1 !text-xs max-w-48" value={labelOf(d.id)} onChange={(e) => setGroups((g) => ({ ...g, [d.id]: e.target.value }))}>
                        {[...new Set([labelOf(d.id), ...groupChoices])].map((g) => (
                          <option key={g} value={g}>
                            {g}
                          </option>
                        ))}
                      </Select>
                    )}
                  </div>
                </div>
              )
            })}
            {others.map((d) => (
              <div key={d.id} className="flex items-center gap-3 border border-slate-100 rounded-lg px-3 py-2 opacity-60">
                <input type="checkbox" disabled />
                <HardDrive className="w-5 h-5 text-slate-300" />
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-slate-600">
                    {d.model} <span className="font-mono text-xs">{d.id}</span> · {fmtSize(d.size)}
                  </div>
                  <div className="text-xs text-slate-400">{d.ineligibleReason}</div>
                </div>
              </div>
            ))}
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={close}>
              취소
            </Button>
            <Button disabled={sel.length < 1 || conns === null} onClick={loadPlans}>
              다음 ({sel.length}개 선택)
            </Button>
          </div>
        </div>
      )}

      {step === 1 && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {PRIORITIES.map((p) => (
              <button
                key={p.v}
                onClick={() => changePriority(p.v)}
                className={cx(
                  'border rounded-lg px-3 py-2 text-left transition-colors',
                  priority === p.v ? 'border-indigo-500 bg-indigo-50 text-indigo-800' : 'border-slate-200 hover:bg-slate-50 text-slate-700',
                )}
              >
                <div className="flex items-center gap-1.5 text-sm font-semibold">
                  {p.icon} {p.label}
                </div>
                <div className="text-xs text-slate-500 mt-0.5 hidden sm:block">{p.desc}</div>
              </button>
            ))}
          </div>

          {planErr && <Callout level="error">{planErr}</Callout>}
          {!result && !planErr && <Spinner className="m-6" />}
          {result && (
            <>
              {result.notes.map((n, i) => (
                <Callout key={i} level={i === result.notes.length - 1 ? 'info' : 'warning'}>
                  {n}
                </Callout>
              ))}
              {priority === 'recommended' && result.recommended && (
                <Callout level="info">
                  <b>디스크 {result.disks.length}개 권장: {result.plans.find((p) => p.id === result.recommended!.id)?.title}</b> — {result.recommended.reason}
                </Callout>
              )}
              {top && top.tolerance.guaranteed === 0 && safePick && result.disks.length > 1 && (
                <Callout level="warning">
                  1순위 구성은 중복 저장이 없어 디스크 하나만 고장 나도 전체 데이터를 잃습니다. 회사 자료 원본을 둘 NAS 라면{' '}
                  <b>{result.plans.find((p) => p.id === safePick)?.title}</b> 을(를) 권장합니다.
                </Callout>
              )}
              <div className="space-y-2">
                {ordered.map((p, i) => (
                  <PlanCard
                    key={p.id}
                    p={p}
                    disks={result.disks}
                    rank={i}
                    recommended={p.id === result.recommended?.id}
                    safeBest={p.id === safePick && i > 0 && p.id !== result.recommended?.id}
                    selected={chosen === p.id}
                    onSelect={() => !p.unavailable && setChosen(p.id)}
                  />
                ))}
              </div>
              {plan && (
                <div className="grid sm:grid-cols-2 gap-3 pt-1">
                  <Field
                    label={isZfs ? 'ZFS 풀 이름' : plan.engine === 'disk' ? '볼륨 이름' : 'RAID 이름'}
                    hint={nameOk ? `/Volumes/${name.trim()} 로 마운트됩니다` : isZfs ? '영문으로 시작, 영문·숫자·_.- 만, 최대 48자' : '문자/숫자/공백/._- 만, 최대 48자'}
                  >
                    <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={plan.legs.some((l) => l.length > 1) ? 44 : 48} />
                  </Field>
                  {isZfs ? (
                    <div className="text-xs text-slate-500 self-end pb-2">
                      ZFS 는 자체 파일시스템을 씁니다 (압축 켬, 대소문자 구분 안 함 — macOS 와 같음). 매일 스냅샷과 매주 전체 검사가 함께 설정됩니다.
                    </div>
                  ) : (
                  <Field label="파일시스템">
                    <Select className="w-full" value={fs} onChange={(e) => setFs(e.target.value as Fs)}>
                      {FS_OPTIONS.map((o) => (
                        <option key={o.v} value={o.v}>
                          {o.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  )}
                </div>
              )}
            </>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setStep(0)}>
              이전
            </Button>
            <Button disabled={!plan || !nameOk} onClick={() => setStep(2)}>
              명령 미리보기
            </Button>
          </div>
        </div>
      )}

      {step === 2 && plan && (
        <OpFlow
          run={runOp}
          onBack={() => setStep(1)}
          onCancel={close}
          onDone={(r) => {
            if (r.manual) {
              setManual({ ...r.manual, pool: name.trim() })
              setStep(3)
              return
            }
            onStarted(r)
            close()
          }}
        />
      )}

      {step === 3 && manual && <ManualStep manual={manual} onClose={close} />}
    </Modal>
  )
}

function PlanCard({
  p,
  disks,
  rank,
  recommended,
  safeBest,
  selected,
  onSelect,
}: {
  p: Plan
  disks: PlanDisk[]
  rank: number
  recommended: boolean
  safeBest: boolean
  selected: boolean
  onSelect: () => void
}) {
  const by = new Map(disks.map((d) => [d.id, d]))
  const nested = p.engine === 'appleraid' && p.legs.some((l) => l.length > 1)
  const danger = p.tolerance.guaranteed === 0
  const off = !!p.unavailable
  return (
    <label
      className={cx(
        'block border rounded-lg px-3 py-3',
        off ? 'border-slate-200 bg-slate-50/60 cursor-not-allowed' : 'cursor-pointer',
        selected ? 'border-indigo-500 bg-indigo-50/50 ring-1 ring-indigo-200' : !off && 'border-slate-200 hover:bg-slate-50',
      )}
    >
      <div className={cx('flex items-start gap-3', off && 'opacity-70')}>
        <input type="radio" name="raidplan" className="mt-1" checked={selected} disabled={off} onChange={onSelect} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-slate-900">{p.title}</span>
            {recommended && <Badge color="indigo">권장</Badge>}
            {rank === 0 && !recommended && !off && <Badge color="slate">1순위</Badge>}
            {p.engine === 'zfs' && <Badge color="sky">이레이저 코딩 · OpenZFS</Badge>}
            {off && <Badge color="amber">{p.unavailable}</Badge>}
            {safeBest && <Badge color="green">안전한 구성 중 1순위</Badge>}
            {danger && <Badge color="rose">중복 저장 없음</Badge>}
          </div>
          <div className="text-sm text-slate-600 mt-0.5">{p.summary}</div>
          {off && <div className="text-xs text-amber-700 mt-1">저장소 → RAID 아래 'OpenZFS' 안내대로 설치하면 고를 수 있습니다.</div>}

          <div className="grid grid-cols-3 gap-2 mt-2.5">
            <Metric icon={<HardDriveDownload className="w-3.5 h-3.5" />} label="쓸 수 있는 용량" value={fmtSize(p.capacity)} sub={`전체의 ${Math.round(p.efficiency * 100)}%`} />
            <Metric
              icon={<ShieldCheck className="w-3.5 h-3.5" />}
              label="고장에 버팀"
              value={danger ? '없음' : `디스크 ${p.tolerance.guaranteed}개`}
              sub={p.survivesGroupLoss === true ? '케이스 하나 빠져도 동작' : p.survivesGroupLoss === false ? '케이스 빠지면 멈춤' : '케이스 1개 사용'}
              tone={danger ? 'bad' : p.survivesGroupLoss ? 'good' : undefined}
            />
            <Metric
              icon={<Gauge className="w-3.5 h-3.5" />}
              label="추정 속도 (쓰기)"
              value={`약 ${p.speed.mbps}MB/s`}
              sub={`디스크 1개의 ${p.speed.factor}배${p.speed.limitedBy === 'connection' ? ' · 연결에서 막힘' : ''}`}
            />
          </div>

          <div className="mt-2.5 flex flex-wrap gap-1.5 text-xs">
            {nested
              ? p.legs.map((l, i) => (
                  <span key={i} className="border border-slate-200 bg-white rounded-md px-2 py-1">
                    <span className="text-slate-500">미러 {i + 1}: </span>
                    {l.map((id, j) => (
                      <span key={id}>
                        {j > 0 && ' + '}
                        <span className="font-mono">{id}</span>
                        <span className="text-slate-400"> ({by.get(id)?.groupLabel})</span>
                      </span>
                    ))}
                  </span>
                ))
              : p.legs.flat().map((id) => (
                  <span key={id} className="border border-slate-200 bg-white rounded-md px-2 py-1">
                    <span className="font-mono">{id}</span> <span className="text-slate-400">({by.get(id)?.groupLabel})</span>
                  </span>
                ))}
            {p.unused.map((id) => (
              <span key={id} className="border border-dashed border-slate-300 rounded-md px-2 py-1 text-slate-400">
                <span className="font-mono">{id}</span> 사용 안 함
              </span>
            ))}
          </div>

          <ul className="mt-2 text-xs space-y-0.5">
            {p.pros.map((x, i) => (
              <li key={`p${i}`} className="text-emerald-700">
                ✓ {x}
              </li>
            ))}
            {p.cons.map((x, i) => (
              <li key={`c${i}`} className="text-rose-700">
                ✕ {x}
              </li>
            ))}
            {p.warnings.map((x, i) => (
              <li key={`w${i}`} className="text-amber-700">
                ! {x}
              </li>
            ))}
            {p.speed.mbps > NETWORK_MBPS && (
              <li className="text-slate-500">
                · 사무실 1GbE 네트워크로 접속하면 약 {NETWORK_MBPS}MB/s 가 한계라, 그보다 빠른 차이는 맥미니 안에서 작업할 때만 체감됩니다
              </li>
            )}
          </ul>
        </div>
      </div>
    </label>
  )
}

function Metric({ icon, label, value, sub, tone }: { icon: React.ReactNode; label: string; value: string; sub: string; tone?: 'good' | 'bad' }) {
  return (
    <div className="bg-white border border-slate-200 rounded-md px-2 py-1.5 min-w-0">
      <div className="text-[11px] text-slate-500 flex items-center gap-1">
        {icon}
        {label}
      </div>
      <div className={cx('text-sm font-semibold truncate', tone === 'bad' ? 'text-rose-700' : 'text-slate-900')}>{value}</div>
      <div className={cx('text-[11px] truncate', tone === 'good' ? 'text-emerald-700' : tone === 'bad' ? 'text-rose-600' : 'text-slate-500')}>{sub}</div>
    </div>
  )
}

/** 추천 순서: '권장' 은 권장 구성을 맨 앞에 두고 나머지는 안정성 순 */
function orderOf(r: PlanResult, v: View): Plan[] {
  const ids = v === 'recommended' ? r.ranking.safety : r.ranking[v]
  const list = ids.map((id) => r.plans.find((p) => p.id === id)!).filter(Boolean)
  if (v !== 'recommended' || !r.recommended) return list
  const rec = list.find((p) => p.id === r.recommended!.id)
  return rec ? [rec, ...list.filter((p) => p !== rec)] : list
}

/** ZFS 풀: 서버가 써 둔 스크립트를 관리자가 터미널에서 sudo 로 돌린다. 풀이 생기면 알려 준다 */
function ManualStep({ manual, onClose }: { manual: { path: string; run: string; pool: string }; onClose: () => void }) {
  const [found, setFound] = useState(false)
  useEffect(() => {
    if (found) return
    const t = setInterval(() => {
      api
        .get<RaidResponse>('/admin/storage/raid')
        .then((r) => r.zfs.pools.some((p) => p.name === manual.pool) && setFound(true))
        .catch(() => {})
    }, 5000)
    return () => clearInterval(t)
  }, [found, manual.pool])
  return (
    <div className="space-y-4">
      {found ? (
        <Callout level="info">
          <div className="font-semibold flex items-center gap-1.5">
            <CheckCircle2 className="w-4 h-4 text-emerald-600" /> ZFS 풀 '{manual.pool}' 이(가) 만들어졌습니다
          </div>
          <div className="mt-1">
            /Volumes/{manual.pool} 에 마운트됐습니다. 저장소 → <b>저장 위치</b>에서 이곳을 NAS 저장 위치로 지정하세요. 매일 새벽 2시 스냅샷, 매주 일요일 새벽 4시 전체 검사가 돕니다.
          </div>
        </Callout>
      ) : (
        <>
          <div className="text-sm text-slate-700 flex items-start gap-2">
            <Terminal className="w-4 h-4 mt-0.5 shrink-0 text-slate-500" />
            <div>
              ZFS 풀은 맥 관리자 권한이 있어야 만들 수 있어서, 스크립트를 저장해 두었습니다. 맥미니의 <b>터미널</b>을 열고 아래 명령을 붙여 넣은 뒤 맥 로그인 암호를
              입력하세요. 스크립트는 디스크가 그대로인지 먼저 확인하고, 다르면 아무것도 바꾸지 않고 멈춥니다.
            </div>
          </div>
          <CommandBox command={manual.run} />
          <div className="text-xs text-slate-500 flex items-center gap-2">
            <Spinner className="w-3.5 h-3.5" /> 풀이 생기면 이 화면이 자동으로 알려 드립니다 (5초마다 확인).
          </div>
        </>
      )}
      <div className="flex justify-end">
        <Button variant={found ? 'primary' : 'secondary'} onClick={onClose}>
          {found ? '완료' : '닫기'}
        </Button>
      </div>
    </div>
  )
}
