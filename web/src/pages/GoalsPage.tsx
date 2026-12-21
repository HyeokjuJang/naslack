import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { CalendarDays, Check, ChevronLeft, ChevronRight, CornerDownRight, Flag, Plus, Target } from 'lucide-react'
import { Button, IconButton, Input, Modal, PageHeader, Spinner, Textarea, toast } from '../components/ui'
import { api } from '../lib/api'
import { cx, dayjs } from '../lib/format'
import { PlannerFields, PlannerSettings, type Board } from './goals/PlannerFields'
import { TimeBlocks } from './goals/TimeBlocks'
import { occursOn, periods, periodLabel, periodStart, type Draft, type Goal, type Horizon } from './goals/model'

const today = () => dayjs().format('YYYY-MM-DD')
type Editor = Draft & { id?: string }

export default function GoalsPage() {
  const [params, setParams] = useSearchParams()
  const [view, setView] = useState<'board' | 'focus' | 'week' | 'time' | 'list'>('board')
  const [goals, setGoals] = useState<Goal[]>([])
  const [dates, setDates] = useState<Partial<Record<Horizon, string>>>({})
  const [editor, setEditor] = useState<Editor | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [hideDone, setHideDone] = useState(false)
  const [boards, setBoards] = useState<Board[]>([])
  const [board, setBoard] = useState('')
  const [query, setQuery] = useState('')
  const [schedule, setSchedule] = useState('')
  const [settings, setSettings] = useState(false)
  const [calendarDefault, setCalendarDefault] = useState(0)
  const [over, setOver] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    Promise.all([api.get<Goal[]>('/goals'), api.get<Board[]>('/goals/boards'), api.get<{ calendarDefault: number }>('/goals/preferences')])
      .then(([rows, boards, prefs]) => {
        if (active) {
          setGoals(rows)
          setBoards(boards)
          setCalendarDefault(prefs.calendarDefault)
        }
      })
      .catch((e) => {
        if (active) setError(e.message)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [attempt])

  useEffect(() => {
    const id = params.get('goal')
    if (loading || error) return
    const channelId = params.get('channel')
    if (!id && channelId) {
      setEditor({
        title: '',
        note: '',
        date: today(),
        horizon: 'day',
        parentId: null,
        onCalendar: calendarDefault,
        channelId,
        threadId: params.get('thread'),
      })
      setParams({}, { replace: true })
      return
    }
    if (!id) return
    const goal = goals.find((g) => g.id === id)
    if (goal) {
      setView(goal.horizon === 'day' ? 'focus' : 'board')
      setDates((d) => ({ ...d, [goal.horizon]: params.get('date') || goal.date }))
      setEditor(goal)
    } else toast.error('목표를 찾을 수 없습니다')
    const next = new URLSearchParams(params)
    next.delete('goal')
    next.delete('date')
    setParams(next, { replace: true })
  }, [params, setParams, goals, loading, error, calendarDefault])

  function open(value: Editor) {
    setDeleting(false)
    setEditor(value.id ? value : { ...value, boardId: board || null, onCalendar: calendarDefault })
  }
  async function change(id: string | undefined, patch: Partial<Draft> & { done?: number }, close = false, occurrence?: string) {
    if (busy) return false
    setBusy(true)
    try {
      const row = occurrence
        ? await api.put<Goal>(`/goals/${id}/occurrence`, { date: occurrence, done: patch.done })
        : id
          ? await api.patch<Goal>(`/goals/${id}`, patch)
          : await api.post<Goal>('/goals', patch)
      setGoals((all) => (id ? all.map((g) => (g.id === id ? row : g)) : [...all, row]))
      if (close) {
        setDates((d) => ({ ...d, [row.horizon]: row.date }))
        setEditor(null)
      }
      return true
    } catch (e: any) {
      toast.error(e.message)
      return false
    } finally {
      setBusy(false)
    }
  }
  async function remove(id: string) {
    setBusy(true)
    try {
      await api.del(`/goals/${id}`)
      setGoals((all) => all.filter((g) => g.id !== id).map((g) => (g.parentId === id ? { ...g, parentId: null } : g)))
      setEditor(null)
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setBusy(false)
    }
  }
  const rank = (key: Horizon) => periods.findIndex((p) => p.key === key)
  const parentChoices = editor ? goals.filter((g) => rank(g.horizon) > rank(editor.horizon) && g.id !== editor.id) : []
  const selectStyle = 'mt-1 w-full rounded-md border border-slate-300 bg-white p-2 text-sm'

  const day = dates.day ?? today()
  const filtered = goals.filter(
    (g) =>
      (!board || g.boardId === board) &&
      (!query || (g.title + ' ' + g.note).toLowerCase().includes(query.toLowerCase())) &&
      (!schedule ||
        (schedule === 'timed' ? !!g.startTime : schedule === 'linked' ? !!g.channelId : !!g.repeatRule && g.repeatRule !== 'none')),
  )
  const completed = (g: Goal, date: string) => (g.repeatRule && g.repeatRule !== 'none' ? !!g.completedDates?.includes(date) : !!g.done)
  const weekStart = dayjs(periodStart(day, 'week'))
  const columns =
    view === 'week'
      ? Array.from({ length: 7 }, (_, i) => ({ ...periods[0], date: weekStart.add(i, 'day').format('YYYY-MM-DD') }))
      : (view === 'focus' ? [periods[0]] : periods).map((p) => ({ ...p, date: dates[p.key] ?? today() }))

  return (
    <>
      <PageHeader
        title="목표관리"
        icon={<Target className="w-5 h-5" />}
        actions={
          <>
            <Button variant="ghost" size="sm" disabled={loading || !!error} onClick={() => setSettings(true)}>
              설정 · 보드
            </Button>
            <Button variant="secondary" size="sm" onClick={() => setDates({})}>
              오늘로 이동
            </Button>
          </>
        }
      />
      {loading ? (
        <div className="m-auto">
          <Spinner />
        </div>
      ) : error ? (
        <div role="alert" className="m-auto text-center">
          <p className="mb-3">{error}</p>
          <Button onClick={() => setAttempt((n) => n + 1)}>다시 불러오기</Button>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-2 items-center justify-between px-4 py-3 border-b border-slate-200">
            <div role="group" aria-label="목표 보기" className="flex flex-wrap gap-1">
              {(
                [
                  ['board', '기간별 목표'],
                  ['focus', '하루 집중'],
                  ['week', '일주일'],
                  ['time', '시간표'],
                  ['list', '전체 목록'],
                ] as const
              ).map(([mode, label]) => (
                <Button
                  key={mode}
                  size="sm"
                  variant={view === mode ? 'primary' : 'ghost'}
                  aria-pressed={view === mode}
                  onClick={() => setView(mode)}
                >
                  {label}
                </Button>
              ))}
            </div>
            {view === 'time' && (
              <div className="flex gap-2 items-center text-sm">
                <IconButton
                  title="이전 날"
                  onClick={() => setDates((d) => ({ ...d, day: dayjs(day).subtract(1, 'day').format('YYYY-MM-DD') }))}
                >
                  <ChevronLeft size={16} />
                </IconButton>
                {day}
                <IconButton title="다음 날" onClick={() => setDates((d) => ({ ...d, day: dayjs(day).add(1, 'day').format('YYYY-MM-DD') }))}>
                  <ChevronRight size={16} />
                </IconButton>
              </div>
            )}
            {view === 'week' && (
              <div className="flex items-center gap-2 text-sm">
                <IconButton
                  title="지난주"
                  onClick={() => setDates((d) => ({ ...d, day: weekStart.subtract(7, 'day').format('YYYY-MM-DD') }))}
                >
                  <ChevronLeft size={16} />
                </IconButton>
                {periodLabel(day, 'week')}
                <IconButton title="다음 주" onClick={() => setDates((d) => ({ ...d, day: weekStart.add(7, 'day').format('YYYY-MM-DD') }))}>
                  <ChevronRight size={16} />
                </IconButton>
              </div>
            )}
            <label className="flex items-center gap-2 text-sm text-slate-600">
              <input type="checkbox" checked={hideDone} onChange={(e) => setHideDone(e.target.checked)} />
              완료 숨기기
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-slate-200 text-sm">
            <select aria-label="보드 필터" className="rounded border p-1" value={board} onChange={(e) => setBoard(e.target.value)}>
              <option value="">모든 보드</option>
              {boards.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
            <select aria-label="목표 필터" className="rounded border p-1" value={schedule} onChange={(e) => setSchedule(e.target.value)}>
              <option value="">모든 목표</option>
              <option value="timed">시간 지정</option>
              <option value="repeat">반복 목표</option>
              <option value="linked">채널 연결</option>
            </select>
            <Input
              aria-label="목표 검색"
              placeholder="목표 · 메모 검색"
              className="max-w-48"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {view === 'time' ? (
            <TimeBlocks
              day={day}
              goals={filtered.filter((g) => !hideDone || !completed(g, day))}
              busy={busy}
              open={open}
              add={(patch) => open({ title: '', note: '', horizon: 'day', date: day, parentId: null, ...patch })}
              move={(g, patch) => change(g.id, patch)}
            />
          ) : view === 'list' ? (
            <div className="p-4 overflow-auto">
              <Button size="sm" onClick={() => open({ title: '', note: '', horizon: 'day', date: day, parentId: null })}>
                목표 추가
              </Button>
              {filtered
                .filter((g) => !hideDone || !g.done)
                .map((g) => (
                  <button key={g.id} onClick={() => open(g)} className="flex w-full items-center gap-3 border-b p-3 text-left text-sm">
                    <span className="text-slate-500">{g.date}</span>
                    <span className="font-semibold">{g.title}</span>
                    <span>{boards.find((b) => b.id === g.boardId)?.name}</span>
                  </button>
                ))}
            </div>
          ) : (
            <div className="flex flex-1 overflow-x-auto min-h-0 bg-slate-50">
              {columns.map(({ key, label, color, date }) => {
                const rows = filtered
                  .filter(
                    (g) => g.horizon === key && (key === 'day' ? occursOn(g, date) : periodStart(g.date, key) === periodStart(date, key)),
                  )
                  .sort((a, b) => (a.startTime ?? '').localeCompare(b.startTime ?? ''))

                const done = rows.filter((g) => completed(g, date)).length
                function step(amount: number) {
                  if (key !== 'life')
                    setDates((d) => ({ ...d, [key]: dayjs(periodStart(date, key)).add(amount, key).format('YYYY-MM-DD') }))
                }
                return (
                  <section
                    key={key + date}
                    aria-label={view === 'week' ? date : label}
                    style={{ borderTopColor: color }}
                    className={cx(
                      'flex-1 min-w-[220px] flex flex-col border-t-[3px] border-r border-r-slate-200',
                      over === key + date && 'bg-indigo-50',
                      view === 'focus' && 'max-w-3xl mx-auto bg-white',
                    )}
                    onDragOver={(e) => {
                      if (e.dataTransfer.types.includes('application/x-naslack-goal')) {
                        e.preventDefault()
                        setOver(key + date)
                      }
                    }}
                    onDrop={(e) => {
                      e.preventDefault()
                      setOver(null)
                      const g = goals.find((item) => item.id === e.dataTransfer.getData('application/x-naslack-goal'))
                      if (g && !busy && (g.horizon !== key || g.date !== date)) void change(g.id, { horizon: key, date })
                    }}
                  >
                    <header className="px-4 pt-4 pb-3">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-lg font-bold" style={{ color }}>
                          {view === 'week' ? dayjs(date).format('dddd') : label}
                        </h3>
                        <span className="text-xs tabular-nums text-slate-500">
                          {done} / {rows.length} 완료
                        </span>
                      </div>
                      <div className="mt-2 h-8 flex items-center justify-between gap-1 text-sm text-slate-600">
                        <span>{periodLabel(date, key)}</span>
                        {key !== 'life' && view !== 'week' && (
                          <div className="flex">
                            <IconButton title={label + ' 이전 기간'} onClick={() => step(-1)}>
                              <ChevronLeft size={15} />
                            </IconButton>
                            <IconButton title={label + ' 다음 기간'} onClick={() => step(1)}>
                              <ChevronRight size={15} />
                            </IconButton>
                          </div>
                        )}
                      </div>
                      <div className="h-1 bg-slate-200 rounded-full overflow-hidden">
                        <div
                          className="h-full"
                          style={{ background: color, width: (rows.length ? (done / rows.length) * 100 : 0) + '%' }}
                        />
                      </div>
                    </header>
                    <div className="overflow-y-auto px-3 pb-4">
                      {rows
                        .filter((g) => !hideDone || !completed(g, date))
                        .map((g) => {
                          const parent = goals.find((p) => p.id === g.parentId)
                          const children = goals.filter((c) => c.parentId === g.id)
                          return (
                            <article
                              key={g.id}
                              draggable={!busy && (!g.repeatRule || g.repeatRule === 'none')}
                              onDragStart={(e) => e.dataTransfer.setData('application/x-naslack-goal', g.id)}
                              onDragEnd={() => setOver(null)}
                              className="mb-2 flex items-start gap-2 rounded-lg border border-slate-200 bg-white px-3 py-3 shadow-sm"
                            >
                              <input
                                type="checkbox"
                                checked={completed(g, date)}
                                disabled={busy}
                                aria-label={g.title + ' 완료'}
                                className="mt-1 accent-indigo-600"
                                onChange={(e) =>
                                  void change(
                                    g.id,
                                    { done: Number(e.target.checked) },
                                    false,
                                    g.repeatRule && g.repeatRule !== 'none' ? date : undefined,
                                  )
                                }
                              />
                              <button className="min-w-0 flex-1 text-left" onClick={() => open({ ...g })}>
                                <span
                                  className={cx(
                                    'block break-words text-sm font-medium',
                                    completed(g, date) && 'line-through text-slate-400',
                                  )}
                                >
                                  {g.title}
                                </span>
                                {!!g.onCalendar && key === 'day' && (
                                  <span className="flex items-center gap-1 text-xs text-teal-700 mt-1">
                                    <CalendarDays size={12} />
                                    캘린더 표시
                                  </span>
                                )}
                                {g.startTime && (
                                  <span className="block text-xs text-teal-700">
                                    {g.startTime} – {g.endTime}
                                  </span>
                                )}
                                {g.repeatRule && g.repeatRule !== 'none' && <span className="block text-xs text-slate-500">반복 목표</span>}
                                {g.note && <span className="mt-1 block truncate text-xs text-slate-500">{g.note}</span>}
                                {parent && (
                                  <span className="mt-2 flex items-center gap-1 text-xs text-slate-500">
                                    <CornerDownRight size={12} />
                                    <span className="truncate">{parent.title}</span>
                                  </span>
                                )}
                                {!!children.length && (
                                  <span className="mt-2 block text-xs text-slate-500">
                                    하위 목표 {children.filter((c) => completed(c, date)).length}/{children.length}
                                  </span>
                                )}
                              </button>
                            </article>
                          )
                        })}
                      <button
                        className="w-full flex items-center gap-1.5 rounded-lg border border-dashed border-slate-300 px-3 py-2.5 text-sm text-slate-500 hover:bg-white hover:text-slate-800"
                        aria-label={label + ' 목표 추가'}
                        onClick={() => open({ title: '', note: '', horizon: key, date, parentId: null })}
                      >
                        <Plus size={15} />
                        목표 추가
                      </button>
                    </div>
                  </section>
                )
              })}
            </div>
          )}
        </>
      )}
      {settings && (
        <PlannerSettings
          boards={boards}
          calendarDefault={calendarDefault}
          setDefault={setCalendarDefault}
          onClose={() => setSettings(false)}
          onBoards={(rows, removed) => {
            setBoards(rows)
            if (removed) {
              if (board === removed) setBoard('')
              setGoals((all) => all.map((g) => (g.boardId === removed ? { ...g, boardId: null } : g)))
            }
          }}
        />
      )}
      {editor && (
        <Modal
          open
          onClose={() => {
            if (!busy) setEditor(null)
          }}
          title={deleting ? '목표 삭제' : editor.id ? '목표 편집' : '새 목표'}
        >
          {deleting ? (
            <div>
              <p className="break-words">
                ‘{editor.title}’ 목표를 삭제할까요?{' '}
                {editor.repeatRule && editor.repeatRule !== 'none'
                  ? '모든 반복 회차와 완료 기록이 삭제됩니다.'
                  : '연결된 하위 목표는 보관됩니다.'}
              </p>
              <div className="mt-5 flex justify-end gap-2">
                <Button variant="secondary" disabled={busy} onClick={() => setDeleting(false)}>
                  취소
                </Button>
                <Button variant="danger" loading={busy} onClick={() => void remove(editor.id!)}>
                  삭제
                </Button>
              </div>
            </div>
          ) : (
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault()
                const { id, done: _done, completedDates: _history, ...draft } = editor as Editor & Partial<Goal>
                void change(id, { ...draft, title: draft.title.trim() }, true)
              }}
            >
              <label className="block text-sm">
                목표 이름
                <Input
                  autoFocus
                  required
                  maxLength={200}
                  className="mt-1"
                  value={editor.title}
                  onChange={(e) => setEditor({ ...editor, title: e.target.value })}
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="text-sm">
                  기간
                  <select
                    className={selectStyle}
                    value={editor.horizon}
                    onChange={(e) => {
                      const horizon = e.target.value as Horizon
                      const parent = goals.find((p) => p.id === editor.parentId)
                      setEditor({ ...editor, horizon, parentId: parent && rank(parent.horizon) > rank(horizon) ? parent.id : null })
                    }}
                  >
                    {periods.map((p) => (
                      <option key={p.key} value={p.key}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>
                {editor.horizon !== 'life' && (
                  <label className="text-sm">
                    기준 날짜
                    <Input
                      required
                      className="mt-1"
                      type="date"
                      value={editor.date}
                      onChange={(e) => setEditor({ ...editor, date: e.target.value })}
                    />
                  </label>
                )}
              </div>
              <PlannerFields draft={editor} boards={boards} change={(patch) => setEditor({ ...editor, ...patch })} />
              {editor.id && editor.repeatRule && editor.repeatRule !== 'none' && (
                <p className="text-xs text-slate-500">일정 변경은 반복 목표 전체에 적용됩니다. 완료는 각 날짜에서 따로 체크합니다.</p>
              )}
              {editor.channelId && (
                <Link
                  className="text-sm text-indigo-600"
                  to={
                    '/c/' + encodeURIComponent(editor.channelId) + (editor.threadId ? '?thread=' + encodeURIComponent(editor.threadId) : '')
                  }
                >
                  연결한 대화 열기
                </Link>
              )}
              {editor.horizon !== 'life' && (
                <label className="block text-sm">
                  <Flag size={13} className="mr-1 inline" />
                  상위 목표
                  <select
                    className={selectStyle}
                    value={editor.parentId ?? ''}
                    onChange={(e) => setEditor({ ...editor, parentId: e.target.value || null })}
                  >
                    <option value="">연결 안 함</option>
                    {parentChoices.map((g) => (
                      <option key={g.id} value={g.id}>
                        {periods[rank(g.horizon)].label} · {g.title}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label className="block text-sm">
                메모
                <Textarea
                  className="mt-1"
                  rows={3}
                  maxLength={4000}
                  value={editor.note}
                  onChange={(e) => setEditor({ ...editor, note: e.target.value })}
                />
              </label>
              <div className="flex items-center justify-between">
                {editor.id ? (
                  <Button type="button" variant="ghost" disabled={busy} onClick={() => setDeleting(true)}>
                    삭제
                  </Button>
                ) : (
                  <span />
                )}
                <Button type="submit" loading={busy} disabled={!editor.title.trim()} icon={<Check size={15} />}>
                  저장
                </Button>
              </div>
            </form>
          )}
        </Modal>
      )}
    </>
  )
}
