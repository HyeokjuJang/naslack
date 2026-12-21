import { useState } from 'react'
import { Activity, FolderOpen, HardDrive, RefreshCw, ScanSearch, Share2 } from 'lucide-react'
import { api } from '../../../lib/api'
import { fmtDateTime, fmtSize, fromNow } from '../../../lib/format'
import { Badge, Button, toast } from '../../../components/ui'
import type { Overview, StorageHealth } from './types'
import { busLabel, Callout, Card, errMsg, KV, raidTypeLabel, SmartBadge, StatusBadge, UsageBar } from './common'
import { MigrationProgress } from './RootSection'

export function OverviewSection({ data, onHealth, onGo }: { data: Overview; onHealth: (h: StorageHealth) => void; onGo: (tab: 'smb' | 'root' | 'raid' | 'disks') => void }) {
  const [checking, setChecking] = useState(false)
  const [scanning, setScanning] = useState(false)
  const v = data.root.volume
  const used = v.total !== null && v.free !== null ? v.total - v.free : null
  const h = data.health

  const recheck = async () => {
    setChecking(true)
    try {
      const r = await api.post<{ health: StorageHealth }>('/admin/storage/health/check')
      onHealth(r.health)
      toast.success('상태 검사를 마쳤습니다')
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setChecking(false)
    }
  }
  const rescan = async () => {
    setScanning(true)
    try {
      await api.post('/admin/storage/scan')
      toast.success('NAS 파일 스캔을 시작했습니다. 새로 넣은 파일이 곧 색인됩니다.')
    } catch (e) {
      toast.error(errMsg(e))
    } finally {
      setScanning(false)
    }
  }

  return (
    <div className="space-y-4">
      {data.warnings.filter((w) => w.level !== 'info').map((w) => (
        <Callout key={w.code} level={w.level}>
          {w.text}
          {w.code === 'boot_volume' && (
            <button className="ml-2 underline font-medium" onClick={() => onGo('root')}>
              저장 위치 변경
            </button>
          )}
          {w.code === 'raid_bad' && (
            <button className="ml-2 underline font-medium" onClick={() => onGo('raid')}>
              RAID 보기
            </button>
          )}
        </Callout>
      ))}
      {data.diskWritesDisabled && <Callout level="info">이 서버는 NASLACK_DISK_READONLY=1 로 실행되어 디스크 변경 명령(RAID 만들기 등)이 비활성화되어 있습니다. 미리보기(dry run)만 가능합니다.</Callout>}
      {data.platform !== 'darwin' && <Callout level="warning">macOS 가 아닌 환경입니다. 디스크/RAID 정보는 macOS(diskutil)에서만 표시됩니다.</Callout>}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card
          title="NAS 저장 위치"
          icon={<FolderOpen className="w-4 h-4" />}
          actions={
            <Button size="sm" variant="secondary" onClick={() => onGo('root')}>
              변경
            </Button>
          }
        >
          <div className="font-mono text-sm text-slate-900 break-all">{data.root.path}</div>
          <div className="flex flex-wrap gap-1.5 mt-2">
            {v.raid.length > 0 ? (
              v.raid.map((r) => (
                <Badge key={r.uuid} color="indigo">
                  RAID · {r.name} · {raidTypeLabel(r.type)}
                </Badge>
              ))
            ) : v.external ? (
              <Badge color="sky">외장 디스크</Badge>
            ) : v.internal ? (
              <Badge color="slate">내장 디스크</Badge>
            ) : null}
            {v.onBootVolume && <Badge color="amber">시동 디스크</Badge>}
            {v.fsType && <Badge>{v.fsType.toUpperCase()}</Badge>}
            {v.bus && <Badge>{busLabel(v.bus)}</Badge>}
            {!data.root.exists && <Badge color="rose">폴더 없음</Badge>}
          </div>
          <UsageBar used={used} total={v.total} className="mt-4" />
          <div className="mt-3 text-xs text-slate-500 space-y-0.5">
            <div>
              볼륨: {v.volumeName || '-'} ({v.mountPoint ?? '-'}
              {v.device ? `, ${v.device}` : ''})
            </div>
            {data.root.restartRequired && <div className="text-amber-700">실행 중인 서버는 {data.root.activePath} 에서 시작했습니다. 재시작이 필요합니다.</div>}
          </div>
          <div className="flex flex-wrap gap-2 mt-4">
            <Button size="sm" variant="secondary" icon={<ScanSearch className="w-4 h-4" />} loading={scanning} onClick={rescan}>
              NAS 파일 다시 스캔
            </Button>
          </div>
        </Card>

        <Card
          title="상태 감시"
          icon={<Activity className="w-4 h-4" />}
          actions={
            <Button size="sm" variant="secondary" icon={<RefreshCw className="w-4 h-4" />} loading={checking} onClick={recheck}>
              지금 다시 검사
            </Button>
          }
        >
          {!h ? (
            <div className="text-sm text-slate-500">아직 검사 결과가 없습니다. 서버 시작 10초 후, 그리고 5분마다 자동으로 검사합니다.</div>
          ) : (
            <HealthView h={h} />
          )}
        </Card>
      </div>

      {data.migration && data.migration.status !== 'done' && <MigrationProgress m={data.migration} />}

      <Card
        title="SMB 파일 공유"
        icon={<Share2 className="w-4 h-4" />}
        actions={
          <Button size="sm" variant="ghost" onClick={() => onGo('smb')}>
            공유 설정 안내
          </Button>
        }
      >
        {data.smb.coversRoot && data.smb.share ? (
          <div className="text-sm space-y-1">
            <Callout level="success">
              저장 위치가 공유 폴더 <b>{data.smb.share.smb?.name ?? data.smb.share.name}</b> ({data.smb.share.path}) 로 공유되고 있습니다.
            </Callout>
            {data.smb.url && (
              <div className="text-slate-600">
                PC 에서 접속: <span className="font-mono">{data.smb.url}</span>
              </div>
            )}
          </div>
        ) : (
          <div className="text-sm text-slate-600">
            {data.smb.serviceOn === false ? '파일 공유(SMB)가 꺼져 있습니다. ' : '저장 위치를 덮는 SMB 공유 폴더가 없습니다. '}
            Windows/Mac PC 에서 NAS 폴더에 바로 파일을 넣으려면 macOS 파일 공유를 켜세요.
          </div>
        )}
      </Card>
    </div>
  )
}

