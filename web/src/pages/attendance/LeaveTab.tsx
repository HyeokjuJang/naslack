import { useEffect, useMemo, useState } from 'react'
import { CalendarPlus, ChevronLeft, ChevronRight } from 'lucide-react'
import { api, qs } from '../../lib/api'
import { rt } from '../../lib/ws'
import { useStore } from '../../lib/store'
import { cx, fmtDateTime } from '../../lib/format'
import { Badge, Button, Empty, Field, Input, Modal, Select, Spinner, Textarea, toast, confirmDialog } from '../../components/ui'
import { Balance, businessDays, fmtDays, fmtRange, isWeekend, LEAVE_STATUS, LeaveRequest, LeaveType, todayIn, useTz } from './util'

export function YearPicker({ value, onChange }: { value: number; onChange: (y: number) => void }) {
  return (
    <div className="inline-flex items-center gap-1">
      <button onClick={() => onChange(value - 1)} className="p-1.5 rounded-md hover:bg-slate-100 text-slate-500" title="이전 해">
        <ChevronLeft className="w-4 h-4" />
      </button>
      <span className="text-sm font-semibold text-slate-800 tabular-nums w-14 text-center">{value}년</span>
      <button onClick={() => onChange(value + 1)} className="p-1.5 rounded-md hover:bg-slate-100 text-slate-500" title="다음 해">
        <ChevronRight className="w-4 h-4" />
      </button>
    </div>
  )
}

