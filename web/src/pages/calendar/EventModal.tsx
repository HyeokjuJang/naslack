import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Clock, Copy, Lock, MapPin, Repeat, Trash2, Users, Video } from 'lucide-react'
import { api } from '../../lib/api'
import { cx, dayjs } from '../../lib/format'
import { useStore } from '../../lib/store'
import { shareOrigin } from '../../lib/runtime'
import { Avatar, Badge, Button, Field, Input, Modal, Select, Textarea, Toggle, UserPicker, toast } from '../../components/ui'
import {
  AttendeeStatus,
  CalEvent,
  CalendarInfo,
  REPEAT_LABEL,
  RepeatPreset,
  STATUS_LABEL,
  VIS_LABEL,
  Visibility,
  addDays,
  buildRule,
  parseRule,
} from './types'

export type EventModalState =
  | { kind: 'create'; start: Date; end: Date; allDay: boolean }
  | { kind: 'view'; event: CalEvent }

interface Form {
  title: string
  allDay: boolean
  startDate: string
  startTime: string
  endDate: string // 종일이면 마지막 날(포함)
  endTime: string
  calendarId: string
  location: string
  description: string
  attendeeIds: string[]
  visibility: '' | Visibility
  repeat: RepeatPreset
  until: string
  customRule: string
  addMeeting: boolean
}

const D = 'YYYY-MM-DD'
const T = 'HH:mm'

function formFromEvent(ev: CalEvent): Form {
  // 반복 일정 편집은 시리즈 전체를 편집하므로 원본 시작/끝을 사용
  const start = ev.recurring && ev.seriesStart ? ev.seriesStart : ev.start
  const end = ev.recurring && ev.seriesEnd ? ev.seriesEnd : ev.end
  const r = parseRule(ev.rrule)
  const base = {
    title: ev.title,
    allDay: ev.allDay,
    calendarId: ev.calendarId,
    location: ev.location ?? '',
    description: ev.description ?? '',
    attendeeIds: ev.attendees.map((a) => a.userId),
    visibility: (ev.visibility ?? '') as Form['visibility'],
    repeat: r.preset,
    until: r.until,
    customRule: r.custom,
    addMeeting: !!ev.meetingId,
  }
  if (ev.allDay) {
    const last = addDays(end, -1)
    return { ...base, startDate: start, startTime: '09:00', endDate: last < start ? start : last, endTime: '10:00' }
  }
  const s = dayjs(start)
  const e = dayjs(end)
  return { ...base, startDate: s.format(D), startTime: s.format(T), endDate: e.format(D), endTime: e.format(T) }
}

function formFromRange(start: Date, end: Date, allDay: boolean, calendarId: string): Form {
  const base = {
    title: '',
    allDay,
    calendarId,
    location: '',
    description: '',
    attendeeIds: [],
    visibility: '' as const,
    repeat: 'none' as const,
    until: '',
    customRule: '',
    addMeeting: false,
  }
  if (allDay) {
    const s = dayjs(start).format(D)
    const last = dayjs(end).subtract(1, 'day').format(D)
    return { ...base, startDate: s, endDate: last < s ? s : last, startTime: '09:00', endTime: '10:00' }
  }
  return { ...base, startDate: dayjs(start).format(D), startTime: dayjs(start).format(T), endDate: dayjs(end).format(D), endTime: dayjs(end).format(T) }
}

export function fmtEventRange(ev: Pick<CalEvent, 'allDay' | 'start' | 'end' | 'startAt' | 'endAt'>) {
  if (ev.allDay) {
    const s = dayjs(ev.start)
    const last = dayjs(ev.end).subtract(1, 'day')
    if (!last.isAfter(s, 'day')) return `${s.format('YYYY년 M월 D일 (dd)')} 종일`
    return `${s.format('YYYY년 M월 D일 (dd)')} ~ ${last.format(last.year() === s.year() ? 'M월 D일 (dd)' : 'YYYY년 M월 D일 (dd)')}`
  }
  const s = dayjs(ev.startAt)
  const e = dayjs(ev.endAt)
  if (s.isSame(e, 'day')) return `${s.format('YYYY년 M월 D일 (dd) A h:mm')} ~ ${e.format('A h:mm')}`
  return `${s.format('YYYY년 M월 D일 (dd) A h:mm')} ~ ${e.format('M월 D일 (dd) A h:mm')}`
}

