import { useEffect, useState } from 'react'
import { ArrowDown, ArrowUp, History, Pencil, Play, Plus, Trash2, Workflow as WorkflowIcon, X } from 'lucide-react'
import { api } from '../../lib/api'
import { channelLabel, useStore } from '../../lib/store'
import { cx, fmtDateTime, fromNow } from '../../lib/format'
import { Badge, Button, Empty, Field, IconButton, Input, Menu, MenuItem, Modal, Select, Spinner, Textarea, Toggle, toast, confirmDialog } from '../ui'

type Trigger =
  | { type: 'message'; channelId: string; contains?: string }
  | { type: 'reaction'; channelId: string; emoji: string }
  | { type: 'member_joined'; channelId: string }
  | { type: 'schedule'; time: string; days: number[] }
  | { type: 'manual'; channelId?: string | null }

type Step =
  | { type: 'send_message'; channelId: string; text: string; inThread?: boolean }
  | { type: 'send_dm'; to: string; text: string }
  | { type: 'reminder'; when: string; text: string }
  | { type: 'list_item'; channelId: string; title: string; assignToTrigger?: boolean }
  | { type: 'http'; url: string; secret?: string; postReply?: boolean }

interface Workflow {
  id: string
  name: string
  enabled: boolean
  trigger: Trigger
  steps: Step[]
  createdBy: string | null
  lastRunAt: number | null
  runCount: number
  nextRunAt: number | null
  canEdit: boolean
}

const DAYS = ['일', '월', '화', '수', '목', '금', '토']
const TRIGGERS: { type: Trigger['type']; label: string }[] = [
  { type: 'message', label: '채널에 글이 올라오면' },
  { type: 'reaction', label: '메시지에 이모지 반응을 달면' },
  { type: 'member_joined', label: '누가 채널에 들어오면' },
  { type: 'schedule', label: '정해진 요일·시각에' },
  { type: 'manual', label: '직접 실행할 때 (/workflow 이름)' },
]
const STEPS: { type: Step['type']; label: string; admin?: boolean }[] = [
  { type: 'send_message', label: '채널에 메시지 보내기' },
  { type: 'send_dm', label: 'DM 보내기' },
  { type: 'reminder', label: '리마인더 걸기' },
  { type: 'list_item', label: '채널 리스트에 항목 추가' },
  { type: 'http', label: '외부 URL 호출 (관리자)', admin: true },
]
const VARS = '{{user}} {{user_name}} {{text}} {{channel}} {{emoji}} {{date}} {{time}} {{link}}'

const chName = (id?: string | null) => {
  const st = useStore.getState()
  const c = st.channels.find((x) => x.id === id)
  return c ? (c.kind === 'public' || c.kind === 'private' ? `#${c.name}` : channelLabel(c, st.me?.id)) : '알 수 없는 채널'
}

function describe(t: Trigger) {
  switch (t.type) {
    case 'message':
      return `${chName(t.channelId)}에 글${t.contains ? ` ("${t.contains}" 포함)` : ''}`
    case 'reaction':
      return `${chName(t.channelId)}에서 ${t.emoji} 반응`
    case 'member_joined':
      return `${chName(t.channelId)}에 새 멤버`
    case 'schedule':
      return `매주 ${t.days.map((d) => DAYS[d]).join('·')} ${t.time}`
    case 'manual':
      return `직접 실행${t.channelId ? ` (${chName(t.channelId)})` : ''}`
  }
}

