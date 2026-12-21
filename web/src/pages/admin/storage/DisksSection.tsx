import { useState } from 'react'
import { HardDrive, RefreshCw } from 'lucide-react'
import { fmtSize } from '../../../lib/format'
import { Badge, Button, Empty } from '../../../components/ui'
import type { DisksResponse, PhysicalDisk } from './types'
import { busLabel, Callout, raidTypeLabel, SmartBadge, StatusBadge, UsageBar } from './common'

export function DisksSection({ data, loading, onReload }: { data: DisksResponse; loading: boolean; onReload: () => void }) {
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <div className="text-sm text-slate-600 flex-1">
          연결된 물리 디스크 {data.disks.length}개 · 외장 디스크는 RAID 구성이나 저장 위치로 쓸 수 있습니다.
        </div>
        <Button size="sm" variant="secondary" icon={<RefreshCw className="w-4 h-4" />} loading={loading} onClick={onReload}>
          새로 고침
        </Button>
      </div>
      {data.errors.map((e, i) => (
        <Callout key={i} level="warning">
          {e}
        </Callout>
      ))}
      {data.disks.length === 0 ? (
        <Empty icon={<HardDrive className="w-10 h-10" />} title="디스크 정보를 찾지 못했습니다">
          macOS 에서 실행 중인지 확인하세요.
        </Empty>
      ) : (
        data.disks.map((d) => <DiskCard key={d.id} d={d} />)
      )}
    </div>
  )
}

function DiskCard({ d }: { d: PhysicalDisk }) {
  const [showSystem, setShowSystem] = useState(false)
  const hide = (v: { system: boolean; mountPoint: string | null }) => v.system && v.mountPoint !== '/System/Volumes/Data'
  const systemCount = d.partitions.reduce((n, p) => n + p.volumes.filter(hide).length, 0)
  const parts = showSystem
    ? d.partitions
    : d.partitions.map((p) => ({ ...p, volumes: p.volumes.filter((v) => !hide(v)) })).filter((p) => p.raid || p.volumes.length || !d.partitions.find((x) => x.id === p.id)?.volumes.length)
  return (
    <div className="border border-slate-200 rounded-xl bg-white">
      <div className="flex flex-wrap items-center gap-2 px-4 py-3 border-b border-slate-100">
        <HardDrive className={d.internal ? 'w-5 h-5 text-slate-400' : 'w-5 h-5 text-indigo-500'} />
        <div className="min-w-0">
          <div className="font-semibold text-slate-900 text-sm">{d.model}</div>
          <div className="text-xs text-slate-500 font-mono">
            {d.node} · {fmtSize(d.size)}
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5 ml-auto">
          <Badge color={d.internal ? 'slate' : 'sky'}>{d.internal ? '내장' : '외장'}</Badge>
          <Badge>{busLabel(d.bus)}</Badge>
          {d.solidState && <Badge>SSD</Badge>}
          {d.removable && <Badge>이동식</Badge>}
          <SmartBadge smart={d.smart} ok={d.smartOk} />
          {d.isBoot && <Badge color="amber">시동 디스크</Badge>}
          {d.hasStorageRoot && <Badge color="indigo">NAS 저장 위치</Badge>}
          {d.hasDataDir && <Badge color="indigo">NASlack DB</Badge>}
          {d.raidMemberOf.map((r) => (
            <Badge key={r.uuid + r.role} color="violet">
              RAID {r.name} {r.role === 'spare' ? '스페어' : '멤버'}
            </Badge>
          ))}
        </div>
      </div>
      <div className="px-4 py-3 space-y-3">
        {d.smartDetail && (d.smartDetail.temperatureC !== undefined || d.smartDetail.percentUsed !== undefined) && (
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500">
            {d.smartDetail.temperatureC !== undefined && <span>온도 {d.smartDetail.temperatureC}°C</span>}
            {d.smartDetail.percentUsed !== undefined && <span>수명 사용 {d.smartDetail.percentUsed}%</span>}
            {d.smartDetail.powerOnHours !== undefined && <span>사용 시간 {d.smartDetail.powerOnHours.toLocaleString()}시간</span>}
            {d.smartDetail.mediaErrors !== undefined && <span>매체 오류 {d.smartDetail.mediaErrors}</span>}
          </div>
        )}
        {d.partitions.length === 0 && <div className="text-sm text-slate-400">볼륨 없음 (포맷되지 않았거나 인식할 수 없는 디스크)</div>}
        {parts.map((p) => (
          <div key={p.id} className="text-sm">
            {p.raid ? (
              <div className="flex items-center gap-2 text-slate-600">
                <span className="font-mono text-xs text-slate-400">{p.id}</span>
                RAID 세트 <b>{p.raid.name}</b> 의 {p.raid.role === 'spare' ? '스페어' : '멤버'}
                <StatusBadge status={p.raid.status} />
                <span className="text-xs text-slate-400">{fmtSize(p.size)}</span>
              </div>
            ) : p.volumes.length === 0 ? (
              <div className="flex items-center gap-2 text-slate-400 text-xs">
                <span className="font-mono">{p.id}</span> {p.content || '알 수 없음'} · {fmtSize(p.size)}
              </div>
            ) : (
              <div className="space-y-2">
                {p.volumes.map((v) => (
                  <div key={v.id} className="grid sm:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-x-4 gap-y-1 items-center">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium text-slate-800 truncate">{v.name || v.id}</span>
                        {v.fsType && <Badge>{v.fsType.toUpperCase()}</Badge>}
                        {v.system && <Badge color="slate">시스템</Badge>}
                      </div>
                      <div className="text-xs text-slate-400 font-mono truncate">
                        {v.id} · {v.mountPoint ?? '마운트 안 됨'}
                      </div>
                    </div>
                    {v.mountPoint ? (
                      <UsageBar used={v.used} total={v.total} />
                    ) : (
                      <div className="text-xs text-slate-400">{v.used !== null ? `${fmtSize(v.used)} 사용` : ''}</div>
                    )}
                  </div>
                ))}
                {p.apfsContainer && <div className="text-[11px] text-slate-400">APFS 컨테이너 {p.apfsContainer} — 볼륨들이 공간을 함께 사용합니다</div>}
              </div>
            )}
          </div>
        ))}
        {systemCount > 0 && (
          <button className="text-xs text-indigo-600 hover:underline" onClick={() => setShowSystem((v) => !v)}>
            {showSystem ? 'macOS 시스템 볼륨 숨기기' : `macOS 시스템 볼륨 ${systemCount}개 보기`}
          </button>
        )}
        <div className="text-xs">
          {d.eligibleForRaid ? (
            <span className="text-emerald-700">RAID 구성에 사용할 수 있습니다 (선택하면 모든 데이터가 지워짐)</span>
          ) : (
            <span className="text-slate-400">RAID 사용 불가: {d.ineligibleReason}</span>
          )}
          {d.raidMemberOf.length > 0 && <span className="text-slate-400"> · {d.raidMemberOf.map((r) => raidTypeLabel(r.type)).join(', ')}</span>}
        </div>
      </div>
    </div>
  )
}