export function HealthView({ h }: { h: StorageHealth }) {
  const overall = { ok: ['정상', 'green'], warning: ['주의', 'amber'], error: ['문제 있음', 'rose'] } as const
  const [label, color] = overall[h.status]
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 text-sm">
        <Badge color={color} className="text-xs px-2 py-1">
          {label}
        </Badge>
        <span className="text-slate-500" title={fmtDateTime(h.checkedAt)}>
          마지막 검사 {fromNow(h.checkedAt)}
        </span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {h.root && (
          <Badge color={h.root.low ? 'amber' : 'green'}>
            여유 공간 {h.root.freePct}% ({fmtSize(h.root.free)})
          </Badge>
        )}
        {h.raid.map((r) => (
          <span key={r.uuid} className="inline-flex items-center gap-1 text-[11px] text-slate-600">
            <HardDrive className="w-3 h-3" />
            {r.name}
            <StatusBadge status={r.status} progress={r.rebuildProgress} />
          </span>
        ))}
        {h.zfs.map((p) => (
          <span key={p.name} className="inline-flex items-center gap-1 text-[11px] text-slate-600">
            ZFS {p.name}
            <StatusBadge status={p.health} />
          </span>
        ))}
        {h.disks
          .filter((d) => d.smartOk !== null)
          .map((d) => (
            <span key={d.id} className="inline-flex items-center gap-1 text-[11px] text-slate-600" title={d.model}>
              {d.id}
              <SmartBadge smart={d.smart} ok={d.smartOk} />
            </span>
          ))}
      </div>
      {h.issues.length > 0 && (
        <div className="space-y-1.5">
          {h.issues.map((i) => (
            <Callout key={i.key} level={i.level}>
              <div className="font-medium">{i.title.replace(/^\[저장소\]\s*/, '')}</div>
              <div className="text-xs mt-0.5 opacity-90">{i.body}</div>
            </Callout>
          ))}
        </div>
      )}
      {h.errors.length > 0 && (
        <div className="text-xs text-slate-400">
          {h.errors.map((e, i) => (
            <div key={i}>{e}</div>
          ))}
        </div>
      )}
      <KV k="알림">문제가 새로 생기면 관리자 전원에게 알림과 봇 DM 을 한 번 보냅니다.</KV>
    </div>
  )
}