export function WorkflowsView() {
  const [list, setList] = useState<Workflow[] | null>(null)
  const [edit, setEdit] = useState<Workflow | 'new' | null>(null)
  const [runs, setRuns] = useState<Workflow | null>(null)
  const users = useStore((s) => s.users)
  const me = useStore((s) => s.me!)
  const load = () => api.get<Workflow[]>('/workflows').then(setList)
  useEffect(() => {
    void load()
  }, [])
  const act = (p: Promise<unknown>, ok?: string) => p.then(() => (ok && toast.success(ok), load())).catch((e) => toast.error(e.message))
  return (
    <>
      <div className="h-14 shrink-0 border-b border-slate-200 px-5 flex items-center gap-2">
        <WorkflowIcon className="w-5 h-5 text-slate-500" />
        <span className="font-bold text-[17px] text-slate-900">워크플로</span>
        <span className="flex-1" />
        {me.role !== 'guest' && (
          <Button size="sm" icon={<Plus className="w-4 h-4" />} onClick={() => setEdit('new')}>
            만들기
          </Button>
        )}
      </div>
      <div className="flex-1 overflow-y-auto p-5">
        {!list ? (
          <Spinner />
        ) : list.length === 0 ? (
          <Empty title="워크플로가 없습니다">
            반복되는 일을 자동으로 처리합니다. 예: 새 멤버가 들어오면 안내 DM 보내기, 🆘 반응이 달리면 당직 채널에 알리기, 매주 월요일 9시에 주간 보고 요청하기
          </Empty>
        ) : (
          <div className="grid gap-3 lg:grid-cols-2">
            {list.map((w) => (
              <div key={w.id} className={cx('border rounded-xl p-4', w.enabled ? 'border-slate-200' : 'border-slate-200 bg-slate-50 opacity-70')}>
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-slate-900 truncate flex-1">{w.name}</span>
                  {w.canEdit && <Toggle checked={w.enabled} onChange={(v) => act(api.patch(`/workflows/${w.id}`, { enabled: v }))} />}
                </div>
                <div className="text-sm text-slate-600 mt-1">⚡ {describe(w.trigger)}</div>
                <ol className="mt-1.5 text-sm text-slate-500 list-decimal pl-5">
                  {w.steps.map((s, i) => (
                    <li key={i}>{STEPS.find((x) => x.type === s.type)?.label.replace(' (관리자)', '')}</li>
                  ))}
                </ol>
                <div className="flex items-center gap-1 mt-3 text-xs text-slate-400">
                  <span className="flex-1 truncate">
                    {users[w.createdBy ?? '']?.name} · {w.runCount}회 실행{w.lastRunAt && ` · 마지막 ${fromNow(w.lastRunAt)}`}
                    {w.nextRunAt && ` · 다음 ${fmtDateTime(w.nextRunAt)}`}
                  </span>
                  {(w.trigger.type === 'manual' || w.canEdit) && w.enabled && (
                    <IconButton
                      title={w.trigger.type === 'manual' ? '실행' : '시험 실행'}
                      onClick={() =>
                        api
                          .post<{ status: string; log: string[] }>(`/workflows/${w.id}/run`, {})
                          .then((r) => (r.status === 'ok' ? toast.success(`실행했습니다 · ${r.log.join(' / ')}`) : toast.error(r.log.join(' / '))))
                          .then(load)
                          .catch((e) => toast.error(e.message))
                      }
                    >
                      <Play className="w-4 h-4" />
                    </IconButton>
                  )}
                  {w.canEdit && (
                    <>
                      <IconButton title="실행 기록" onClick={() => setRuns(w)}>
                        <History className="w-4 h-4" />
                      </IconButton>
                      <IconButton title="고치기" onClick={() => setEdit(w)}>
                        <Pencil className="w-4 h-4" />
                      </IconButton>
                      <IconButton title="지우기" onClick={() => void confirmDialog(`"${w.name}" 워크플로를 지울까요?`, { danger: true }).then((ok) => void (ok && act(api.del(`/workflows/${w.id}`), '지웠습니다')))}>
                        <Trash2 className="w-4 h-4" />
                      </IconButton>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      {edit && <WorkflowEditor wf={edit === 'new' ? null : edit} onClose={() => setEdit(null)} onSaved={() => (setEdit(null), void load())} />}
      {runs && <RunsModal wf={runs} onClose={() => setRuns(null)} />}
    </>
  )
}

function RunsModal({ wf, onClose }: { wf: Workflow; onClose: () => void }) {
  const [rows, setRows] = useState<{ id: string; startedAt: number; status: string; log: string | null }[] | null>(null)
  useEffect(() => {
    api.get<typeof rows>(`/workflows/${wf.id}/runs`).then(setRows)
  }, [wf.id])
  return (
    <Modal open onClose={onClose} title={`실행 기록 · ${wf.name}`} width="max-w-xl">
      {!rows ? (
        <Spinner />
      ) : rows.length === 0 ? (
        <div className="text-sm text-slate-400 text-center py-6">아직 실행하지 않았습니다</div>
      ) : (
        <div className="divide-y divide-slate-100 max-h-[60vh] overflow-y-auto">
          {rows.map((r) => (
            <div key={r.id} className="py-2">
              <div className="flex items-center gap-2 text-sm">
                <Badge color={r.status === 'ok' ? 'green' : r.status === 'error' ? 'rose' : 'slate'}>{r.status === 'ok' ? '성공' : r.status === 'error' ? '오류' : '실행 중'}</Badge>
                <span className="text-slate-500">{fmtDateTime(r.startedAt)}</span>
              </div>
              {r.log && <pre className="text-xs text-slate-600 whitespace-pre-wrap mt-1">{r.log}</pre>}
            </div>
          ))}
        </div>
      )}
    </Modal>
  )
}

function ChannelSelect({ value, onChange, writable }: { value: string; onChange: (v: string) => void; writable?: boolean }) {
  const channels = useStore((s) => s.channels)
  const meId = useStore((s) => s.me!.id)
  const list = channels.filter((c) => !c.archived && (!writable || c.isMember))
  return (
    <Select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">채널 고르기</option>
      {list.map((c) => (
        <option key={c.id} value={c.id}>
          {c.kind === 'public' || c.kind === 'private' ? `#${c.name}` : channelLabel(c, meId)}
        </option>
      ))}
    </Select>
  )
}

function defaultStep(type: Step['type'], channelId: string): Step {
  switch (type) {
    case 'send_message':
      return { type, channelId, text: '' }
    case 'send_dm':
      return { type, to: 'trigger_user', text: '' }
    case 'reminder':
      return { type, when: '내일 오전 9시', text: '' }
    case 'list_item':
      return { type, channelId, title: '{{text}}' }
    case 'http':
      return { type, url: 'https://', postReply: true }
  }
}

function WorkflowEditor({ wf, onClose, onSaved }: { wf: Workflow | null; onClose: () => void; onSaved: () => void }) {
  const me = useStore((s) => s.me!)
  const users = useStore((s) => s.users)
  const isAdmin = me.role === 'owner' || me.role === 'admin'
  const [name, setName] = useState(wf?.name ?? '')
  const [trigger, setTrigger] = useState<Trigger>(wf?.trigger ?? { type: 'member_joined', channelId: '' })
  const [steps, setSteps] = useState<Step[]>(wf?.steps ?? [{ type: 'send_dm', to: 'trigger_user', text: '{{user_name}} 님, {{channel}} 에 오신 것을 환영합니다! 👋' }])
  const [busy, setBusy] = useState(false)
  const trigChannel = 'channelId' in trigger ? (trigger.channelId ?? '') : ''
  const setStep = (i: number, s: Step) => setSteps(steps.map((x, j) => (j === i ? s : x)))
  const move = (i: number, d: -1 | 1) => {
    const n = [...steps]
    ;[n[i], n[i + d]] = [n[i + d], n[i]]
    setSteps(n)
  }
  const save = async () => {
    setBusy(true)
    try {
      const body = { name, enabled: wf?.enabled ?? true, trigger, steps }
      if (wf) await api.put(`/workflows/${wf.id}`, body)
      else await api.post('/workflows', body)
      toast.success('저장했습니다')
      onSaved()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={wf ? '워크플로 고치기' : '워크플로 만들기'}
      width="max-w-2xl"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button onClick={save} loading={busy} disabled={!name.trim() || !steps.length}>
            저장
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="이름">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="예: 신규 입사자 환영" />
        </Field>

        <div className="border border-slate-200 rounded-lg p-3 space-y-2">
          <div className="text-xs font-semibold text-indigo-600">⚡ 언제</div>
          <Select
            value={trigger.type}
            onChange={(e) => {
              const t = e.target.value as Trigger['type']
              setTrigger(
                t === 'schedule' ? { type: t, time: '09:00', days: [1, 2, 3, 4, 5] } : t === 'reaction' ? { type: t, channelId: trigChannel, emoji: '🆘' } : t === 'manual' ? { type: t, channelId: trigChannel || null } : { type: t, channelId: trigChannel },
              )
            }}
          >
            {TRIGGERS.map((t) => (
              <option key={t.type} value={t.type}>
                {t.label}
              </option>
            ))}
          </Select>
          {trigger.type !== 'schedule' && (
            <ChannelSelect value={trigChannel} onChange={(v) => setTrigger({ ...trigger, channelId: v || (trigger.type === 'manual' ? null : '') } as Trigger)} />
          )}
          {trigger.type === 'manual' && <div className="text-xs text-slate-400">채널을 고르면 그 채널에서만, 비우면 어디서나 /workflow {name || '이름'} 으로 실행합니다</div>}
          {trigger.type === 'message' && <Input value={trigger.contains ?? ''} onChange={(e) => setTrigger({ ...trigger, contains: e.target.value })} placeholder="이 낱말이 들어간 글만 (비우면 모든 글)" />}
          {trigger.type === 'reaction' && <Input value={trigger.emoji} onChange={(e) => setTrigger({ ...trigger, emoji: e.target.value.trim() })} placeholder="이모지 (예: 🆘 또는 :party:)" />}
          {trigger.type === 'schedule' && (
            <div className="flex flex-wrap items-center gap-2">
              <Input type="time" className="w-32" value={trigger.time} onChange={(e) => setTrigger({ ...trigger, time: e.target.value })} />
              {DAYS.map((d, i) => (
                <button
                  key={d}
                  onClick={() => setTrigger({ ...trigger, days: trigger.days.includes(i) ? trigger.days.filter((x) => x !== i) : [...trigger.days, i].sort() })}
                  className={cx('w-8 h-8 rounded-full text-sm border', trigger.days.includes(i) ? 'bg-indigo-600 text-white border-indigo-600' : 'border-slate-200 text-slate-600')}
                >
                  {d}
                </button>
              ))}
            </div>
          )}
        </div>

        {steps.map((s, i) => (
          <div key={i} className="border border-slate-200 rounded-lg p-3 space-y-2">
            <div className="flex items-center gap-1">
              <span className="text-xs font-semibold text-slate-500 flex-1">
                {i + 1}. {STEPS.find((x) => x.type === s.type)?.label}
              </span>
              {i > 0 && (
                <IconButton title="위로" onClick={() => move(i, -1)}>
                  <ArrowUp className="w-3.5 h-3.5" />
                </IconButton>
              )}
              {i < steps.length - 1 && (
                <IconButton title="아래로" onClick={() => move(i, 1)}>
                  <ArrowDown className="w-3.5 h-3.5" />
                </IconButton>
              )}
              <IconButton title="단계 지우기" onClick={() => setSteps(steps.filter((_, j) => j !== i))}>
                <X className="w-3.5 h-3.5" />
              </IconButton>
            </div>
            {(s.type === 'send_message' || s.type === 'list_item') && <ChannelSelect writable value={s.channelId} onChange={(v) => setStep(i, { ...s, channelId: v })} />}
            {s.type === 'send_dm' && (
              <Select value={s.to} onChange={(e) => setStep(i, { ...s, to: e.target.value })}>
                <option value="trigger_user">워크플로를 일으킨 사람</option>
                {Object.values(users)
                  .filter((u) => u.active && u.role !== 'bot' && u.role !== 'visitor')
                  .map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                    </option>
                  ))}
              </Select>
            )}
            {s.type === 'reminder' && <Input value={s.when} onChange={(e) => setStep(i, { ...s, when: e.target.value })} placeholder="언제 (예: 내일 오전 9시, 3일 뒤)" />}
            {(s.type === 'send_message' || s.type === 'send_dm' || s.type === 'reminder') && (
              <Textarea rows={3} value={s.text} onChange={(e) => setStep(i, { ...s, text: e.target.value })} placeholder="보낼 내용" />
            )}
            {s.type === 'list_item' && (
              <>
                <Input value={s.title} onChange={(e) => setStep(i, { ...s, title: e.target.value })} placeholder="항목 제목" />
                <Toggle checked={!!s.assignToTrigger} onChange={(v) => setStep(i, { ...s, assignToTrigger: v })} label="일으킨 사람을 담당자로" />
              </>
            )}
            {s.type === 'send_message' && trigger.type !== 'schedule' && (
              <Toggle checked={!!s.inThread} onChange={(v) => setStep(i, { ...s, inThread: v })} label="같은 채널이면 원래 글의 스레드에 답하기" />
            )}
            {s.type === 'http' && (
              <>
                <Input value={s.url} onChange={(e) => setStep(i, { ...s, url: e.target.value })} placeholder="https://hooks.example.com/..." />
                <Input value={s.secret ?? ''} onChange={(e) => setStep(i, { ...s, secret: e.target.value })} placeholder="서명 비밀값 (선택, X-NASlack-Signature 헤더로 HMAC-SHA256)" />
                <Toggle checked={!!s.postReply} onChange={(v) => setStep(i, { ...s, postReply: v })} label='응답 JSON 의 "text" 를 채널에 올리기' />
                <div className="text-[11px] text-slate-400">POST JSON: {'{ workflow, trigger: { user_id, user_name, channel, text, emoji }, ts }'} · 사내망 주소는 막힙니다</div>
              </>
            )}
          </div>
        ))}
        <div className="flex items-center gap-2">
          <Menu
            align="left"
            up
            trigger={(open) => (
              <Button variant="secondary" size="sm" icon={<Plus className="w-4 h-4" />} onClick={open} disabled={steps.length >= 10}>
                단계 추가
              </Button>
            )}
          >
            {(close) =>
              STEPS.filter((x) => !x.admin || isAdmin).map((x) => (
                <MenuItem key={x.type} onClick={() => (close(), setSteps([...steps, defaultStep(x.type, trigChannel)]))}>
                  {x.label}
                </MenuItem>
              ))
            }
          </Menu>
          <span className="text-[11px] text-slate-400">쓸 수 있는 값: {VARS}</span>
        </div>
      </div>
    </Modal>
  )
}