export function LeaveTab() {
  const tz = useTz()
  const users = useStore((s) => s.users)
  const [year, setYear] = useState(() => Number(todayIn(tz).slice(0, 4)))
  const [types, setTypes] = useState<LeaveType[]>([])
  const [balance, setBalance] = useState<Balance | null>(null)
  const [requests, setRequests] = useState<LeaveRequest[] | null>(null)
  const [open, setOpen] = useState(false)

  const load = async () => {
    try {
      const [b, r] = await Promise.all([api.get<Balance>(`/leave/balance${qs({ year })}`), api.get<LeaveRequest[]>(`/leave/requests${qs({ scope: 'mine', year })}`)])
      setBalance(b)
      setRequests(r)
    } catch (e: any) {
      toast.error(e.message)
    }
  }
  useEffect(() => {
    api.get<LeaveType[]>('/leave/types').then(setTypes, () => {})
  }, [])
  useEffect(() => {
    setRequests(null)
    load()
    const off = rt.on('leave.changed', () => load())
    return () => {
      off()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [year])

  const cancel = async (r: LeaveRequest) => {
    if (!(await confirmDialog(`${r.typeName} ${fmtRange(r)} 신청을 취소할까요?`))) return
    try {
      await api.post(`/leave/requests/${r.id}/cancel`)
      toast.success('취소했습니다')
      load()
    } catch (e: any) {
      toast.error(e.message)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <YearPicker value={year} onChange={setYear} />
        <div className="flex-1" />
        <Button icon={<CalendarPlus className="w-4 h-4" />} onClick={() => setOpen(true)}>
          휴가 신청
        </Button>
      </div>

      <div className="grid gap-3 grid-cols-2 md:grid-cols-4">
        <BalanceCard label="부여" value={balance?.granted} tone="text-slate-900" />
        <BalanceCard label="사용" value={balance?.used} tone="text-indigo-600" />
        <BalanceCard label="승인 대기" value={balance?.pending} tone="text-amber-600" />
        <BalanceCard
          label="잔여"
          value={balance?.remaining}
          tone="text-emerald-600"
          sub={balance && balance.pending > 0 ? `대기 반영 시 ${fmtDays(balance.available)}일` : undefined}
          bar={balance ? (balance.granted ? balance.remaining / balance.granted : 0) : undefined}
        />
      </div>
      {balance && balance.otherUsed > 0 && <p className="text-xs text-slate-500">연차에서 차감되지 않는 휴가(병가·경조사 등) {fmtDays(balance.otherUsed)}일 사용</p>}

      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100 font-semibold text-sm text-slate-800">내 신청 내역</div>
        {!requests ? (
          <div className="py-10 flex justify-center">
            <Spinner />
          </div>
        ) : requests.length === 0 ? (
          <Empty title={`${year}년 신청 내역이 없습니다`}>오른쪽 위 ‘휴가 신청’ 버튼으로 신청하세요</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-xs text-slate-500">
                <tr>
                  <th className="px-4 py-2 text-left font-semibold">종류</th>
                  <th className="px-4 py-2 text-left font-semibold">기간</th>
                  <th className="px-4 py-2 text-left font-semibold">일수</th>
                  <th className="px-4 py-2 text-left font-semibold">사유</th>
                  <th className="px-4 py-2 text-left font-semibold">상태</th>
                  <th className="px-4 py-2 text-left font-semibold">처리</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {requests.map((r) => (
                  <tr key={r.id} className={cx(r.status === 'cancelled' && 'text-slate-400')}>
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-2.5 h-2.5 rounded-sm" style={{ background: r.typeColor }} />
                        {r.typeName}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap tabular-nums">{fmtRange(r)}</td>
                    <td className="px-4 py-2.5 tabular-nums">{fmtDays(r.days)}일</td>
                    <td className="px-4 py-2.5 max-w-xs truncate text-slate-600" title={r.reason ?? ''}>
                      {r.reason || <span className="text-slate-300">-</span>}
                    </td>
                    <td className="px-4 py-2.5">
                      <Badge color={LEAVE_STATUS[r.status].color}>{LEAVE_STATUS[r.status].label}</Badge>
                    </td>
                    <td className="px-4 py-2.5 text-xs text-slate-500">
                      {r.approverId && (r.status === 'approved' || r.status === 'rejected') ? (
                        <div>
                          {users[r.approverId]?.name} · {r.decidedAt ? fmtDateTime(r.decidedAt) : ''}
                          {r.decisionNote && <div className="text-slate-600">“{r.decisionNote}”</div>}
                        </div>
                      ) : (
                        <span className="text-slate-300">신청 {fmtDateTime(r.createdAt)}</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      {r.canCancel && (
                        <Button size="sm" variant="ghost" onClick={() => cancel(r)}>
                          취소
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <LeaveRequestModal open={open} onClose={() => setOpen(false)} types={types} balance={balance} onDone={load} />
    </div>
  )
}

function BalanceCard({ label, value, tone, sub, bar }: { label: string; value?: number; tone: string; sub?: string; bar?: number }) {
  return (
    <div className="bg-white border border-slate-200 rounded-xl px-4 py-3">
      <div className="text-xs text-slate-500">{label}</div>
      <div className={cx('text-2xl font-bold tabular-nums mt-0.5', tone)}>
        {value === undefined ? '-' : fmtDays(value)}
        <span className="text-sm font-medium text-slate-400 ml-0.5">일</span>
      </div>
      {bar !== undefined && (
        <div className="h-1.5 rounded-full bg-slate-100 mt-1.5 overflow-hidden">
          <div className="h-full bg-emerald-500" style={{ width: `${Math.max(0, Math.min(1, bar)) * 100}%` }} />
        </div>
      )}
      {sub && <div className="text-[11px] text-slate-400 mt-1">{sub}</div>}
    </div>
  )
}

function LeaveRequestModal({ open, onClose, types, balance, onDone }: { open: boolean; onClose: () => void; types: LeaveType[]; balance: Balance | null; onDone: () => void }) {
  const tz = useTz()
  const [typeId, setTypeId] = useState('lt_annual')
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [half, setHalf] = useState<'' | 'am' | 'pm'>('')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    const t = todayIn(tz)
    setTypeId(types.find((x) => x.id === 'lt_annual')?.id ?? types[0]?.id ?? 'lt_annual')
    setStart(t)
    setEnd(t)
    setHalf('')
    setReason('')
  }, [open, types, tz])

  const type = types.find((t) => t.id === typeId)
  const single = !!start && start === end
  const days = useMemo(() => (half && single ? (isWeekend(start) ? 0 : 0.5) : businessDays(start, end)), [start, end, half, single])
  const sameYear = start.slice(0, 4) === String(balance?.year)
  const after = balance && type?.deducts && sameYear ? balance.available - days : null
  const over = after !== null && after < 0

  const submit = async () => {
    if (!start || !end) return toast.error('기간을 선택하세요')
    if (end < start) return toast.error('종료일이 시작일보다 빠릅니다')
    if (days <= 0) return toast.error('선택한 기간에 근무일이 없습니다')
    setSaving(true)
    try {
      await api.post('/leave/requests', { typeId, startDate: start, endDate: end, half: half && single ? half : null, reason: reason.trim() || null })
      toast.success('휴가를 신청했습니다. 승인을 기다려 주세요')
      onClose()
      onDone()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="휴가 신청"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button onClick={submit} loading={saving} disabled={days <= 0}>
            신청
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="종류">
          <Select value={typeId} onChange={(e) => setTypeId(e.target.value)} className="w-full">
            {types.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
                {t.deducts ? ' (연차 차감)' : t.paid ? '' : ' (무급)'}
              </option>
            ))}
          </Select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="시작일">
            <Input
              type="date"
              value={start}
              onChange={(e) => {
                const v = e.target.value
                setStart(v)
                if (!end || end < v) setEnd(v)
              }}
            />
          </Field>
          <Field label="종료일">
            <Input type="date" value={end} min={start || undefined} onChange={(e) => setEnd(e.target.value)} />
          </Field>
        </div>
        <Field label="사용 단위" hint={single ? undefined : '반차는 하루를 선택했을 때만 가능합니다'}>
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                ['', '종일'],
                ['am', '오전 반차'],
                ['pm', '오후 반차'],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                type="button"
                disabled={v !== '' && !single}
                onClick={() => setHalf(v)}
                className={cx(
                  'rounded-lg border py-2 text-sm transition disabled:opacity-40 disabled:cursor-not-allowed',
                  (half === v || (!single && v === '')) ? 'border-indigo-500 bg-indigo-50 text-indigo-700 font-semibold' : 'border-slate-200 text-slate-600 hover:bg-slate-50',
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </Field>
        <Field label="사유">
          <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="예: 개인 사유, 가족 행사 등" />
        </Field>

        <div className={cx('rounded-lg px-4 py-3 text-sm flex items-center justify-between', over ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-700')}>
          <span>
            신청 일수 <b className="text-base tabular-nums">{fmtDays(days)}</b>일<span className="text-xs text-slate-400 ml-1">(주말 제외)</span>
          </span>
          {after !== null && (
            <span className="text-xs">
              {over ? '잔여 연차가 부족합니다' : '신청 후 사용 가능'} <b className="tabular-nums">{fmtDays(Math.max(after, 0))}</b>일
            </span>
          )}
          {type && !type.deducts && <span className="text-xs text-slate-500">연차에서 차감되지 않습니다</span>}
        </div>
      </div>
    </Modal>
  )
}
