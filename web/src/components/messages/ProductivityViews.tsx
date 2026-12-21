import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { AlarmClock, Check, Clock, Pencil, Plus, Send, Smile, Trash2, Undo2, Users } from 'lucide-react'
import { api } from '../../lib/api'
import { channelLabel, useStore } from '../../lib/store'
import { rt } from '../../lib/ws'
import { cx, dayjs, fmtDateTime, fromNow } from '../../lib/format'
import type { CustomEmoji, Reminder, ScheduledMessage, UserGroup } from '../../lib/types'
import { Avatar, Button, Empty, Field, IconButton, Input, Modal, Spinner, Tabs, Textarea, UserPicker, toast, confirmDialog } from '../ui'
import { MessageText } from './MessageText'

function useLive<T>(load: () => Promise<T>, event: string) {
  const [data, setData] = useState<T | null>(null)
  const reload = () => load().then(setData).catch((e) => toast.error(e.message))
  useEffect(() => {
    void reload()
    return rt.on(event, () => void reload())
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [event])
  return [data, reload] as const
}

function ViewHeader({ icon, title, children }: { icon: React.ReactNode; title: string; children?: React.ReactNode }) {
  return (
    <div className="h-14 shrink-0 border-b border-slate-200 px-5 flex items-center gap-2">
      {icon}
      <span className="font-bold text-[17px] text-slate-900">{title}</span>
      <span className="flex-1" />
      {children}
    </div>
  )
}

const where = (channelId: string) => {
  const st = useStore.getState()
  const c = st.channels.find((x) => x.id === channelId)
  if (!c) return '알 수 없는 대화'
  return c.kind === 'dm' || c.kind === 'group' ? channelLabel(c, st.me?.id) : `#${c.name}`
}

// ───────── 예약된 메시지 ─────────
export function ScheduledView() {
  const [list] = useLive(() => api.get<ScheduledMessage[]>('/scheduled'), 'scheduled.changed')
  const [editing, setEditing] = useState<ScheduledMessage | null>(null)
  const nav = useNavigate()
  const act = (p: Promise<unknown>, ok?: string) => p.then(() => ok && toast.success(ok)).catch((e) => toast.error(e.message))
  return (
    <>
      <ViewHeader icon={<Clock className="w-5 h-5 text-slate-500" />} title="예약된 메시지" />
      <div className="flex-1 overflow-y-auto">
        {!list ? (
          <Spinner className="m-8" />
        ) : list.length === 0 ? (
          <Empty title="예약된 메시지가 없습니다">입력창의 보내기 버튼 옆 ▾ 를 누르면 보낼 시각을 정할 수 있습니다</Empty>
        ) : (
          list.map((s) => (
            <div key={s.id} className="group px-5 py-3 border-b border-slate-100 hover:bg-slate-50">
              <div className="flex items-center gap-2 text-xs text-slate-500">
                <button onClick={() => nav(`/c/${s.channelId}${s.parentId ? `?thread=${s.parentId}` : ''}`)} className="font-semibold text-slate-700 hover:underline">
                  {where(s.channelId)}
                  {s.parentId && ' · 스레드'}
                </button>
                <span>·</span>
                <span className={cx(s.error && 'text-rose-600')}>{s.error ? `보내지 못함: ${s.error}` : `${fmtDateTime(s.sendAt)} 전송 (${fromNow(s.sendAt)})`}</span>
                <span className="flex-1" />
                <div className="flex gap-0.5 opacity-0 group-hover:opacity-100">
                  <IconButton title="지금 보내기" onClick={() => act(api.post(`/scheduled/${s.id}/send`), '보냈습니다')}>
                    <Send className="w-4 h-4" />
                  </IconButton>
                  <IconButton title="고치기" onClick={() => setEditing(s)}>
                    <Pencil className="w-4 h-4" />
                  </IconButton>
                  <IconButton title="취소" onClick={() => void confirmDialog('예약을 취소할까요?').then((ok) => void (ok && act(api.del(`/scheduled/${s.id}`), '예약을 취소했습니다')))}>
                    <Trash2 className="w-4 h-4" />
                  </IconButton>
                </div>
              </div>
              <div className="mt-1">{s.text ? <MessageText text={s.text} /> : <span className="text-sm text-slate-400">첨부 {s.fileIds.length}개</span>}</div>
              {s.text && s.fileIds.length > 0 && <div className="text-xs text-slate-400 mt-0.5">첨부 {s.fileIds.length}개</div>}
            </div>
          ))
        )}
      </div>
      {editing && <EditScheduled s={editing} onClose={() => setEditing(null)} />}
    </>
  )
}

function EditScheduled({ s, onClose }: { s: ScheduledMessage; onClose: () => void }) {
  const [text, setText] = useState(s.text)
  const [when, setWhen] = useState(dayjs(s.sendAt).format('YYYY-MM-DDTHH:mm'))
  const at = new Date(when).getTime()
  const save = () =>
    api
      .patch(`/scheduled/${s.id}`, { text, sendAt: at })
      .then(() => (toast.success('바꿨습니다'), onClose()))
      .catch((e) => toast.error(e.message))
  return (
    <Modal
      open
      onClose={onClose}
      title="예약 메시지 고치기"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button onClick={save} disabled={!Number.isFinite(at) || at < Date.now() + 30_000 || (!text.trim() && !s.fileIds.length)}>
            저장
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="보낼 시각">
          <Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
        </Field>
        <Field label="내용" hint="멘션은 <@아이디> 형식 그대로 둡니다">
          <Textarea rows={5} value={text} onChange={(e) => setText(e.target.value)} />
        </Field>
      </div>
    </Modal>
  )
}

// ───────── 나중에 (리마인더) ─────────
export function LaterView() {
  const [tab, setTab] = useState<'open' | 'done'>('open')
  const [reloadKey, setReloadKey] = useState(0)
  useEffect(() => rt.on('reminders.changed', () => setReloadKey((k) => k + 1)), [])
  const [items, setItems] = useState<Reminder[] | null>(null)
  const [adding, setAdding] = useState(false)
  const nav = useNavigate()
  useEffect(() => {
    api
      .get<Reminder[]>(`/reminders${tab === 'done' ? '?done=1' : ''}`)
      .then(setItems)
      .catch((e) => toast.error(e.message))
  }, [tab, reloadKey])
  const act = (p: Promise<unknown>) => p.then(() => setReloadKey((k) => k + 1)).catch((e) => toast.error(e.message))
  const snooze = (r: Reminder, ms: number) => act(api.patch(`/reminders/${r.id}`, { at: Date.now() + ms }))
  return (
    <>
      <ViewHeader icon={<AlarmClock className="w-5 h-5 text-slate-500" />} title="나중에">
        <Button size="sm" icon={<Plus className="w-4 h-4" />} onClick={() => setAdding(true)}>
          리마인더
        </Button>
      </ViewHeader>
      <div className="px-5 pt-2">
        <Tabs
          value={tab}
          onChange={setTab}
          items={[
            { value: 'open', label: '진행 중' },
            { value: 'done', label: '완료' },
          ]}
        />
      </div>
      <div className="flex-1 overflow-y-auto">
        {!items ? (
          <Spinner className="m-8" />
        ) : items.length === 0 ? (
          <Empty title={tab === 'open' ? '나중에 볼 항목이 없습니다' : '완료한 항목이 없습니다'}>
            메시지 메뉴(⋯)의 "나중에 알림"이나 /remind 10분 뒤 회의 준비 처럼 입력해 추가하세요
          </Empty>
        ) : (
          items.map((r) => {
            const overdue = !r.doneAt && r.remindAt <= Date.now()
            return (
              <div key={r.id} className="group px-5 py-3 border-b border-slate-100 hover:bg-slate-50 flex gap-3">
                <button
                  onClick={() => act(api.patch(`/reminders/${r.id}`, { done: !r.doneAt }))}
                  title={r.doneAt ? '다시 열기' : '완료'}
                  className={cx('mt-0.5 w-5 h-5 shrink-0 rounded-full border flex items-center justify-center', r.doneAt ? 'bg-emerald-500 border-emerald-500 text-white' : 'border-slate-300 hover:border-emerald-500')}
                >
                  {r.doneAt && <Check className="w-3 h-3" />}
                </button>
                <div className="flex-1 min-w-0">
                  <div className={cx('text-xs', overdue ? 'text-rose-600 font-semibold' : 'text-slate-500')}>
                    {r.doneAt ? `${fmtDateTime(r.doneAt)} 완료` : `${fmtDateTime(r.remindAt)} · ${fromNow(r.remindAt)}`}
                  </div>
                  {r.text && <div className="text-[15px] text-slate-800">{r.text}</div>}
                  {r.message && (
                    <button
                      onClick={() => nav(`/c/${r.message!.channelId}${r.message!.parentId ? `?thread=${r.message!.parentId}` : `?m=${r.message!.id}`}`)}
                      className="mt-1 block w-full text-left border-l-4 border-slate-200 pl-2.5 hover:border-indigo-300"
                    >
                      <div className="flex items-center gap-1.5 text-xs text-slate-500">
                        <Avatar userId={r.message.userId} size={16} />
                        {useStore.getState().users[r.message.userId]?.name} · {where(r.message.channelId)}
                      </div>
                      <MessageText text={r.message.text} className="!text-sm line-clamp-3" />
                    </button>
                  )}
                  {r.messageId && !r.message && <div className="text-xs text-slate-400 mt-1">삭제된 메시지</div>}
                </div>
                <div className="flex gap-0.5 opacity-0 group-hover:opacity-100 items-start">
                  {!r.doneAt && (
                    <>
                      <Button size="sm" variant="secondary" onClick={() => snooze(r, 3600_000)}>
                        1시간 뒤
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => snooze(r, dayjs().add(1, 'day').hour(9).startOf('hour').valueOf() - Date.now())}>
                        내일
                      </Button>
                    </>
                  )}
                  {r.doneAt && (
                    <IconButton title="다시 열기" onClick={() => act(api.patch(`/reminders/${r.id}`, { done: false }))}>
                      <Undo2 className="w-4 h-4" />
                    </IconButton>
                  )}
                  <IconButton title="지우기" onClick={() => act(api.del(`/reminders/${r.id}`))}>
                    <Trash2 className="w-4 h-4" />
                  </IconButton>
                </div>
              </div>
            )
          })
        )}
      </div>
      {adding && <AddReminder onClose={() => (setAdding(false), setReloadKey((k) => k + 1))} />}
    </>
  )
}

