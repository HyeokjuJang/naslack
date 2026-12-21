import { useEffect, useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { api, qs } from '../../lib/api'
import { rt } from '../../lib/ws'
import { useStore } from '../../lib/store'
import { cx } from '../../lib/format'
import { Badge, Select, Spinner, toast } from '../../components/ui'
import { fmtHM, fmtHours, fmtMD, HALF_LABEL, isWeekend, MODE_LABEL, MonthData, monthDays, shiftMonth, todayIn, useTz, weekday } from './util'

/** 월 선택 (이전/다음 + month input) */
export function MonthPicker({ value, onChange }: { value: string; onChange: (m: string) => void }) {
  return (
    <div className="inline-flex items-center gap-1">
      <button onClick={() => onChange(shiftMonth(value, -1))} className="p-1.5 rounded-md hover:bg-slate-100 text-slate-500" title="이전 달">
        <ChevronLeft className="w-4 h-4" />
      </button>
      <input
        type="month"
        value={value}
        onChange={(e) => e.target.value && onChange(e.target.value)}
        className="rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
      />
      <button onClick={() => onChange(shiftMonth(value, 1))} className="p-1.5 rounded-md hover:bg-slate-100 text-slate-500" title="다음 달">
        <ChevronRight className="w-4 h-4" />
      </button>
    </div>
  )
}

export function RecordsTab({ canViewOthers }: { canViewOthers: boolean }) {
  const tz = useTz()
  const me = useStore((s) => s.me)!
  const users = useStore((s) => s.users)
  const [month, setMonth] = useState(() => todayIn(tz).slice(0, 7))
  const [userId, setUserId] = useState(me.id)
  const [data, setData] = useState<MonthData | null>(null)
  const isAdmin = me.role === 'owner' || me.role === 'admin'

  const load = async () => {
    try {
      setData(await api.get<MonthData>(`/attendance/me${qs({ month, userId: userId === me.id ? undefined : userId })}`))
    } catch (e: any) {
      toast.error(e.message)
    }
  }
  useEffect(() => {
    setData(null)
    load()
    const off = rt.on('attendance.changed', (d) => d.userId === userId && load())
    return () => {
      off()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [month, userId])

  const selectable = useMemo(
    () =>
      Object.values(users)
        .filter((u) => u.role !== 'bot' && u.active && (u.id === me.id || isAdmin || u.managerId === me.id))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [users, me.id, isAdmin],
  )

  const rows = useMemo(() => {
    if (!data) return []
    const byDate = new Map(data.records.map((r) => [r.date, r]))
    return monthDays(data.month).map((d) => ({
      date: d,
      rec: byDate.get(d),
      leave: data.leaves.find((l) => l.startDate <= d && l.endDate >= d && !isWeekend(d)),
      weekend: isWeekend(d),
      future: d > data.today,
    }))
  }, [data])

  const leaveDays = data?.leaves.reduce((n, l) => n + l.days, 0) ?? 0

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <MonthPicker value={month} onChange={setMonth} />
        {canViewOthers && selectable.length > 1 && (
          <Select value={userId} onChange={(e) => setUserId(e.target.value)}>
            {selectable.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
                {u.id === me.id ? ' (나)' : ''}
              </option>
            ))}
          </Select>
        )}
      </div>

      {!data ? (
        <div className="py-16 flex justify-center">
          <Spinner />
        </div>
      ) : (
        <>
          <div className="grid gap-3 grid-cols-2 md:grid-cols-5">
            <Summary label="출근일" value={`${data.presentDays}일`} sub={`근무일 ${data.workdays}일 중`} />
            <Summary label="총 근무시간" value={fmtHours(data.totalHours)} />
            <Summary label="평균 근무시간" value={data.presentDays ? fmtHours(data.totalHours / data.presentDays) : '-'} />
            <Summary label="지각" value={`${data.lateCount}회`} tone={data.lateCount ? 'text-rose-600' : undefined} />
            <Summary label="휴가" value={`${leaveDays}일`} />
          </div>

          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 border-b border-slate-200 text-xs text-slate-500">
                <tr>
                  <th className="px-4 py-2 text-left font-semibold w-28">날짜</th>
                  <th className="px-4 py-2 text-left font-semibold w-24">근무 형태</th>
                  <th className="px-4 py-2 text-left font-semibold w-24">출근</th>
                  <th className="px-4 py-2 text-left font-semibold w-24">퇴근</th>
                  <th className="px-4 py-2 text-left font-semibold w-32">근무 시간</th>
                  <th className="px-4 py-2 text-left font-semibold">비고</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map(({ date, rec, leave, weekend, future }) => (
                  <tr key={date} className={cx(weekend && 'bg-slate-50/70', future && 'opacity-50', date === data.today && 'bg-indigo-50/50')}>
                    <td className={cx('px-4 py-2 whitespace-nowrap tabular-nums', weekend ? (weekday(date) === 0 ? 'text-rose-500' : 'text-sky-600') : 'text-slate-700')}>
                      {fmtMD(date)}
                      {date === data.today && <span className="ml-1.5 text-[10px] text-indigo-600 font-semibold">오늘</span>}
                    </td>
                    <td className="px-4 py-2 text-slate-600">{rec?.checkIn ? MODE_LABEL[rec.mode] : ''}</td>
                    <td className="px-4 py-2 tabular-nums">{rec?.checkIn ? fmtHM(rec.checkIn, tz) : ''}</td>
                    <td className="px-4 py-2 tabular-nums">{rec?.checkOut ? fmtHM(rec.checkOut, tz) : rec?.ongoing ? <span className="text-emerald-600 text-xs">근무 중</span> : ''}</td>
                    <td className="px-4 py-2 tabular-nums text-slate-700">{rec?.checkIn && (rec.checkOut || rec.ongoing) ? fmtHours(rec.hours) : ''}</td>
                    <td className="px-4 py-2">
                      <div className="flex flex-wrap gap-1">
                        {leave && (
                          <span className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-white" style={{ background: leave.typeColor }}>
                            {leave.half ? HALF_LABEL[leave.half] : leave.typeName}
                          </span>
                        )}
                        {rec?.late && <Badge color="rose">지각</Badge>}
                        {rec?.missingCheckout && <Badge color="amber">퇴근 누락</Badge>}
                        {rec?.note && <span className="text-xs text-slate-500">{rec.note}</span>}
                        {!rec && !leave && !weekend && !future && date !== data.today && <span className="text-xs text-slate-300">기록 없음</span>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="bg-slate-50 border-t border-slate-200 text-sm">
                <tr>
                  <td className="px-4 py-2.5 font-semibold text-slate-700" colSpan={4}>
                    월 합계 · 출근 {data.presentDays}일
                  </td>
                  <td className="px-4 py-2.5 font-semibold text-slate-900 tabular-nums" colSpan={2}>
                    {fmtHours(data.totalHours)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </>
      )}
    </div>
  )
}

function Summary({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="bg-white border border-slate-200 rounded-xl px-4 py-3">
      <div className="text-xs text-slate-500">{label}</div>
      <div className={cx('text-lg font-bold mt-0.5 tabular-nums', tone ?? 'text-slate-900')}>{value}</div>
      {sub && <div className="text-[11px] text-slate-400">{sub}</div>}
    </div>
  )
}
