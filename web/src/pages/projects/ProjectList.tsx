import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Archive, CheckCircle2, KanbanSquare, Plus, Search } from 'lucide-react'
import { api } from '../../lib/api'
import { rt } from '../../lib/ws'
import { useStore } from '../../lib/store'
import { cx } from '../../lib/format'
import { Button, Empty, PageHeader, Spinner, toast } from '../../components/ui'
import { DueDate, MemberStack, PriorityBadge, ProgressBar, ProjectIcon, StatusBadge } from './common'
import { NewProjectModal } from './ProjectForm'
import type { Project, Task } from './types'

export function ProjectList() {
  const nav = useNavigate()
  const me = useStore((s) => s.me)!
  const [projects, setProjects] = useState<Project[] | null>(null)
  const [mine, setMine] = useState<Task[] | null>(null)
  const [archived, setArchived] = useState(false)
  const [filter, setFilter] = useState('')
  const [creating, setCreating] = useState(false)
  const timer = useRef<number | undefined>(undefined)

  const load = async () => {
    try {
      const [p, t] = await Promise.all([api.get<Project[]>(`/projects${archived ? '?archived=1' : ''}`), api.get<Task[]>('/tasks/mine')])
      setProjects(p)
      setMine(t)
    } catch (e: any) {
      toast.error(e.message)
    }
  }
  useEffect(() => {
    setProjects(null)
    load()
    const off = rt.on('project.changed', () => {
      clearTimeout(timer.current)
      timer.current = window.setTimeout(load, 400)
    })
    return () => {
      off()
      clearTimeout(timer.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [archived])

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase()
    const list = (projects ?? []).filter((p) => !f || (p.name + p.key + (p.description ?? '')).toLowerCase().includes(f))
    // 내가 속한 프로젝트 먼저
    return [...list].sort((a, b) => Number(b.memberIds.includes(me.id)) - Number(a.memberIds.includes(me.id)))
  }, [projects, filter, me.id])

  return (
    <>
      <PageHeader
        title="프로젝트"
        icon={<KanbanSquare className="w-4 h-4" />}
        actions={
          <>
            <Button variant={archived ? 'secondary' : 'ghost'} size="sm" icon={<Archive className="w-3.5 h-3.5" />} onClick={() => setArchived((v) => !v)}>
              {archived ? '진행 중 보기' : '보관됨'}
            </Button>
            {me.role !== 'guest' && (
              <Button size="sm" icon={<Plus className="w-4 h-4" />} onClick={() => setCreating(true)}>
                새 프로젝트
              </Button>
            )}
          </>
        }
      >
        <div className="max-w-xs ml-2">
          <label className="flex items-center gap-2 rounded-md border border-slate-200 px-2.5 h-8 focus-within:border-indigo-400">
            <Search className="w-3.5 h-3.5 text-slate-400" />
            <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="프로젝트 찾기" className="flex-1 text-sm outline-none bg-transparent" />
          </label>
        </div>
      </PageHeader>

      <div className="flex-1 min-h-0 overflow-y-auto bg-slate-50">
        <div className="max-w-7xl mx-auto p-5 flex flex-col lg:flex-row gap-5 items-start">
          {/* 프로젝트 카드 */}
          <section className="flex-1 min-w-0 w-full">
            <h2 className="text-sm font-semibold text-slate-600 mb-3">
              {archived ? '보관된 프로젝트' : '전체 프로젝트'} {projects && <span className="text-slate-400 font-normal">{shown.length}</span>}
            </h2>
            {!projects ? (
              <div className="py-16 flex justify-center">
                <Spinner />
              </div>
            ) : shown.length === 0 ? (
              <div className="bg-white rounded-xl border border-slate-200">
                <Empty icon={<KanbanSquare className="w-10 h-10" />} title={archived ? '보관된 프로젝트가 없습니다' : '아직 프로젝트가 없습니다'}>
                  {!archived && me.role !== 'guest' && (
                    <Button className="mt-3" size="sm" icon={<Plus className="w-4 h-4" />} onClick={() => setCreating(true)}>
                      첫 프로젝트 만들기
                    </Button>
                  )}
                </Empty>
              </div>
            ) : (
              <div className="grid gap-4 grid-cols-1 sm:grid-cols-2 xl:grid-cols-3">
                {shown.map((p) => (
                  <ProjectCard key={p.id} p={p} onClick={() => nav(`/projects/${p.id}`)} mine={p.memberIds.includes(me.id)} />
                ))}
              </div>
            )}
          </section>

          {/* 내 작업 */}
          <aside className="w-full lg:w-80 shrink-0 bg-white rounded-xl border border-slate-200 lg:sticky lg:top-0">
            <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-slate-800">내 작업</h2>
              {mine && <span className="text-xs text-slate-400">{mine.length}건</span>}
            </div>
            {!mine ? (
              <div className="py-8 flex justify-center">
                <Spinner />
              </div>
            ) : mine.length === 0 ? (
              <div className="py-10 text-center text-sm text-slate-400">
                <CheckCircle2 className="w-8 h-8 mx-auto mb-2 text-emerald-300" />
                배정된 미완료 작업이 없습니다
              </div>
            ) : (
              <ul className="divide-y divide-slate-100 max-h-[70vh] overflow-y-auto">
                {mine.map((t) => (
                  <li key={t.id}>
                    <Link to={`/projects/${t.projectId}?task=${t.id}`} className="block px-4 py-2.5 hover:bg-slate-50">
                      <div className="flex items-center gap-2 text-[11px] text-slate-500 mb-0.5">
                        <span className="w-2 h-2 rounded-sm" style={{ background: t.project?.color }} />
                        <span className="font-mono">{t.key}</span>
                        <span className="truncate">{t.project?.name}</span>
                      </div>
                      <div className="text-sm text-slate-800 font-medium line-clamp-2">{t.title}</div>
                      <div className="flex items-center gap-2 mt-1">
                        <StatusBadge status={t.status} />
                        <PriorityBadge priority={t.priority} />
                        <DueDate date={t.dueDate} className="ml-auto" />
                      </div>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        </div>
      </div>
      <NewProjectModal open={creating} onClose={() => setCreating(false)} />
    </>
  )
}

function ProjectCard({ p, onClick, mine }: { p: Project; onClick: () => void; mine: boolean }) {
  const pct = p.counts.total ? Math.round((p.counts.done / p.counts.total) * 100) : 0
  const open = p.counts.total - p.counts.done
  return (
    <button onClick={onClick} className="text-left bg-white rounded-xl border border-slate-200 hover:border-slate-300 hover:shadow-md transition overflow-hidden flex flex-col">
      <span className="h-1.5 w-full" style={{ background: p.color }} />
      <div className="p-4 flex-1 flex flex-col">
        <div className="flex items-start gap-3">
          <ProjectIcon color={p.color} name={p.name} size={36} isPrivate={p.private} />
          <div className="min-w-0 flex-1">
            <div className="font-semibold text-slate-900 truncate">{p.name}</div>
            <div className="text-xs text-slate-400 font-mono">
              {p.key}
              {mine && <span className="ml-1.5 font-sans text-indigo-500">· 참여 중</span>}
            </div>
          </div>
        </div>
        <p className={cx('text-sm mt-2.5 line-clamp-2 min-h-[2.5rem]', p.description ? 'text-slate-600' : 'text-slate-300')}>{p.description || '설명 없음'}</p>
        <div className="mt-3">
          <div className="flex items-center justify-between text-xs mb-1">
            <span className="text-slate-500">
              진행률 <b className="text-slate-800">{pct}%</b>
            </span>
            <span className="text-slate-400">
              {p.counts.done}/{p.counts.total} 완료
            </span>
          </div>
          <ProgressBar counts={p.counts} />
        </div>
        <div className="mt-3 flex items-center justify-between">
          <div className="flex gap-2 text-[11px] text-slate-500">
            <span>
              남은 작업 <b className="text-slate-700">{open}</b>
            </span>
            {p.counts.overdue > 0 && <span className="text-rose-600 font-medium">지연 {p.counts.overdue}</span>}
          </div>
          <MemberStack ids={p.memberIds} max={4} size={22} />
        </div>
      </div>
    </button>
  )
}
