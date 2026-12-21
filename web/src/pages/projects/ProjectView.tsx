import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ArrowLeft, Columns3, Hash, List, Lock, Plus, Search, Settings } from 'lucide-react'
import { api } from '../../lib/api'
import { rt } from '../../lib/ws'
import { useStore } from '../../lib/store'
import { cx } from '../../lib/format'
import { Badge, Button, Field, Input, Modal, Select, Spinner, Textarea, toast } from '../../components/ui'
import { AssigneeSelect, LabelEditor, MemberStack, ProgressBar, ProjectIcon } from './common'
import { Board } from './Board'
import { TaskTable } from './TaskTable'
import { TaskDetail } from './TaskDetail'
import { ProjectSettingsModal } from './ProjectForm'
import { PRIORITIES, Priority, Project, STATUSES, Task, TaskStatus } from './types'

type View = 'board' | 'list'
const VIEW_KEY = 'naslack.projects.view'

const sortTasks = (ts: Task[]) => [...ts].sort((a, b) => a.position - b.position || a.createdAt - b.createdAt)

export function ProjectView({ projectId }: { projectId: string }) {
  const me = useStore((s) => s.me)!
  const channels = useStore((s) => s.channels)
  const users = useStore((s) => s.users)
  const [params, setParams] = useSearchParams()
  const openTaskId = params.get('task')
  const [project, setProject] = useState<Project | null>(null)
  const [tasks, setTasks] = useState<Task[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [view, setView] = useState<View>(() => {
    try {
      return (localStorage.getItem(VIEW_KEY) as View) || 'board'
    } catch {
      return 'board'
    }
  })
  const [q, setQ] = useState('')
  const [assignee, setAssignee] = useState<string>('all')
  const [priority, setPriority] = useState<string>('all')
  const [label, setLabel] = useState<string>('all')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [creating, setCreating] = useState<TaskStatus | null>(null)
  const timer = useRef<number | undefined>(undefined)
  const pendingMoves = useRef(0)

  const load = useCallback(async () => {
    try {
      const [p, t] = await Promise.all([api.get<Project>(`/projects/${projectId}`), api.get<Task[]>(`/projects/${projectId}/tasks`)])
      setProject(p)
      // 드래그 결과 저장 중에는 서버 목록으로 덮어쓰지 않음 (깜빡임 방지)
      if (!pendingMoves.current) setTasks(sortTasks(t))
      setError(null)
    } catch (e: any) {
      setError(e.message)
    }
  }, [projectId])

  useEffect(() => {
    load()
    const off = rt.on('project.changed', (d) => {
      if (d.projectId !== projectId) return
      clearTimeout(timer.current)
      timer.current = window.setTimeout(load, 300)
    })
    const offOpen = rt.on('_open', () => load())
    return () => {
      off()
      offOpen()
      clearTimeout(timer.current)
    }
  }, [projectId, load])

  useEffect(() => {
    try {
      localStorage.setItem(VIEW_KEY, view)
    } catch {}
  }, [view])

  const allLabels = useMemo(() => [...new Set((tasks ?? []).flatMap((t) => t.labels))].sort(), [tasks])

  const visible = useMemo(() => {
    const f = q.trim().toLowerCase()
    return (tasks ?? []).filter((t) => {
      if (f && !(t.title + ' ' + t.key + ' ' + (t.description ?? '') + ' ' + t.labels.join(' ')).toLowerCase().includes(f)) return false
      if (assignee === 'me' && t.assigneeId !== me.id) return false
      if (assignee === 'none' && t.assigneeId) return false
      if (assignee !== 'all' && assignee !== 'me' && assignee !== 'none' && t.assigneeId !== assignee) return false
      if (priority !== 'all' && t.priority !== priority) return false
      if (label !== 'all' && !t.labels.includes(label)) return false
      return true
    })
  }, [tasks, q, assignee, priority, label, me.id])
  const filtered = q.trim() !== '' || assignee !== 'all' || priority !== 'all' || label !== 'all'

  const upsert = (t: Task) => setTasks((ts) => (ts ? sortTasks(ts.some((x) => x.id === t.id) ? ts.map((x) => (x.id === t.id ? { ...x, ...t } : x)) : [...ts, t]) : ts))
  const openTask = (id: string | null) => {
    const next = new URLSearchParams(params)
    if (id) next.set('task', id)
    else next.delete('task')
    setParams(next, { replace: !id })
  }

  /** 드래그 이동 (낙관적 업데이트) */
  const move = (id: string, status: TaskStatus, index: number) => {
    if (!tasks) return
    const t = tasks.find((x) => x.id === id)
    if (!t) return
    const col = visible.filter((x) => x.status === status && x.id !== id)
    if (t.status === status) {
      const cur = visible.filter((x) => x.status === status).findIndex((x) => x.id === id)
      if (cur === index) return
    }
    const before = col[index - 1]
    const after = col[index]
    let position: number
    if (!before && !after) position = 1024
    else if (!before) position = after!.position - 1024
    else if (!after) position = before.position + 1024
    else position = (before.position + after.position) / 2
    const tight = !!before && !!after && after.position - before.position < 1e-6
    const body: Record<string, unknown> = { status }
    if (tight) {
      const full = sortTasks(tasks.filter((x) => x.status === status && x.id !== id))
      body.index = after ? full.findIndex((x) => x.id === after.id) : full.length
    } else body.position = position
    setTasks((ts) => (ts ? sortTasks(ts.map((x) => (x.id === id ? { ...x, status, position, completedAt: status === 'done' ? (x.completedAt ?? Date.now()) : null } : x))) : ts))
    pendingMoves.current++
    api
      .patch<Task>(`/tasks/${id}`, body)
      .then((nt) => {
        upsert(nt)
        if (status === 'done' && t.status !== 'done') toast.success(`${nt.key} 완료!`)
      })
      .catch((e) => {
        toast.error(e.message)
        pendingMoves.current = 0
        load()
      })
      .finally(() => {
        pendingMoves.current = Math.max(0, pendingMoves.current - 1)
      })
  }

  const setStatus = (t: Task, status: TaskStatus) => {
    if (t.status === status) return
    upsert({ ...t, status })
    api
      .patch<Task>(`/tasks/${t.id}`, { status })
      .then(upsert)
      .catch((e) => {
        toast.error(e.message)
        load()
      })
  }

  const quickAdd = async (status: TaskStatus, title: string) => {
    try {
      const body: Record<string, unknown> = { title, status }
      if (assignee !== 'all' && assignee !== 'none') body.assigneeId = assignee === 'me' ? me.id : assignee
      if (priority !== 'all') body.priority = priority
      if (label !== 'all') body.labels = [label]
      upsert(await api.post<Task>(`/projects/${projectId}/tasks`, body))
    } catch (e: any) {
      toast.error(e.message)
      throw e
    }
  }

  if (error && !project)
    return (
      <div className="flex-1 flex flex-col items-center justify-center text-center p-8">
        <div className="text-slate-700 font-medium">{error}</div>
        <Link to="/projects" className="mt-3 text-sm text-indigo-600 hover:underline">
          프로젝트 목록으로
        </Link>
      </div>
    )
  if (!project || !tasks)
    return (
      <div className="flex-1 flex items-center justify-center">
        <Spinner />
      </div>
    )

  const channel = project.channelId ? channels.find((c) => c.id === project.channelId) : null
  const readOnly = project.archived || (me.role === 'guest' && !project.isMember)
  const pct = project.counts.total ? Math.round((project.counts.done / project.counts.total) * 100) : 0

  return (
    <>
      {/* 헤더 */}
      <div className="shrink-0 border-b border-slate-200 bg-white">
        <div className="h-14 px-3 sm:px-4 flex items-center gap-2 sm:gap-3">
          <Link to="/projects" className="p-1.5 rounded-md text-slate-500 hover:bg-slate-100" title="프로젝트 목록">
            <ArrowLeft className="w-4 h-4" />
          </Link>
          <span className="hidden sm:block shrink-0">
            <ProjectIcon color={project.color} name={project.name} size={30} />
          </span>
          <div className="min-w-0 flex-1 md:flex-none">
            <div className="flex items-center gap-2">
              <h1 className="min-w-0 font-semibold text-slate-900 truncate">{project.name}</h1>
              <span className="hidden sm:inline shrink-0 font-mono text-xs text-slate-500 bg-slate-100 rounded px-1.5 py-0.5">{project.key}</span>
              {project.private && (
                <span title="비공개 프로젝트">
                  <Lock className="w-3.5 h-3.5 text-slate-400" />
                </span>
              )}
              {project.archived && <Badge color="amber">보관됨</Badge>}
            </div>
            <div className="flex items-center gap-2 text-xs text-slate-400">
              {project.description && <span className="hidden sm:block truncate max-w-md">{project.description}</span>}
              {channel && (
                <Link to={`/c/${channel.id}`} className="inline-flex items-center gap-0.5 hover:text-indigo-600 shrink-0">
                  <Hash className="w-3 h-3" />
                  {channel.name}
                </Link>
              )}
            </div>
          </div>
          <div className="hidden md:flex items-center gap-2 ml-4 w-40">
            <ProgressBar counts={project.counts} className="flex-1" />
            <span className="text-xs text-slate-500 w-9 text-right">{pct}%</span>
          </div>
          <div className="flex-1" />
          <button onClick={() => project.canManage && setSettingsOpen(true)} title="멤버" className="hidden sm:block">
            <MemberStack ids={project.memberIds} max={5} size={26} />
          </button>
          {/* 폰 너비에서는 글자 없이 아이콘만 (머리줄이 넘치지 않게) */}
          <div className="shrink-0 flex rounded-md border border-slate-200 p-0.5 bg-slate-50">
            <button
              onClick={() => setView('board')}
              className={cx('px-2.5 py-1 rounded text-xs font-medium inline-flex items-center gap-1', view === 'board' ? 'bg-white shadow-sm text-slate-900' : 'text-slate-500 hover:text-slate-800')}
            >
              <Columns3 className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">보드</span>
            </button>
            <button
              onClick={() => setView('list')}
              className={cx('px-2.5 py-1 rounded text-xs font-medium inline-flex items-center gap-1', view === 'list' ? 'bg-white shadow-sm text-slate-900' : 'text-slate-500 hover:text-slate-800')}
            >
              <List className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">목록</span>
            </button>
          </div>
          {project.canManage && (
            <Button variant="ghost" size="sm" className="shrink-0" icon={<Settings className="w-4 h-4" />} onClick={() => setSettingsOpen(true)} title="설정">
              <span className="hidden sm:inline">설정</span>
            </Button>
          )}
          {!readOnly && (
            <Button size="sm" className="shrink-0" icon={<Plus className="w-4 h-4" />} onClick={() => setCreating('todo')} title="새 작업">
              <span className="hidden sm:inline">새 작업</span>
            </Button>
          )}
        </div>

        {/* 필터 */}
        <div className="px-4 pb-2.5 flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 rounded-md border border-slate-200 px-2 h-8 w-56 focus-within:border-indigo-400">
            <Search className="w-3.5 h-3.5 text-slate-400" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="제목, 키, 라벨 검색" className="flex-1 min-w-0 text-sm outline-none bg-transparent" />
          </label>
          <FilterSelect value={assignee} onChange={setAssignee}>
            <option value="all">담당자: 전체</option>
            <option value="me">내 작업</option>
            <option value="none">담당자 없음</option>
            {project.memberIds
              .filter((id) => id !== me.id)
              .map((id) => (
                <option key={id} value={id}>
                  {users[id]?.name ?? id}
                </option>
              ))}
          </FilterSelect>
          <FilterSelect value={priority} onChange={setPriority}>
            <option value="all">우선순위: 전체</option>
            {PRIORITIES.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </FilterSelect>
          {allLabels.length > 0 && (
            <FilterSelect value={label} onChange={setLabel}>
              <option value="all">라벨: 전체</option>
              {allLabels.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </FilterSelect>
          )}
          {filtered && (
            <button
              onClick={() => {
                setQ('')
                setAssignee('all')
                setPriority('all')
                setLabel('all')
              }}
              className="text-xs text-slate-500 hover:text-indigo-600"
            >
              필터 초기화
            </button>
          )}
          <span className="ml-auto text-xs text-slate-400">
            {filtered ? `${visible.length} / ${tasks.length}개` : `${tasks.length}개 작업`}
            {project.counts.overdue > 0 && <span className="text-rose-500 ml-2">지연 {project.counts.overdue}</span>}
          </span>
        </div>
      </div>

      {view === 'board' ? (
        <Board tasks={visible} onMove={move} onOpen={(t) => openTask(t.id)} onQuickAdd={quickAdd} readOnly={readOnly} />
      ) : (
        <TaskTable tasks={visible} onOpen={(t) => openTask(t.id)} onStatus={setStatus} readOnly={readOnly} />
      )}

      {openTaskId && (
        <TaskDetail
          key={openTaskId}
          taskId={openTaskId}
          project={project}
          labelSuggestions={allLabels}
          onClose={() => openTask(null)}
          onChanged={upsert}
          onDeleted={(id) => setTasks((ts) => ts?.filter((x) => x.id !== id) ?? ts)}
        />
      )}
      <ProjectSettingsModal project={project} open={settingsOpen} onClose={() => setSettingsOpen(false)} onSaved={(p) => setProject(p)} />
      <NewTaskModal
        open={!!creating}
        status={creating ?? 'todo'}
        project={project}
        labelSuggestions={allLabels}
        onClose={() => setCreating(null)}
        onCreated={(t) => {
          upsert(t)
          setCreating(null)
        }}
      />
    </>
  )
}

function FilterSelect({ value, onChange, children }: { value: string; onChange: (v: string) => void; children: React.ReactNode }) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={cx(
        'h-8 rounded-md border px-2 text-xs focus:outline-none focus:border-indigo-400',
        value !== 'all' ? 'border-indigo-300 bg-indigo-50 text-indigo-700' : 'border-slate-200 bg-white text-slate-600',
      )}
    >
      {children}
    </select>
  )
}

function NewTaskModal({
  open,
  status: initialStatus,
  project,
  labelSuggestions,
  onClose,
  onCreated,
}: {
  open: boolean
  status: TaskStatus
  project: Project
  labelSuggestions: string[]
  onClose: () => void
  onCreated: (t: Task) => void
}) {
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [status, setStatus] = useState<TaskStatus>(initialStatus)
  const [priority, setPriority] = useState<Priority>('medium')
  const [assigneeId, setAssigneeId] = useState<string | null>(null)
  const [startDate, setStartDate] = useState('')
  const [dueDate, setDueDate] = useState('')
  const [labels, setLabels] = useState<string[]>([])
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setTitle('')
    setDescription('')
    setStatus(initialStatus)
    setPriority('medium')
    setAssigneeId(null)
    setStartDate('')
    setDueDate('')
    setLabels([])
  }, [open, initialStatus])

  const submit = async () => {
    if (!title.trim()) return toast.error('제목을 입력하세요')
    if (startDate && dueDate && dueDate < startDate) return toast.error('마감일이 시작일보다 빠릅니다')
    setSaving(true)
    try {
      const t = await api.post<Task>(`/projects/${project.id}/tasks`, {
        title: title.trim(),
        description: description.trim() || null,
        status,
        priority,
        assigneeId,
        startDate: startDate || null,
        dueDate: dueDate || null,
        labels,
      })
      toast.success(`${t.key} 작업을 만들었습니다`)
      onCreated(t)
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
      title={`새 작업 · ${project.name}`}
      width="max-w-xl"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            취소
          </Button>
          <Button onClick={submit} loading={saving}>
            만들기
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label="제목">
          <Input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && submit()} />
        </Field>
        <Field label="설명">
          <Textarea rows={4} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="작업 내용, 완료 조건 등" />
        </Field>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          <Field label="상태">
            <Select value={status} onChange={(e) => setStatus(e.target.value as TaskStatus)} className="w-full">
              {STATUSES.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="우선순위">
            <Select value={priority} onChange={(e) => setPriority(e.target.value as Priority)} className="w-full">
              {PRIORITIES.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </Select>
          </Field>
          <div className="col-span-2 sm:col-span-1">
            <Field label="담당자">
              <AssigneeSelect value={assigneeId} onChange={setAssigneeId} memberIds={project.memberIds} className="w-full !py-2" />
            </Field>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="시작일">
            <Input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          </Field>
          <Field label="마감일">
            <Input type="date" value={dueDate} min={startDate || undefined} onChange={(e) => setDueDate(e.target.value)} />
          </Field>
        </div>
        <div>
          <span className="block text-xs font-semibold text-slate-600 mb-1">라벨</span>
          <LabelEditor labels={labels} onChange={setLabels} suggestions={labelSuggestions} />
        </div>
      </div>
    </Modal>
  )
}
