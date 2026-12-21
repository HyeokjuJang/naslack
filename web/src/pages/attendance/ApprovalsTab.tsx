import { useEffect, useState } from 'react'
import { Check, Inbox, X } from 'lucide-react'
import { api, qs } from '../../lib/api'
import { rt } from '../../lib/ws'
import { useStore } from '../../lib/store'
import { cx, fmtDateTime, fromNow } from '../../lib/format'
import { Avatar, Badge, Button, Empty, Field, Modal, Spinner, Textarea, toast } from '../../components/ui'
import { Balance, fmtDays, fmtRange, LEAVE_STATUS, LeaveRequest } from './util'

export function ApprovalsTab({ onCount }: { onCount?: (n: number) => void }) {
  const users = useStore((s) => s.users)
  const [pending, setPending] = useState<LeaveRequest[] | null>(null)
  const [history, setHistory] = useState<LeaveRequest[]>([])
  const [rejecting, setRejecting] = useState<LeaveRequest | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const load = async () => {
    try {
      const [p, all] = await Promise.all([api.get<LeaveRequest[]>('/leave/requests?scope=approvals'), api.get<LeaveRequest[]>('/leave/requests?scope=all')])
      setPending(p)
      onCount?.(p.length)
      setHistory(
        all
          .filter((r) => r.status === 'approved' || r.status === 'rejected')
          .sort((a, b) => (b.decidedAt ?? 0) - (a.decidedAt ?? 0))
          .slice(0, 30),
      )
    } catch (e: any) {
      toast.error(e.message)
    }
  }
  useEffect(() => {
    load()
    const off = rt.on('leave.changed', () => load())
    return () => {
      off()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const approve = async (r: LeaveRequest) => {
    setBusy(r.id)
    try {
      await api.post(`/leave/requests/${r.id}/approve`, {})
      toast.success(`${users[r.userId]?.name ?? ''}님의 휴가를 승인했습니다`)
      load()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="space-y-5">
      <section>
        <h2 className="text-sm font-semibold text-slate-700 mb-2">
          승인 대기 {pending && <span className="text-slate-400 font-normal">{pending.length}건</span>}
        </h2>
        {!pending ? (
          <div className="py-10 flex justify-center">
            <Spinner />
          </div>
        ) : pending.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-xl">
            <Empty icon={<Inbox className="w-10 h-10" />} title="처리할 휴가 신청이 없습니다" />
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {pending.map((r) => {
              const u = users[r.userId]
              return (
                <div key={r.id} className="bg-white border border-slate-200 rounded-xl p-4">
                  <div className="flex items-start gap-3">
                    <Avatar userId={r.userId} size={36} />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-slate-900">{u?.name ?? '알 수 없음'}</span>
                        <span className="text-xs text-slate-400 truncate">{[u?.department, u?.title].filter(Boolean).join(' · ')}</span>
                      </div>
                      <div className="text-xs text-slate-400">{fromNow(r.createdAt)} 신청</div>
                    </div>
                    <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-semibold text-white" style={{ background: r.typeColor }}>
                      {r.typeName}
                    </span>
                  </div>
                  <div className="mt-3 rounded-lg bg-slate-50 px-3 py-2">
                    <div className="text-sm font-medium text-slate-800 tabular-nums">
                      {fmtRange(r)} <span className="text-slate-500 font-normal">· {fmtDays(r.days)}일</span>
                    </div>
                    {r.reason && <div className="text-sm text-slate-600 mt-1 whitespace-pre-wrap">{r.reason}</div>}
                    {r.deducts && <RequesterBalance userId={r.userId} year={Number(r.startDate.slice(0, 4))} days={r.days} />}
                  </div>
                  <div className="flex justify-end gap-2 mt-3">
                    <Button size="sm" variant="secondary" icon={<X className="w-3.5 h-3.5" />} onClick={() => setRejecting(r)} disabled={!r.canApprove}>
                      반려
                    </Button>
                    <Button size="sm" variant="success" icon={<Check className="w-3.5 h-3.5" />} loading={busy === r.id} onClick={() => approve(r)} disabled={!r.canApprove}>
                      승인
                    </Button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {history.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-100 text-sm font-semibold text-slate-700">최근 처리 내역</div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <tbody className="divide-y divide-slate-100">
                {history.map((r) => (
                  <tr key={r.id}>
                    <td className="px-4 py-2 whitespace-nowrap">
                      <span className="inline-flex items-center gap-2">
                        <Avatar userId={r.userId} size={22} />
                        {users[r.userId]?.name}
                      </span>
                    </td>
                    <td className="px-4 py-2 whitespace-nowrap">
                      <span className="inline-flex items-center gap-1.5">
                        <span className="w-2 h-2 rounded-sm" style={{ background: r.typeColor }} />
                        {r.typeName}
                      </span>
                    </td>
                    <td className="px-4 py-2 whitespace-nowrap tabular-nums">
                      {fmtRange(r)} · {fmtDays(r.days)}일
                    </td>
                    <td className="px-4 py-2">
                      <Badge color={LEAVE_STATUS[r.status].color}>{LEAVE_STATUS[r.status].label}</Badge>
                    </td>
                    <td className="px-4 py-2 text-xs text-slate-500 whitespace-nowrap">
                      {r.approverId ? users[r.approverId]?.name : ''} · {r.decidedAt ? fmtDateTime(r.decidedAt) : ''}
                    </td>
                    <td className="px-4 py-2 text-xs text-slate-500 max-w-xs truncate">{r.decisionNote}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <RejectModal
        request={rejecting}
        onClose={() => setRejecting(null)}
        onDone={() => {
          setRejecting(null)
          load()
        }}
      />
    </div>
  )
}

function RequesterBalance({ userId, year, days }: { userId: string; year: number; days: number }) {
  const [b, setB] = useState<Balance | null>(null)
  useEffect(() => {
    api.get<Balance>(`/leave/balance${qs({ userId, year })}`).then(setB, () => {})
  }, [userId, year])
  if (!b) return null
  const left = b.remaining - days
  return (
    <div className={cx('text-xs mt-1.5', left < 0 ? 'text-rose-600' : 'text-slate-500')}>
      {year}년 잔여 {fmtDays(b.remaining)}일 → 승인 후 {fmtDays(left)}일
    </div>
  )
}

function RejectModal({ request, onClose, onDone }: { request: LeaveRequest | null; onClose: () => void; onDone: () => void }) {
  const users = useStore((s) => s.users)
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => setNote(''), [request])
  const submit = async () => {
    if (!request) return
    setSaving(true)
    try {
      await api.post(`/leave/requests/${request.id}/reject`, { note: note.trim() || null })
      toast.success('반려했습니다')
      onDone()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <Modal
      open={!!request}
      onClose={onClose}
      title="휴가 신청 반려"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button variant="danger" onClick={submit} loading={saving}>
            반려
          </Button>
        </>
      }
    >
      {request && (
        <div className="space-y-3">
          <div className="text-sm text-slate-700">
            <b>{users[request.userId]?.name}</b>님의 {request.typeName} · {fmtRange(request)} ({fmtDays(request.days)}일)
          </div>
          <Field label="반려 사유" hint="신청자에게 봇 메시지로 전달됩니다">
            <Textarea autoFocus rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="예: 해당 기간 프로젝트 일정으로 조정 부탁드립니다" />
          </Field>
        </div>
      )}
    </Modal>
  )
}
