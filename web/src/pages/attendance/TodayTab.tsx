import { useEffect, useRef, useState } from 'react'
import { Building2, Clock, Home, LogIn, LogOut, MapPin, Palmtree, RotateCcw } from 'lucide-react'
import { api } from '../../lib/api'
import { rt } from '../../lib/ws'
import { useStore } from '../../lib/store'
import { cx } from '../../lib/format'
import { Avatar, Badge, Button, Spinner, toast } from '../../components/ui'
import { AttRecord, BoardStatus, fmtHM, fmtHMS, fmtHours, fmtLongDate, HALF_LABEL, MODE_LABEL, TodayData, useTz, WorkMode } from './util'

const MODE_KEY = 'naslack.attendance.mode'
const MODES: { value: WorkMode; label: string; icon: typeof Building2 }[] = [
  { value: 'office', label: '사무실', icon: Building2 },
  { value: 'remote', label: '재택', icon: Home },
  { value: 'field', label: '외근', icon: MapPin },
]
const GROUPS: { key: BoardStatus; label: string; icon: typeof Building2; tone: string; dot: string }[] = [
  { key: 'office', label: '사무실', icon: Building2, tone: 'text-emerald-700', dot: 'bg-emerald-500' },
  { key: 'remote', label: '재택', icon: Home, tone: 'text-sky-700', dot: 'bg-sky-500' },
  { key: 'field', label: '외근', icon: MapPin, tone: 'text-violet-700', dot: 'bg-violet-500' },
  { key: 'leave', label: '휴가', icon: Palmtree, tone: 'text-amber-700', dot: 'bg-amber-500' },
  { key: 'out', label: '퇴근', icon: LogOut, tone: 'text-slate-600', dot: 'bg-slate-400' },
  { key: 'none', label: '미출근', icon: Clock, tone: 'text-slate-500', dot: 'bg-slate-300' },
]

