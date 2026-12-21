import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link2, MessageSquare, Pencil, Trash2, X } from 'lucide-react'
import { api } from '../../lib/api'
import { rt } from '../../lib/ws'
import { useStore } from '../../lib/store'
import { shareOrigin } from '../../lib/runtime'
import { cx, fmtDateTime, fromNow } from '../../lib/format'
import { Avatar, Button, IconButton, Select, Spinner, Textarea, toast, confirmDialog } from '../../components/ui'
import { AssigneeSelect, LabelEditor, PriorityBadge } from './common'
import { LinkPreviews, Linkify } from '../../components/LinkPreviews'
import { PRIORITIES, Priority, Project, STATUSES, Task, TaskComment, TaskDetailData, TaskStatus } from './types'

/** 작업 상세 (오른쪽 드로어) */
export function TaskDetail({
  taskId,
  project,
  labelSuggestions,
  onClose,
  onChanged,
  onDeleted,
}: {
  taskId: string
  project: Project
  labelSuggestions: string[]
  onClose: () => void
  onChanged: (t: Task) => void
  onDeleted: (id: string) => void
}) {
  const me = useStore((s) => s.me)!
  const users = useStore((s) => s.users)
  const [task, setTask] = useState<TaskDetailData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [title, setTitle] = useState('')
  const [editingDesc, setEditingDesc] = useState(false)
  const [desc, setDesc] = useState('')
  const [comment, setComment] = useState('')
  const [posting, setPosting] = useState(false)
  const commentsEnd = useRef<HTMLDivElement>(null)

  const load = async (scroll = false) => {
    try {
      const t = await api.get<TaskDetailData>(`/tasks/${taskId}`)
      setTask(t)
      setTitle((cur) => (document.activeElement?.getAttribute('data-title-input') ? cur : t.title))
      if (scroll) setTimeout(() => commentsEnd.current?.scrollIntoView({ behavior: 'smooth' }), 50)
    } catch (e: any) {
      setError(e.message)
    }
  }
  useEffect(() => {
    setTask(null)
    setError(null)
    setEditingDesc(false)
    load()
    const off = rt.on('project.changed', (d) => {
      if (d.taskId === taskId && !d.deleted) load()
      if (d.taskId === taskId && d.deleted) onClose()
    })
    return () => {
      off()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId])

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !(e.target instanceof HTMLTextAreaElement) && !(e.target instanceof HTMLInputElement)) onClose()
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [onClose])

  const patch = async (body: Record<string, unknown>) => {
    if (!task) return
    const prev = task
    setTask({ ...task, ...(body as Partial<Task>) })
    try {
      const t = await api.patch<Task>(`/tasks/${task.id}`, body)
      setTask((cur) => (cur ? { ...cur, ...t } : cur))
      onChanged(t)
    } catch (e: any) {
      setTask(prev)
      toast.error(e.message)
    }
  }

  const saveTitle = () => {
    const t = title.trim()
    if (!task) return
    if (!t) return setTitle(task.title)
    if (t !== task.title) patch({ title: t })
  }

  const postComment = async () => {
    if (!comment.trim() || !task) return
    setPosting(true)
    try {
      const c = await api.post<TaskComment>(`/tasks/${task.id}/comments`, { text: comment.trim() })
      setTask({ ...task, comments: [...task.comments, c], commentCount: task.commentCount + 1 })
      onChanged({ ...task, commentCount: task.commentCount + 1 })
      setComment('')
      setTimeout(() => commentsEnd.current?.scrollIntoView({ behavior: 'smooth' }), 50)
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setPosting(false)
    }
  }

  const deleteComment = async (c: TaskComment) => {
    if (!task || !(await confirmDialog('댓글을 삭제할까요?', { danger: true }))) return
    try {
      await api.del(`/tasks/${task.id}/comments/${c.id}`)
      setTask({ ...task, comments: task.comments.filter((x) => x.id !== c.id), commentCount: task.commentCount - 1 })
    } catch (e: any) {
      toast.error(e.message)
    }
  }

  const deleteTask = async () => {
    if (!task || !(await confirmDialog(`${task.key} 작업을 삭제할까요? 되돌릴 수 없습니다.`, { danger: true }))) return
    try {
      await api.del(`/tasks/${task.id}`)
      toast.success('작업을 삭제했습니다')
      onDeleted(task.id)
      onClose()
    } catch (e: any) {
      toast.error(e.message)
    }
  }

  const copyLink = () => {
    const url = `${shareOrigin()}/projects/${project.id}?task=${taskId}`
    navigator.clipboard?.writeText(url).then(
      () => toast.success('링크를 복사했습니다'),
      () => toast.error('복사하지 못했습니다'),
    )
  }

  const canDelete = !!task && (me.role === 'owner' || me.role === 'admin' || task.reporterId === me.id || !!project.canManage)

  return createPortal(
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/30" onMouseDown={onClose}>
      <div className="w-full max-w-3xl h-full bg-white shadow-2xl flex flex-col" onMouseDown={(e) => e.stopPropagation()}>
        {/* 헤더 */}
        <div className="h-12 shrink-0 border-b border-slate-200 px-4 flex items-center gap-2">
          <span className="w-2.5 h-2.5 rounded-sm" style={{ background: project.color }} />
          <span className="text-sm text-slate-500 truncate">{project.name}</span>
          <span className="text-slate-300">/</span>
          <span className="text-sm font-mono font-semibold text-slate-700">{task?.key ?? '…'}</span>
          <div className="flex-1" />
          <IconButton title="링크 복사" onClick={copyLink}>
            <Link2 className="w-4 h-4" />
          </IconButton>
          {canDelete && (
            <IconButton title="작업 삭제" onClick={deleteTask} className="hover:!text-rose-600">
              <Trash2 className="w-4 h-4" />
            </IconButton>
          )}
          <IconButton title="닫기 (Esc)" onClick={onClose}>
            <X className="w-4 h-4" />
          </IconButton>
        </div>

        {error ? (
          <div className="p-8 text-center text-sm text-rose-600">{error}</div>
        ) : !task ? (
          <div className="flex-1 flex items-center justify-center">
            <Spinner />
          </div>
        ) : (
          <div className="flex-1 min-h-0 overflow-y-auto md:overflow-visible md:flex">
            {/* 본문. 폰에서는 본문과 속성을 한 줄로 이어서 통째로 스크롤한다 */}
            <div className="min-w-0 p-5 md:flex-1 md:overflow-y-auto">
              <textarea
                data-title-input="1"
                value={title}
                rows={1}
                onChange={(e) => setTitle(e.target.value)}
                onBlur={saveTitle}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    ;(e.target as HTMLTextAreaElement).blur()
                  }
                  if (e.key === 'Escape') {
                    setTitle(task.title)
                    setTimeout(() => (e.target as HTMLTextAreaElement).blur())
                  }
                }}
                className="w-full resize-none text-xl font-bold text-slate-900 rounded-md px-1.5 py-1 -mx-1.5 hover:bg-slate-50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500/40 [field-sizing:content]"
              />

              <div className="mt-4">
                <div className="flex items-center justify-between mb-1.5">
                  <h3 className="text-xs font-semibold text-slate-500">설명</h3>
                  {!editingDesc && (
                    <button
                      onClick={() => {
                        setDesc(task.description ?? '')
                        setEditingDesc(true)
                      }}
                      className="text-xs text-slate-400 hover:text-indigo-600 inline-flex items-center gap-1"
                    >
                      <Pencil className="w-3 h-3" /> 편집
                    </button>
                  )}
                </div>
                {editingDesc ? (
                  <div>
                    <Textarea
                      autoFocus
                      rows={8}
                      value={desc}
                      onChange={(e) => setDesc(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                          patch({ description: desc.trim() || null })
                          setEditingDesc(false)
                        }
                        if (e.key === 'Escape') setEditingDesc(false)
                      }}
                      placeholder="작업 내용, 완료 조건, 참고 링크 등을 적어 주세요"
                    />
                    <div className="flex gap-2 mt-2">
                      <Button
                        size="sm"
                        onClick={() => {
                          patch({ description: desc.trim() || null })
                          setEditingDesc(false)
                        }}
                      >
                        저장
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setEditingDesc(false)}>
                        취소
                      </Button>
                      <span className="text-[11px] text-slate-400 self-center ml-auto">⌘/Ctrl + Enter 저장</span>
                    </div>
                  </div>
                ) : (
                  <div
                    onClick={() => {
                      setDesc(task.description ?? '')
                      setEditingDesc(true)
                    }}
                    className={cx(
                      'text-sm whitespace-pre-wrap break-words rounded-md px-3 py-2 min-h-[4rem] cursor-text border border-transparent hover:border-slate-200 hover:bg-slate-50',
                      task.description ? 'text-slate-700' : 'text-slate-400',
                    )}
                  >
                    {task.description ? <Linkify text={task.description} /> : '설명을 추가하려면 클릭하세요'}
                  </div>
                )}
                {!editingDesc && task.description && <LinkPreviews text={task.description} exclude={task.id} className="mt-2 px-3" />}
              </div>

              {/* 댓글 */}
              <div className="mt-6">
                <h3 className="text-xs font-semibold text-slate-500 mb-2 flex items-center gap-1.5">
                  <MessageSquare className="w-3.5 h-3.5" /> 댓글 {task.comments.length > 0 && task.comments.length}
                </h3>
                <div className="space-y-3">
                  {task.comments.map((c) => (
                    <div key={c.id} className="flex gap-2.5 group">
                      <Avatar userId={c.userId} size={28} />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-baseline gap-2">
                          <span className="text-sm font-semibold text-slate-800">{users[c.userId]?.name ?? '알 수 없음'}</span>
                          <span className="text-[11px] text-slate-400" title={fmtDateTime(c.createdAt)}>
                            {fromNow(c.createdAt)}
                          </span>
                          {(c.userId === me.id || me.role === 'owner' || me.role === 'admin') && (
                            <button onClick={() => deleteComment(c)} className="ml-auto text-[11px] text-slate-400 hover:text-rose-600 opacity-0 group-hover:opacity-100">
                              삭제
                            </button>
                          )}
                        </div>
                        <div className="text-sm text-slate-700 whitespace-pre-wrap break-words">
                          <Linkify text={c.text} />
                        </div>
                        <LinkPreviews text={c.text} exclude={task.id} className="mt-1.5" />
                      </div>
                    </div>
                  ))}
                  <div ref={commentsEnd} />
                </div>
                <div className="mt-3 flex gap-2.5">
                  <Avatar userId={me.id} size={28} />
                  <div className="flex-1">
                    <Textarea
                      rows={2}
                      value={comment}
                      onChange={(e) => setComment(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) postComment()
                      }}
                      placeholder="댓글 남기기… (⌘/Ctrl + Enter)"
                    />
                    <div className="flex justify-end mt-1.5">
                      <Button size="sm" onClick={postComment} loading={posting} disabled={!comment.trim()}>
                        댓글
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* 속성 */}
            <aside className="md:w-64 shrink-0 border-t md:border-t-0 md:border-l border-slate-200 bg-slate-50/60 md:overflow-y-auto p-4 space-y-4">
              <Prop label="상태">
                <Select value={task.status} onChange={(e) => patch({ status: e.target.value as TaskStatus })} className="w-full !py-1.5">
                  {STATUSES.map((s) => (
                    <option key={s.value} value={s.value}>
                      {s.label}
                    </option>
                  ))}
                </Select>
              </Prop>
              <Prop label="우선순위">
                <div className="flex flex-wrap gap-1">
                  {PRIORITIES.map((p) => (
                    <button
                      key={p.value}
                      onClick={() => task.priority !== p.value && patch({ priority: p.value as Priority })}
                      className={cx('rounded transition', task.priority === p.value ? 'ring-2 ring-indigo-400 ring-offset-1' : 'opacity-50 hover:opacity-100')}
                    >
                      <PriorityBadge priority={p.value} />
                    </button>
                  ))}
                </div>
              </Prop>
              <Prop label="담당자">
                <div className="flex items-center gap-2">
                  {task.assigneeId && <Avatar userId={task.assigneeId} size={24} />}
                  <AssigneeSelect value={task.assigneeId} onChange={(v) => patch({ assigneeId: v })} memberIds={project.memberIds} className="flex-1 min-w-0" />
                </div>
                {task.assigneeId !== me.id && (
                  <button onClick={() => patch({ assigneeId: me.id })} className="text-[11px] text-indigo-600 hover:underline mt-1">
                    나에게 배정
                  </button>
                )}
              </Prop>
              <div className="grid grid-cols-2 gap-2">
                <Prop label="시작일">
                  <DateInput value={task.startDate} onChange={(v) => patch({ startDate: v })} />
                </Prop>
                <Prop label="마감일">
                  <DateInput value={task.dueDate} onChange={(v) => patch({ dueDate: v })} min={task.startDate ?? undefined} />
                </Prop>
              </div>
              <Prop label="라벨">
                <LabelEditor labels={task.labels} onChange={(l) => patch({ labels: l })} suggestions={labelSuggestions} />
              </Prop>
              <div className="pt-3 border-t border-slate-200 space-y-1.5 text-xs text-slate-500">
                <div className="flex justify-between gap-2">
                  <span>작성자</span>
                  <span className="text-slate-700 truncate">{users[task.reporterId ?? '']?.name ?? '-'}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span>생성</span>
                  <span className="text-slate-700">{fmtDateTime(task.createdAt)}</span>
                </div>
                {task.updatedAt && (
                  <div className="flex justify-between gap-2">
                    <span>수정</span>
                    <span className="text-slate-700">{fromNow(task.updatedAt)}</span>
                  </div>
                )}
                {task.completedAt && (
                  <div className="flex justify-between gap-2">
                    <span>완료</span>
                    <span className="text-emerald-700">{fmtDateTime(task.completedAt)}</span>
                  </div>
                )}
              </div>
            </aside>
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}

function Prop({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-[11px] font-semibold text-slate-500 mb-1">{label}</div>
      {children}
    </div>
  )
}

function DateInput({ value, onChange, min }: { value: string | null; onChange: (v: string | null) => void; min?: string }) {
  return (
    <input
      type="date"
      value={value ?? ''}
      min={min}
      onChange={(e) => onChange(e.target.value || null)}
      className="w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
    />
  )
}
