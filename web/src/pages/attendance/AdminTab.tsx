import { useEffect, useState } from 'react'
import { Download, Save } from 'lucide-react'
import { api, qs } from '../../lib/api'
import { cx } from '../../lib/format'
import { Avatar, Button, Spinner, toast } from '../../components/ui'
import { MonthPicker } from './RecordsTab'
import { YearPicker } from './LeaveTab'
import { fmtDays, fmtHours, todayIn, useTz } from './util'

interface ReportRow {
  userId: string
  name: string
  handle: string
  department: string | null
  presentDays: number
  totalHours: number
  avgHours: number
  lateCount: number
  leaveDays: number
  remoteDays: number
  fieldDays: number
  missingCheckout: number
}
interface Report {
  month: string
  workdays: number
  workdaysSoFar: number
  rows: ReportRow[]
}
interface GrantRow {
  userId: string
  name: string
  department: string | null
  days: number
  explicit: boolean
  note: string | null
  used: number
  pending: number
  remaining: number
}

export function AdminTab() {
  return (
    <div className="space-y-6">
      <ReportSection />
      <GrantSection />
    </div>
  )
}

function ReportSection() {
  const tz = useTz()
  const [month, setMonth] = useState(() => todayIn(tz).slice(0, 7))
  const [rep, setRep] = useState<Report | null>(null)
  useEffect(() => {
    setRep(null)
    api.get<Report>(`/attendance/report${qs({ month })}`).then(setRep, (e) => toast.error(e.message))
  }, [month])

  const total = rep?.rows.reduce(
    (a, r) => ({ present: a.present + r.presentDays, hours: a.hours + r.totalHours, late: a.late + r.lateCount, leave: a.leave + r.leaveDays }),
    { present: 0, hours: 0, late: 0, leave: 0 },
  )

  return (
    <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-100 flex flex-wrap items-center gap-3">
        <h2 className="font-semibold text-slate-800">월간 근태 리포트</h2>
        <MonthPicker value={month} onChange={setMonth} />
        {rep && (
          <span className="text-xs text-slate-500">
            근무일 {rep.workdays}일{rep.workdaysSoFar !== rep.workdays && ` (오늘까지 ${rep.workdaysSoFar}일)`}
          </span>
        )}
        <div className="flex-1" />
        <a
          href={`/api/attendance/report.csv${qs({ month })}`}
          download={`근태_${month}.csv`}
          className="inline-flex items-center gap-1.5 rounded-md text-xs font-medium px-2.5 py-1.5 bg-white text-slate-700 border border-slate-300 hover:bg-slate-50"
        >
          <Download className="w-3.5 h-3.5" />
          CSV 다운로드
        </a>
      </div>
      {!rep ? (
        <div className="py-10 flex justify-center">
          <Spinner />
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs text-slate-500">
              <tr>
                <th className="px-4 py-2 text-left font-semibold">이름</th>
                <th className="px-4 py-2 text-left font-semibold">부서</th>
                <th className="px-4 py-2 text-right font-semibold">출근일</th>
                <th className="px-4 py-2 text-right font-semibold">총 근무시간</th>
                <th className="px-4 py-2 text-right font-semibold">평균</th>
                <th className="px-4 py-2 text-right font-semibold">지각</th>
                <th className="px-4 py-2 text-right font-semibold">휴가</th>
                <th className="px-4 py-2 text-right font-semibold">재택</th>
                <th className="px-4 py-2 text-right font-semibold">외근</th>
                <th className="px-4 py-2 text-right font-semibold">퇴근 누락</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 tabular-nums">
              {rep.rows.map((r) => (
                <tr key={r.userId} className="hover:bg-slate-50">
                  <td className="px-4 py-2 whitespace-nowrap">
                    <span className="inline-flex items-center gap-2">
                      <Avatar userId={r.userId} size={22} />
                      {r.name}
                    </span>
                  </td>
                  <td className="px-4 py-2 text-slate-500">{r.department ?? '-'}</td>
                  <td className="px-4 py-2 text-right">{r.presentDays}일</td>
                  <td className="px-4 py-2 text-right">{fmtHours(r.totalHours)}</td>
                  <td className="px-4 py-2 text-right text-slate-500">{r.presentDays ? fmtHours(r.avgHours) : '-'}</td>
                  <td className={cx('px-4 py-2 text-right', r.lateCount > 0 && 'text-rose-600 font-medium')}>{r.lateCount}</td>
                  <td className="px-4 py-2 text-right">{fmtDays(r.leaveDays)}</td>
                  <td className="px-4 py-2 text-right text-slate-500">{r.remoteDays}</td>
                  <td className="px-4 py-2 text-right text-slate-500">{r.fieldDays}</td>
                  <td className={cx('px-4 py-2 text-right', r.missingCheckout > 0 ? 'text-amber-600 font-medium' : 'text-slate-400')}>{r.missingCheckout}</td>
                </tr>
              ))}
            </tbody>
            {total && (
              <tfoot className="bg-slate-50 border-t border-slate-200 font-semibold text-slate-700 tabular-nums">
                <tr>
                  <td className="px-4 py-2" colSpan={2}>
                    합계 ({rep.rows.length}명)
                  </td>
                  <td className="px-4 py-2 text-right">{total.present}일</td>
                  <td className="px-4 py-2 text-right">{fmtHours(total.hours)}</td>
                  <td />
                  <td className="px-4 py-2 text-right">{total.late}</td>
                  <td className="px-4 py-2 text-right">{fmtDays(total.leave)}</td>
                  <td colSpan={3} />
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
    </section>
  )
}

function GrantSection() {
  const tz = useTz()
  const [year, setYear] = useState(() => Number(todayIn(tz).slice(0, 4)))
  const [data, setData] = useState<{ year: number; defaultDays: number; rows: GrantRow[] } | null>(null)
  const [edits, setEdits] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState<string | null>(null)

  const load = () => api.get<{ year: number; defaultDays: number; rows: GrantRow[] }>(`/leave/grants${qs({ year })}`).then(setData, (e) => toast.error(e.message))
  useEffect(() => {
    setData(null)
    setEdits({})
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [year])

  const save = async (r: GrantRow) => {
    const v = Number(edits[r.userId])
    if (!Number.isFinite(v) || v < 0 || !Number.isInteger(v * 2)) return toast.error('0.5일 단위의 숫자를 입력하세요')
    setSaving(r.userId)
    try {
      await api.put('/leave/grants', { userId: r.userId, year, days: v })
      toast.success(`${r.name}님 ${year}년 연차를 ${fmtDays(v)}일로 저장했습니다`)
      setEdits(({ [r.userId]: _, ...rest }) => rest)
      await load()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setSaving(null)
    }
  }

  return (
    <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-100 flex flex-wrap items-center gap-3">
        <h2 className="font-semibold text-slate-800">연차 부여</h2>
        <YearPicker value={year} onChange={setYear} />
        {data && <span className="text-xs text-slate-500">별도 설정이 없으면 기본 {data.defaultDays}일이 부여됩니다</span>}
      </div>
      {!data ? (
        <div className="py-10 flex justify-center">
          <Spinner />
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs text-slate-500">
              <tr>
                <th className="px-4 py-2 text-left font-semibold">이름</th>
                <th className="px-4 py-2 text-left font-semibold">부서</th>
                <th className="px-4 py-2 text-left font-semibold w-48">부여 일수</th>
                <th className="px-4 py-2 text-right font-semibold">사용</th>
                <th className="px-4 py-2 text-right font-semibold">대기</th>
                <th className="px-4 py-2 text-right font-semibold">잔여</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 tabular-nums">
              {data.rows.map((r) => {
                const dirty = edits[r.userId] !== undefined && Number(edits[r.userId]) !== r.days
                return (
                  <tr key={r.userId}>
                    <td className="px-4 py-2 whitespace-nowrap">
                      <span className="inline-flex items-center gap-2">
                        <Avatar userId={r.userId} size={22} />
                        {r.name}
                      </span>
                    </td>
                    <td className="px-4 py-2 text-slate-500">{r.department ?? '-'}</td>
                    <td className="px-4 py-1.5">
                      <div className="flex items-center gap-1.5">
                        <input
                          type="number"
                          step={0.5}
                          min={0}
                          value={edits[r.userId] ?? String(r.days)}
                          onChange={(e) => setEdits((x) => ({ ...x, [r.userId]: e.target.value }))}
                          onKeyDown={(e) => e.key === 'Enter' && dirty && save(r)}
                          className={cx(
                            'w-20 rounded-md border px-2 py-1 text-sm text-right focus:outline-none focus:ring-2 focus:ring-indigo-500/40',
                            dirty ? 'border-indigo-400 bg-indigo-50' : 'border-slate-300',
                          )}
                        />
                        <span className="text-xs text-slate-400">일</span>
                        {!r.explicit && !dirty && <span className="text-[11px] text-slate-400">기본값</span>}
                        {dirty && (
                          <Button size="sm" icon={<Save className="w-3 h-3" />} loading={saving === r.userId} onClick={() => save(r)}>
                            저장
                          </Button>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-2 text-right">{fmtDays(r.used)}</td>
                    <td className="px-4 py-2 text-right text-amber-600">{r.pending ? fmtDays(r.pending) : '-'}</td>
                    <td className={cx('px-4 py-2 text-right font-medium', r.remaining < 0 ? 'text-rose-600' : 'text-emerald-700')}>{fmtDays(r.remaining)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