function AddReminder({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState('')
  const [when, setWhen] = useState('')
  const [preview, setPreview] = useState<number | null>(null)
  useEffect(() => {
    if (!when.trim()) return setPreview(null)
    const t = setTimeout(() => {
      api
        .post<{ at: number | null }>('/reminders/parse', { when })
        .then((r) => setPreview(r.at))
        .catch(() => setPreview(null))
    }, 250)
    return () => clearTimeout(t)
  }, [when])
  const save = () =>
    api
      .post('/reminders', { text, when })
      .then(() => (toast.success('리마인더를 추가했습니다'), onClose()))
      .catch((e) => toast.error(e.message))
  return (
    <Modal
      open
      onClose={onClose}
      title="리마인더 추가"
      width="max-w-md"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button onClick={save} disabled={!text.trim() || !preview}>
            추가
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="무엇을">
          <Input autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="예: 주간 보고서 제출" />
        </Field>
        <Field label="언제" hint={when.trim() ? (preview ? `→ ${fmtDateTime(preview)} (${fromNow(preview)})` : '알아듣지 못했습니다') : '예: 10분 뒤, 내일 오전 9시, 금요일 3시, 12/24 18:00'}>
          <Input value={when} onChange={(e) => setWhen(e.target.value)} placeholder="내일 오전 9시" />
        </Field>
      </div>
    </Modal>
  )
}

// ───────── 사용자 그룹 · 이모지 ─────────
export function DirectoryView() {
  const [sp, setSp] = useSearchParams()
  const tab = (sp.get('tab') as 'groups' | 'emoji') ?? 'groups'
  return (
    <>
      <ViewHeader icon={<Users className="w-5 h-5 text-slate-500" />} title="그룹 · 이모지" />
      <div className="px-5 pt-2">
        <Tabs
          value={tab}
          onChange={(v) => setSp((p) => (p.set('tab', v), p))}
          items={[
            { value: 'groups', label: '사용자 그룹' },
            { value: 'emoji', label: '커스텀 이모지' },
          ]}
        />
      </div>
      <div className="flex-1 overflow-y-auto">{tab === 'emoji' ? <EmojiTab /> : <GroupsTab />}</div>
    </>
  )
}

function GroupsTab() {
  const groups = useStore((s) => s.groups)
  const me = useStore((s) => s.me!)
  const [edit, setEdit] = useState<UserGroup | 'new' | null>(null)
  const canEdit = (g: UserGroup) => g.createdBy === me.id || me.role === 'owner' || me.role === 'admin'
  const act = (p: Promise<unknown>) => p.catch((e) => toast.error(e.message))
  return (
    <div className="p-5">
      <div className="flex items-center mb-3">
        <p className="text-sm text-slate-500 flex-1">메시지에 @그룹아이디 를 쓰면 그룹 멤버 모두에게 알림이 갑니다.</p>
        {me.role !== 'guest' && (
          <Button size="sm" icon={<Plus className="w-4 h-4" />} onClick={() => setEdit('new')}>
            그룹 만들기
          </Button>
        )}
      </div>
      {groups.length === 0 && <Empty title="아직 그룹이 없습니다">예: @디자인팀, @당직</Empty>}
      <div className="grid gap-2 sm:grid-cols-2">
        {groups.map((g) => {
          const member = g.memberIds.includes(me.id)
          return (
            <div key={g.id} className="border border-slate-200 rounded-lg p-3">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-slate-900">@{g.handle}</span>
                <span className="text-sm text-slate-500 truncate">{g.name}</span>
                <span className="flex-1" />
                {canEdit(g) && (
                  <IconButton title="고치기" onClick={() => setEdit(g)}>
                    <Pencil className="w-4 h-4" />
                  </IconButton>
                )}
              </div>
              {g.description && <div className="text-xs text-slate-500 mt-0.5">{g.description}</div>}
              <div className="flex items-center mt-2 gap-2">
                <span className="flex -space-x-1.5">
                  {g.memberIds.slice(0, 6).map((u) => (
                    <Avatar key={u} userId={u} size={22} />
                  ))}
                </span>
                <span className="text-xs text-slate-500">{g.memberIds.length}명</span>
                <span className="flex-1" />
                {me.role !== 'guest' && (
                  <Button size="sm" variant="secondary" onClick={() => act(api.post(`/groups/${g.id}/${member ? 'leave' : 'join'}`))}>
                    {member ? '나가기' : '참여'}
                  </Button>
                )}
              </div>
            </div>
          )
        })}
      </div>
      {edit && <GroupModal group={edit === 'new' ? null : edit} onClose={() => setEdit(null)} />}
    </div>
  )
}

function GroupModal({ group, onClose }: { group: UserGroup | null; onClose: () => void }) {
  const me = useStore((s) => s.me!)
  const [f, setF] = useState({
    handle: group?.handle ?? '',
    name: group?.name ?? '',
    description: group?.description ?? '',
    memberIds: group?.memberIds ?? [me.id],
  })
  const save = () =>
    (group ? api.patch(`/groups/${group.id}`, f) : api.post('/groups', f))
      .then(() => (toast.success('저장했습니다'), onClose()))
      .catch((e) => toast.error(e.message))
  return (
    <Modal
      open
      onClose={onClose}
      title={group ? `@${group.handle} 고치기` : '사용자 그룹 만들기'}
      footer={
        <>
          {group && (
            <Button
              variant="secondary"
              className="mr-auto !text-rose-600"
              onClick={async () => {
                if (!(await confirmDialog(`@${group.handle} 그룹을 지울까요?`, { danger: true }))) return
                api
                  .del(`/groups/${group.id}`)
                  .then(onClose)
                  .catch((e) => toast.error(e.message))
              }}
            >
              삭제
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button onClick={save} disabled={!f.handle.trim() || !f.name.trim()}>
            저장
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <Field label="아이디" hint="멘션할 때 씁니다">
            <Input value={f.handle} onChange={(e) => setF({ ...f, handle: e.target.value.replace(/^@/, '') })} placeholder="디자인팀" />
          </Field>
          <Field label="이름">
            <Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="디자인 팀" />
          </Field>
        </div>
        <Field label="설명 (선택)">
          <Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} />
        </Field>
        <Field label="멤버">
          <UserPicker value={f.memberIds} onChange={(ids) => setF({ ...f, memberIds: ids })} />
        </Field>
      </div>
    </Modal>
  )
}

function EmojiTab() {
  const [list, setList] = useState<CustomEmoji[] | null>(null)
  const [name, setName] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const me = useStore((s) => s.me!)
  const users = useStore((s) => s.users)
  const load = () => api.get<CustomEmoji[]>('/emoji').then(setList)
  useEffect(() => {
    void load()
    return rt.on('emoji.changed', () => void load())
  }, [])
  const upload = async () => {
    if (!file) return
    setBusy(true)
    try {
      const fd = new FormData()
      fd.append('name', name)
      fd.append('file', file)
      const j = await api.post('/emoji', fd)
      toast.success(`:${j.name}: 을(를) 추가했습니다`)
      setName('')
      setFile(null)
      if (input.current) input.current.value = ''
      void useStore.getState().refreshEmoji()
    } catch (e: any) {
      // 서버가 아닌 곳(앞단 프록시의 413 · 502 등)에서 온 오류는 메시지가 비어 있을 수 있다
      toast.error(e?.message || `올리지 못했습니다${e?.status ? ` (${e.status})` : ''}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="p-5">
      {me.role !== 'guest' && (
        <div className="border border-slate-200 rounded-lg p-3 mb-4 flex flex-wrap items-end gap-3">
          <Field label="이름" hint=":이름: 으로 씁니다" className="w-48">
            <Input value={name} onChange={(e) => setName(e.target.value.replace(/:/g, '').toLowerCase())} placeholder="party-parrot" />
          </Field>
          <Field label="이미지" hint="PNG·GIF·JPG·WEBP, 1MB 이하, 정사각형 권장">
            <input
              ref={input}
              type="file"
              accept="image/png,image/gif,image/jpeg,image/webp"
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null
                setFile(f)
                if (f && !name) setName(f.name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9가-힣_+-]/g, '-').slice(0, 32))
              }}
              className="text-sm"
            />
          </Field>
          {file && <img src={URL.createObjectURL(file)} alt="" className="w-8 h-8 object-contain" />}
          <Button onClick={upload} disabled={busy || !file || !name} icon={<Smile className="w-4 h-4" />}>
            추가
          </Button>
        </div>
      )}
      {!list ? (
        <Spinner />
      ) : list.length === 0 ? (
        <Empty title="아직 커스텀 이모지가 없습니다">팀 로고나 자주 쓰는 표정을 올려 반응과 메시지에 쓰세요</Empty>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2">
          {list.map((e) => (
            <div key={e.name} className="group flex items-center gap-2 border border-slate-200 rounded-md px-2 py-1.5">
              <img src={e.url} alt="" className="w-7 h-7 object-contain" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-mono truncate">:{e.name}:</div>
                <div className="text-[11px] text-slate-400 truncate">{users[e.createdBy ?? '']?.name ?? ''}</div>
              </div>
              {(e.createdBy === me.id || me.role === 'owner' || me.role === 'admin') && (
                <IconButton
                  title="지우기"
                  className="opacity-0 group-hover:opacity-100"
                  onClick={async () => {
                    if (!(await confirmDialog(`:${e.name}: 을(를) 지울까요?`, { danger: true }))) return
                    api
                      .del(`/emoji/${encodeURIComponent(e.name)}`)
                      .then(() => useStore.getState().refreshEmoji())
                      .catch((err) => toast.error(err.message))
                  }}
                >
                  <Trash2 className="w-4 h-4" />
                </IconButton>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ───────── AI 요약 (채널 / 스레드) ─────────
export function SummaryModal({ channelId, parentId, onClose }: { channelId: string; parentId?: string; onClose: () => void }) {
  const [hours, setHours] = useState(24)
  const [res, setRes] = useState<{ text: string; count: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const run = (h: number) => {
    setBusy(true)
    setRes(null)
    api
      .post<{ text: string; count: number }>('/ai/summarize', { channelId, parentId: parentId ?? null, hours: h })
      .then(setRes)
      .catch((e) => {
        toast.error(e.message)
        onClose()
      })
      .finally(() => setBusy(false))
  }
  useEffect(() => run(hours), []) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Modal open onClose={onClose} title={parentId ? 'AI 스레드 요약' : 'AI 채널 요약'} width="max-w-2xl">
      {!parentId && (
        <div className="flex gap-1 mb-3">
          {[
            [8, '8시간'],
            [24, '하루'],
            [72, '3일'],
            [168, '일주일'],
          ].map(([h, label]) => (
            <button
              key={h}
              disabled={busy}
              onClick={() => (setHours(h as number), run(h as number))}
              className={cx('px-2.5 py-1 rounded-full text-xs border', hours === h ? 'bg-indigo-600 text-white border-indigo-600' : 'border-slate-200 text-slate-600 hover:bg-slate-50')}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {busy ? (
        <div className="flex items-center gap-2 text-sm text-slate-500 py-6 justify-center">
          <Spinner className="w-4 h-4" /> 요약하는 중… (메시지가 많으면 몇십 초 걸립니다)
        </div>
      ) : (
        res && (
          <>
            <div className="text-xs text-slate-400 mb-2">메시지 {res.count}개 · 나에게만 보입니다 · AI 요약은 틀릴 수 있습니다</div>
            <MessageText text={res.text} />
          </>
        )
      )}
    </Modal>
  )
}