const statusColor: Record<AttendeeStatus, 'green' | 'rose' | 'amber' | 'slate'> = {
  accepted: 'green',
  declined: 'rose',
  tentative: 'amber',
  needs: 'slate',
}

export function EventModal({
  state,
  calendars,
  onClose,
  onChanged,
}: {
  state: EventModalState
  calendars: CalendarInfo[]
  onClose: () => void
  onChanged: (ev?: CalEvent | null) => void
}) {
  const me = useStore((s) => s.me)!
  const users = useStore((s) => s.users)
  const nav = useNavigate()
  const [ev, setEv] = useState<CalEvent | null>(state.kind === 'view' ? state.event : null)
  const [mode, setMode] = useState<'view' | 'edit'>(state.kind === 'view' ? 'view' : 'edit')
  const writable = useMemo(() => calendars.filter((c) => c.writable), [calendars])
  const defaultCal = writable.find((c) => c.isDefault) ?? writable.find((c) => c.mine) ?? writable[0]
  const [form, setForm] = useState<Form>(() =>
    state.kind === 'view' ? formFromEvent(state.event) : formFromRange(state.start, state.end, state.allDay, defaultCal?.id ?? ''),
  )
  const [saving, setSaving] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }))

  // 시작을 바꾸면 기간을 유지하며 끝도 이동
  const setStart = (date: string, time: string) =>
    setForm((f) => {
      if (f.allDay) {
        const days = dayjs(f.endDate).diff(dayjs(f.startDate), 'day')
        return { ...f, startDate: date, endDate: date ? addDays(date, Math.max(0, days)) : f.endDate }
      }
      const dur = dayjs(`${f.endDate}T${f.endTime}`).diff(dayjs(`${f.startDate}T${f.startTime}`), 'minute')
      const ns = dayjs(`${date}T${time}`)
      if (!ns.isValid()) return { ...f, startDate: date, startTime: time }
      const ne = ns.add(Math.max(0, dur), 'minute')
      return { ...f, startDate: date, startTime: time, endDate: ne.format(D), endTime: ne.format(T) }
    })

  const toggleAllDay = (v: boolean) =>
    setForm((f) => {
      if (v) return { ...f, allDay: true, endDate: f.endDate < f.startDate ? f.startDate : f.endDate }
      return { ...f, allDay: false, endDate: f.startDate, startTime: f.startTime || '09:00', endTime: f.endTime > f.startTime ? f.endTime : dayjs(`2000-01-01T${f.startTime || '09:00'}`).add(1, 'hour').format(T) }
    })

  async function save() {
    if (!form.title.trim()) return toast.error('제목을 입력하세요')
    if (!form.calendarId) return toast.error('캘린더를 선택하세요')
    let startAt: number | string
    let endAt: number | string
    if (form.allDay) {
      if (!form.startDate) return toast.error('시작 날짜를 입력하세요')
      const last = form.endDate && form.endDate >= form.startDate ? form.endDate : form.startDate
      startAt = form.startDate
      endAt = addDays(last, 1)
    } else {
      const s = dayjs(`${form.startDate}T${form.startTime}`)
      const e = dayjs(`${form.endDate}T${form.endTime}`)
      if (!s.isValid() || !e.isValid()) return toast.error('시작/종료 시간을 확인하세요')
      if (e.isBefore(s)) return toast.error('종료 시간이 시작 시간보다 빠릅니다')
      startAt = s.valueOf()
      endAt = e.valueOf()
    }
    const body = {
      title: form.title.trim(),
      description: form.description,
      location: form.location,
      allDay: form.allDay,
      startAt,
      endAt,
      calendarId: form.calendarId,
      attendeeIds: form.attendeeIds,
      visibility: form.visibility || null,
      rrule: buildRule(form.repeat, form.until, form.customRule),
      addMeeting: form.addMeeting,
    }
    setSaving(true)
    try {
      if (ev) {
        const id = ev.recurring ? ev.eventId : ev.id
        const r = await api.patch<CalEvent>(`/events/${encodeURIComponent(id)}`, body)
        toast.success('일정을 저장했습니다')
        setEv(r)
        setForm(formFromEvent(r))
        setMode('view')
        onChanged(r)
      } else {
        const r = await api.post<CalEvent>('/events', body)
        toast.success('일정을 만들었습니다')
        onChanged(r)
        onClose()
      }
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setSaving(false)
    }
  }

  async function remove(scope: 'one' | 'all') {
    if (!ev) return
    setSaving(true)
    try {
      const id = scope === 'one' ? ev.id : ev.eventId
      await api.del(`/events/${encodeURIComponent(id)}?scope=${scope}`)
      toast.success(scope === 'one' ? '이 일정만 삭제했습니다' : '일정을 삭제했습니다')
      onChanged(null)
      onClose()
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setSaving(false)
    }
  }

  async function respond(status: AttendeeStatus) {
    if (!ev) return
    try {
      const r = await api.post<CalEvent>(`/events/${encodeURIComponent(ev.id)}/respond`, { status })
      setEv(r)
      onChanged(r)
      toast.success(`${STATUS_LABEL[status]}(으)로 응답했습니다`)
    } catch (e: any) {
      toast.error(e.message)
    }
  }

  // ───────── 보기 ─────────
  if (mode === 'view' && ev) {
    const owner = ev.ownerId ? users[ev.ownerId] : undefined
    const overlayUser = ev.overlayUserId ? users[ev.overlayUserId] : undefined
    const meetUrl = ev.meetingId ? `${shareOrigin()}/meet/${ev.meetingId}` : null
    const footer = confirmDelete ? (
      <>
        <span className="mr-auto text-sm text-slate-600 self-center">{ev.recurring ? '반복 일정을 어떻게 삭제할까요?' : '이 일정을 삭제할까요?'}</span>
        <Button variant="secondary" onClick={() => setConfirmDelete(false)}>
          취소
        </Button>
        {ev.recurring && (
          <Button variant="danger" loading={saving} onClick={() => remove('one')}>
            이 일정만
          </Button>
        )}
        <Button variant="danger" loading={saving} onClick={() => remove('all')}>
          {ev.recurring ? '모든 반복 일정' : '삭제'}
        </Button>
      </>
    ) : (
      <>
        {ev.canEdit && (
          <Button variant="ghost" className="mr-auto text-rose-600" icon={<Trash2 className="w-4 h-4" />} onClick={() => setConfirmDelete(true)}>
            삭제
          </Button>
        )}
        <Button variant="secondary" onClick={onClose}>
          닫기
        </Button>
        {ev.canEdit && <Button onClick={() => setMode('edit')}>편집</Button>}
      </>
    )
    return (
      <Modal open onClose={onClose} width="max-w-lg" footer={footer} title={<span className="text-slate-500 text-sm font-medium">{ev.calendarName}</span>}>
        <div className="space-y-4">
          <div className="flex items-start gap-3">
            <span className="mt-1.5 w-3 h-3 rounded-sm shrink-0" style={{ background: ev.busy ? '#94a3b8' : ev.color }} />
            <div className="min-w-0">
              <h2 className={cx('text-lg font-semibold text-slate-900 break-words', ev.myStatus === 'declined' && 'line-through text-slate-500')}>{ev.title}</h2>
              <div className="flex flex-wrap gap-1 mt-1">
                {overlayUser && <Badge color="sky">{overlayUser.name}님의 일정</Badge>}
                {ev.invited && <Badge color="indigo">초대받음</Badge>}
                {ev.recurring && <Badge color="violet">반복</Badge>}
                {ev.effectiveVisibility !== 'public' && !ev.busy && (
                  <Badge>
                    <Lock className="w-3 h-3" />
                    {ev.effectiveVisibility === 'private' ? '비공개' : '바쁨으로 표시'}
                  </Badge>
                )}
                {(ev.calendarKind === 'ics' || ev.calendarKind === 'leave') && <Badge>읽기 전용</Badge>}
              </div>
            </div>
          </div>

          <Row icon={<Clock className="w-4 h-4" />}>{fmtEventRange(ev)}</Row>
          {ev.recurrenceText && <Row icon={<Repeat className="w-4 h-4" />}>{ev.recurrenceText}</Row>}
          {ev.busy && <p className="text-sm text-slate-500">이 동료는 일정의 세부 내용을 공개하지 않았습니다.</p>}
          {ev.location && <Row icon={<MapPin className="w-4 h-4" />}>{ev.location}</Row>}
          {ev.meetingId && (
            <Row icon={<Video className="w-4 h-4" />}>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="success" icon={<Video className="w-3.5 h-3.5" />} onClick={() => nav(`/meet/${ev.meetingId}`)}>
                  회의 참가
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<Copy className="w-3.5 h-3.5" />}
                  onClick={() => navigator.clipboard?.writeText(meetUrl!).then(() => toast.info('회의 링크를 복사했습니다'), () => toast.info(meetUrl!))}
                >
                  링크 복사
                </Button>
              </div>
            </Row>
          )}
          {ev.description && <div className="text-sm text-slate-700 whitespace-pre-wrap break-words bg-slate-50 rounded-md p-3">{ev.description}</div>}

          {!ev.busy && (owner || ev.attendees.length > 0) && (
            <Row icon={<Users className="w-4 h-4" />}>
              <div className="space-y-1.5 w-full">
                {owner && (
                  <div className="flex items-center gap-2">
                    <Avatar user={owner} size={22} />
                    <span className="text-sm">{owner.name}</span>
                    <Badge color="indigo">주최자</Badge>
                  </div>
                )}
                {ev.attendees.map((a) => (
                  <div key={a.userId} className="flex items-center gap-2">
                    <Avatar userId={a.userId} size={22} />
                    <span className="text-sm">{users[a.userId]?.name ?? '알 수 없음'}</span>
                    <Badge color={statusColor[a.status]}>{STATUS_LABEL[a.status]}</Badge>
                  </div>
                ))}
              </div>
            </Row>
          )}

          {ev.canRespond && (
            <div className="border-t border-slate-100 pt-3">
              <div className="text-xs font-semibold text-slate-500 mb-2">참석 여부</div>
              <div className="flex gap-2">
                {(['accepted', 'tentative', 'declined'] as const).map((s) => (
                  <Button key={s} size="sm" variant={ev.myStatus === s ? (s === 'declined' ? 'danger' : s === 'accepted' ? 'success' : 'primary') : 'secondary'} onClick={() => respond(s)}>
                    {STATUS_LABEL[s]}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>
      </Modal>
    )
  }

  // ───────── 생성 / 편집 ─────────
  const calOptions = ev && !writable.some((c) => c.id === ev.calendarId) ? [...writable, ...calendars.filter((c) => c.id === ev.calendarId)] : writable
  const selectedCal = calendars.find((c) => c.id === form.calendarId)
  return (
    <Modal
      open
      onClose={onClose}
      width="max-w-xl"
      title={ev ? '일정 편집' : '새 일정'}
      footer={
        <>
          <Button variant="secondary" onClick={() => (ev ? (setForm(formFromEvent(ev)), setMode('view')) : onClose())}>
            취소
          </Button>
          <Button loading={saving} onClick={save}>
            저장
          </Button>
        </>
      }
    >
      <form
        className="space-y-3.5"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <Input autoFocus value={form.title} onChange={(e) => set('title', e.target.value)} placeholder="제목" className="text-base font-medium" maxLength={300} />
        {ev?.recurring && <p className="text-xs text-violet-700 bg-violet-50 rounded px-2 py-1.5">반복 일정 전체가 수정됩니다. 특정 날짜만 빼려면 해당 일정을 열어 ‘이 일정만’ 삭제하세요.</p>}

        <div className="flex items-center gap-4">
          <Toggle checked={form.allDay} onChange={toggleAllDay} label="종일" />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="시작">
            {form.allDay ? (
              <Input type="date" value={form.startDate} onChange={(e) => setStart(e.target.value, form.startTime)} />
            ) : (
              <Input
                type="datetime-local"
                value={`${form.startDate}T${form.startTime}`}
                onChange={(e) => {
                  const [d, t] = e.target.value.split('T')
                  setStart(d ?? '', t ?? '')
                }}
              />
            )}
          </Field>
          <Field label="종료">
            {form.allDay ? (
              <Input type="date" min={form.startDate} value={form.endDate} onChange={(e) => set('endDate', e.target.value)} />
            ) : (
              <Input
                type="datetime-local"
                min={`${form.startDate}T${form.startTime}`}
                value={`${form.endDate}T${form.endTime}`}
                onChange={(e) => {
                  const [d, t] = e.target.value.split('T')
                  setForm((f) => ({ ...f, endDate: d ?? '', endTime: t ?? '' }))
                }}
              />
            )}
          </Field>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <Field label="반복">
            <Select className="w-full" value={form.repeat} onChange={(e) => set('repeat', e.target.value as RepeatPreset)}>
              {(['none', 'daily', 'weekly', 'monthly', 'weekdays'] as const).map((p) => (
                <option key={p} value={p}>
                  {REPEAT_LABEL[p]}
                </option>
              ))}
              {form.customRule && <option value="custom">사용자 지정 ({ev?.recurrenceText ?? form.customRule})</option>}
            </Select>
          </Field>
          {form.repeat !== 'none' && form.repeat !== 'custom' && (
            <Field label="반복 종료 (선택)">
              <Input type="date" min={form.startDate} value={form.until} onChange={(e) => set('until', e.target.value)} />
            </Field>
          )}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <Field label="캘린더">
            <Select className="w-full" value={form.calendarId} onChange={(e) => set('calendarId', e.target.value)}>
              {calOptions.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {c.company ? ' (회사)' : c.kind === 'google' ? ' (Google)' : ''}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="공개 범위" hint={selectedCal?.company ? '회사 캘린더는 모든 직원에게 공개됩니다' : undefined}>
            <Select className="w-full" value={form.visibility} onChange={(e) => set('visibility', e.target.value as Form['visibility'])} disabled={selectedCal?.company}>
              <option value="">캘린더 기본값{selectedCal ? ` (${VIS_LABEL[selectedCal.visibility].split(' ')[0]})` : ''}</option>
              {(['public', 'busy', 'private'] as const).map((v) => (
                <option key={v} value={v}>
                  {VIS_LABEL[v]}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <Field label="장소">
          <Input value={form.location} onChange={(e) => set('location', e.target.value)} placeholder="회의실, 주소 등" maxLength={500} />
        </Field>
        <Field label="설명">
          <Textarea rows={3} value={form.description} onChange={(e) => set('description', e.target.value)} placeholder="메모, 안건 등" />
        </Field>
        <Field label="참석자">
          <UserPicker value={form.attendeeIds} onChange={(ids) => set('attendeeIds', ids)} exclude={[ev?.ownerId ?? me.id]} placeholder="참석자 이름으로 검색" />
        </Field>
        <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer select-none">
          <input type="checkbox" className="w-4 h-4 accent-indigo-600" checked={form.addMeeting} onChange={(e) => set('addMeeting', e.target.checked)} />
          <Video className="w-4 h-4 text-slate-500" />
          화상회의 추가
          <span className="text-xs text-slate-400">— 일정에 회의실 링크가 생성됩니다</span>
        </label>
        <button type="submit" className="hidden" />
      </form>
    </Modal>
  )
}

function Row({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 text-sm text-slate-700">
      <span className="text-slate-400 mt-0.5 shrink-0">{icon}</span>
      <div className="min-w-0 flex-1 break-words">{children}</div>
    </div>
  )
}

