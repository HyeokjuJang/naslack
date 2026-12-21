import { useEffect, useRef, useState } from 'react'
import { Ban, Check, Copy, Link, Mail, RotateCw, UserPlus } from 'lucide-react'
import { api } from '../../../lib/api'
import { cx, fmtDateTime, fmtSize } from '../../../lib/format'
import { Badge, Button, Field, Input, Modal, Toggle, toast, confirmDialog } from '../../../components/ui'
import { copyText, ImportItem, ImportLogLine, ImportProgress, ImportStage, InviteLink, isActive, STATUS_COLOR, STATUS_LABEL } from './types'

const STAGES: { key: ImportStage; label: string }[] = [
  { key: 'extract', label: '압축 해제' },
  { key: 'users', label: '사용자' },
  { key: 'channels', label: '채널' },
  { key: 'scan', label: '메시지 확인' },
  { key: 'messages', label: '메시지' },
  { key: 'finalize', label: '정리' },
]

function Bar({ value, total, className }: { value: number; total: number; className?: string }) {
  const pct = total > 0 ? Math.min(100, (value / total) * 100) : 0
  return (
    <div className={cx('h-2 rounded-full bg-slate-100 overflow-hidden', className)}>
      <div className="h-full bg-indigo-500 transition-[width] duration-500" style={{ width: `${pct}%` }} />
    </div>
  )
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-md border border-slate-200 bg-white px-3 py-2">
      <div className="text-[11px] text-slate-500">{label}</div>
      <div className="text-base font-semibold text-slate-900 tabular-nums">{value}</div>
      {sub && <div className="text-[11px] text-slate-400 truncate">{sub}</div>}
    </div>
  )
}

const n = (v: number | undefined) => (v ?? 0).toLocaleString('ko-KR')

function Stepper({ stage, status }: { stage: ImportStage; status: ImportItem['status'] }) {
  const idx = STAGES.findIndex((s) => s.key === stage)
  const finished = status === 'done'
  return (
    <div className="flex items-center gap-1 flex-wrap">
      {STAGES.map((s, i) => {
        const done = finished || (idx >= 0 && i < idx)
        const cur = !finished && i === idx && isActive(status)
        return (
          <div key={s.key} className="flex items-center gap-1">
            <span
              className={cx(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                done ? 'bg-emerald-50 text-emerald-700' : cur ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-400',
              )}
            >
              {done && <Check className="w-3 h-3" />}
              {s.label}
            </span>
            {i < STAGES.length - 1 && <span className="w-3 h-px bg-slate-200" />}
          </div>
        )
      })}
    </div>
  )
}

function LogView({ lines }: { lines: ImportLogLine[] }) {
  const ref = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  useEffect(() => {
    const el = ref.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [lines])
  const time = (t: number) => new Date(t).toLocaleTimeString('ko-KR', { hour12: false })
  return (
    <div
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
      }}
      className="h-56 overflow-y-auto rounded-md bg-slate-900 text-slate-200 font-mono text-[12px] leading-relaxed p-3"
    >
      {lines.length === 0 && <div className="text-slate-500">기록이 없습니다.</div>}
      {lines.map((l, i) => (
        <div key={i} className={cx('whitespace-pre-wrap break-all', l.level === 'error' ? 'text-rose-300' : l.level === 'warn' ? 'text-amber-300' : '')}>
          <span className="text-slate-500 select-none">{time(l.t)} </span>
          {l.text}
        </div>
      ))}
    </div>
  )
}

