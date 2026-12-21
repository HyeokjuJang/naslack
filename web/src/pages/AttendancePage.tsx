import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Clock } from 'lucide-react'
import { api } from '../lib/api'
import { rt } from '../lib/ws'
import { useStore } from '../lib/store'
import { PageHeader, Tabs } from '../components/ui'
import { TodayTab } from './attendance/TodayTab'
import { RecordsTab } from './attendance/RecordsTab'
import { LeaveTab } from './attendance/LeaveTab'
import { ApprovalsTab } from './attendance/ApprovalsTab'
import { AdminTab } from './attendance/AdminTab'

type Tab = 'today' | 'records' | 'leave' | 'approvals' | 'admin'

/** 근태 / 휴가 (/attendance?tab=today|records|leave|approvals|admin) */
export default function AttendancePage() {
  const me = useStore((s) => s.me)!
  const users = useStore((s) => s.users)
  const [params, setParams] = useSearchParams()
  const isAdmin = me.role === 'owner' || me.role === 'admin'
  const isApprover = useMemo(() => isAdmin || Object.values(users).some((u) => u.managerId === me.id && u.active), [isAdmin, users, me.id])
  const [pendingCount, setPendingCount] = useState(0)

  const raw = params.get('tab') as Tab | null
  const tab: Tab = raw && ['today', 'records', 'leave', 'approvals', 'admin'].includes(raw) && (raw !== 'approvals' || isApprover) && (raw !== 'admin' || isAdmin) ? raw : 'today'
  const setTab = (t: Tab) => {
    const next = new URLSearchParams(params)
    if (t === 'today') next.delete('tab')
    else next.set('tab', t)
    setParams(next)
  }

  // 승인 대기 건수 (탭 배지)
  useEffect(() => {
    if (!isApprover) return
    const load = () =>
      api.get<unknown[]>('/leave/requests?scope=approvals').then(
        (r) => setPendingCount(r.length),
        () => {},
      )
    load()
    const off = rt.on('leave.changed', load)
    return () => {
      off()
    }
  }, [isApprover])

  const items: { value: Tab; label: React.ReactNode }[] = [
    { value: 'today', label: '오늘' },
    { value: 'records', label: '내 기록' },
    { value: 'leave', label: '휴가' },
  ]
  if (isApprover)
    items.push({
      value: 'approvals',
      label: (
        <span className="inline-flex items-center gap-1.5">
          승인
          {pendingCount > 0 && <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-rose-500 text-white text-[10px] font-bold inline-flex items-center justify-center">{pendingCount}</span>}
        </span>
      ),
    })
  if (isAdmin) items.push({ value: 'admin', label: '관리' })

  return (
    <>
      <PageHeader title="근태" icon={<Clock className="w-4 h-4" />} />
      <div className="px-5 bg-white shrink-0">
        <Tabs value={tab} onChange={setTab} items={items} />
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto bg-slate-50">
        <div className="max-w-6xl mx-auto p-5">
          {tab === 'today' && <TodayTab />}
          {tab === 'records' && <RecordsTab canViewOthers={isApprover} />}
          {tab === 'leave' && <LeaveTab />}
          {tab === 'approvals' && <ApprovalsTab onCount={setPendingCount} />}
          {tab === 'admin' && <AdminTab />}
        </div>
      </div>
    </>
  )
}
