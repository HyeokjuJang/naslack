import { useEffect, useState } from 'react'
import { api } from '../../lib/api'
import { rt } from '../../lib/ws'
import { Badge, Button, Spinner, Tabs, toast, useAsync } from '../../components/ui'
import type { DisksResponse, MigrationStatus, Overview, PreparedOp, RaidOpLog, RaidResponse, StorageHealth } from './storage/types'
import { Callout, errMsg } from './storage/common'
import { OverviewSection } from './storage/OverviewSection'
import { DisksSection } from './storage/DisksSection'
import { RaidSection } from './storage/RaidSection'
import { RootSection } from './storage/RootSection'
import { SmbGuide } from './storage/SmbGuide'
import { BackupSection } from './storage/BackupSection'

type Tab = 'overview' | 'disks' | 'raid' | 'root' | 'backup' | 'smb'

/** 관리자 > 저장소 · 디스크 · RAID 관리 */
export default function StorageTab() {
  const [tab, setTab] = useState<Tab>('overview')
  const overview = useAsync(() => api.get<Overview>('/admin/storage/overview'), [])
  const [disksFresh, setDisksFresh] = useState(0)
  const disks = useAsync(() => api.get<DisksResponse>(`/admin/storage/disks${disksFresh ? '?fresh=1' : ''}`), [disksFresh])
  const [raidFresh, setRaidFresh] = useState(0)
  const raid = useAsync(() => api.get<RaidResponse>(`/admin/storage/raid${raidFresh ? '?fresh=1' : ''}`), [raidFresh])

  // 실시간: 상태 검사 결과 / RAID 작업 진행 / 저장 위치 이전 진행
  useEffect(() => {
    const offs = [
      rt.on('storage.health', (h: StorageHealth) => {
        if (overview.data) overview.setData({ ...overview.data, health: h })
      }),
      rt.on('storage.raidop', (op: RaidOpLog) => {
        if (raid.data) {
          const ops = [op, ...raid.data.ops.filter((o) => o.jobId !== op.jobId)].slice(0, 10)
          raid.setData({ ...raid.data, ops, activeOp: op.status === 'queued' || op.status === 'running' ? op.jobId : null })
        }
        if (op.status === 'done' || op.status === 'error') {
          if (op.status === 'done') toast.success(`${op.label} 완료`)
          else toast.error(`${op.label} 실패: ${op.error ?? ''}`)
          setRaidFresh((n) => n + 1)
          setDisksFresh((n) => n + 1)
          overview.reload()
        }
      }),
      rt.on('storage.migrate', (m: MigrationStatus) => {
        if (overview.data) overview.setData({ ...overview.data, migration: m })
        if (m.status === 'done' || m.status === 'error') overview.reload()
      }),
    ]
    return () => offs.forEach((off) => off())
  }, [overview.data, raid.data])

  const onStarted = (r: PreparedOp) => {
    if (raid.data && r.jobId) raid.setData({ ...raid.data, activeOp: r.jobId })
    setTab('raid')
    setRaidFresh((n) => n + 1)
  }

  const raidBad = raid.data?.appleRaid.some((s) => !/^online$/i.test(s.status)) || raid.data?.zfs.pools.some((p) => !/^online$/i.test(p.health))
  const smartBad = disks.data?.disks.some((d) => d.smartOk === false)

  return (
    <div className="p-6 max-w-5xl space-y-4">
      <Tabs
        value={tab}
        onChange={setTab}
        items={[
          { value: 'overview', label: '개요' },
          { value: 'disks', label: <span className="inline-flex items-center gap-1">디스크{smartBad && <Badge color="rose">!</Badge>}</span> },
          { value: 'raid', label: <span className="inline-flex items-center gap-1">RAID{raidBad && <Badge color="amber">!</Badge>}</span> },
          { value: 'root', label: '저장 위치' },
          { value: 'backup', label: 'DB 백업' },
          { value: 'smb', label: 'SMB 공유 안내' },
        ]}
      />

      {tab === 'overview' && (
        <Loader state={overview}>
          {(d) => <OverviewSection data={d} onHealth={(h) => overview.setData({ ...d, health: h })} onGo={setTab} />}
        </Loader>
      )}
      {tab === 'disks' && <Loader state={disks}>{(d) => <DisksSection data={d} loading={disks.loading} onReload={() => setDisksFresh((n) => n + 1)} />}</Loader>}
      {tab === 'raid' && (
        <Loader state={raid}>
          {(d) => (
            <RaidSection
              data={d}
              disks={disks.data?.disks ?? []}
              loading={raid.loading}
              onReload={() => {
                setRaidFresh((n) => n + 1)
                setDisksFresh((n) => n + 1)
              }}
              onStarted={onStarted}
            />
          )}
        </Loader>
      )}
      {tab === 'root' && (
        <Loader state={overview}>{(d) => <RootSection overview={d} suggestions={disks.data?.suggestions ?? []} onChanged={() => overview.reload()} />}</Loader>
      )}
      {tab === 'backup' && <BackupSection />}
      {tab === 'smb' && <Loader state={overview}>{(d) => <SmbGuide overview={d} />}</Loader>}
    </div>
  )
}

function Loader<T>({ state, children }: { state: { data?: T; error?: Error; loading: boolean; reload: () => void }; children: (d: T) => React.ReactNode }) {
  if (state.data) return <>{children(state.data)}</>
  if (state.error)
    return (
      <Callout level="error">
        {errMsg(state.error)}
        <Button size="sm" variant="secondary" className="ml-2" onClick={state.reload}>
          다시 시도
        </Button>
      </Callout>
    )
  return <Spinner className="m-8" />
}