function InvitePanel({ importId }: { importId: string }) {
  const [links, setLinks] = useState<InviteLink[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)
  const url = (p: string) => `${location.origin}${p}`

  const make = async () => {
    setLoading(true)
    try {
      const list = await api.post<InviteLink[]>(`/admin/import/slack/${importId}/invites`, {})
      setLinks(list)
      if (!list.length) toast.info('초대할 사용자가 없습니다 (이메일이 있고 아직 가입하지 않은 사용자만 대상)')
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setLoading(false)
    }
  }
  const copy = async (key: string, text: string) => {
    if (await copyText(text)) {
      setCopied(key)
      setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500)
    } else toast.error('복사하지 못했습니다. 직접 선택해 복사하세요.')
  }
  const mailto = (l: InviteLink) =>
    `mailto:${encodeURIComponent(l.email)}?subject=${encodeURIComponent('NASlack 가입 안내')}&body=${encodeURIComponent(
      `${l.name}님, 슬랙 대화 기록을 옮겨 둔 사내 메신저에 가입해 주세요.\n아래 링크에서 비밀번호를 정하면 기존 대화가 연결된 계정으로 로그인됩니다.\n\n${url(l.path)}\n`,
    )}`

  return (
    <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 p-4 space-y-3">
      <div className="flex items-center gap-3 flex-wrap">
        <div className="flex-1 min-w-0">
          <div className="font-semibold text-sm text-slate-800">가져온 사용자 초대</div>
          <div className="text-xs text-slate-500">이메일이 있고 아직 비밀번호를 정하지 않은 사용자에게 보낼 링크입니다. 링크로 들어오면 기존 대화 기록이 연결된 계정을 그대로 씁니다 (14일간 유효).</div>
        </div>
        <Button variant="success" icon={<UserPlus className="w-4 h-4" />} loading={loading} onClick={make}>
          {links ? '다시 불러오기' : '가입 초대 링크 만들기'}
        </Button>
      </div>
      {links && links.length > 0 && (
        <>
          <div className="flex items-center gap-2">
            <span className="text-xs text-slate-500 flex-1">{links.length}명</span>
            <Button
              size="sm"
              variant="secondary"
              icon={copied === '*' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              onClick={() => copy('*', ['이름\t이메일\t초대 링크', ...links.map((l) => `${l.name}\t${l.email}\t${url(l.path)}`)].join('\n'))}
            >
              전체 복사 (표 형식)
            </Button>
          </div>
          <div className="max-h-80 overflow-auto rounded-md border border-slate-200 bg-white">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-xs text-slate-500 sticky top-0">
                <tr>
                  <th className="text-left font-medium px-3 py-2">이름</th>
                  <th className="text-left font-medium px-3 py-2">이메일</th>
                  <th className="text-left font-medium px-3 py-2">초대 링크</th>
                  <th className="px-3 py-2 w-20" />
                </tr>
              </thead>
              <tbody>
                {links.map((l) => (
                  <tr key={l.userId} className="border-t border-slate-100">
                    <td className="px-3 py-1.5 whitespace-nowrap">
                      {l.name} <span className="text-xs text-slate-400">@{l.handle}</span>
                    </td>
                    <td className="px-3 py-1.5 text-slate-600 whitespace-nowrap">{l.email}</td>
                    <td className="px-3 py-1.5">
                      <input
                        readOnly
                        value={url(l.path)}
                        onFocus={(e) => e.currentTarget.select()}
                        className="w-full min-w-56 font-mono text-xs bg-slate-50 border border-slate-200 rounded px-2 py-1 text-slate-600"
                      />
                    </td>
                    <td className="px-3 py-1.5">
                      <div className="flex items-center gap-1 justify-end">
                        <button title="링크 복사" onClick={() => copy(l.userId, url(l.path))} className="p-1.5 rounded hover:bg-slate-100 text-slate-500">
                          {copied === l.userId ? <Check className="w-4 h-4 text-emerald-600" /> : <Link className="w-4 h-4" />}
                        </button>
                        <a title="메일 앱으로 보내기" href={mailto(l)} className="p-1.5 rounded hover:bg-slate-100 text-slate-500">
                          <Mail className="w-4 h-4" />
                        </a>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  )
}

function RerunModal({ item, open, onClose, onDone }: { item: ImportItem; open: boolean; onClose: () => void; onDone: (it: ImportItem) => void }) {
  const [downloadFiles, setDownloadFiles] = useState(item.options.downloadFiles)
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    setBusy(true)
    try {
      const it = await api.post<ImportItem>(`/admin/imports/${item.id}/rerun`, { downloadFiles, slackToken: token.trim() || undefined })
      onDone(it)
      onClose()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="같은 ZIP으로 다시 실행"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            닫기
          </Button>
          <Button loading={busy} onClick={submit} icon={<RotateCw className="w-4 h-4" />}>
            다시 실행
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-sm">
        <p className="text-slate-600">이미 가져온 사용자·채널·메시지는 건너뛰고, 빠진 메시지와 받지 못한 첨부 파일만 다시 가져옵니다.</p>
        <Toggle checked={downloadFiles} onChange={setDownloadFiles} label="첨부 파일도 내려받기" />
        {downloadFiles && (
          <Field label="슬랙 토큰 (선택)" hint="보안을 위해 토큰은 작업이 끝나면 지워집니다. 필요하면 다시 입력하세요.">
            <Input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder="xoxb-… 또는 xoxp-…" />
          </Field>
        )}
      </div>
    </Modal>
  )
}

export default function ImportProgressView({ item, onChange }: { item: ImportItem; onChange: (it: ImportItem) => void }) {
  const [cancelling, setCancelling] = useState(false)
  const [rerun, setRerun] = useState(false)
  const p: ImportProgress | null = item.progress
  const active = isActive(item.status)

  const cancel = async () => {
    if (!(await confirmDialog('가져오기를 취소할까요? 지금까지 가져온 내용은 남습니다.'))) return
    setCancelling(true)
    try {
      onChange(await api.post<ImportItem>(`/admin/imports/${item.id}/cancel`, {}))
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setCancelling(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 flex-wrap">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <Badge color={STATUS_COLOR[item.status]}>{STATUS_LABEL[item.status]}</Badge>
            {p?.cancelRequested && active && <Badge color="amber">취소 요청됨</Badge>}
            <span className="font-medium text-slate-800 truncate">{item.fileName ?? '슬랙 내보내기'}</span>
            {item.fileSize != null && <span className="text-xs text-slate-400">{fmtSize(item.fileSize)}</span>}
          </div>
          <div className="text-xs text-slate-500 mt-1">
            {fmtDateTime(item.createdAt)} 시작{item.createdByName ? ` · ${item.createdByName}` : ''}
            {item.finishedAt ? ` · ${fmtDateTime(item.finishedAt)} 종료` : ''}
            {' · '}
            {item.options.downloadFiles ? '첨부 파일 받기' : '첨부 파일 건너뜀'}
            {item.options.importDms ? ' · DM 포함' : ''}
            {item.options.channelFilter ? ` · 채널 ${item.options.channelFilter.length}개 선택` : ' · 모든 채널'}
          </div>
        </div>
        {active ? (
          <Button variant="secondary" size="sm" icon={<Ban className="w-3.5 h-3.5" />} loading={cancelling} disabled={p?.cancelRequested} onClick={cancel}>
            취소
          </Button>
        ) : (
          <Button variant="secondary" size="sm" icon={<RotateCw className="w-3.5 h-3.5" />} onClick={() => setRerun(true)}>
            다시 실행
          </Button>
        )}
      </div>

      {p && <Stepper stage={p.stage} status={item.status} />}

      {p && (
        <div className="space-y-3">
          <div>
            <div className="flex justify-between text-xs text-slate-500 mb-1">
              <span>
                메시지 {n(p.messages.done)} / {n(p.messages.total)}
                {p.currentChannel && active ? <span className="text-slate-700"> · {p.currentChannel}</span> : null}
              </span>
              <span className="tabular-nums">{p.messages.total ? Math.floor((p.messages.done / p.messages.total) * 100) : 0}%</span>
            </div>
            <Bar value={p.messages.done} total={p.messages.total} />
          </div>
          <div>
            <div className="flex justify-between text-xs text-slate-500 mb-1">
              <span>
                채널 {n(p.channels.done)} / {n(p.channels.total)}
              </span>
            </div>
            <Bar value={p.channels.done} total={p.channels.total} className="h-1.5" />
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <Stat label="사용자" value={n(p.users)} sub={`신규 ${n(p.usersCreated)} · 기존 연결 ${n(p.usersMatched)}`} />
            <Stat label="가져온 메시지" value={n(p.messages.imported)} sub={`건너뜀 ${n(p.messages.skipped)}`} />
            <Stat label="첨부 파일" value={n(p.files.done)} sub={`실패 ${n(p.files.failed)} · 받지 않음 ${n(p.files.skipped)}`} />
            <Stat label="반응(이모지)" value={n(p.reactions)} />
          </div>
        </div>
      )}

      {item.error && <div className="rounded-md bg-rose-50 border border-rose-200 text-rose-700 text-sm px-3 py-2">{item.error}</div>}

      <div>
        <div className="text-xs font-semibold text-slate-600 mb-1">진행 기록</div>
        <LogView lines={item.log ?? []} />
      </div>

      {item.status === 'done' && <InvitePanel importId={item.id} />}

      {rerun && <RerunModal item={item} open={rerun} onClose={() => setRerun(false)} onDone={onChange} />}
    </div>
  )
}
