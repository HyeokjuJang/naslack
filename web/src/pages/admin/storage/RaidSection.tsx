import { useEffect, useState } from 'react'
import { Camera, Database, HardDrive, Layers, ListOrdered, Plus, RefreshCw, Terminal, Trash2, Wrench } from 'lucide-react'
import { api, qs } from '../../../lib/api'
import { cx, fmtDateTime, fmtSize, fromNow } from '../../../lib/format'
import { Badge, Button, Empty, Field, Modal, Select, Spinner, toast } from '../../../components/ui'
import type { PhysicalDisk, PreparedOp, RaidMember, RaidOpLog, RaidResponse, RaidSet, ZfsVdev } from './types'
import { busLabel, Callout, Card, CommandBox, errMsg, raidTypeLabel, StatusBadge, UsageBar } from './common'
import { OpFlow } from './OpFlow'
import { RaidWizard } from './RaidWizard'

type Action =
  | { kind: 'add'; set: RaidSet; role: 'member' | 'spare' }
  | { kind: 'repair'; set: RaidSet }
  | { kind: 'remove'; set: RaidSet; member: RaidMember }
  | { kind: 'delete'; set: RaidSet }

export function RaidSection({
  data,
  disks,
  loading,
  onReload,
  onStarted,
}: {
  data: RaidResponse
  disks: PhysicalDisk[]
  loading: boolean
  onReload: () => void
  onStarted: (r: PreparedOp) => void
}) {
  const [wizard, setWizard] = useState(false)
  const [action, setAction] = useState<Action | null>(null)
  const busy = data.activeOp !== null
  const started = (r: PreparedOp) => {
    setAction(null)
    onStarted(r)
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="text-sm text-slate-600 flex-1 min-w-60">디스크 1개 포맷, macOS 기본 RAID(미러·RAID 10), 이레이저 코딩(OpenZFS RAID-Z)을 만들고 관리합니다.</div>
        <Button size="sm" variant="secondary" icon={<RefreshCw className="w-4 h-4" />} loading={loading} onClick={onReload}>
          새로 고침
        </Button>
        <Button size="sm" icon={<Plus className="w-4 h-4" />} disabled={busy} onClick={() => setWizard(true)}>
          새 RAID 만들기
        </Button>
      </div>
      <RaidGuide />
      {busy && <Callout level="info">RAID 작업 #{data.activeOp} 이 진행 중입니다. 끝날 때까지 다른 RAID 작업은 할 수 없습니다.</Callout>}
      {data.errors.map((e, i) => (
        <Callout key={i} level="warning">
          {e}
        </Callout>
      ))}

      {data.appleRaid.length === 0 ? (
        <div className="border border-dashed border-slate-300 rounded-xl">
          <Empty icon={<Layers className="w-10 h-10" />} title="macOS 기본 RAID 세트가 없습니다">
            외장 디스크를 연결한 뒤 "새 RAID 만들기"를 누르면 디스크 개수에 맞는 구성을 권해 드립니다. 이레이저 코딩(RAID-Z) 풀은 아래 OpenZFS 칸에 보입니다.
          </Empty>
        </div>
      ) : (
        data.appleRaid
          .filter((s) => !s.parentUuid)
          .map((s) => <RaidCard key={s.uuid} s={s} kids={data.appleRaid.filter((c) => c.parentUuid === s.uuid)} busy={busy} onAction={setAction} />)
      )}

      <Callout level="info">{data.note}</Callout>

      <OpLogList ops={data.ops} />

      <ZfsSection zfs={data.zfs} onReload={onReload} />

      <RaidWizard open={wizard} onClose={() => setWizard(false)} disks={disks} onStarted={onStarted} />
      {action && <ActionModal action={action} disks={disks} onClose={() => setAction(null)} onDone={started} />}
    </div>
  )
}

function RaidCard({ s, kids = [], nested = false, busy, onAction }: { s: RaidSet; kids?: RaidSet[]; nested?: boolean; busy: boolean; onAction: (a: Action) => void }) {
  const vol = nested ? undefined : (s.volumes.find((v) => v.mountPoint) ?? s.volumes[0])
  const kidsBad = kids.some((k) => !/^online$/i.test(k.status))
  const degraded = !/^online$/i.test(s.status) || kidsBad
  const protectedSet = s.hasStorageRoot || s.hasDataDir
  const typeLabel = kids.length ? `RAID 10 (미러 ${kids.length}개를 ${s.type === 'Concat' ? '연결' : '스트라이프'})` : raidTypeLabel(s.type)
  return (
    <div className={cx('border rounded-xl bg-white', degraded ? 'border-amber-300' : 'border-slate-200', nested && 'rounded-lg')}>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3 border-b border-slate-100">
        <Layers className="w-5 h-5 text-indigo-500" />
        <div className="min-w-0">
          <div className="font-semibold text-slate-900">{s.name}</div>
          <div className="text-xs text-slate-500">
            {typeLabel} · {s.size ? fmtSize(s.size) : '-'}
            {s.deviceNode && (
              <>
                {' '}
                · <span className="font-mono">{s.deviceNode}</span>
              </>
            )}
            {s.rebuild && s.type === 'Mirror' && ` · 자동 재구축 ${/auto/i.test(s.rebuild) ? '켜짐' : '꺼짐'}`}
          </div>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <StatusBadge status={kidsBad && /^online$/i.test(s.status) ? 'Degraded' : s.status} progress={s.rebuildProgress} />
          {s.hasStorageRoot && !nested && <Badge color="indigo">NAS 저장 위치</Badge>}
          {s.hasDataDir && !nested && <Badge color="indigo">NASlack DB</Badge>}
        </div>
      </div>
      <div className="px-4 py-3 space-y-3">
        {s.rebuildProgress !== null && (
          <div>
            <div className="text-xs text-sky-700 mb-1">재구축 진행 중 — 끝날 때까지 디스크를 분리하지 마세요</div>
            <div className="h-2 rounded-full bg-sky-100 overflow-hidden">
              <div className="h-full bg-sky-500" style={{ width: `${s.rebuildProgress}%` }} />
            </div>
          </div>
        )}
        {vol && (
          <div className="grid sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-x-4 items-center">
            <div className="text-sm min-w-0">
              <div className="font-medium text-slate-800 truncate">{vol.name || vol.id}</div>
              <div className="text-xs text-slate-400 font-mono truncate">
                {vol.mountPoint ?? '마운트 안 됨'} {vol.fsType ? `· ${vol.fsType.toUpperCase()}` : ''}
              </div>
            </div>
            <UsageBar used={vol.used} total={vol.total} />
          </div>
        )}
        {kids.length > 0 && (
          <div className="space-y-2">
            {kidsBad && (
              <Callout level="warning">
                미러 일부의 디스크가 빠졌지만 남은 디스크로 계속 동작하고 있습니다. 케이블이나 케이스 전원이 빠진 경우 다시 연결하면 자동으로 다시 맞춥니다. 디스크가 고장 났다면 해당 미러에서 "미러 복구"를 누르세요.
              </Callout>
            )}
            {kids.map((k) => (
              <RaidCard key={k.uuid} s={k} nested busy={busy} onAction={onAction} />
            ))}
          </div>
        )}
        {kids.length === 0 && (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-xs text-slate-500 text-left">
              <th className="font-medium py-1">구성 디스크</th>
              <th className="font-medium py-1">역할</th>
              <th className="font-medium py-1">상태</th>
              <th className="py-1" />
            </tr>
          </thead>
          <tbody>
            {[...s.members, ...s.spares].map((m, i) => {
              const canRemove = s.type === 'Mirror' && (m.role === 'spare' || !protectedSet || !/^(online|rebuilding)$/i.test(m.status))
              return (
                <tr key={(m.uuid ?? m.device ?? '') + i} className="border-t border-slate-100">
                  <td className="py-1.5">
                    <div className="font-mono text-xs">{m.device ?? '(연결 안 됨)'}</div>
                    <div className="text-xs text-slate-500">{m.disk ? `${m.disk.model} · ${fmtSize(m.disk.size)} · ${busLabel(m.disk.bus)}` : m.uuid}</div>
                  </td>
                  <td className="py-1.5 text-xs">{m.role === 'spare' ? '스페어' : '멤버'}</td>
                  <td className="py-1.5">
                    <StatusBadge status={m.status} progress={m.progress} />
                  </td>
                  <td className="py-1.5 text-right">
                    {canRemove && (
                      <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAction({ kind: 'remove', set: s, member: m })}>
                        제거
                      </Button>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          {s.type !== 'Stripe' && !kids.length && (
            <Button size="sm" variant="secondary" icon={<Plus className="w-4 h-4" />} disabled={busy} onClick={() => onAction({ kind: 'add', set: s, role: 'member' })}>
              멤버 추가
            </Button>
          )}
          {s.type === 'Mirror' && (
            <Button size="sm" variant="secondary" icon={<HardDrive className="w-4 h-4" />} disabled={busy} onClick={() => onAction({ kind: 'add', set: s, role: 'spare' })}>
              스페어 추가
            </Button>
          )}
          {s.type === 'Mirror' && (
            <Button size="sm" variant={degraded ? 'primary' : 'secondary'} icon={<Wrench className="w-4 h-4" />} disabled={busy} onClick={() => onAction({ kind: 'repair', set: s })}>
              미러 복구
            </Button>
          )}
          <div className="flex-1" />
          {!nested && (
          <Button
            size="sm"
            variant="ghost"
            className="text-rose-600 hover:bg-rose-50"
            icon={<Trash2 className="w-4 h-4" />}
            disabled={busy || protectedSet}
            title={protectedSet ? '저장 위치/DB 가 있는 RAID 는 삭제할 수 없습니다' : undefined}
            onClick={() => onAction({ kind: 'delete', set: s })}
          >
            {kids.length ? 'RAID 10 전체 삭제' : 'RAID 삭제'}
          </Button>
          )}
        </div>
        {degraded && s.type === 'Mirror' && (
          <Callout level="warning">
            미러가 정상 상태가 아닙니다. 고장 난 디스크를 새 외장 디스크로 교체한 뒤 "미러 복구"를 누르세요. 스페어가 있고 자동 재구축이 켜져 있으면 자동으로 복구가 시작됩니다.
          </Callout>
        )}
      </div>
    </div>
  )
}

function ActionModal({ action, disks, onClose, onDone }: { action: Action; disks: PhysicalDisk[]; onClose: () => void; onDone: (r: PreparedOp) => void }) {
  const eligible = disks.filter((d) => d.eligibleForRaid)
  const [disk, setDisk] = useState(eligible[0]?.id ?? '')
  const [picked, setPicked] = useState(action.kind === 'delete' || action.kind === 'remove')
  const s = action.set
  const title =
    action.kind === 'add'
      ? `${s.name} — ${action.role === 'spare' ? '스페어 추가' : '멤버 추가'}`
      : action.kind === 'repair'
        ? `${s.name} — 미러 복구`
        : action.kind === 'remove'
          ? `${s.name} — ${action.member.role === 'spare' ? '스페어' : '멤버'} 제거`
          : `RAID 삭제 — ${s.name}`
  const run = (dryRun: boolean, confirm?: string) => {
    const u = encodeURIComponent(s.uuid)
    switch (action.kind) {
      case 'add':
        return api.post<PreparedOp>(`/admin/storage/raid/${u}/members`, { disk, role: action.role, dryRun, confirm })
      case 'repair':
        return api.post<PreparedOp>(`/admin/storage/raid/${u}/repair`, { disk, dryRun, confirm })
      case 'remove': {
        const m = action.member.device ?? action.member.uuid ?? ''
        return api.del<PreparedOp>(`/admin/storage/raid/${u}/members/${encodeURIComponent(m)}${qs({ dryRun: dryRun ? 1 : 0, confirm })}`)
      }
      case 'delete':
        return api.del<PreparedOp>(`/admin/storage/raid/${u}${qs({ dryRun: dryRun ? 1 : 0, confirm })}`)
    }
  }
  return (
    <Modal open onClose={onClose} title={title} width="max-w-xl">
      {!picked ? (
        <div className="space-y-4">
          <div className="text-sm text-slate-600">
            {action.kind === 'repair'
              ? '고장 난 멤버를 대신할 새 외장 디스크를 선택하세요. 선택한 디스크의 데이터는 모두 지워지고 미러 데이터로 재구축됩니다.'
              : action.kind === 'add' && action.role === 'spare'
                ? '스페어 디스크는 평소에는 쉬다가, 멤버가 고장 나면 자동으로 대신합니다.'
                : '세트에 추가할 외장 디스크를 선택하세요.'}
          </div>
          {eligible.length === 0 ? (
            <Callout level="warning">사용할 수 있는 외장 디스크가 없습니다. 새 디스크를 연결한 뒤 새로 고침하세요.</Callout>
          ) : (
            <Field label="디스크 (모든 데이터가 지워짐)">
              <Select className="w-full" value={disk} onChange={(e) => setDisk(e.target.value)}>
                {eligible.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.id} — {d.model} · {fmtSize(d.size)} · {busLabel(d.bus)}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>
              취소
            </Button>
            <Button disabled={!disk} onClick={() => setPicked(true)}>
              명령 미리보기
            </Button>
          </div>
        </div>
      ) : (
        <OpFlow run={run} onDone={onDone} onCancel={onClose} onBack={action.kind === 'add' || action.kind === 'repair' ? () => setPicked(false) : undefined} />
      )}
    </Modal>
  )
}

function OpLogList({ ops }: { ops: RaidOpLog[] }) {
  const [open, setOpen] = useState<number | null>(null)
  if (!ops.length) return null
  const color = { queued: 'slate', running: 'sky', done: 'green', error: 'rose' } as const
  const label = { queued: '대기', running: '실행 중', done: '완료', error: '실패' } as const
  return (
    <Card title="최근 RAID 작업" icon={<Terminal className="w-4 h-4" />}>
      <div className="divide-y divide-slate-100">
        {ops.map((o) => (
          <div key={o.jobId} className="py-2">
            <button className="w-full flex items-center gap-2 text-left text-sm" onClick={() => setOpen(open === o.jobId ? null : o.jobId)}>
              <Badge color={color[o.status]}>{label[o.status]}</Badge>
              <span className="font-medium">{o.label}</span>
              <span className="text-xs text-slate-400 font-mono truncate flex-1">{o.command}</span>
              <span className="text-xs text-slate-400" title={fmtDateTime(o.createdAt)}>
                {fromNow(o.createdAt)}
              </span>
            </button>
            {(open === o.jobId || o.status === 'running') && (
              <pre className="mt-2 bg-slate-900 text-slate-100 text-xs rounded-lg p-3 max-h-64 overflow-auto whitespace-pre-wrap">
                {o.output || o.error || '(출력 없음)'}
                {o.error && o.output ? `\n\n${o.error}` : ''}
              </pre>
            )}
          </div>
        ))}
      </div>
    </Card>
  )
}

function ZfsSection({ zfs, onReload }: { zfs: RaidResponse['zfs']; onReload: () => void }) {
  const [snapping, setSnapping] = useState(false)
  const snap = zfs.snapshots
  const anyManaged = zfs.pools.some((p) => p.managed)
  const snapNow = async () => {
    setSnapping(true)
    try {
      const r = await api.post<{ made: string[] }>('/admin/storage/zfs/snapshot')
      toast.success(r.made.length ? `스냅샷을 찍었습니다: ${r.made.join(', ')}` : '오늘 스냅샷이 이미 있습니다')
      onReload()
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setSnapping(false)
    }
  }
  return (
    <Card title="OpenZFS 풀 (이레이저 코딩)" icon={<Database className="w-4 h-4" />}>
      {!zfs.available ? (
        <ZfsInstallGuide />
      ) : zfs.pools.length === 0 ? (
        <div className="text-sm text-slate-500">
          OpenZFS 가 설치되어 있습니다. 위의 <b>새 RAID 만들기</b>에서 디스크를 4개 이상 고르면 RAID-Z2 를 권해 드립니다{zfs.error ? ` (${zfs.error})` : ''}.
        </div>
      ) : (
        <div className="space-y-3">
          {zfs.pools.map((p) => (
            <div key={p.name} className="border border-slate-200 rounded-lg p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{p.name}</span>
                <StatusBadge status={p.health} />
                <span className="text-xs text-slate-500 font-mono">{p.mountPoint ?? ''}</span>
              </div>
              <UsageBar used={p.alloc} total={p.size} className="mt-2" />
              {p.status && <div className="text-xs text-amber-700 mt-2">{p.status}</div>}
              {p.action && <div className="text-xs text-slate-500">조치: {p.action}</div>}
              {p.scan && <div className="text-xs text-slate-400">검사: {p.scan}</div>}
              {p.managed && (
                <div className="text-xs text-slate-500 mt-1">
                  NASlack 이 관리하는 풀: 매일 스냅샷 {snap?.keep ?? 14}개 보관 · 매주 일요일 새벽 4시 전체 검사. 지운 파일은{' '}
                  <span className="font-mono">{p.mountPoint ?? `/Volumes/${p.name}`}/.zfs/snapshot/</span> 아래 날짜 폴더에서 꺼낼 수 있습니다.
                </div>
              )}
              <div className="mt-2 text-xs font-mono space-y-0.5">
                {p.vdevs.map((v, i) => (
                  <Vdev key={i} v={v} depth={0} />
                ))}
              </div>
            </div>
          ))}
          {anyManaged && snap && <SnapshotBar snap={snap} snapping={snapping} onSnap={snapNow} />}
        </div>
      )}
    </Card>
  )
}

function SnapshotBar({ snap, snapping, onSnap }: { snap: NonNullable<RaidResponse['zfs']['snapshots']>; snapping: boolean; onSnap: () => void }) {
  const last = snap.last
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 border-t border-slate-100 pt-3">
      <Camera className="w-4 h-4 text-slate-400" />
      <span className="flex-1 min-w-48">
        마지막 스냅샷: {last ? `${fmtDateTime(last.at)}${last.ok ? '' : ` — 실패: ${last.error}`}` : '아직 없음'}
        {snap.keep <= 0 && ' · 매일 스냅샷이 꺼져 있습니다'}
      </span>
      <Button size="sm" variant="secondary" loading={snapping} onClick={onSnap}>
        지금 스냅샷
      </Button>
    </div>
  )
}

function Vdev({ v, depth }: { v: ZfsVdev; depth: number }) {
  return (
    <>
      <div className="flex items-center gap-2" style={{ paddingLeft: depth * 16 }}>
        <span>{v.name}</span>
        {v.state && <StatusBadge status={v.state} />}
        {v.note && <span className="text-rose-600">{v.note}</span>}
        {v.read && (v.read !== '0' || v.write !== '0' || v.cksum !== '0') && (
          <span className="text-rose-600">
            오류 R{v.read}/W{v.write}/C{v.cksum}
          </span>
        )}
      </div>
      {v.children.map((c, i) => (
        <Vdev key={i} v={c} depth={depth + 1} />
      ))}
    </>
  )
}

interface GuideRow {
  disks: number
  recommended: string
  title: string
  reason: string
  tolerance: number
  efficiency: number
  alternatives: { id: string; title: string; tolerance: number; efficiency: number; unavailable?: string }[]
}

/** 디스크 개수별 권장 구성 표 (같은 크기 디스크 가정) */
function RaidGuide() {
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<{ zfs: boolean; rows: GuideRow[] } | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    if (!open || data) return
    api
      .get<{ zfs: boolean; rows: GuideRow[] }>('/admin/storage/raid/guide')
      .then(setData)
      .catch((e) => setErr(errMsg(e)))
  }, [open, data])
  const pct = (x: number) => `${Math.round(x * 100)}%`
  return (
    <div className="border border-slate-200 rounded-xl">
      <button className="w-full flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 rounded-xl" onClick={() => setOpen((v) => !v)}>
        <ListOrdered className="w-4 h-4 text-slate-500" />
        디스크 개수별 권장 구성
        <span className="text-xs text-slate-400 font-normal">같은 크기 디스크 기준</span>
        <span className="flex-1" />
        <span className="text-xs text-slate-400">{open ? '접기' : '펼치기'}</span>
      </button>
      {open && (
        <div className="px-4 pb-4">
          {err && <Callout level="error">{err}</Callout>}
          {!data && !err && <Spinner className="m-4" />}
          {data && (
            <>
              {!data.zfs && (
                <Callout level="info">
                  OpenZFS 가 설치되어 있지 않아 4개 이상은 macOS 기본 RAID 기준으로 권합니다. 설치하면 4개부터 이레이저 코딩(RAID-Z2)을 권합니다 — 아래 OpenZFS 안내 참고.
                </Callout>
              )}
              <div className="overflow-x-auto mt-2">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-slate-500 border-b border-slate-200">
                      <th className="py-1.5 pr-3 font-medium">디스크</th>
                      <th className="py-1.5 pr-3 font-medium">권장</th>
                      <th className="py-1.5 pr-3 font-medium">고장에 버팀</th>
                      <th className="py-1.5 pr-3 font-medium">쓸 수 있는 용량</th>
                      <th className="py-1.5 font-medium">다른 선택</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.rows.map((r) => (
                      <tr key={r.disks} className="border-b border-slate-100 align-top">
                        <td className="py-2 pr-3 font-semibold whitespace-nowrap">{r.disks}개</td>
                        <td className="py-2 pr-3 min-w-56">
                          <div className="font-medium text-slate-900">{r.title}</div>
                          <div className="text-xs text-slate-500">{r.reason}</div>
                        </td>
                        <td className={cx('py-2 pr-3 whitespace-nowrap', r.tolerance === 0 ? 'text-rose-600' : 'text-slate-800')}>{r.tolerance === 0 ? '없음' : `아무 ${r.tolerance}개`}</td>
                        <td className="py-2 pr-3 whitespace-nowrap">{pct(r.efficiency)}</td>
                        <td className="py-2 text-xs text-slate-600 min-w-48">
                          {r.alternatives.length === 0
                            ? '—'
                            : r.alternatives.map((a) => (
                                <div key={a.id} className={a.unavailable ? 'text-slate-400' : ''}>
                                  {a.title} · {a.tolerance}개 · {pct(a.efficiency)}
                                  {a.unavailable && ' (OpenZFS 필요)'}
                                </div>
                              ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="text-xs text-slate-500 mt-2">
                '고장에 버팀'은 어떤 디스크가 고장 나도 데이터를 지키는 개수입니다. 사무실 1GbE 네트워크(약 115MB/s)는 디스크 1개로도 꽉 차므로, 구성은 속도보다 안정성·용량으로 고르세요.
                RAID 는 백업이 아닙니다 — 실수로 지운 파일·랜섬웨어는 스냅샷과 별도 백업으로 대비하세요.
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** OpenZFS 설치 안내 (Apple Silicon 은 커널 확장을 허용해야 해서 관리자가 직접 해야 한다) */
function ZfsInstallGuide() {
  return (
    <div className="text-sm text-slate-700 space-y-3">
      <div>
        OpenZFS 가 설치되어 있지 않습니다. 디스크가 4개 이상이면 <b>이레이저 코딩(RAID-Z2)</b>이 가장 좋습니다: 아무 디스크 2개가 고장 나도 버티면서 용량은 50~75% 를 씁니다 (3중 미러는
        33%). 설치는 맥미니에서 한 번만 하면 됩니다.
      </div>
      <ol className="list-decimal pl-5 space-y-2 text-sm">
        <li>
          터미널에서 설치합니다 (또는 openzfsonosx.org 에서 macOS 버전에 맞는 설치 파일을 받습니다).
          <CommandBox command="brew install --cask openzfs" />
        </li>
        <li>
          <b>Apple Silicon 맥은 커널 확장을 허용해야 합니다.</b> 맥을 끄고 전원 버튼을 길게 눌러 <b>시동 옵션</b> → 옵션 → 유틸리티 → <b>시동 보안 유틸리티</b> → 디스크 선택 →
          보안 정책 → <b>낮은 보안</b>과 <b>확인된 개발자의 커널 확장 사용자 관리 허용</b>을 켜고 재시동합니다.
        </li>
        <li>
          시스템 설정 → 개인정보 보호 및 보안 아래에 뜨는 OpenZFS 확장을 <b>허용</b>하고 다시 재시동합니다.
        </li>
        <li>
          터미널에서 확인한 뒤 이 화면을 새로 고칩니다.
          <CommandBox command="zpool version" />
        </li>
      </ol>
      <div className="text-xs text-slate-500">
        주의: 보안 수준을 낮추는 설정이라, 맥미니를 NAS 전용으로 쓸 때 권합니다. macOS 를 크게 업데이트할 때는 OpenZFS 도 그 버전을 지원하는지 먼저 확인하세요. 설치 전에는 macOS 기본
        RAID(미러·RAID 10)만 만들 수 있습니다.
      </div>
    </div>
  )
}