export function TodayTab() {
  const tz = useTz()
  const me = useStore((s) => s.me)!
  const users = useStore((s) => s.users)
  const [data, setData] = useState<TodayData | null>(null)
  const [mode, setMode] = useState<WorkMode>(() => {
    try {
      return (localStorage.getItem(MODE_KEY) as WorkMode) || 'office'
    } catch {
      return 'office'
    }
  })
  const [busy, setBusy] = useState(false)
  const [nowTs, setNowTs] = useState(Date.now())
  const timer = useRef<number | undefined>(undefined)

  const load = async () => {
    try {
      setData(await api.get<TodayData>('/attendance/today'))
    } catch (e: any) {
      toast.error(e.message)
    }
  }
  useEffect(() => {
    load()
    const tick = window.setInterval(() => setNowTs(Date.now()), 1000)
    const off = rt.on('attendance.changed', () => {
      clearTimeout(timer.current)
      timer.current = window.setTimeout(load, 300)
    })
    // 자정이 지나면 새 날짜로 갱신
    const daily = window.setInterval(load, 5 * 60_000)
    return () => {
      clearInterval(tick)
      clearInterval(daily)
      clearTimeout(timer.current)
      off()
    }
  }, [])

  const act = async (kind: 'check-in' | 'check-out') => {
    setBusy(true)
    try {
      const r = await api.post<AttRecord>(`/attendance/${kind}`, kind === 'check-in' ? { mode } : {})
      try {
        localStorage.setItem(MODE_KEY, mode)
      } catch {}
      toast.success(kind === 'check-in' ? `출근했습니다 (${fmtHM(r.checkIn, tz)} · ${MODE_LABEL[r.mode]})` : `퇴근했습니다 (${fmtHM(r.checkOut, tz)})`)
      await load()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy(false)
    }
  }

  if (!data)
    return (
      <div className="py-20 flex justify-center">
        <Spinner />
      </div>
    )

  const rec = data.me
  const working = !!rec?.checkIn && !rec.checkOut
  const myLeave = data.users.find((u) => u.userId === me.id)?.leave
  const elapsed = rec?.checkIn ? ((rec.checkOut ?? nowTs) - rec.checkIn) / 3600_000 : 0
  const grouped = Object.fromEntries(GROUPS.map((g) => [g.key, data.users.filter((u) => u.status === g.key)])) as Record<BoardStatus, TodayData['users']>
  const inCount = grouped.office.length + grouped.remote.length + grouped.field.length

  return (
    <div className="grid gap-5 lg:grid-cols-[380px_1fr] items-start">
      {/* 출퇴근 카드 */}
      <section className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
        <div className="bg-gradient-to-br from-indigo-950 via-indigo-900 to-violet-900 text-white px-6 py-7 text-center">
          <div className="text-sm text-white/70">{fmtLongDate(nowTs, tz)}</div>
          <div className="text-5xl font-bold tabular-nums tracking-tight mt-2">{fmtHMS(nowTs, tz)}</div>
          <div className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1 text-xs">
            <span className={cx('w-2 h-2 rounded-full', working ? 'bg-emerald-400 animate-pulse' : rec?.checkOut ? 'bg-slate-300' : 'bg-amber-300')} />
            {working ? `근무 중 · ${MODE_LABEL[rec!.mode]}` : rec?.checkOut ? '퇴근 완료' : myLeave ? `휴가 · ${myLeave.typeName}` : '출근 전'}
          </div>
        </div>

        <div className="p-5 space-y-4">
          {myLeave && (
            <div className="rounded-lg bg-amber-50 text-amber-800 text-sm px-3 py-2 flex items-center gap-2">
              <Palmtree className="w-4 h-4" />
              오늘은 {myLeave.half ? HALF_LABEL[myLeave.half] : myLeave.typeName}
              {myLeave.half ? ` (${myLeave.typeName})` : ''} 입니다
            </div>
          )}
          {data.weekend && !rec && <div className="rounded-lg bg-slate-50 text-slate-600 text-sm px-3 py-2">오늘은 주말입니다</div>}

          <div className="grid grid-cols-3 gap-2 text-center">
            <Stat label="출근" value={fmtHM(rec?.checkIn, tz)} badge={rec?.late ? <Badge color="rose">지각</Badge> : null} />
            <Stat label="퇴근" value={fmtHM(rec?.checkOut, tz)} />
            <Stat label="근무 시간" value={rec?.checkIn ? fmtHours(elapsed) : '-'} />
          </div>

          {!working && (
            <div>
              <div className="text-xs font-semibold text-slate-500 mb-1.5">근무 형태</div>
              <div className="grid grid-cols-3 gap-2">
                {MODES.map((m) => (
                  <button
                    key={m.value}
                    onClick={() => setMode(m.value)}
                    className={cx(
                      'flex flex-col items-center gap-1 rounded-lg border py-2.5 text-sm transition',
                      mode === m.value ? 'border-indigo-500 bg-indigo-50 text-indigo-700 font-semibold' : 'border-slate-200 text-slate-600 hover:bg-slate-50',
                    )}
                  >
                    <m.icon className="w-4 h-4" />
                    {m.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {working ? (
            <Button variant="danger" className="w-full !py-3 !text-base" loading={busy} icon={<LogOut className="w-5 h-5" />} onClick={() => act('check-out')}>
              퇴근하기
            </Button>
          ) : rec?.checkOut ? (
            <Button variant="secondary" className="w-full !py-3" loading={busy} icon={<RotateCcw className="w-4 h-4" />} onClick={() => act('check-in')}>
              다시 출근 (근무 재개)
            </Button>
          ) : (
            <Button variant="success" className="w-full !py-3 !text-base" loading={busy} icon={<LogIn className="w-5 h-5" />} onClick={() => act('check-in')}>
              출근하기
            </Button>
          )}
          <p className="text-[11px] text-slate-400 text-center">10:00 이후 출근은 지각으로 집계됩니다 · 기준 시간대 {tz}</p>
        </div>
      </section>

      {/* 팀 현황 */}
      <section className="bg-white rounded-2xl border border-slate-200">
        <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
          <h2 className="font-semibold text-slate-800">팀 현황</h2>
          <span className="text-xs text-slate-500">
            근무 중 <b className="text-slate-800">{inCount}</b> / 전체 {data.users.length}명
          </span>
        </div>
        <div className="p-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {GROUPS.map((g) => {
            const list = grouped[g.key]
            return (
              <div key={g.key} className={cx('rounded-xl border border-slate-200 p-3', !list.length && 'opacity-60')}>
                <div className={cx('flex items-center gap-1.5 text-sm font-semibold mb-2', g.tone)}>
                  <g.icon className="w-4 h-4" />
                  {g.label}
                  <span className="ml-auto text-xs text-slate-400 font-medium">{list.length}</span>
                </div>
                {list.length === 0 ? (
                  <div className="text-xs text-slate-300 py-2">없음</div>
                ) : (
                  <ul className="space-y-1.5">
                    {list.map((u) => {
                      const user = users[u.userId]
                      return (
                        <li key={u.userId} className="flex items-center gap-2">
                          <Avatar userId={u.userId} size={26} presence />
                          <div className="min-w-0 flex-1">
                            <div className="text-sm text-slate-800 truncate">
                              {user?.name ?? '알 수 없음'}
                              {u.userId === me.id && <span className="text-slate-400"> (나)</span>}
                            </div>
                            <div className="text-[11px] text-slate-400 truncate">
                              {g.key === 'leave'
                                ? `${u.leave?.typeName}${u.leave?.half ? ` · ${HALF_LABEL[u.leave.half]}` : ''}`
                                : g.key === 'out'
                                  ? `${fmtHM(u.checkIn, tz)} ~ ${fmtHM(u.checkOut, tz)}`
                                  : g.key === 'none'
                                    ? (user?.title ?? user?.department ?? '')
                                    : `${fmtHM(u.checkIn, tz)} 출근${u.leave ? ` · ${u.leave.half ? HALF_LABEL[u.leave.half] : u.leave.typeName}` : ''}`}
                            </div>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            )
          })}
        </div>
      </section>
    </div>
  )
}

function Stat({ label, value, badge }: { label: string; value: string; badge?: React.ReactNode }) {
  return (
    <div className="rounded-lg bg-slate-50 py-2.5">
      <div className="text-[11px] text-slate-500 flex items-center justify-center gap-1">
        {label}
        {badge}
      </div>
      <div className="text-base font-semibold text-slate-800 tabular-nums mt-0.5">{value}</div>
    </div>
  )
}
